import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {generateShortVideoMedia as generate} from '../projects/short-video-media.mjs';
import {composeShortVideo} from '../projects/short-video-cut.mjs';
import {createVideoTransport} from '../skills/video.mjs';
import {digest} from '../skills/bundle.mjs';

const model='doubao-seedance-2-5-260628',key='dummy-seedance-key',task='cgt-offline-1234';
const python=process.env.OPENNOVA_IMAGE_PYTHON||process.env.OPENNOVA_PYTHON||'python3';
const json=(path,data)=>writeFileSync(path,JSON.stringify(data));
const read=path=>JSON.parse(readFileSync(path));
const done=(args,metadata={})=>{
  const path=join(args.output_dir,args.filename),bytes=Buffer.from('fixture');
  writeFileSync(path,bytes,{flag:'wx'});
  return {task_id:task,status:'succeeded',path,size_bytes:bytes.length,sha256:digest(bytes),
    metadata:{width:720,height:1280,duration:4,fps:24,...metadata}};
};
function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'opennova-seedance-')));
  t.after(()=>rmSync(home,{force:true,recursive:true}));
  const workspace=join(home,'素材'),output=join(workspace,'成片.mp4'),receipts=[],calls=[];
  mkdirSync(workspace);
  const options={home,workspace,output,method:'seedance',kind:'video',seconds:2,quality:720,ratio:'9:16',
    prompt:'双角色厨房日常',pollMs:0,arkCredential:()=>key,onReceipt:r=>receipts.push(r),
    runImage:()=>assert.fail('no image generation'),bailianCredential:()=>assert.fail('no Bailian')};
  const invoke=({runVideo=({args})=>done(args),...overrides}={})=>generate({...options,...overrides,
    runVideo:request=>{calls.push(request);return runVideo(request);}});
  const resume=fields=>invoke({receipt:receipts.at(-1),...fields});
  function still(name='图.png',size=[360,640],orientation=1){
    const path=join(workspace,name);
    execFileSync(python,['-I','-B','-c',`
from PIL import Image
import sys
im=Image.new('RGB',tuple(map(int,sys.argv[2:4])),'blue')
exif=im.getexif()
exif[274]=int(sys.argv[4])
im.save(sys.argv[1],exif=exif)
`,path,...size.map(String),String(orientation)],{env:{PATH:process.env.PATH}});
    return path;
  }
  return {home,workspace,output,receipts,calls,invoke,resume,still};
}

test('Seedance text and ordinary images keep project framing, native quality, audio and 4–15 s coverage',async t=>{
  for(const [count,seconds,quality,ratio] of [[0,1,720,'9:16'],[1,6.4,1080,'16:9'],[3,15,720,'16:9']]){
    const f=fixture(t),duration=Math.max(4,Math.ceil(seconds));
    const references=Array.from({length:count},(_,i)=>{
      const path=join(f.workspace,'图'+i+'.png');writeFileSync(path,'reference '+i);return path;
    });
    const [width,height]=ratio==='9:16'?[quality,quality*16/9]:[quality*16/9,quality];
    const result=await f.invoke({references,seconds,quality,ratio,runVideo:({args})=>
      args.config?{task_id:task,status:'queued'}:done(args,{width,height,duration})});
    assert.equal(f.calls.length,2);
    for(const req of f.calls){
      assert.equal(req.provider,'ark');assert.equal(req.name,'video_generate');assert.equal(req.spark,false);
      assert.equal(req.credential,key);assert(!JSON.stringify(req.args).includes(key));
    }
    const [first,poll]=f.calls.map(c=>c.args);
    const cfg=first.config;
    assert.equal(cfg.model,model);assert.equal(cfg.duration,duration);assert.equal(cfg.ratio,ratio);
    assert.equal(cfg.resolution,quality+'p');assert.equal(cfg.generate_audio,true);assert.equal(cfg.watermark,false);
    assert.equal(cfg.first_frame_path,undefined);assert.equal(cfg.reference_images?.length??0,count);
    for(const [i,path] of (cfg.reference_images??[]).entries()){
      assert.notEqual(references[i],path);assert.equal(readFileSync(path,'utf8'),'reference '+i);
    }
    assert.equal(poll.task_id,task);assert.equal(poll.config,undefined);
    assert.equal(result.receipt.method,'seedance');assert.equal(result.receipt.video.model,model);
    assert.equal(result.duration,duration);assert.equal(result.width,width);assert.equal(result.height,height);
    assert(!JSON.stringify(f.receipts).includes(key));
    const replay=await f.resume({references,seconds,quality,ratio,arkCredential:undefined});
    assert.equal(replay.path,f.output);assert.equal(f.calls.length,2);
  }
});

test('only explicit Seedance first frames are adaptive, and upright aspect is checked before submitting',async t=>{
  for(const [name,size,orientation] of [['图.png',[360,640],1],['图.webp',[360,640],1],['图.jpg',[640,360],6]]){
    const f=fixture(t),references=[f.still(name,size,orientation)];
    await f.invoke({references,firstFrame:true});
    const cfg=f.calls[0].args.config;
    assert.equal(cfg.ratio,'adaptive');assert.equal(cfg.reference_images,undefined);
    assert.match(cfg.first_frame_path,/\.png$/);
    assert.equal(readFileSync(cfg.first_frame_path).readUInt32BE(0),0x89504e47);
    await assert.rejects(f.resume({references}),{code:'short_video_media_changed'});
    assert.equal(f.calls.length,1);
  }
  for(const size of [null,[640,360],[640,640],[720,960]]){
    const f=fixture(t),references=size?[f.still('图.png',size)]:[];
    await assert.rejects(f.invoke({references,firstFrame:true}),
      {code:'short_video_media_invalid',reason:'seedance_first_frame'});
    assert.equal(f.calls.length+f.receipts.length,0);
  }
});

test('Seedance missing credentials, rejected references and unknown acknowledgements never switch providers',async t=>{
  for(const arkCredential of [undefined,()=>'',()=>{throw Error(key);}]){
    const f=fixture(t);
    await assert.rejects(f.invoke({arkCredential}),{code:'short_video_media_failed',reason:'video_credentials_unavailable'});
    assert.equal(f.calls.length+f.receipts.length,0);
  }
  const g=fixture(t);
  await assert.rejects(g.invoke({runVideo:({args})=>({status:'failed',output_dir:args.output_dir,error:'private',
    submission_rejection:{provider:'ark',http_status:400,code:'InputImageSensitiveContentDetected.PrivacyInformation'}})}),
    {code:'short_video_media_failed',reason:'seedance_reference_rejected'});
  for(const [message,reason] of [['HTTP 401: private','seedance_credentials'],['lost response','seedance_submit_unconfirmed']]){
    const f=fixture(t);
    await assert.rejects(f.invoke({runVideo:({args})=>{
      json(join(args.output_dir,'task.json'),{status:'submission_not_confirmed',error:message});
      throw Error(message+key);
    }}),{code:'short_video_media_unconfirmed',reason});
    await assert.rejects(f.resume(),{code:'short_video_media_unconfirmed',reason});
    await assert.rejects(f.invoke(),{code:'short_video_media_unconfirmed'});
    assert.equal(f.calls.length,1);
    assert(!JSON.stringify(f.receipts).includes(key));
  }
});

// Keep the actual video transport, payload builder, task.json and generate.json.
// No network, external executor, credential store or media service is reachable.
const simulatedArk=String.raw`
import json, os, sys
from pathlib import Path
clip = os.environ.get('OPENNOVA_TEST_CLIP')
def block(event,args):
    if event.startswith('socket.') or event.startswith('subprocess.') and (not clip or Path(args[0]).name != 'ffprobe'):
        raise RuntimeError('offline only')
sys.addaudithook(block)
sys.path.insert(0,str(Path(sys.argv[1]).parent))
import tool
sys.argv=sys.argv[1:]
def request(method,path,key,payload=None):
    with open('calls.txt','a') as log:
        log.write(method+'\n')
    if method=='POST':
        assert payload['model']=='doubao-seedance-2-5-260628'
        assert payload['content'][1]['role']==('first_frame' if clip else 'reference_image')
        assert payload['ratio']==('adaptive' if clip else '9:16')
        assert payload['duration']==4 and payload['resolution']=='720p' and payload['generate_audio']
        return {'id':'cgt-offline-1234'}
    assert path.endswith('/cgt-offline-1234')
    return {'status':'running' if not clip and key=='dummy-seedance-key' else 'succeeded'}
tool.request_json=request
if clip:
    tool.download_video=lambda url,path: path.write_bytes(Path(clip).read_bytes())
else:
    tool.fetch_clip=lambda result,path,*a,**kw: path.write_bytes(b'fixture')
    tool.probe_video=lambda *a,**kw: dict(width=720,height=1280,duration=4,fps=24)
sys.exit(tool.main())
`;
test('bundled CLI recovers a lost Ark response from real local journals and polls only the original id after key rotation',async t=>{
  const f=fixture(t),references=[f.still()];
  const transport=createVideoTransport({python,spawn:(binary,args,opts)=>{
    for(const k of ['OPENNOVA_IMAGE_ARK_KEY_FILE','OPENNOVA_ARK_KEY_FILE','DASHSCOPE_API_KEY','OPENNOVA_SPARK_API_FD'])
      assert.equal(opts.env[k],undefined);
    assert([key,'rotated'].includes(opts.env.ARK_API_KEY));
    return spawn(binary,['-I','-B','-c',simulatedArk,...args],{...opts,
      env:{PATH:opts.env.PATH,ARK_API_KEY:opts.env.ARK_API_KEY,OPENNOVA_SPARK_API_ONLY:'1'}});
  }});
  await assert.rejects(f.invoke({references,runVideo:async req=>{
    await transport(req);
    throw Error('lost response');
  }}),{code:'short_video_media_pending'});
  const old=f.receipts[0],dir=f.calls[0].args.output_dir;
  assert.equal(old.video.taskId,undefined);
  assert.equal(f.receipts.at(-1).video.taskId,task);
  assert.equal(f.receipts.at(-1).video.fingerprint,read(join(dir,'generate.json')).fingerprint);
  await assert.rejects(f.resume({references,arkCredential:undefined}),{code:'short_video_media_pending',reason:'video_credentials_unavailable'});
  for(const fields of [{quality:1080},{method:'h3'},{method:'happywan'},{firstFrame:true},{seconds:3}]){
    await assert.rejects(f.resume({references,...fields}),{code:'short_video_media_changed'});
  }
  for(const [file,patch] of [['task',{provider:'bailian'}],['task',{model:'happywan'}],['task',{id:'other'}],
    ['config',{ratio:'16:9'}],['generate',{fingerprint:'a'.repeat(64)}],['generate',{task_id:'other'}]]){
    const path=join(dir,file+'.json'),saved=read(path);json(path,{...saved,...patch});
    await assert.rejects(f.resume({references}),{code:'short_video_media_changed'});
    json(path,saved);
  }
  assert.equal(f.calls.length,1);
  const result=await f.resume({references,receipt:old,arkCredential:()=>'rotated',runVideo:transport});
  assert.equal(result.receipt.video.taskId,task);
  assert.equal(f.calls[1].args.config,undefined);assert.equal(f.calls[1].args.task_id,task);
  assert.equal(readFileSync(join(dir,'calls.txt'),'utf8'),'POST\nGET\nGET\n');
  assert(!JSON.stringify(f.receipts).includes(key));
});

test('Seedance first-frame request uses the CLI and a four-second offline clip cuts to a two-second MP4 with audio',async t=>{
  const f=fixture(t),clip=join(f.workspace,'offline.mp4'),output=join(f.workspace,'review.mp4');
  const bin=name=>process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,name):name;
  execFileSync(bin('ffmpeg'),['-nostdin','-v','error','-f','lavfi','-i','color=blue:s=1280x720:r=24:d=4',
    '-f','lavfi','-i','anullsrc=cl=stereo:r=48000:d=4','-c:v','libx264','-preset','ultrafast','-c:a','aac',clip]);
  const transport=createVideoTransport({python,spawn:(binary,args,opts)=>spawn(binary,['-I','-B','-c',simulatedArk,...args],
    {...opts,env:{PATH:opts.env.PATH,ARK_API_KEY:opts.env.ARK_API_KEY,FFPROBE_BIN:bin('ffprobe'),OPENNOVA_TEST_CLIP:clip}})});
  const result=await f.invoke({ratio:'16:9',firstFrame:true,references:[f.still('首帧.webp',[640,360])],runVideo:transport});
  assert.deepEqual([result.width,result.height,result.duration],[1280,720,4]);
  assert.equal(readFileSync(join(f.calls[0].args.output_dir,'calls.txt'),'utf8'),'POST\nGET\n');
  await composeShortVideo({output,ratio:'16:9',quality:720,fps:24,captions:false,
    shots:[{method:'seedance',path:result.path,seconds:2}]});
  const {streams}=JSON.parse(execFileSync(bin('ffprobe'),['-v','error','-show_streams','-of','json',output]));
  assert.deepEqual(streams.map(s=>s.codec_name),['h264','aac']);
  assert.deepEqual([streams[0].width,streams[0].height,+streams[0].nb_frames],[1280,720,48]);
  for(const stream of streams)assert.ok(Math.abs(+stream.duration-2)<1/24);
  execFileSync(bin('ffmpeg'),['-nostdin','-v','error','-xerror','-i',output,'-f','null','-']);
});

test('Seedance rejects invalid duration, quality, task id and output geometry without publishing',async t=>{
  for(const fields of [{quality:480},{seconds:15.1},{seconds:0},{kind:'image'},{ratio:'1:1'}]){
    const f=fixture(t);
    await assert.rejects(f.invoke(fields),{code:'short_video_media_invalid'});assert.equal(f.calls.length,0);
  }
  for(const task_id of ['sk-private',key,'veda_'+'e'.repeat(32)]){
    const f=fixture(t);
    await assert.rejects(f.invoke({runVideo:()=>({task_id,status:'queued'})}),{code:'short_video_media_unconfirmed'});
    assert(!JSON.stringify(f.receipts).includes(task_id));
  }
  for(const metadata of [{width:1280,height:720},{width:1080,height:1920},{width:640,height:1280},{duration:2}]){
    const f=fixture(t);
    await assert.rejects(f.invoke({runVideo:({args})=>done(args,metadata)}),{code:'short_video_media_changed'});
    assert.throws(()=>readFileSync(f.output),{code:'ENOENT'});
  }
});

test('Seedance checks the normalized actual first frame before dispatch and never submits a doubtful frame',async t=>{
  for(const status of ['clear','short_video_frame_text','short_video_frame_unknown']){
    const f=fixture(t),references=[f.still('方向.webp')];
    const seen=[];
    const pending=f.invoke({prompt:'保留碗上原有文字“福”字，标题写上“川菜秘籍”。',references,firstFrame:true,
      checkFrame:path=>{
        seen.push(path);
        assert.notEqual(path,references[0]);
        assert.match(path,/frame\.png$/);
        if(status!=='clear')throw Error(status);
      }});
    if(status!=='clear'){
      await assert.rejects(pending,{message:status});
      assert.equal(f.calls.length+f.receipts.length,0);
    }else{
      await pending;
      const cfg=f.calls[0].args.config;
      assert.equal(cfg.first_frame_path,seen[0]);
      assert.match(cfg.prompt,/福/);
      assert.doesNotMatch(cfg.prompt,/标题写上|川菜秘籍/);
      assert.equal(f.calls.length,1);
    }
    assert.equal(seen.length,1);
  }
});

test('Seedance sends the physical lettering without a second layer or unquoted lower-third directions',async t=>{
  for(const phrase of ['下方加一行字：','底部叠加提示：','下方显示：']){
    const f=fixture(t);
    await f.invoke({prompt:'保留瓶身上的“豆豉”并叠加字幕“步骤一”。芡汁入锅，'+phrase+'少量补入第三份'});
    const prompt=f.calls[0].args.config.prompt;
    assert.match(prompt,/保留瓶身上的“豆豉”/);
    assert.match(prompt,/芡汁入锅/);
    assert.doesNotMatch(prompt,/步骤一|下方加一行字|底部叠加提示|下方显示|少量补入第三份/);
  }
});

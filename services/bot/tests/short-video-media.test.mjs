import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {digest} from '../skills/bundle.mjs';
import {generateShortVideoMedia as generate} from '../projects/short-video-media.mjs';

import {execFileSync} from 'node:child_process';
import {legacyImagePython} from '../images/runtime.mjs';
import {inspectStill} from '../images/ai-edit-files.mjs';

const nativeSizes=['1536x2048','2048x2048','2048x1536','1152x2048','2048x1152','864x1536'];
const h3Image={version:1,edit:nativeSizes,multi:nativeSizes,create:nativeSizes.slice(0,5)};

const samples=new Map();
function pixels(ratio='9:16',format='PNG',seed=0){
  const [w,h]=ratio.split(':').map(Number),key=ratio+format+seed;
  if(!samples.has(key))samples.set(key,execFileSync(legacyImagePython(),['-I','-B','-c',
    'from PIL import Image; import sys; Image.new("RGB", ('+w*16+','+h*16+'), (90,40,'+seed+')).save(sys.stdout.buffer,"'+format+'")']));
  return samples.get(key);
}
const imageId='h3-image-'+'d'.repeat(32),videoId='veda_'+'e'.repeat(32);
const provider='minimax-h3-veda';
const image=Buffer.from('fixture image'),clip=Buffer.from('fixture clip');
const write=(path,bytes)=>writeFileSync(path,bytes,{flag:'wx'});
function doneImage({tool,arguments:args,context:{operationId,binding}}){
  write(args.outputPath,image);
  return {operationId,binding,tool,status:'completed',fileValidation:{status:'passed'},
    artifact:{path:args.outputPath,bytes:image.length,sha256:digest(image),format:'png',
      width:args.width??Number(args.size.split('x')[0]),height:args.height??Number(args.size.split('x')[1])},
    generation:tool==='media_export'?{remoteCalls:0,status:'not_applicable'}:
      {provider:'spark',model:args.model,size:args.size,samplingSize:args.size,status:'succeeded',taskId:imageId}};
}
function doneVideo(args,ratio='9:16',duration=4){
  const path=join(args.output_dir,'video.mp4');
  write(path,clip);
  const [width,height]=ratio==='9:16'?[576,1024]:[1024,576];
  return {task_id:videoId,status:'succeeded',metadata:{width,height,duration,fps:24},
    path,size_bytes:clip.length,sha256:digest(clip)};
}
function fixture(t,kind='video',count=0,ratio='9:16',seconds=3){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'opennova-sv-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const workspace=join(home,'短视频测试');
  mkdirSync(workspace);
  const output=join(workspace,kind==='image'?'定妆.png':'镜头.mp4');
  const references=Array.from({length:count},(_,i)=>{
    const path=join(workspace,'图'+(i+1)+'.png');write(path,pixels(ratio,'PNG',i));return path;
  });
  const receipts=[],images=[],videos=[];
  const options={home,kind,readH3Image:async()=>h3Image,workspace,projectId:'project-demo',requestId:'test-request',output,references,ratio,
    seconds,prompt:'小蓝把锅铲递给阿简，保留发型和精灵耳。',pollMs:0,
    onReceipt:job=>receipts.push(JSON.parse(JSON.stringify(job))),
    runImage:(env,opt)=>{images.push({env,opt});return doneImage(env);},
    runVideo:({args})=>{
      videos.push(args);
      if(args.config)return {task_id:videoId,status:'submitted'};
      return doneVideo(args,ratio,Math.max(4,Math.ceil(seconds)));
    }};
  const invoke=(fields={})=>generate({...options,...fields});
  const resume=(fields={})=>invoke({receipt:receipts.at(-1),...fields});
  return {home,workspace,output,options,references,receipts,images,videos,invoke,resume};
}

test('implicit first frames preflight both grants before billing, and standalone images only need image access',async t=>{
  for(const reason of ['spark_api_video_not_granted','spark_api_image_not_granted','spark_api_identity_changed']){
    const f=fixture(t,'video',2);
    await assert.rejects(f.invoke({readH3Image:async(home,{requireVideo})=>{
      assert.equal(requireVideo,true);
      throw Error(reason);
    }}),{code:'short_video_media_invalid',reason});
    assert.deepEqual([f.images.length,f.videos.length,f.receipts.length],[0,0,0]);
  }
  const still=fixture(t,'image');
  await still.invoke({readH3Image:async(home,{requireVideo})=>{
    assert.equal(requireVideo,false);
    return h3Image;
  }});
  assert.equal(still.images.length,1);
  const shot=fixture(t,'video',1);
  const readH3Image=()=>assert.fail('single-frame video must not depend on image access');
  await shot.invoke({readH3Image});
  await shot.resume({readH3Image});
  assert.deepEqual([shot.images.length,shot.videos.length],[0,2]);
});

test('image creation uses the exact native canvas; changes edit the supplied image without a second create',async t=>{
  const f=fixture(t,'image',0,'16:9');
  const result=await f.invoke();
  assert.equal(result.path,f.output);
  assert.deepEqual(f.images.map(x=>x.env.tool),['image_generate']);
  const create=f.images[0].env.arguments;
  assert.equal(create.mode,'create');assert.equal(create.size,'2048x1152');
  assert.deepEqual([result.width,result.height],[2048,1152]);
  assert.equal(result.receipt.image.taskId,imageId);
  const g=fixture(t,'image',1);
  await g.invoke({prompt:'只改成齐耳短发，保留其他细节'});
  const {env}=g.images[0];
  assert.equal(g.images.length,1);
  assert.equal(env.arguments.mode,'edit');assert.equal(env.arguments.size,'1152x2048');
  assert.match(env.arguments.prompt,/只改成齐耳短发/);
  assert.equal(env.context.sparkEditFrame,true);
  assert.equal(env.context.expectedReferenceHashes[env.arguments.references[0]],digest(readFileSync(g.references[0])));
});

test('text only, single PNG and WebP conversion use no image generation; durations cover the cut',async t=>{
  for(const n of [0,1]){
    const f=fixture(t,'video',n,'16:9',n?7.2:1);
    const result=await f.invoke();
    const [start,poll]=f.videos;
    assert.equal(f.images.length,0);
    assert.equal(start.config.model,provider);
    assert.equal(start.config.duration,n?8:4);
    assert.equal(start.config.ratio,'16:9');
    assert.equal(Boolean(start.config.first_frame_path),n===1);
    if(n)assert.deepEqual(readFileSync(start.config.first_frame_path),readFileSync(f.references[0]));
    assert(!poll.config);assert.equal(poll.task_id,videoId);
    assert.equal(result.width,1024);assert.equal(result.height,576);
    assert.deepEqual(readFileSync(result.path),clip);
  }
  const w=fixture(t),path=join(w.workspace,'已选.webp');write(path,pixels('9:16','WEBP'));
  await w.invoke({references:[path]});
  assert.equal(w.images.length,0);
  const {width,height}=await inspectStill(readFileSync(w.videos[0].config.first_frame_path));
  assert.deepEqual([width,height],[144,256]);
});

test('two characters and scene produce one first frame, persist both receipts and replay locally',async t=>{
  const f=fixture(t,'video',3,'9:16',15);
  const result=await f.invoke();
  assert.equal(f.images.length,1);
  const {env}=f.images[0];
  assert.equal(env.arguments.references.length,3);
  assert.match(env.arguments.prompt,/<Picture 3>/);
  assert.equal(f.videos[0].config.first_frame_path,env.arguments.outputPath);
  assert.equal(result.duration,15);
  assert.deepEqual([result.receipt.image.taskId,result.receipt.video.taskId],[imageId,videoId]);
  assert.equal(f.receipts[0].phase,'first_frame');
  assert(!f.receipts[0].image.taskId);
  assert(!f.receipts.find(x=>x.phase==='video').video.taskId);
  assert(!JSON.stringify(f.receipts).includes(f.home));
  assert(!JSON.stringify(f.receipts).includes(f.options.prompt));
  assert.equal((await f.resume()).path,result.path);
  assert.equal(f.images.length,1);assert.equal(f.videos.length,2);
  await assert.rejects(f.invoke(),{code:'short_video_media_changed'});
  await assert.rejects(f.resume({prompt:'换一个镜头'}),{code:'short_video_media_changed'});
  writeFileSync(f.output,'do not overwrite');
  await assert.rejects(f.resume(),{code:'short_video_media_changed'});
  assert.equal(readFileSync(f.output,'utf8'),'do not overwrite');
});

test('interrupted frame resumes by operation ID, even if the source changed; only dispatch the missing video',async t=>{
  const f=fixture(t,'video',2);
  let attempts=0;
  const runImage=(env,opt)=>{
    attempts++;
    if(!opt.recoverOnly)throw Error('image_executor_timeout');
    return doneImage(env);
  };
  await assert.rejects(f.invoke({runImage}),{code:'short_video_media_unconfirmed'});
  assert(!f.receipts.at(-1).image.taskId);
  writeFileSync(f.references[0],'different');
  const controller=new AbortController();
  await assert.rejects(f.resume({runImage,signal:controller.signal,onReceipt:record=>{
    f.receipts.push(record);
    if(record.phase==='frame_ready')controller.abort();
  }}),{name:'AbortError'});
  assert.equal(f.videos.length,0);
  await f.resume({runImage});
  assert.equal(attempts,2);assert.equal(f.videos.filter(v=>v.config).length,1);
});

test('image follow-up is read only, unrelated task IDs cannot replace the first receipt',async t=>{
  const f=fixture(t,'image',1),calls=[];
  const runImage=({tool,context:{binding,operationId}},opt)=>{
    calls.push(opt.recoverOnly);
    return {tool,binding,operationId,status:'pending',generation:{provider:'spark',model:'minimax-h3-image',
      taskId:opt.recoverOnly?'h3-image-'+'f'.repeat(32):imageId}};
  };
  await assert.rejects(f.invoke({runImage}),{code:'short_video_media_changed'});
  assert.deepEqual(calls,[false,true]);
  assert.equal(f.receipts.at(-1).image.taskId,imageId);
});

test('a lost video ACK uses the CLI journal; missing ID can never authorize resubmission',async t=>{
  for(const journal of [false,true]){
    const f=fixture(t,'video',1),calls=[];
    const runVideo=({args})=>{
      calls.push(args);
      if(!args.config)return doneVideo(args);
      if(journal)write(join(args.output_dir,'task.json'),JSON.stringify({provider,id:videoId}));
      throw Error('network error containing secrets');
    };
    await assert.rejects(f.invoke({runVideo}),{code:journal?'short_video_media_pending':'short_video_media_unconfirmed'});
    if(journal){
      assert.equal(f.receipts.at(-1).video.taskId,videoId);
      await f.resume({runVideo});
      assert.equal(calls.at(-1).task_id,videoId);
    }else await assert.rejects(f.resume({runVideo}),{code:'short_video_media_unconfirmed'});
    assert.equal(calls.filter(x=>x.config).length,1);
    assert(!JSON.stringify(f.receipts).includes('secrets'));
  }
});

test('only an interrupted pre-dispatch upload can resume by pinned task, config and frame hashes',async t=>{
  for(const error_code of ['spark_upload_interrupted','spark_submit_unconfirmed']){
    const f=fixture(t,'video',1);
    const records=[];
    const runVideo=({args,uploadResume})=>{
      records.push({args,uploadResume});
      if(args.task_id)return doneVideo(args);
      write(join(args.output_dir,'task.json'),JSON.stringify({provider,id:videoId,
        status:'submission_not_confirmed',not_accepted:false,error_code}));
      write(join(args.output_dir,'config.json'),JSON.stringify(args.config));
      return {task_id:videoId,status:'running',error_code};
    };
    const upload=error_code==='spark_upload_interrupted';
    await assert.rejects(f.invoke({runVideo}),{
      code:upload?'short_video_media_pending':'short_video_media_unconfirmed',reason:error_code});
    await f.resume({runVideo});
    const [start,resume]=records;
    assert.equal(resume.args.config,undefined);
    assert.equal(resume.args.task_id,videoId);
    assert.deepEqual(resume.uploadResume,upload?{taskId:videoId,
      frameSha256:digest(readFileSync(f.references[0])),configSha256:digest(JSON.stringify(start.args.config))}:undefined);
    assert.equal(records.length,2);
  }
});

test('duplicate callers, stale pre-video receipts, and lost receipts cannot trigger a second submission',async t=>{
  const f=fixture(t,'video',2);
  const runVideo=async({args})=>{
    f.videos.push(args);
    await assert.rejects(f.invoke(),{code:'short_video_media_pending'});
    return {task_id:videoId,status:'running'};
  };
  await assert.rejects(f.invoke({runVideo,timeoutMs:0}),{code:'short_video_media_pending'});
  await assert.rejects(f.invoke(),{code:'short_video_media_unconfirmed'});
  const old=f.receipts.find(r=>r.phase==='frame_ready');
  await assert.rejects(f.resume({receipt:old}),{code:'short_video_media_unconfirmed'});
  await f.resume();
  assert.equal(f.images.length,1);
  assert.equal(f.videos.filter(v=>v.config).length,1);
  assert.equal(f.videos.at(-1).task_id,videoId);
});

test('a confirmed failure allows an explicit generation at a new destination only',async t=>{
  const f=fixture(t);
  await assert.rejects(f.invoke({runVideo:()=>({task_id:videoId,status:'failed',error_code:'spark_veda_oom'})}),
    {code:'short_video_media_failed',reason:'spark_veda_oom'});
  await assert.rejects(f.invoke(),{code:'short_video_media_unconfirmed'});
  const output=join(f.workspace,'新镜头.mp4');
  assert.equal((await f.invoke({output})).path,output);
  assert.notEqual(f.receipts[0].id,f.receipts.at(-1).id);
});

test('invalid paths, symlinks and existing files are rejected before contacting Spark',async t=>{
  const f=fixture(t),outside=join(f.home,'outside.png'),link=join(f.workspace,'link.png');
  write(outside,'private');
  symlinkSync(outside,link);
  for(const fields of [{references:[link]},{references:[outside]},{ratio:'1:1'},{seconds:15.1},
    {seconds:0},{prompt:''},{output:join(f.home,'outside.mp4')},{output:join(f.workspace,'a.png')}]){
    await assert.rejects(f.invoke(fields),{code:'short_video_media_invalid'});
  }
  write(f.output,'user file');
  await assert.rejects(f.invoke(),{code:'short_video_media_changed'});
  assert.equal(readFileSync(f.output,'utf8'),'user file');
  assert.equal(f.videos.length+f.images.length+f.receipts.length,0);
});

test('interrupted publication is local only, rejects incorrect aspect ratio, digest or task',async t=>{
  const f=fixture(t);
  const controller=new AbortController();
  await assert.rejects(f.invoke({signal:controller.signal,onReceipt:r=>{
    f.receipts.push(r);
    if(r.phase==='publishing')controller.abort();
  }}),{name:'AbortError'});
  assert.equal(f.receipts.at(-1).phase,'publishing');
  assert.equal((await f.resume()).path,f.output);
  assert.equal(f.videos.length,2);
  for(const change of [{sha256:digest('corrupt')},{metadata:{width:1024,height:576,duration:4,fps:24}}]){
    const g=fixture(t);
    await assert.rejects(g.invoke({runVideo:({args})=>({...doneVideo(args),...change})}),
      {code:'short_video_media_changed'});
    assert.throws(()=>readFileSync(g.output),{code:'ENOENT'});
  }
  const h=fixture(t);
  await assert.rejects(h.invoke({runVideo:({args})=>({task_id:args.config?videoId:'veda_'+'b'.repeat(32),status:'running'})}),
    {code:'short_video_media_unconfirmed'});
  assert.equal(h.receipts.at(-1).video.taskId,videoId);
});


test('upload recovery rejects altered frozen files and journal settings before contacting Spark',async t=>{
  for(const change of ['frame','config']){
    const f=fixture(t,'video',1);
    let dir,config;
    const runVideo=({args})=>{
      dir=args.output_dir;
      config=args.config;
      write(join(dir,'task.json'),JSON.stringify({provider,id:videoId,status:'submission_not_confirmed',
        not_accepted:false,error_code:'spark_upload_interrupted'}));
      write(join(dir,'config.json'),JSON.stringify(config));
      return {task_id:videoId,status:'running',error:'spark_upload_interrupted'};
    };
    await assert.rejects(f.invoke({runVideo}),{code:'short_video_media_pending'});
    if(change==='frame')writeFileSync(config.first_frame_path,'changed');
    else writeFileSync(join(dir,'config.json'),JSON.stringify({...config,prompt:'unrequested change'}));
    await assert.rejects(f.resume(),{code:'short_video_media_changed'});
    assert.equal(f.videos.length,0);
  }
});

test('a durable intent is required before any submission; errors do not echo arbitrary diagnostics',async t=>{
  for(const kind of ['video','image']){
    const f=fixture(t,kind);
    await assert.rejects(f.invoke({onReceipt(){throw Error('spark_not_a_real_code');}}),e=>{
      assert.equal(e.reason,undefined);
      return e.code==='short_video_media_unconfirmed';
    });
    assert.equal(f.images.length+f.videos.length,0);
  }
  const f=fixture(t,'video',2);
  await assert.rejects(f.invoke({runImage:env=>{
    const r=doneImage(env);
    r.generation.frameIntegrity='empty';
    return r;
  }}),{code:'short_video_media_failed',reason:'spark_image_output_empty'});
  assert.equal(f.videos.length,0);
});


const cloudJob='hw-task_7956';
const cloudKey='dummy-offline-key';
const cloud={method:'happywan',bailianCredential:()=>cloudKey};
const taskFile=(args,patch={})=>writeFileSync(join(args.output_dir,'task.json'),JSON.stringify({
  id:cloudJob,model:'happywan',provider:'bailian',workspace_id:'llm-workspace1',...patch}));
function cloudDone(args,ratio='9:16',quality=720,duration=3){
  const result=doneVideo(args);
  const long=quality*16/9;
  const [width,height]=ratio==='9:16'?[quality,long]:[long,quality];
  return {...result,task_id:cloudJob,metadata:{width,height,duration,fps:25}};
}

test('HappyWan uses the requested cloud resolution and framing, with native text, first-frame or reference modes',async t=>{
  for(const [count,ratio,quality,seconds] of [[0,'16:9',720,1],[1,'9:16',720,3.25],[3,'16:9',1080,15],[2,'9:16',1080,6]]){
    const f=fixture(t,'video',count,ratio,seconds);
    const duration=Math.max(2,Math.ceil(seconds));
    const runVideo=({args,provider,spark,credential})=>{
      f.videos.push({args,provider,spark,credential});
      if(args.config){
        taskFile(args);
        return {task_id:cloudJob,status:'queued'};
      }
      return cloudDone(args,ratio,quality,duration);
    };
    const result=await f.invoke({...cloud,quality,runVideo});
    assert.equal(f.images.length,0);
    assert.equal(f.videos.length,2);
    assert(f.videos.every(v=>v.provider==='bailian'&&!v.spark&&v.credential===cloudKey));
    const [start,poll]=f.videos;
    const cfg=start.args.config;
    assert.equal(cfg.model,'happywan');assert.equal(cfg.ratio,ratio);
    assert.equal(cfg.duration,duration);assert.equal(cfg.resolution,quality+'p');
    assert.equal(cfg.generate_audio,true);assert.equal(cfg.watermark,false);
    assert.equal(cfg.seed,undefined);
    assert.equal(Boolean(cfg.first_frame_path),count===1);
    assert.equal(cfg.reference_task_type,count>1?'reference':undefined);
    assert.equal(cfg.reference_images?.length,count>1?count:undefined);
    const sources=cfg.reference_images??(count?[cfg.first_frame_path]:[]);
    for(const [i,path] of sources.entries()){
      assert.notEqual(path,f.references[i]);
      assert.deepEqual(readFileSync(path),readFileSync(f.references[i]));
    }
    assert.equal(poll.args.config,undefined);assert.equal(poll.args.task_id,cloudJob);
    assert.equal(result.receipt.method,'happywan');
    assert.equal(result.receipt.video.taskId,cloudJob);
    assert.equal(result.receipt.image,undefined);
    assert.equal(result.duration,duration);
    assert.equal(Math.min(result.width,result.height),quality);
    assert(!JSON.stringify(f.receipts).includes(cloudKey));
    assert(!JSON.stringify(f.receipts).includes('llm-workspace1'));
    assert.equal((await f.resume({method:'happywan',quality})).path,result.path);
    assert.equal(f.videos.length,2);
  }
});

test('HappyWan recovers a lost acknowledgement by the original journal only, even after key rotation',async t=>{
  for(const accepted of [false,true]){
    const f=fixture(t,'video',2);
    const runVideo=({args,credential})=>{
      f.videos.push({args,credential});
      if(args.config){
        taskFile(args,accepted?{}:{id:undefined,status:'submission_not_confirmed'});
        throw Error('private endpoint and key');
      }
      return cloudDone(args);
    };
    await assert.rejects(f.invoke({...cloud,runVideo}),{code:accepted?'short_video_media_pending':'short_video_media_unconfirmed'});
    const old=f.receipts[0];
    assert.equal(old.video.taskId,undefined);
    if(accepted){
      assert.equal(f.receipts.at(-1).video.taskId,cloudJob);
      await assert.rejects(f.resume({method:'happywan',runVideo}),{code:'short_video_media_pending',reason:'bailian_credentials_unavailable'});
      await assert.rejects(f.resume({method:'h3',runVideo}),{code:'short_video_media_changed'});
      await assert.rejects(f.resume({...cloud,quality:1080,runVideo}),{code:'short_video_media_changed'});
      await f.resume({...cloud,receipt:old,bailianCredential:()=> 'rotated-key',runVideo});
      assert.equal(f.videos[1].credential,'rotated-key');
      assert.equal(f.videos[1].args.task_id,cloudJob);
      assert.equal(f.videos[1].args.config,undefined);
    }else{
      await assert.rejects(f.resume({...cloud,runVideo}),{code:'short_video_media_unconfirmed'});
      await assert.rejects(f.invoke({...cloud,runVideo}),{code:'short_video_media_unconfirmed'});
      assert.equal(f.videos.length,1);
    }
    assert.equal(f.videos.filter(v=>v.args.config).length,1);
  }
});

test('HappyWan refuses altered workspace, model, task and output metadata',async t=>{
  for(const patch of [{provider:'ark'},{model:'happywan-prime'},{workspace_id:'llm-switched'},{id:'other'}]){
    const f=fixture(t);
    const runVideo=({args})=>{
      f.videos.push(args);
      taskFile(args);
      return {status:'running',task_id:cloudJob};
    };
    await assert.rejects(f.invoke({...cloud,runVideo,timeoutMs:0}),{code:'short_video_media_pending'});
    taskFile(f.videos[0],patch);
    await assert.rejects(f.resume({...cloud,runVideo}),{code:'short_video_media_changed'});
    assert.equal(f.videos.length,1);
  }
  for(const mismatch of [{width:1280,height:720},{width:1080,height:1920},{duration:1}]){
    const f=fixture(t);
    await assert.rejects(f.invoke({...cloud,runVideo:({args})=>{
      const r=cloudDone(args);Object.assign(r.metadata,mismatch);return r;
    }}),{code:'short_video_media_changed'});
    assert.throws(()=>readFileSync(f.output),{code:'ENOENT'});
  }
});

test('unconfigured or unsupported cloud requests fail before dispatch and never fall back to Spark',async t=>{
  for(const override of [{quality:480},{method:'unknown'},{prompt:'x'.repeat(25001)}]){
    const f=fixture(t);
    await assert.rejects(f.invoke({...cloud,...override}),{code:'short_video_media_invalid'});
    assert.equal(f.images.length+f.videos.length,0);
  }
  const f=fixture(t,'video',3);
  await assert.rejects(f.invoke({method:'happywan',bailianCredential:()=>undefined}),
    {code:'short_video_media_failed',reason:'bailian_credentials_unavailable'});
  assert.equal(f.images.length+f.videos.length,0);
  const g=fixture(t);
  await assert.rejects(g.invoke({...cloud,runVideo:()=>({status:'expired',task_id:cloudJob})}),
    {code:'short_video_media_unconfirmed'});
  assert.equal(g.receipts.at(-1).video.taskId,cloudJob);
  const h=fixture(t);
  await assert.rejects(h.invoke({...cloud,runVideo:()=>({status:'running',task_id:'sk-secret'})}),
    {code:'short_video_media_unconfirmed'});
  assert(!JSON.stringify(h.receipts).includes('secret'));
});


test('same H3 receipt fetches verified uncut master and inference time without repeat submission',async t=>{
  for(const route of ['api','ssh','broken']){
    const f=fixture(t),raw=Buffer.from('untrimmed'),
      rawOutput=join(f.workspace,'原片.mp4'),calls=[];
    const runVideo=async({name,args})=>{
      calls.push(name);
      if(name==='video_generate'){
        write(join(args.output_dir,'task.json'),JSON.stringify({provider,id:videoId,sha256:digest(raw),
          ...(route==='api'?{bytes:raw.length}:{}),inference_time_s:157.6}));
        return doneVideo(args);
      }
      assert.equal(name,'video_download');assert.equal(args.task_id,videoId);assert.ok(!args.config);
      const path=join(args.output_dir,args.filename);
      write(path,route==='broken'?clip:raw);
      return {task_id:videoId,path,status:'succeeded'};
    };
    const result=await f.invoke({rawOutput,runVideo});
    assert.equal(result.receipt.video.inference,157.6);
    if(route==='broken'){
      assert.equal(result.rawPath,undefined);assert.equal(result.receipt.noMaster,true);
      assert.deepEqual(readFileSync(f.output),clip);
    }else{
      assert.equal(result.rawPath,rawOutput);assert.deepEqual(readFileSync(rawOutput),raw);
      await f.resume({rawOutput,runVideo});
    }
    assert.deepEqual(calls,['video_generate','video_download']);
  }
});

test('H3 strips authored overlay cues before both implicit image and video dispatch, leaving speech for video',async t=>{
  const f=fixture(t,'video',2);
  const prompt='碗中加入嫩豆腐，调料瓶上原有文字“豆瓣酱”。\n画面上加教学字幕“少量补入第三份”。\n对白原文：小蓝说这次不辣！\n旁白原文：先倒入清水。';
  const frames=[];
  await f.invoke({prompt,checkFrame:async path=>frames.push(path)});
  assert.deepEqual(frames,[f.videos[0].config.first_frame_path]);
  const image=f.images[0].env.arguments.prompt,video=f.videos[0].config.prompt;
  for(const output of [image,video]){
    assert.match(output,/嫩豆腐/);
    assert.match(output,/豆瓣酱/);
    assert.doesNotMatch(output,/加教学字幕|少量补入第三份/);
    assert.match(output,/不叠加字幕/);
  }
  assert.doesNotMatch(image,/小蓝说这次不辣|先倒入清水/);
  assert.match(video,/小蓝说这次不辣/);
  assert.match(video,/先倒入清水/);
});

test('blocked implicit H3 image keeps the sole receipt, never dispatches video on an unsafe frame or a resumed check',async t=>{
  const f=fixture(t,'video',2);
  const reject=async()=>{throw Error('short_video_frame_text');};
  await assert.rejects(f.invoke({checkFrame:reject}),/short_video_frame_text/);
  assert.equal(f.images.length,1);
  assert.equal(f.videos.length,0);
  assert.equal(f.receipts.at(-1).phase,'frame_ready');
  assert.equal(f.receipts.at(-1).image.taskId,imageId);
  assert.equal(f.receipts.at(-1).video,undefined);
  await assert.rejects(f.resume({checkFrame:reject}),/short_video_frame_text/);
  assert.equal(f.images.length,1);
  assert.equal(f.videos.length,0);
});

test('H3 and HappyWan first-frame uncertainty and substitution block video before a reservation',async t=>{
  for(const route of [{},cloud]){
    const f=fixture(t,'video',1);
    await assert.rejects(f.invoke({...route,checkFrame:path=>{
      assert.notEqual(path,f.references[0]);
      throw Error('short_video_frame_unknown');
    }}),/short_video_frame_unknown/);
    assert.equal(f.receipts.length+f.videos.length,0);
    const g=fixture(t,'video',1);
    await assert.rejects(g.invoke({...route,checkFrame:path=>writeFileSync(path,'changed after inspection')}),
      {code:'short_video_media_changed'});
    assert.equal(g.receipts.length+g.videos.length,0);
  }
});

test('HappyWan removes burning instructions while preserving the quoted source props',async t=>{
  const f=fixture(t,'video',1);
  let inspected;
  const prompt='保留招牌上的“陈麻婆”文字；在右上角添加步骤标注“第三次勾芡”';
  await f.invoke({...cloud,prompt,checkFrame:path=>{inspected=path;},runVideo:({args})=>{
    assert.equal(args.config.first_frame_path,inspected);
    assert.match(args.config.prompt,/陈麻婆/);
    assert.doesNotMatch(args.config.prompt,/添加步骤|第三次勾芡/);
    return cloudDone(args);
  }});
  const replay=await f.resume({...cloud,prompt,checkFrame:()=>assert.fail('published tasks do not inspect or submit again')});
  assert.equal(replay.receipt.video.taskId,cloudJob);
});

test('legacy H3 image-only receipts reuse the frame but inspect it and clean a new video submission',async t=>{
  const f=fixture(t,'video',2);
  const prompt='小蓝勾芡，教学字幕“分三次”';
  await assert.rejects(f.invoke({prompt,checkFrame:()=>{throw Error('short_video_frame_unknown');}}),
    /short_video_frame_unknown/);
  const receipt=structuredClone(f.receipts.at(-1));
  delete receipt.cleanPrompts;
  const frames=[];
  await f.resume({prompt,receipt,checkFrame:path=>frames.push(path)});
  assert.deepEqual(frames,[f.videos[0].config.first_frame_path]);
  assert.equal(f.images.length,1);
  assert.equal(f.videos.filter(v=>v.config).length,1);
  assert.equal(f.videos[1].task_id,videoId);
  assert.match(f.videos[0].config.prompt,/小蓝勾芡/);
  assert.doesNotMatch(f.videos[0].config.prompt,/分三次/);
});

test('a legacy interrupted H3 transfer may poll the pinned task, never resume uploading an uninspected frame',async t=>{
  const f=fixture(t,'video',1);
  const prompt='豆腐出锅，字幕“装盘”';
  const error_code='spark_upload_interrupted';
  await assert.rejects(f.invoke({prompt,runVideo:({args})=>{
    write(join(args.output_dir,'task.json'),JSON.stringify({provider,id:videoId,
      status:'submission_not_confirmed',not_accepted:false,error_code}));
    write(join(args.output_dir,'config.json'),JSON.stringify({...args.config,prompt}));
    return {task_id:videoId,status:'running',error_code};
  }}),{code:'short_video_media_pending',reason:error_code});
  const receipt=structuredClone(f.receipts.at(-1));
  delete receipt.cleanPrompts;
  delete receipt.video.cleanPrompts;
  const calls=[];
  await f.resume({prompt,receipt,runVideo:({args,uploadResume})=>{
    calls.push([args.task_id,args.config,uploadResume]);
    return doneVideo(args);
  }});
  assert.deepEqual(calls,[[videoId,undefined,undefined]]);
});

test('H3 implicit first frame, H3 video and HappyWan dispatch the visible action and prop, never the bare captions',async t=>{
  for(const phrase of ['下方加一行字：','底部叠加提示：','下方显示：']){
    const prompt='保留瓶身上的‘豆豉’并叠加字幕‘步骤一’。芡汁入锅，'+phrase+'少量补入第三份';
    const h3=fixture(t,'video',2),happy=fixture(t,'video',1);
    await h3.invoke({prompt});
    const outputs=[h3.images[0].env.arguments.prompt,h3.videos[0].config.prompt];
    await happy.invoke({...cloud,prompt,runVideo:({args})=>{
      outputs.push(args.config.prompt);
      return cloudDone(args);
    }});
    assert.equal(outputs.length,3);
    for(const output of outputs){
      assert.match(output,/保留瓶身上的‘豆豉’/);
      assert.match(output,/芡汁入锅/);
      assert.doesNotMatch(output,/步骤一|下方加一行字|底部叠加提示|下方显示|少量补入第三份/);
    }
  }
});

test('Spark frame generation checks mode, exact ratio and auxiliary grid before any submission',async t=>{
  for(const [mode,n,change,resolution] of [
    ['create',0],['edit',1],['multi',2],['multi',2,'secondCheck'],
    ['edit',1,'base','16:9'],['multi',2,'aux','25:26'],['multi',2,'auxLegacy','19:20'],
  ]){
    const f=fixture(t,'image',n);
    let checks=0;
    const readH3Image=async()=>{
      checks++;
      if(!change||change==='secondCheck'&&checks===2)return {...h3Image,[mode]:[]};
      return change==='auxLegacy'?{...h3Image,multi:['864x1536']}:h3Image;
    };
    if(resolution)writeFileSync(f.references[n-1],pixels(resolution));
    await assert.rejects(f.invoke({readH3Image}),{code:'short_video_media_invalid',reason:'spark_frame_size'});
    assert.deepEqual([f.images.length,f.videos.length,f.receipts.length],[0,0,0]);
    if(change==='secondCheck')assert.equal(checks,2);
  }
  const f=fixture(t,'video',1);
  writeFileSync(f.references[0],pixels('50:89'));
  await assert.rejects(f.invoke(),{code:'short_video_media_invalid',reason:'spark_frame_size'});
  assert.equal(f.videos.length,0);
  const g=fixture(t,'image',2);
  writeFileSync(g.references[1],pixels('19:20'));
  await g.invoke();
  assert.equal(g.images[0].env.arguments.size,'1152x2048');
});
test('short-video frames keep their native 2K default and can use exact 1K only grants by mode',async t=>{
  const sizes=['1536x864','864x1536','960x1280','1280x960','1024x1024',...nativeSizes.slice(0,5)];
  const all={version:1,create:sizes,edit:sizes,multi:sizes};
  for(const [mode,count,ratio,small,large] of [
    ['create',0,'9:16','864x1536','1152x2048'],
    ['edit',1,'16:9','1536x864','2048x1152'],
    ['multi',2,'16:9','1536x864','2048x1152'],
  ]){
    for(const [capabilities,size] of [[all,large],[{...all,[mode]:[small]},small]]){
      const f=fixture(t,'image',count,ratio);
      const result=await f.invoke({readH3Image:async()=>capabilities});
      assert.equal(f.images.length,1);
      assert.equal(f.images[0].env.arguments.size,size);
      assert.equal(result.receipt.image.size,size);
      assert.equal(result.width+'x'+result.height,size);
    }
  }
});
test('a wrong sampling canvas never starts video or authorizes a second submission',async t=>{
  const f=fixture(t,'video',2),calls=[];
  let result;
  const runImage=(env,opt)=>{
    calls.push(opt.recoverOnly);
    result??=doneImage(env);
    result.generation.samplingSize='2048x2048';
    return result;
  };
  const rejection={code:'short_video_media_changed',reason:'spark_frame_result'};
  await assert.rejects(f.invoke({runImage}),rejection);
  assert.equal(f.receipts.at(-1).image.taskId,imageId);
  await assert.rejects(f.resume({runImage,readH3Image:()=>assert.fail('lookup only')}),rejection);
  assert.deepEqual(calls,[false,true]);
  assert.equal(f.videos.length,0);
});
test('legacy portrait edit lookup preserves the original operation and does not probe current capabilities',async t=>{
  const f=fixture(t,'image',1);
  await assert.rejects(f.invoke({runImage:()=>{throw Error('image_executor_timeout');}}),{code:'short_video_media_unconfirmed'});
  const receipt=f.receipts.at(-1);
  delete receipt.image.size;
  const calls=[];
  const result=await f.resume({readH3Image:()=>assert.fail('legacy lookup must not call capabilities'),runImage:(env,opt)=>{
    calls.push([env.context.operationId,env.arguments.size,opt.recoverOnly]);
    const response=doneImage(env);
    delete response.generation.samplingSize;
    return response;
  }});
  assert.deepEqual(calls,[[receipt.image.operationId,'864x1536',true]]);
  assert.deepEqual([result.width,result.height],[864,1536]);
});

test('legacy square retrieval keeps the remote image and receipt; already published files reopen as-is',async t=>{
  const f=fixture(t,'image',0);
  await assert.rejects(f.invoke({runImage:()=>{throw Error('image_executor_timeout');}}),{code:'short_video_media_unconfirmed'});
  const receipt=f.receipts.at(-1);
  delete receipt.image.size;
  let path;
  await assert.rejects(f.resume({runImage:(env,opt)=>{
    assert.equal(opt.recoverOnly,true);
    path=env.arguments.outputPath;
    assert.equal(env.arguments.size,'2048x2048');
    return doneImage(env);
  }}),{code:'short_video_media_changed',reason:'spark_frame_result'});
  assert.deepEqual(readFileSync(path),image);
  assert.equal(f.receipts.at(-1).image.taskId,imageId);
  const g=fixture(t,'image',1);
  const result=await g.invoke({readH3Image:async()=>({...h3Image,edit:['864x1536']})});
  const saved=structuredClone(result.receipt);
  delete saved.image.size;
  const reopened=await g.resume({receipt:saved,readH3Image:()=>assert.fail('read only'),runImage:()=>assert.fail('read only')});
  assert.deepEqual([reopened.width,reopened.height],[864,1536]);
  assert.deepEqual(readFileSync(reopened.path),image);
});

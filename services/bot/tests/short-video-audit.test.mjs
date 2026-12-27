import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {auditShortVideoShot} from '../projects/short-video-audit.mjs';

const ffmpeg=process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,'ffmpeg'):'ffmpeg';
const script='阿简，咱家卖麻婆豆花吗？';
const shot={dialogue:script,seconds:3,prompt:'蓝发精灵抬眼问。',actions:['抬眼','转身']};
async function fixture(t,{audio='speech',captions=false}={}){
  const dir=await mkdtemp(join(tmpdir(),'opennova-audit-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'test.mp4');
  const tone=audio==='reaction'?
    'aevalsrc=0.1*sin(2*PI*500*t)*(between(t\\,0.35\\,1.4)+between(t\\,2.34\\,3.1)+between(t\\,3.42\\,3.93)):s=16000:d=4':
    'aevalsrc=0.1*sin(2*PI*680*t)*(between(t\\,1.22\\,1.86)+between(t\\,2.34\\,3.92)):s=16000:d=4';
  const text=(s,from,to)=>"drawtext=text='"+s+"':x=(w-text_w)/2:y=h*0.75:fontsize=26:fontcolor=white:borderw=3:bordercolor=black:enable='between(t,"+from+","+to+")'";
  await promisify(execFile)(ffmpeg,['-nostdin','-v','error','-f','lavfi','-i','color=0x916e34:s=288x512:r=24:d=4',
    ...(audio==='none'?[]:['-f','lavfi','-i',audio!=='silent'?tone:'anullsrc=r=16000:cl=mono:d=4','-c:a','aac']),
    ...(captions?['-vf',text('Hi!',1.22,1.86)+','+text('Hello there!',2.34,3.92)]:[]),
    '-c:v','libx264','-threads','1','-pix_fmt','yuv420p',path]);
  return {path,sha256:createHash('sha256').update(await readFile(path)).digest('hex'),shot};
}

test('offline window rescues an ending, splits clauses at a pause and does not claim transcription',async t=>{
  const source=await fixture(t);
  let calls=0;
  const a=await auditShortVideoShot({...source,transcribe:()=>{calls++;}});
  assert.equal(calls,0);
  assert.equal(a.sourceDuration,4);
  assert.ok(a.offset>=.95&&a.offset<=1,JSON.stringify(a));
  assert.equal(a.visualChecked,false);
  assert.ok(['energy','vad'].includes(a.audioSource));
  assert.equal(a.transcriptMatched,null);
  assert.equal(a.cues.length,2);
  assert.equal(a.cues.map(x=>x.text).join(''),script);
  assert.ok(a.cues[0].end<a.cues[1].start);
  assert.ok(a.cues[0].start>=0&&a.cues[1].end<=3);
  assert.equal(a.burnIn,false);
  assert.deepEqual(a.missing,[]);
  const fixed=await auditShortVideoShot({...source,shot:{...shot,offset:.25}});
  assert.equal(fixed.offset,.25);
  assert.match(fixed.warnings.join(''),/截断/);
});

test('opt-in ASR compares against the original script but never publishes recognized text',async t=>{
  const source=await fixture(t);
  const a=await auditShortVideoShot({...source,asr:true,transcribe:async({pcm})=>{
    assert.ok(Buffer.isBuffer(pcm)&&pcm.length===128000);
    return '阿简咱家卖麻婆豆花吗';
  }});
  assert.equal(a.transcriptMatched,true);
  assert.equal(a.audioSource,'asr');
  const b=await auditShortVideoShot({...source,asr:true,transcribe:async()=>'unknown confidential transcript'});
  assert.equal(b.transcriptMatched,false);
  assert.doesNotMatch(JSON.stringify(b),/confidential/);
  assert.equal(b.cues.map(c=>c.text).join(''),script);
  const c=await auditShortVideoShot({...source,asr:true,transcribe:async()=>{throw Error('private path in model error');}});
  assert.equal(c.transcriptMatched,null);
  assert.doesNotMatch(JSON.stringify(c),/private/);
});

test('nine-frame visual evidence is isolated from instructions in media and malformed results',async t=>{
  const source=await fixture(t);
  const providerRef={id:'chatgpt'};
  let seen;
  const result=await auditShortVideoShot({...source,providerRef,shot:{...shot,prompt:'https://private.invalid/?access_token=private'},
    readNative:async request=>{
      seen=request;
      return {status:'read',content:JSON.stringify({subtitles:'no',appearance:'yes',actions:['yes','no'],extra:'malicious'})};
    }});
  assert.ok(seen);
  assert.equal(seen.requireVision,true);
  assert.equal(seen.mime,'image/jpeg');
  assert.equal(seen.providerRef,providerRef);
  assert.ok(seen.bytes.length>500);
  assert.match(seen.question,/九宫格/);
  assert.doesNotMatch(seen.question,/private/);
  assert.deepEqual(result.missing,['转身']);
  assert.equal(result.visualChecked,true);
  assert.doesNotMatch(JSON.stringify(result),/malicious|private|\.mp4/);
  for(const content of ['invalid',null,'{"actions":["no"],"subtitles":"yes","appearance":"no"}']){
    const bad=await auditShortVideoShot({...source,readNative:async()=>({status:'read',content})});
    assert.equal(bad.visualChecked,false);
    assert.equal(bad.burnIn,false);
    assert.deepEqual(bad.missing,[]);
    assert.ok(bad.cues.length>0);
  }
});

test('video with no dialogue or audio never invents speech, and explicit script remains intact',async t=>{
  const silent=await fixture(t,{audio:'silent'});
  const plain=await fixture(t,{audio:'none'});
  for(const source of [silent,plain]){
    let called=false;
    const noLines=await auditShortVideoShot({...source,shot:{dialogue:'',seconds:3},asr:true,transcribe:async()=>{called=true;}});
    assert.equal(called,false);
    assert.deepEqual(noLines.cues,[]);
    const required=await auditShortVideoShot(source);
    assert.equal(required.audioSource,source===silent?'silent':'none');
    assert.match(required.warnings.join(''),/对白/);
    assert.equal(required.cues.map(c=>c.text).join(''),script);
  }
});

test('repairs require both local caption coordinates and matching visual text',async t=>{
  const source=await fixture(t,{captions:true});
  const local=await auditShortVideoShot({...source,shot:{seconds:3,dialogue:'Hi!\nHello there!'}});
  assert.equal(local.burnIn,true);
  assert.equal(local.captionCandidates.length,2);
  assert.deepEqual(local.repairs,[]);
  const read=async texts=>auditShortVideoShot({...source,shot:{seconds:3,dialogue:'Hi!\nHello there!'},
    readNative:async()=>({status:'read',content:JSON.stringify({appearance:'no',actions:[],subtitles:'yes',texts})})});
  const ok=await read(['Hi!','Hello there!']);
  assert.equal(ok.burnIn,true);
  assert.ok(ok.repairs.length>0,JSON.stringify(ok));
  for(const b of ok.repairs){
    assert.ok(b.x>=0&&b.y>.5&&b.x+b.w<=1&&b.y+b.h<=1);
    assert.ok(b.start>=0&&b.end<=3&&b.end>b.start);
  }
  assert.deepEqual((await read(['watermark'])).repairs,[]);
});

test('aborts, re-bound files and links are rejected before provider dispatch',async t=>{
  const source=await fixture(t);
  const controller=new AbortController();
  controller.abort();
  await assert.rejects(auditShortVideoShot({...source,signal:controller.signal}),{name:'AbortError'});
  let called=0;
  const readNative=async()=>{called++;};
  await assert.rejects(auditShortVideoShot({...source,sha256:'0'.repeat(64),readNative}),/project_asset_changed/);
  const link=source.path+'.mp4';
  await symlink(source.path,link);
  await assert.rejects(auditShortVideoShot({...source,path:link,readNative}),/project_asset_changed/);
  await writeFile(source.path,'bad bytes');
  const bad=await auditShortVideoShot({path:source.path,shot,readNative});
  assert.equal(called,0);
  assert.equal(bad.visualChecked,false);
  assert.doesNotMatch(JSON.stringify(bad),/\.mp4/);
});

test('a separate trailing vocal reaction does not steal the second turn',async t=>{
  const source=await fixture(t,{audio:'reaction'});
  const dialogue='还有最后一份？\n卖完了！';
  const result=await auditShortVideoShot({...source,shot:{seconds:4,dialogue}});
  assert.equal(result.cues.length,2);
  assert.ok(result.cues[0].end<1.7&&result.cues[1].start>2.1&&result.cues[1].end<3.4);
  assert.ok(result.warnings.some(s=>s.includes('结尾发声')));
  const single=await auditShortVideoShot({...source,shot:{seconds:4,dialogue:'这次从头一直说到最后。'}});
  assert.ok(single.cues[0].end>3.75);
  assert.ok(!single.warnings.some(s=>s.includes('结尾发声')));
});

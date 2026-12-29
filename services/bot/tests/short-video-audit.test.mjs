import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {mergeShotVisual} from '../projects/short-video-audit-vision.mjs';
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

test('the authorized reviewer receives only the checked speech window; bad or missing reviews never clear footage',async t=>{
  const source=await fixture(t);
  let seen;
  const result=await auditShortVideoShot({...source,shot:{...shot,prompt:'https://private.invalid/?access_token=private'},
    reviewVisual:async request=>{
      seen=request;
      return {status:'failed',checked:true,embeddedText:'clear',missing:['转身'],issues:['动作未出现']};
    }});
  assert.deepEqual(seen,{start:result.offset,end:result.audioEnd??result.offset+3});
  assert.deepEqual(result.missing,['转身']);
  assert.equal(result.visualChecked,true);
  assert.equal(result.visualReview.status,'failed');
  assert.doesNotMatch(JSON.stringify(result),/private|\.mp4/);
  for(const reviewVisual of [undefined,async()=>null,async()=>({status:'partial',embeddedText:'clear'}),
    async()=>{throw Error('private path');}]){
    const bad=await auditShortVideoShot({...source,reviewVisual});
    assert.equal(bad.visualChecked,false);
    assert.equal(bad.burnIn,false);
    assert.equal(bad.embeddedText,'unknown');
    assert.deepEqual(bad.missing,[]);
    assert.ok(bad.cues.length>0);
    assert.doesNotMatch(JSON.stringify(bad),/private/);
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

test('model rectangles follow the true source offset but do not create repairs',async t=>{
  const source=await fixture(t,{captions:true});
  const local=await auditShortVideoShot(source);
  assert.equal(local.burnIn,false);
  assert.equal(local.embeddedText,'unknown');
  assert.deepEqual(local.captionCandidates,[]);
  const r={x:.2,y:.75,w:.6,h:.07,start:1.5,end:1.75};
  const reviewVisual=async()=>({status:'failed',checked:true,embeddedText:'present',embeddedKinds:['subtitles'],
    texts:['Hi!'],regions:[r,{...r,x:.99},{...r,start:-.1},{...r,end:8}]});
  const reviewed=await auditShortVideoShot({...source,shot:{seconds:3,offset:1,dialogue:'Hi!'},reviewVisual});
  assert.equal(reviewed.burnIn,true);
  assert.deepEqual(reviewed.captionCandidates,[{...r,start:.5,end:.75}]);
  assert.deepEqual(reviewed.repairs,[]);
});

test('aborts, re-bound files and links are rejected before provider dispatch',async t=>{
  const source=await fixture(t);
  const controller=new AbortController();
  controller.abort();
  await assert.rejects(auditShortVideoShot({...source,signal:controller.signal}),{name:'AbortError'});
  let called=0;
  const reviewVisual=async()=>{called++;};
  await assert.rejects(auditShortVideoShot({...source,sha256:'0'.repeat(64),reviewVisual}),/project_asset_changed/);
  const link=source.path+'.mp4';
  await symlink(source.path,link);
  await assert.rejects(auditShortVideoShot({...source,path:link,reviewVisual}),/project_asset_changed/);
  await writeFile(source.path,'bad bytes');
  const bad=await auditShortVideoShot({path:source.path,shot,reviewVisual});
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

test('silent repeated instructional text is distinct from a printed package and from an uncertain review',async t=>{
  const source=await fixture(t,{captions:true,audio:'none'});
  source.shot={dialogue:'',seconds:4};
  const r={x:.2,y:.66,w:.6,h:.07,start:2,end:2.67};
  const inspect=overrides=>auditShortVideoShot({...source,reviewVisual:async()=>({
    status:'failed',checked:true,embeddedText:'present',duplicates:true,regions:[r,{...r,y:.78}],...overrides})});
  for(const kind of ['teaching','title']){
    const report=await inspect({embeddedKinds:[kind]});
    assert.equal(report.embeddedText,'present');
    assert.equal(report.burnIn,true);
    assert.deepEqual(report.embeddedKinds,[kind]);
    assert.equal(report.captionCandidates.length,2);
    assert.equal(report.duplicates,true);
    assert.match(report.warnings.join(''),/重复叠字/);
    assert.deepEqual(report.repairs,[]);
  }
  const packageOnly=await inspect({status:'passed',embeddedText:'clear',physicalText:true,duplicates:false});
  assert.equal(packageOnly.burnIn,false);
  assert.equal(packageOnly.physicalText,true);
  assert.equal(packageOnly.embeddedText,'clear');
  assert.deepEqual(packageOnly.captionCandidates,[]);
  for(const result of [await inspect({status:'uncertain'}),await inspect({checked:false})]){
    assert.equal(result.embeddedText,'unknown');
    assert.deepEqual(result.captionCandidates,[]);
    assert.deepEqual(result.repairs,[]);
  }
});

test('independent voice-over is timed and checked once with dialogue, even with a display override',async t=>{
  const source=await fixture(t);
  const spoken='开火！',narration='少量补入第三份。';
  const dialogue={seconds:3,dialogue:spoken,lines:[{speaker:'阿简',text:spoken,offscreen:false}],narration};
  const mixed=await auditShortVideoShot({...source,shot:{...dialogue,subtitle:'仅显示部分台词'},asr:true,
    transcribe:async()=>spoken+narration});
  assert.equal(mixed.transcriptMatched,true);
  assert.equal(mixed.cues.length,2);
  assert.equal(mixed.cues[0].speaker,'阿简');
  assert.equal(mixed.cues[1].speaker,'旁白');
  assert.equal(mixed.cues[1].offscreen,true);
  assert.ok(mixed.cues[0].end<=mixed.cues[1].start&&mixed.cues[1].end<=3);
  assert.equal(mixed.cues.map(c=>c.text).join(''),spoken+narration);
  const silent=await fixture(t,{audio:'none'});
  for(const shot of [
    {seconds:3,dialogue:'',narration},{seconds:3,dialogue:narration,narration},
    {seconds:3,dialogue:'少量补入\n第三份。',narration},{seconds:3,lines:[{speaker:'旁白',offscreen:true,text:narration}],narration},
  ]){
    const result=await auditShortVideoShot({...silent,shot});
    assert.equal(result.cues.map(c=>c.text).join(''),narration);
  }
});

test('reinspection replaces stale visual warnings without changing audio timing or the original record',()=>{
  const shot={seconds:3,audit:{warnings:['声音超出剪辑区间，可能截断对白，请试听。','同一时段出现多行疑似文字，请复核是否重复。'],
    offset:1,audioStart:1,audioEnd:5,embeddedText:'suspect',burnIn:true,cues:[{start:0,end:1,text:'台词'}],timingSource:'asr'}};
  const copy=structuredClone(shot);
  const reviewed=mergeShotVisual(shot,{status:'failed',checked:true,embeddedText:'present',duplicates:true,regions:[
    {x:.2,y:.68,w:.55,h:.07,start:3,end:4}],issues:['出现重复字幕']});
  assert.equal(reviewed.captionCandidates[0].start,1.5);
  assert.equal(reviewed.captionCandidates[0].end,2.25);
  assert.equal(reviewed.visualChecked,true);
  assert.deepEqual(shot,copy);
  const clear=mergeShotVisual({...shot,audit:reviewed},{status:'passed',checked:true,embeddedText:'clear'});
  assert.equal(clear.embeddedText,'clear');
  assert.deepEqual(clear.warnings,[copy.audit.warnings[0]]);
  for(const k of ['offset','audioStart','audioEnd','cues','timingSource'])assert.deepEqual(clear[k],shot.audit[k]);
});

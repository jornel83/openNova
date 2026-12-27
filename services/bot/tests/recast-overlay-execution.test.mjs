import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {renderRecastOverlay} from '../tasks/recast-overlay-render.mjs';
import {digest,fixture,response,steadyMotion} from './fixtures/recast-retake.mjs';

const python=process.env.OPENNOVA_PORTRAIT_PYTHON||process.env.OPENNOVA_PYTHON||'python3';
const runtime={skip:spawnSync(python,['-I','-B','-c','import PIL,numpy'],{stdio:'ignore'}).status!==0
  ?'requires the local portrait runtime (Pillow and NumPy)':false};
const arrow={kind:'arrow',points:[[0.1,0.2],[0.7,0.8]],width:0.04,fade:0.05,slide:[-0.05,0]};
const overlay={elements:[arrow]};
const hybrid={route:'hybrid',overlay};
const marked={route:'local',overlay};
const clear={route:'local',overlay:{elements:[]}};
const click=({expectedProject,taskId,manifestSha256},film,text,shot=film.shots[1])=>({
  expectedProject,taskId,manifestSha256,runId:film.runId,filmRevision:film.revision,
  shotId:shot.id,sha256:shot.artifact.sha256,recordId:shot.recordId,text
});
const record=(f,shot)=>f.video.get('remote',shot.recordId);
async function retake(f,film,intent,text,shot){
  f.tasks.recastVision=async()=>response(steadyMotion,[],intent);
  await f.regenerate(click(f,film,text,shot));
  return f.settled();
}

test('a local overlay verifies the source, honours cancellation and refuses occupied or redirected outputs',runtime,async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'nova-overlay-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const workspace=join(dir,'workspace'),outputDir=join(workspace,'take'),path=join(workspace,'input.mp4');
  mkdirSync(workspace);
  execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=red:s=96x64:r=24',
    '-t','0.5','-c:v','libx264','-pix_fmt','yuv420p',path]);
  const base={path,sha256:digest(path)},controller=new AbortController();
  const input={task:{sourceWorkspace:workspace},outputDir,base,overlay:{...overlay,visibleSeconds:0.5},
    signal:controller.signal,guard(){}};
  await assert.rejects(renderRecastOverlay({...input,base:{path,sha256:'0'.repeat(64)}}),/recast_overlay_source_invalid/);
  symlinkSync(dir,outputDir);
  await assert.rejects(renderRecastOverlay(input),/film_path_changed/);
  rmSync(outputDir);
  const abort=new AbortController();
  const cancelled=renderRecastOverlay({...input,signal:abort.signal});
  abort.abort();
  await assert.rejects(cancelled);
  assert.ok(!existsSync(outputDir));
  const {artifact,metadata}=await renderRecastOverlay(input);
  assert.equal(metadata.duration,0.5);
  assert.equal(artifact.sha256,digest(artifact.path));
  assert.notEqual(artifact.sha256,base.sha256);
  await assert.rejects(renderRecastOverlay(input),/recast_overlay_render_failed/);
  assert.equal(digest(path),base.sha256);
  assert.equal(digest(artifact.path),artifact.sha256);
});

test('first render publishes local still and hybrid shots; edits and removal reuse the same clean source',runtime,async t=>{
  const f=await fixture(t,{initialRoutes:{S01:hybrid,S02:{...marked,baseMode:'still'}}});
  const film=await f.settled();
  assert.equal(film.outputStatus,'available',JSON.stringify(film));
  assert.equal(f.submitted.length,1);
  const [one,two]=film.shots,first=record(f,one),second=record(f,two);
  assert.equal(first.route,'hybrid');
  assert.equal(second.route,'local');
  assert.equal(second.overlayBase.still,true);
  assert.equal(second.remoteTaskId,undefined);
  assert.equal(first.overlayBase.sha256,digest(first.overlayBase.path));
  assert.notEqual(first.overlayBase.sha256,one.artifact.sha256);
  // The first clean input is solid red. Bright green pixels in the exported
  // cut prove the white arrow, not the unprocessed Spark MP4, reached edit.
  const pixels=execFileSync('ffmpeg',['-nostdin','-v','error','-ss','0.25','-i',film.output.path,
    '-frames:v','1','-f','rawvideo','-pix_fmt','rgb24','pipe:1']);
  assert.ok(pixels.some((v,i)=>i%3===1&&v>170));
  for(const row of [first,second]){
    const result=f.video.get('action',row.generationActionId).result;
    assert.equal(result.sha256,digest(row.artifact.path));
    assert.deepEqual((await f.video.preview(f.taskId,row.id,result.sha256)).bytes,readFileSync(row.artifact.path));
    assert.ok(!f.video.artifacts(f.taskId).some(item=>item.path===row.overlayBase.path));
  }
  const modified=await retake(f,film,{route:'local',overlay:{elements:[{...arrow,color:'#0044ff'}]}},'将箭头变为蓝色',one);
  assert.equal(modified.taskStatus,'completed');
  assert.notEqual(modified.shots[0].artifact.sha256,one.artifact.sha256);
  assert.deepEqual(record(f,modified.shots[0]).overlayBase,first.overlayBase);
  const restored=await retake(f,modified,clear,'去掉全部标记',modified.shots[0]);
  assert.equal(restored.shots[0].artifact.sha256,first.overlayBase.sha256);
  assert.notEqual(restored.shots[0].artifact.path,first.overlayBase.path);
  assert.equal(restored.shots[1].recordId,two.recordId);
  assert.equal(digest(first.artifact.path),one.artifact.sha256);
  assert.equal(f.submitted.length,1);
  assert.equal(f.exports.length,1);
});

for(const videoModel of ['minimax-h3-veda','happywan'])test('a failed hybrid pass keeps its clean receipt and retries offline for '+videoModel,runtime,async t=>{
  const f=await fixture(t,{videoModel});
  const film=await f.settled();
  const original=f.video.transport;
  let calls=0,conflict;
  f.video.transport=async request=>{
    calls++;
    const result=await original(request);
    if(request.args.task_id){
      conflict=join(request.args.output_dir,'video.mp4');
      writeFileSync(conflict,'occupied',{flag:'wx'});
    }
    return result;
  };
  const failed=await retake(f,film,hybrid,'改变表情并增加白色箭头');
  const shot=failed.shots[1],source=record(f,shot);
  assert.equal(failed.taskStatus,'failed');
  assert.equal(shot.recoveryCode,'recast_overlay_render_failed');
  assert.ok(!shot.artifact);
  assert.equal(readFileSync(conflict,'utf8'),'occupied');
  assert.equal(digest(source.overlayBase.path),source.overlayBase.sha256);
  assert.equal(calls,2);
  rmSync(conflict);
  f.video.bailianCredential=()=>assert.fail('local overlay recovery must not require a cloud credential');
  const {retry}=await f.read();
  assert.equal(retry.mode,'resume');
  const {runId,filmRevision,shotId}=retry;
  await f.control('/recast-storyboard-retry',{taskId:f.taskId,expectedProject:f.expectedProject,
    manifestSha256:f.manifestSha256,runId,filmRevision,shotId});
  const recovered=await f.settled(),final=record(f,recovered.shots[1]);
  assert.equal(recovered.taskStatus,'completed');
  assert.equal(final.id,source.id);
  assert.deepEqual(final.overlayBase,source.overlayBase);
  assert.notEqual(final.artifact.sha256,source.overlayBase.sha256);
  assert.equal(final.model,videoModel);
  const cleaned=await retake(f,recovered,clear,'去掉全部标记');
  assert.equal(cleaned.shots[1].artifact.sha256,source.overlayBase.sha256);
  assert.equal(calls,2);
  assert.equal(f.exports.length,1);
});

test('an immediate Veda download is overlaid before review, and a damaged clean source cannot trigger a new submission',runtime,async t=>{
  const f=await fixture(t);
  const film=await f.settled();
  const original=f.video.transport;
  let calls=0;
  f.video.transport=async request=>{
    calls++;
    const {output_dir,filename}=request.args;
    const {task_id}=await original(request);
    return original({...request,args:{output_dir,task_id,filename}});
  };
  const markedFilm=await retake(f,film,hybrid,'增加眨眼和箭头');
  const shot=markedFilm.shots[1],take=record(f,shot);
  assert.equal(markedFilm.taskStatus,'completed');
  assert.equal(calls,1);
  assert.notEqual(take.overlayBase.sha256,shot.artifact.sha256);
  assert.equal(take.recastQuality.status,'local');
  assert.equal(f.video.get('action',take.generationActionId).result.path,shot.artifact.path);
  const cleanBytes=readFileSync(take.overlayBase.path);
  writeFileSync(take.overlayBase.path,'changed');
  f.tasks.recastVision=async()=>response(steadyMotion,[],marked);
  await assert.rejects(f.regenerate(click(f,markedFilm,'只调箭头位置')),/recast_overlay_source_invalid/);
  writeFileSync(take.overlayBase.path,cleanBytes);
  assert.equal(calls,1);
  assert.equal(digest(shot.artifact.path),shot.artifact.sha256);
});

test('an all-local film and a still retake need no working Veda environment or Spark dispatch',runtime,async t=>{
  const vars=['OPENNOVA_PACKAGED','OPENNOVA_VEDA_MEMORY_GIB'];
  const saved=vars.map(k=>process.env[k]);
  t.after(()=>vars.forEach((key,i)=>{
    if(saved[i]===undefined)delete process.env[key];else process.env[key]=saved[i];
  }));
  process.env.OPENNOVA_PACKAGED='0';
  process.env.OPENNOVA_VEDA_MEMORY_GIB='invalid';
  const still={...marked,baseMode:'still'};
  const f=await fixture(t,{initialRoutes:{S01:still,S02:still}});
  const film=await f.settled();
  assert.equal(film.outputStatus,'available');
  assert.equal(f.submitted.length,0);
  const next=await retake(f,film,clear,'去掉静帧上的所有箭头');
  assert.equal(next.taskStatus,'completed');
  const result=record(f,next.shots[1]);
  assert.equal(result.route,'local');
  assert.equal(result.overlayBase.still,true);
  assert.notEqual(result.artifact.sha256,film.shots[1].artifact.sha256);
  assert.equal(f.submitted.length,0);
});

const tracking={route:'local',overlay:{...overlay,face:[0.1,0.1,0.8,0.8]}};
test('a tracking failure exposes a new local attempt without replacing or regenerating the approved clip',runtime,async t=>{
  const f=await fixture(t);
  const film=await f.settled(),shot=film.shots[1];
  const failed=await retake(f,film,tracking,'箭头跟随人物面部');
  assert.equal(failed.taskStatus,'failed');
  assert.equal(record(f,failed.shots[1]).lastError,'recast_overlay_tracking_failed');
  assert.ok(!failed.shots[1].artifact);
  const {production}=await f.read();
  assert.equal(production.restore.recordId,shot.recordId);
  const retry=production.retakes.find(item=>item.shotId===shot.id);
  assert.equal(retry.sha256,shot.artifact.sha256);
  assert.notEqual(retry.recordId,shot.recordId);
  f.tasks.recastVision=async()=>response(steadyMotion,[],marked);
  await f.regenerate({...click(f,failed,'改成固定位置的箭头',shot),recordId:retry.recordId});
  const updated=await f.settled();
  assert.equal(updated.taskStatus,'completed');
  assert.equal(record(f,updated.shots[1]).overlayBase.sha256,shot.artifact.sha256);
  assert.equal(f.submitted.length,2);
  assert.equal(digest(shot.artifact.path),shot.artifact.sha256);
  assert.equal(digest(film.output.path),film.output.sha256);
});

test('failed hybrid tracking can restore the previous take before requesting a corrected local edit',runtime,async t=>{
  const f=await fixture(t);
  const film=await f.settled(),shot=film.shots[1];
  const failed=await retake(f,film,{...tracking,route:'hybrid'},'改动作并动态标注');
  assert.equal(failed.taskStatus,'failed');
  assert.equal(failed.shots[1].recoveryCode,'recast_overlay_tracking_failed');
  const {production}=await f.read();
  assert.equal(production.restore?.recordId,shot.recordId);
  const restored=await f.control('/recast-storyboard-restore',{expectedProject:f.expectedProject,
    taskId:f.taskId,manifestSha256:f.manifestSha256,runId:failed.runId,filmRevision:failed.revision,...production.restore});
  assert.equal(restored.production.shots[1].recordId,shot.recordId);
  const updated=await retake(f,restored.production,marked,'沿用先前的动作，只加一根箭头');
  assert.equal(updated.taskStatus,'completed');
  assert.equal(record(f,updated.shots[1]).overlayBase.sha256,shot.artifact.sha256);
  assert.equal(f.submitted.length,3);
});

test('pausing after download and resuming a hybrid shot reuses the checkpoint without a second Spark request',runtime,async t=>{
  const f=await fixture(t,{initialRoutes:{S01:hybrid,S02:{...marked,baseMode:'still'}}});
  const original=f.video.transport;
  let calls=0,interrupted;
  f.video.transport=async request=>{
    if(request.name==='video_generate')calls++;
    return original(request);
  };
  const send=(status,action)=>f.control('/recast-production-control',{expectedProject:f.expectedProject,taskId:f.taskId,
    runId:status.runId,filmRevision:status.revision,action});
  const finish=f.video.finishOverlay.bind(f.video);
  f.video.finishOverlay=async (...args)=>{
    if(!interrupted){
      const current=f.tasks.filmStatus(f.taskId);
      interrupted=record(f,current.shots[0]);
      await send(current,'pause');
    }
    return finish(...args);
  };
  let paused;
  const deadline=Date.now()+12000;
  do{
    await delay(30);
    paused=f.tasks.filmStatus(f.taskId);
  }while(!paused.controls.canResume&&Date.now()<deadline);
  assert.equal(paused.taskStatus,'paused');
  assert.ok(paused.controls.canResume);
  assert.ok(!paused.shots[0].artifact);
  assert.equal(digest(interrupted.overlayBase.path),interrupted.overlayBase.sha256);
  await send(paused,'resume');
  const film=await f.settled();
  assert.equal(film.outputStatus,'available');
  assert.equal(film.shots[0].recordId,interrupted.id);
  assert.equal(calls,2);
  assert.equal(f.submitted.length,1);
});

test('a dangling base symlink created after storyboard confirmation blocks hybrid dispatch',runtime,async t=>{
  const f=await fixture(t,{initialRoutes:{S01:hybrid}});
  const generate=f.video.generate.bind(f.video);
  let attempted=false;
  f.video.generate=async input=>{
    const output=input.args.output_dir;
    mkdirSync(output,{recursive:true});
    symlinkSync(join(output,'missing.mp4'),join(output,'base.mp4'));
    attempted=true;
    return generate(input);
  };
  const failed=await f.settled();
  assert.ok(attempted);
  assert.equal(failed.taskStatus,'failed');
  assert.equal(failed.shots[0].status,'planned');
  assert.equal(f.submitted.length,0);
});

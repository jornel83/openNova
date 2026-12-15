import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import test from 'node:test';
import {filmFeedbackPrefix} from '../tasks/film-production-evidence.mjs';
import {fixture,digest,opening,initialMotion,revisedMotion,subtleMotion,steadyMotion,response,compiled} from './fixtures/recast-retake.mjs';

const edit=(motion,feedback)=>({motion:compiled(motion),feedback,duration:4,visibleSeconds:0.5});

function assertNewSeed(seed,previous=[]){
  assert.ok(Number.isInteger(seed)&&seed>=0&&seed<=2147483647);
  assert.notEqual(seed,1101);
  assert.ok(!previous.includes(seed));
}

test('a completed recast uses matching shot feedback for one new take, then exports a separate film on request',async t=>{
  const {ops,tasks,video,expectedProject,control,read,regenerate,submitted,rewrites,exports,taskId,manifestSha256,settled}=await fixture(t);
  const original=await settled();
  assert.equal(original.outputStatus,'available',JSON.stringify(original));
  assert.equal(exports.length,1);
  const [first,second]=original.shots,oldRecord=video.get('remote',second.recordId);
  const {runId,version,revision:filmRevision}=original;
  const shotId='S02',sha256=second.artifact.sha256,filmShot={taskId,version,shotId,sha256};
  const text='画面里不要出现人物戴眼镜';
  const feedback=(id,text)=>control('/ask',{id,source:'web',webClient:true,projectScoped:true,expectedProject,filmShot,text});
  await feedback('first-comment','请减少眨眼');
  const current=await feedback('latest-comment',text);
  const changed=sha256.slice(0,-1)+(sha256.endsWith('0')?'1':'0');
  // A newer comment with the same display prefix or from a different project must not be used.
  ops.put({...current,id:'different-clip',createdAt:current.createdAt+1,filmShot:{...filmShot,sha256:changed}});
  ops.put({...current,id:'different-project',createdAt:current.createdAt+2,projectId:'other'});
  const board=await read();
  assert.deepEqual(board.production.retakes?.map(r=>r.shotId),['S01','S02']);
  for(const fields of [{id:taskId},{version},{}]){
    const result=tasks.filmSummary({projectId:expectedProject.projectId,...fields});
    const summary=result.production??result;
    assert.deepEqual(summary.retakeShotIds,['S01','S02']);
    assert.equal(summary.retakes,undefined);
    assert.equal(summary.manifestSha256,undefined);
  }
  const retake=board.production.retakes.find(r=>r.shotId===shotId);
  assert.equal(retake.feedbackId,current.id);
  assert.equal(retake.feedback,text);
  assert.equal(retake.feedbackAt,current.createdAt);
  assert.equal(retake.sha256,sha256);
  assert.equal(retake.recordId,second.recordId);
  const click={expectedProject,taskId,manifestSha256,runId,filmRevision,shotId,sha256,recordId:second.recordId,
    feedbackId:retake.feedbackId,text};
  await assert.rejects(regenerate({...click,expectedProject:{...expectedProject,projectId:'other'}}),/project_state_changed/);
  for(const stale of [{runId:'outdated'},{filmRevision:filmRevision+1},{recordId:first.recordId},{sha256:changed}]){
    await assert.rejects(regenerate({...click,...stale}),/recast_retake_stale/);
  }
  await assert.rejects(regenerate({...click,manifestSha256:'b'.repeat(64)}),/recast_storyboard_changed/);
  await assert.rejects(regenerate({...click,shotId:'S03'}),/recast_retake_unavailable/);
  await assert.rejects(regenerate({...click,feedbackId:'first-comment'}),/recast_retake_feedback_changed/);
  await assert.rejects(regenerate({...click,text:'  '}),/invalid_recast_retake/);
  await assert.rejects(regenerate({...click,seed:123}),/invalid_recast_retake/);
  await assert.rejects(regenerate({...click,prompt:'绕过改写'}),/invalid_recast_retake/);
  assert.equal(rewrites.length,0);
  assert.equal(submitted.length,2);
  assert.deepEqual(submitted.map(s=>s.prompt),[compiled(opening),compiled(initialMotion)]);
  assert.deepEqual(submitted.map(s=>s.seed),[undefined,undefined]);
  assert.equal(tasks.filmStatus(taskId).revision,filmRevision);
  const [started,replay]=await Promise.all([regenerate(click),regenerate(click)]);
  assert.equal(started.taskId,taskId);assert.equal(replay.taskId,taskId);
  const revised=await settled();
  assert.equal(revised.taskStatus,'completed',JSON.stringify(revised));
  assert.equal(revised.version,version);
  assert.deepEqual(revised.scope,{generateShots:['S02'],allowEdit:false});
  assert.equal(revised.outputStatus,'outdated');
  assert.equal(revised.progress.canRequestEdit,true);
  assert.equal(submitted.length,3);
  const replacement=submitted[2];
  assert.equal(replacement.model,'minimax-h3-veda');
  assert.equal(replacement.frame,second.firstFrame.sha256);
  assert.deepEqual(rewrites,[edit(initialMotion,text)]);
  assert.equal(replacement.prompt,compiled(revisedMotion));
  assert.doesNotMatch(replacement.prompt,/眼镜|配饰|请减少眨眼|我的修改意见/);
  assertNewSeed(replacement.seed);
  assert.notEqual(replacement.dir,oldRecord.outputDir);
  assert.equal(exports.length,1);
  assert.equal(revised.shots[0].recordId,first.recordId);
  assert.notEqual(revised.shots[1].artifact.sha256,sha256);
  assert.deepEqual(revised.shots[1].previousAttempts.map(a=>a.recordId),[second.recordId]);
  assert.deepEqual(video.get('remote',second.recordId),oldRecord);
  assert.equal(digest(second.artifact.path),sha256);
  assert.equal(digest(original.output.path),original.output.sha256);
  assert.equal((await read()).production.retakes.find(r=>r.shotId===shotId)?.feedbackId,undefined);
  const runs=tasks.detail(taskId).runs.length;
  await regenerate(click);
  assert.equal(tasks.detail(taskId).runs.length,runs);
  assert.equal(rewrites.length,1);
  await assert.rejects(regenerate({...click,text:'不同意见'}),/recast_retake_stale/);
  const compose={expectedProject,id:taskId,version,actionId:'save-new-film',runId:revised.runId,
    filmRevision:revised.revision,timelineSha256:revised.timelineSha256};
  await control('/background-film-production-compose',compose);
  const result=await settled();
  assert.equal(result.outputStatus,'available',JSON.stringify(result));
  assert.notEqual(result.output.path,original.output.path);
  assert.notEqual(result.output.sha256,original.output.sha256);
  assert.equal(result.output.withinTarget,true);
  const pixels=execFileSync('ffmpeg',['-v','error','-i',result.output.path,'-vf',"select='eq(mod(n,12),6)',scale=1:1",
    '-fps_mode','vfr','-f','rawvideo','-pix_fmt','rgb24','-']);
  // The finished edit must contain the blue replacement in the middle of the film.
  assert.equal(pixels.length,9);
  assert.ok(pixels[0]>240&&pixels[5]>240&&pixels[8]>240);
  assert.equal(digest(original.output.path),original.output.sha256);
  assert.equal(digest(second.artifact.path),sha256);
  assert.equal(submitted.length,3);
  assert.equal(exports.length,2);
});

test('a failed retake can be retried against the original clip and the failed receipt only',async t=>{
  const {expectedProject,read,regenerate,submitted,rewrites,exports,taskId,manifestSha256,settled}=await fixture(t,{failFirstRetake:true});
  const original=await settled();
  const shot=original.shots[1],text='人物全程不戴眼镜';
  const first={expectedProject,taskId,manifestSha256,runId:original.runId,filmRevision:original.revision,
    shotId:shot.id,sha256:shot.artifact.sha256,recordId:shot.recordId,text};
  await regenerate(first);
  const failed=await settled();
  assert.equal(failed.taskStatus,'failed',JSON.stringify(failed));
  const board=await read(),retry=board.production.retakes.find(r=>r.shotId===shot.id);
  assert.equal(retry.failed,true);
  assert.equal(retry.feedback,text);
  assert.equal(retry.sha256,shot.artifact.sha256);
  assert.equal(retry.recordId,failed.shots[1].recordId);
  assert.notEqual(retry.recordId,shot.recordId);
  assert.equal(digest(original.output.path),original.output.sha256);
  const click={...first,runId:failed.runId,filmRevision:failed.revision,recordId:retry.recordId,
    ...(retry.feedbackId?{feedbackId:retry.feedbackId}:{})};
  await assert.rejects(regenerate({...click,recordId:shot.recordId}),/recast_retake_stale/);
  await regenerate(click);
  const ready=await settled();
  assert.equal(ready.taskStatus,'completed',JSON.stringify(ready));
  assert.equal(ready.progress.canRequestEdit,true);
  assert.equal(submitted.length,4);
  assert.notEqual(submitted[3].dir,submitted[2].dir);
  assert.equal(submitted[3].frame,shot.firstFrame.sha256);
  assert.deepEqual(rewrites,[edit(initialMotion,text)]);
  assert.equal(submitted[2].prompt,compiled(revisedMotion));
  assert.equal(submitted[3].prompt,submitted[2].prompt);
  assertNewSeed(submitted[2].seed);
  assertNewSeed(submitted[3].seed,[submitted[2].seed]);
  assert.equal(ready.shots[0].recordId,original.shots[0].recordId);
  assert.equal(digest(shot.artifact.path),shot.artifact.sha256);
  assert.equal(digest(original.output.path),original.output.sha256);
  assert.equal(exports.length,1);
});

test('failed prompt planning leaves the take usable and later edits build only on the same shot',async t=>{
  const {tasks,expectedProject,read,regenerate,submitted,rewrites,exports,taskId,manifestSha256,settled}=await fixture(t);
  const original=await settled();
  function click(status,shotId,text){
    const {artifact,recordId}=status.shots.find(s=>s.id===shotId);
    return {expectedProject,taskId,manifestSha256,runId:status.runId,filmRevision:status.revision,
      shotId,sha256:artifact.sha256,recordId,text};
  }
  const first=click(original,'S02','全程不要带眼镜');
  const rewrite=tasks.recastVision;
  tasks.recastVision=async ()=>{throw Error('model offline');};
  await assert.rejects(regenerate(first),/recast_prompt_unavailable/);
  const unchanged=(await read()).production;
  assert.equal(unchanged.runId,original.runId);
  assert.equal(unchanged.revision,original.revision);
  assert.equal(unchanged.outputStatus,'available');
  assert.equal(unchanged.retakes.find(r=>r.shotId==='S02').recordId,first.recordId);
  assert.equal(submitted.length,2);

  tasks.recastVision=rewrite;
  await regenerate(first);
  const revised=await settled();
  assert.equal(revised.taskStatus,'completed');
  const second=click(revised,'S02','再把呼吸幅度减小一点');
  await regenerate(second);
  const twice=await settled();
  assert.equal(twice.taskStatus,'completed');
  assertNewSeed(submitted[3].seed,[submitted[2].seed]);
  assert.equal(submitted[3].prompt,compiled(subtleMotion));
  assert.equal(submitted[3].frame,original.shots[1].firstFrame.sha256);
  const other=click(twice,'S01','视线始终朝向镜头');
  await regenerate(other);
  assert.equal((await settled()).taskStatus,'completed');
  assert.deepEqual(rewrites,[
    edit(initialMotion,first.text),
    edit(revisedMotion,second.text),
    edit(opening,other.text)
  ]);
  assert.equal(submitted.length,5);
  assert.equal(submitted[4].frame,original.shots[0].firstFrame.sha256);
  assert.equal(submitted[4].prompt,compiled(steadyMotion));
  assert.equal(exports.length,1);
  assert.equal(digest(original.output.path),original.output.sha256);
});

test('a rewrite blocks chat while preserving the stale-feedback check for late writes',async t=>{
  const {ops,tasks,expectedProject,control,read,regenerate,submitted,taskId,manifestSha256,settled}=await fixture(t);
  const original=await settled(),shot=original.shots[1],sha256=shot.artifact.sha256;
  const {promise,resolve}=Promise.withResolvers();
  tasks.recastVision=()=>promise;
  const pending=regenerate({expectedProject,taskId,manifestSha256,runId:original.runId,filmRevision:original.revision,
    shotId:shot.id,sha256,recordId:shot.recordId,text:'只调整视线'});
  const filmShot={taskId,version:original.version,shotId:shot.id,sha256};
  await assert.rejects(control('/ask',{id:'new-note',source:'web',webClient:true,projectScoped:true,expectedProject,filmShot,text:'改为轻轻点头'}),/recast_production_busy/);
  assert.throws(()=>ops.request('new-note'),/unknown_id/);
  // Simulate a previously admitted write reaching the ledger after retake
  // preparation started. This must still invalidate the pending take.
  ops.submit('late-note',filmFeedbackPrefix(filmShot)+'改为轻轻点头','web',undefined,{
    projectId:expectedProject.projectId,entryProject:{...expectedProject,focus:'work'},projectScoped:true,filmShot});
  ops.finish('late-note',{status:'completed',text:'已收到'});
  resolve(response(steadyMotion));
  await assert.rejects(pending,/recast_retake_feedback_changed/);
  const current=(await read()).production;
  assert.equal(current.runId,original.runId);
  assert.equal(current.retakes.find(s=>s.shotId===shot.id).feedback,'改为轻轻点头');
  assert.equal(submitted.length,2);
});

for(const mode of ['resume','preflight'])test('a retake can recover via '+mode+' without a new seed, sibling shot or export',async t=>{
  const {expectedProject,taskId,manifestSha256,video,read,control,regenerate,settled,submitted,rewrites,exports}=await fixture(t);
  const initial=await settled(),shot=initial.shots[1];
  const transport=video.transport;
  let faulted=false,seed;
  video.transport=async request=>{
    if(request.args.config)seed=request.args.config.seed;
    if(!faulted&&mode==='preflight'&&request.args.config){
      faulted=true;
      throw Object.assign(Error('invalid_veda_memory'),{beforeSubmit:true});
    }
    if(!faulted&&mode==='resume'&&request.args.task_id){
      faulted=true;
      throw Error('Spark output is shorter than the requested duration.');
    }
    return transport(request);
  };
  await regenerate({expectedProject,taskId,manifestSha256,runId:initial.runId,filmRevision:initial.revision,
    shotId:shot.id,sha256:shot.artifact.sha256,recordId:shot.recordId,text:'全程不戴眼镜'});
  const failed=await settled();
  assert.equal(failed.taskStatus,'failed');
  const {retry}=await read();
  assert.equal(retry?.mode,mode);
  assert.equal(retry.retake,true);
  const {runId,filmRevision,shotId}=retry;
  const initialSeed=seed;
  await control('/recast-storyboard-retry',{taskId,manifestSha256,expectedProject,runId,filmRevision,shotId});
  const result=await settled();
  assert.equal(result.taskStatus,'completed');
  assert.equal(result.revision,failed.revision);
  assert.equal(result.progress.canRequestEdit,true);
  assert.equal(result.shots[0].recordId,initial.shots[0].recordId);
  assert.equal(exports.length,1);
  assert.equal(submitted.length,3);
  assert.equal(submitted.at(-1).seed,initialSeed);
  assert.equal(rewrites.length,1);
  assert.equal(digest(initial.output.path),initial.output.sha256);
});

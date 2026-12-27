import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {taskTools} from '../tasks/manager.mjs';
import {fixture,digest} from './fixtures/recast-retake.mjs';

async function waitFor(f,accept){
  const deadline=Date.now()+12000;
  do{
    const current=f.tasks.filmStatus(f.taskId);
    if(accept(current))return current;
    await delay(20);
  }while(Date.now()<deadline);
  assert.fail(JSON.stringify(f.tasks.filmStatus(f.taskId)));
}
function send(f,current,action,extras={}){
  return f.control('/recast-production-control',{expectedProject:f.expectedProject,taskId:f.taskId,
    runId:current.runId,filmRevision:current.revision,action,...extras});
}
function holdPoll(f){
  const poll=f.video.tick.bind(f.video);
  f.video.tick=async()=>{};
  return ()=>{f.video.tick=poll;};
}
function chat(f,inputText,id='resume-chat'){
  const tools=taskTools(f.tasks,()=>({id,inputText,binding:f.expectedProject}));
  return Object.fromEntries(tools.map(([name,,,invoke])=>[name,invoke]));
}

test('chat resumes an approved production even when the model adds a recap, without resubmitting the first shot',async t=>{
  const f=await fixture(t),release=holdPoll(f);
  const active=await waitFor(f,s=>s.taskStatus==='waiting_event');
  await send(f,active,'pause');
  // The pause acknowledgement can precede worker and video cleanup. Check
  // the chat tool only once the same run is safe to resume.
  await waitFor(f,s=>s.runId===active.runId&&s.taskStatus==='paused'&&s.controls.canResume);
  const tools=chat(f,'那帮我恢复原制作任务吧');
  const paused=tools.film_production_status({id:f.taskId});
  assert.equal(paused.runId,active.runId);
  assert.equal(paused.controls.canResume,true);
  const args={id:paused.taskId,runId:paused.runId,text:'按原编号和原目录取回首镜，使用原首帧和原模型继续其余镜头，按原时间线自动合成。'};
  const next=tools.background_agent_continue(args);
  assert.notEqual(next.runId,paused.runId);
  assert.equal(next.revision,paused.revision);
  assert.deepEqual(next.scope,paused.scope);
  assert.equal(tools.background_agent_continue(args).runId,next.runId);
  assert.throws(()=>chat(f,'继续制作','later').background_agent_continue(args),/task_run_changed/);
  const run=f.tasks.row('run',next.runId);
  assert.equal(run.recastResume.remoteTaskId,paused.shots[0].remoteTaskId);
  assert.equal(run.recastResume.recordId,paused.shots[0].recordId);
  assert.equal(run.instruction,'从已确认的镜头回执继续制作。');
  assert.equal(f.tasks.row('task',f.taskId).lastContinueText,'');
  release();
  const final=await f.settled();
  assert.equal(final.outputStatus,'available');
  assert.equal(final.shots[0].remoteTaskId,paused.shots[0].remoteTaskId);
  assert.equal(f.submitted.length,2);
  assert.equal(f.exports.length,1);
});

test('the documented two-field chat call resumes only the matching project and run',async t=>{
  const f=await fixture(t),release=holdPoll(f);
  const active=await waitFor(f,s=>s.taskStatus==='waiting_event');
  await send(f,active,'pause');
  const paused=await waitFor(f,s=>s.controls.canResume);
  const args={id:f.taskId,runId:paused.runId};
  const resume=chat(f,'沿用之前确认的方案接着做完这版视频').background_agent_continue;
  const binding=f.tasks.projects.taskBinding;
  f.tasks.projects.taskBinding=()=>({projectId:'other'});
  assert.throws(()=>resume(args),/film_project_mismatch/);
  f.tasks.projects.taskBinding=binding;
  assert.throws(()=>resume({...args,runId:'stale'}),/task_run_changed/);
  const next=resume(args);
  assert.equal(next.taskId,f.taskId);
  assert.equal(f.tasks.row('run',next.runId).recastResume.recordId,paused.shots[0].recordId);
  release();
  assert.equal((await f.settled()).outputStatus,'available');
  assert.equal(f.submitted.length,2);
});

test('chat never treats a scope change, user edit, unrelated message or cancelled production as a plain resume',async t=>{
  const f=await fixture(t),release=holdPoll(f);
  const active=await waitFor(f,s=>s.taskStatus==='waiting_event');
  await send(f,active,'pause');
  const paused=await waitFor(f,s=>s.controls.canResume);
  const args={id:f.taskId,runId:paused.runId},recap={...args,text:'继续制作'};
  for(const input of ['不要恢复原制作任务','只查进度','恢复原制作任务，但先换模型','只取回第一镜','继续制作？']){
    assert.throws(()=>chat(f,input).background_agent_continue(recap),/recast_control_unavailable/);
  }
  const resume=chat(f,'按原计划继续制作').background_agent_continue;
  assert.throws(()=>resume({...args,filmRevision:paused.revision,filmScope:{generateShots:[],allowEdit:false}}),/recast_control_unavailable/);
  assert.throws(()=>resume({...args,summaryOnly:true}),/recast_control_unavailable/);
  assert.throws(()=>f.tasks.continue({...recap,actionId:'workbench'}),/recast_control_unavailable/);
  assert.equal(f.tasks.filmStatus(f.taskId).runId,paused.runId);
  assert.equal(f.tasks.filmStatus(f.taskId).revision,paused.revision);
  await send(f,paused,'cancel');
  const stopped=await waitFor(f,s=>s.controls.canRestart);
  assert.throws(()=>resume({id:f.taskId,runId:stopped.runId}),/recast_control_unavailable/);
  assert.throws(()=>resume({...recap,runId:stopped.runId}),/recast_control_unavailable/);
  release();
  assert.equal(f.tasks.filmStatus(f.taskId).taskStatus,'cancelled');
  assert.equal(f.submitted.length,1);
});

test('pause a waiting shot and continue by its original ID, then submit the next shot once and automatically edit',async t=>{
  const f=await fixture(t),release=holdPoll(f);
  const active=await waitFor(f,s=>s.taskStatus==='waiting_event');
  assert.equal(active.controls.stage,'generation');
  assert.ok(active.controls.busy&&active.controls.canPause&&active.controls.canCancel);
  await assert.rejects(send(f,active,'pause',{filmRevision:active.revision+1}),/recast_control_stale/);
  await assert.rejects(send(f,active,'pause',{taskId:'wrong',expectedProject:{projectId:'other'}}),/project_state_changed/);
  await assert.rejects(send(f,active,'pause',{scope:{}}),/recast_control_unavailable/);
  await send(f,active,'pause');
  const paused=await waitFor(f,s=>s.controls.canResume);
  assert.equal(paused.taskStatus,'paused');
  assert.equal(paused.controls.busy,false);
  assert.equal(paused.progress.phase,'paused');
  assert.equal(paused.shots[0].following,false);
  release();
  await f.video.tick();
  assert.equal(f.submitted.length,1);
  assert.equal(f.exports.length,0);
  await send(f,paused,'resume');
  await assert.rejects(send(f,paused,'resume'),/recast_control_stale/);
  const final=await f.settled();
  assert.equal(final.outputStatus,'available');
  assert.equal(final.shots[0].remoteTaskId,active.shots[0].remoteTaskId);
  assert.equal(final.shots[0].recordId,active.shots[0].recordId);
  assert.equal(f.submitted.length,2);
  assert.equal(f.exports.length,1);
  assert.equal(final.controls.canPause,false);
  assert.equal(final.controls.canCancel,false);
});

test('losing credentials while paused keeps the original HappyWan ID available for recovery',async t=>{
  const f=await fixture(t,{videoModel:'happywan'}),release=holdPoll(f);
  const active=await waitFor(f,s=>s.taskStatus==='waiting_event');
  await send(f,active,'pause');
  const paused=await waitFor(f,s=>s.controls.canResume);
  const key=f.video.bailianCredential;
  f.video.bailianCredential=()=>undefined;
  release();
  await send(f,paused,'resume');
  const failed=await f.settled();
  assert.equal(failed.taskStatus,'failed');
  assert.equal(f.submitted.length,1);
  const {retry}=await f.read();
  assert.equal(retry?.mode,'resume',JSON.stringify(failed.shots[0]));
  assert.equal(retry.remoteTaskId,paused.shots[0].remoteTaskId);
  f.video.bailianCredential=key;
  const {runId,filmRevision,shotId}=retry;
  await f.control('/recast-storyboard-retry',{expectedProject:f.expectedProject,taskId:f.taskId,
    manifestSha256:f.manifestSha256,runId,filmRevision,shotId});
  const final=await f.settled();
  assert.equal(final.outputStatus,'available');
  assert.equal(final.shots[0].recordId,paused.shots[0].recordId);
  assert.equal(f.submitted.length,2);
});

for(const videoModel of ['minimax-h3-veda','happywan-prime'])test('cancelling a retake preserves the film and restarts only that take for '+videoModel,async t=>{
  const f=await fixture(t,{videoModel}),initial=await f.settled(),shot=initial.shots[1];
  const release=holdPoll(f);
  await f.regenerate({expectedProject:f.expectedProject,taskId:f.taskId,manifestSha256:f.manifestSha256,
    runId:initial.runId,filmRevision:initial.revision,shotId:shot.id,sha256:shot.artifact.sha256,
    recordId:shot.recordId,text:'不戴眼镜'});
  const active=await waitFor(f,s=>s.taskStatus==='waiting_event');
  assert.equal(active.controls.stage,'retake');
  await send(f,active,'cancel');
  release();
  await f.video.tick();
  const stopped=await waitFor(f,s=>s.controls.canRestart);
  assert.equal(stopped.taskStatus,'cancelled');
  assert.equal(stopped.controls.canResume,false);
  assert.equal(stopped.shots[1].following,false);
  assert.equal(stopped.progress.canRequestEdit,false);
  const receipt=f.video.get('remote',stopped.shots[1].recordId);
  f.video.put('remote',{...receipt,model:'happywan'});
  assert.equal(f.tasks.filmStatus(f.taskId).controls.canRestart,false);
  f.video.put('remote',receipt);
  await assert.rejects(send(f,stopped,'resume'),/recast_control_unavailable/);
  await send(f,stopped,'restart');
  const final=await f.settled();
  assert.equal(final.taskStatus,'completed');
  assert.equal(final.shots[0].recordId,initial.shots[0].recordId);
  assert.equal(final.shots[1].recordId,active.shots[1].recordId);
  assert.equal(final.shots[1].remoteTaskId,active.shots[1].remoteTaskId);
  assert.equal(final.shots[1].model,videoModel);
  assert.equal(final.outputStatus,'outdated');
  assert.equal(final.progress.canRequestEdit,true);
  assert.equal(f.submitted.length,3);
  assert.equal(f.exports.length,1);
  assert.equal(f.rewrites.length,1);
  assert.equal(digest(initial.output.path),initial.output.sha256);
});

test('an already dispatched CLI is allowed to return its ID after pause; no resume until the late receipt settles',async t=>{
  const f=await fixture(t),transport=f.video.transport;
  const release=Promise.withResolvers();
  let signal;
  f.video.transport=async request=>{
    if(!signal&&request.name==='video_generate'&&request.args.config){
      signal=request.signal;
      await release.promise;
      signal.throwIfAborted();
    }
    return transport(request);
  };
  try{
    const active=await waitFor(f,()=>Boolean(signal));
    await send(f,active,'pause');
    const paused=await waitFor(f,s=>s.taskStatus==='paused');
    assert.equal(paused.controls.canResume,false);
    assert.equal(paused.controls.reason,'cleanup_pending');
    assert.equal(signal.aborted,false);
    assert.throws(()=>chat(f,'继续制作').background_agent_continue({id:f.taskId,runId:paused.runId,text:'沿用原计划'}),/recast_control_unavailable/);
    await assert.rejects(send(f,paused,'resume'),/recast_control_unavailable/);
  }finally{release.resolve();}
  const paused=await waitFor(f,s=>s.controls.canResume);
  assert.equal(paused.shots[0].remoteTaskId,'remote-1');
  await send(f,paused,'cancel');
  const cancelled=await waitFor(f,s=>s.controls.canRestart);
  assert.equal(cancelled.taskStatus,'cancelled');
  await send(f,cancelled,'restart');
  const final=await f.settled();
  assert.equal(final.outputStatus,'available');
  assert.equal(f.submitted.length,2);
});

test('an ambiguous remote submission blocks both project restart and generic workbench continuation',async t=>{
  const f=await fixture(t);
  let calls=0;
  const release=Promise.withResolvers();
  f.video.transport=async()=>{
    calls++;
    await release.promise;
    throw Error('no confirmed remote ID');
  };
  try{
    const current=await waitFor(f,()=>calls>0);
    await send(f,current,'cancel');
  }finally{release.resolve();}
  const cancelled=await waitFor(f,s=>s.controls.reason==='submission_unconfirmed');
  assert.equal(cancelled.taskStatus,'cancelled');
  assert.equal(cancelled.controls.canRestart,false);
  assert.equal(f.tasks.summary(f.tasks.row('task',f.taskId)).canContinue,false);
  await assert.rejects(send(f,cancelled,'restart'),/recast_control_unavailable/);
  assert.throws(()=>f.tasks.continue({id:f.taskId,runId:cancelled.runId,actionId:'workbench'}),/recast_control_unavailable/);
  assert.equal(calls,1);
  assert.equal(f.exports.length,0);
});

test('a paused local edit resumes its original frozen plan without any new generation',async t=>{
  const f=await fixture(t),transport=f.video.transport;
  let held=false;
  f.video.transport=async request=>{
    if(!held&&request.name==='video_edit'&&!request.args.dry_run){
      held=true;
      await delay(12000,null,{signal:request.signal});
      throw Error('expected abort');
    }
    return transport(request);
  };
  const active=await waitFor(f,()=>held);
  assert.equal(active.controls.stage,'compose');
  const first=f.tasks.row('run',active.runId).filmEditPlan;
  assert.ok(first.inputs.length);
  await send(f,active,'pause');
  const paused=await waitFor(f,s=>s.controls.canResume);
  assert.equal(paused.progress.canRequestEdit,false);
  assert.equal(f.exports.length,0);
  await send(f,paused,'resume');
  const final=await f.settled();
  assert.equal(final.outputStatus,'available');
  assert.deepEqual(f.tasks.row('run',final.runId).filmEditPlan,first);
  assert.equal(final.composeReceipt.runId,final.runId);
  assert.equal(f.submitted.length,2);
  assert.equal(f.exports.length,1);
});

test('a late final download is adopted and workbench continue goes directly to the one approved edit',async t=>{
  const f=await fixture(t),transport=f.video.transport;
  const release=Promise.withResolvers();
  let waiting=false;
  f.video.transport=async request=>{
    if(request.args.task_id==='remote-2'){
      waiting=true;
      await release.promise;
    }
    return transport(request);
  };
  try{
    const active=await waitFor(f,()=>waiting);
    f.tasks.pause({id:f.taskId,runId:active.runId});
    assert.equal(f.tasks.filmStatus(f.taskId).controls.canResume,false);
  }finally{release.resolve();}
  const paused=await waitFor(f,s=>s.controls.canResume);
  assert.equal(paused.shots[1].fileStatus,'available');
  assert.equal(f.exports.length,0);
  const body={id:f.taskId,runId:paused.runId,actionId:'workbench-click'};
  f.tasks.continue(body);
  f.tasks.continue(body);
  const final=await f.settled();
  assert.equal(final.outputStatus,'available');
  assert.equal(f.submitted.length,2);
  assert.equal(f.exports.length,1);
});

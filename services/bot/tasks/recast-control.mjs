// A pause belongs to an approved edition. It never revokes the ownership of a
// submitted remote job or grants permission to replace a failed shot.
import {lstatSync} from 'node:fs';
import {recastTaskModel} from '../aesthetic-video-models.mjs';
import {filmProjectPath,matchingTake,unsubmittedDestination} from './film-production.mjs';
import {isRecastTaskBusy} from '../recast-activity.mjs';

const stageOf=run=>run.filmEditPlan?'compose':run.recastGeneration?(run.recastRetake?'retake':'generation'):undefined;
const stopped=task=>['paused','cancelled'].includes(task.status);

// A recap written by the model is disposable only for an unambiguous resume
// in the user's own words. The saved edition supplies all production inputs.
const plainResume=/^(?:那就?|好[的啊]?，?)?(?:请|麻烦)?(?:帮我)?(?:按原计划)?(?:恢复|继续)(?:一下)?(?:原(?:来)?的?|之前的|暂停的)?(?:视频)?(?:制作(?:任务)?|任务)(?:吧|啊)?[。！!]?$/;
export function recastChatArgs(tasks,task,request,args,actionId){
  if(request.projectChanged)throw Error('project_request_mismatch');
  if(typeof args.text!=='string'||args.text.length>4000||Object.keys(args).some(k=>!['id','runId','text'].includes(k))||
      typeof request.inputText!=='string'||!plainResume.test(request.inputText.trim()))return args;
  // Replays carry the same fingerprint even after the original run has advanced.
  const {id,runId}=args;
  if(task.lastContinueAction===actionId)return task.lastContinueText===''?{id,runId}:args;
  if(task.status!=='paused'||task.runId!==runId||!tasks.filmStatus(id).controls?.canResume)return args;
  return {id,runId};
}

export function rememberRecastStop(task,run){
  if(!task.recastStoryboard||!stageOf(run)||task.recastStop?.runId===run.id)return;
  task.recastStop={runId:run.id,revision:task.filmRevision,
    automationPaused:Boolean(task.automationPaused),managementPaused:Boolean(task.management?.paused)};
}

// Only a fresh, verified projection can select which step is left. The caller
// never supplies a job ID, a directory, a prompt, or a new generation scope.
function continuation(tasks,task,run,production){
  const {scope,shots,timelineSha256}=production,approval=task.filmAutoCompose;
  const stop=task.recastStop;
  if(stop&&(stop.runId!==run.id||stop.revision!==task.filmRevision))return {reason:'edition_changed'};
  if(!timelineSha256||timelineSha256!==approval?.timelineSha256)return {reason:'timeline_changed'};
  recastTaskModel(task);
  const generated=shots.filter(s=>s.kind==='generate');
  if(generated.some(s=>s.following))return {reason:'cleanup_pending'};
  if(generated.some(s=>s.status==='succeeded'&&s.fileStatus!=='available'))return {reason:'source_changed'};
  const pending=generated.filter(s=>s.status!=='succeeded');
  const exists=()=>lstatSync(filmProjectPath(task,production.exportPath),{throwIfNoEntry:false});
  if(run.filmEditPlan){
    const action=task.filmActions?.find(a=>a.kind==='compose'&&a.resultRunId===run.id);
    if(!action||action.revision!==task.filmRevision||action.timelineSha256!==timelineSha256||
        run.filmEditPlan.timelineSha256!==timelineSha256||!scope.allowEdit||pending.length||
        (run.filmEditPlan.pendingInputs&&approval.runId!==run.id))return {reason:'edition_changed'};
    if(exists())return {reason:'output_occupied'};
    return {extra:{filmEditPlan:run.filmEditPlan}};
  }
  const retake=run.recastRetake;
  if(retake){
    if(scope.allowEdit||scope.generateShots.length!==1||scope.generateShots[0]!==retake.shotId||
        retake.revision!==task.filmRevision||generated.find(s=>s.id===retake.shotId)?.outputDir!==retake.outputDir||
        !['available','outdated'].includes(production.outputStatus))return {reason:'edition_changed'};
  }else{
    if(approval.revision!==task.filmRevision||approval.runId||!scope.allowEdit||production.output||
        generated.some(s=>!scope.generateShots.includes(s.id)))return {reason:'edition_changed'};
    if(exists())return {reason:'output_occupied'};
  }
  // When the last download won the race with pause, let newRun select its
  // normal automatic edit path. Never dispatch both workers for one run.
  const extra=retake?{recastGeneration:true,recastRetake:retake}:{};
  for(const shot of pending){
    if(!scope.generateShots.includes(shot.id))return {reason:'edition_changed'};
    if(shot.status==='planned'){
      if(!unsubmittedDestination(tasks.db,task,shot))return {reason:'submission_unconfirmed'};
      if(shot===pending[0])extra.recastRecheck=shot.id;
      continue;
    }
    const record=shot.recordId&&tasks.video?.get('remote',shot.recordId);
    if(shot!==pending[0]||!record?.autoGenerate||record.taskId!==task.id||record.artifact||
        record.assignmentVersion!==(task.assignmentVersion??1)||!matchingTake(task,shot,record)||
        record.outputDir!==filmProjectPath(task,shot.outputDir))return {reason:'submission_unconfirmed'};
    // Return an already terminal failure through the ordinary retry/restore
    // card. Never replace it, even if it arrived just as the user paused.
    if(shot.status==='failed')continue;
    if(!record.remoteTaskId)return {reason:'submission_unconfirmed'};
    extra.recastResume={shotId:shot.id,recordId:record.id,remoteTaskId:record.remoteTaskId,afterStop:true};
  }
  return {extra};
}

function inspect(tasks,task,production){
  const run=tasks.row('run',task.runId),stage=stageOf(run);
  if(!stage)return {};
  const busy=isRecastTaskBusy(task.status);
  const controls={stage,busy,canPause:false,canCancel:false,canResume:false,canRestart:false};
  const result={controls,run};
  const job=tasks.row('job',run.jobId);
  if(task.kind!=='agent'||task.permission!=='full'||task.parentTaskId||task.managementReview||task.closure?.status||
      run.taskId!==task.id||run.assignmentVersion!==task.assignmentVersion||run.status!==task.status||
      job.runId!==run.id||job.status!==task.status||tasks.closed||tasks.applying)return result;
  if(busy){
    // Once the final file was published a stop can no longer undo it.
    if(!['pausing','cancelling'].includes(task.status)&&!(stage==='compose'&&production.outputStatus==='available'))
      controls.canCancel=controls.canPause=true;
  }else if(stopped(task)){
    controls.canCancel=task.status==='paused';
    if(!job.cleanupConfirmed||tasks.workers.has(job.id)||tasks.video?.runInFlight?.(run.id)){
      controls.reason='cleanup_pending';
      return result;
    }
    let plan;
    try{plan=continuation(tasks,task,run,production);}
    catch{plan={reason:'source_changed'};}
    if(plan.reason)controls.reason=plan.reason;
    else{
      controls[task.status==='paused'?'canResume':'canRestart']=true;
      result.extra=plan.extra;
    }
  }
  return result;
}

export function recastControlState(tasks,task,production){
  return inspect(tasks,task,production).controls;
}

export function continueRecastProduction(tasks,task,actionId){
  const {extra,run}=inspect(tasks,task,tasks.filmStatus(task.id));
  if(!extra)throw Error('recast_control_unavailable');
  tasks.assertOpen(task);
  const stoppedAt=task.recastStop;
  delete task.stopIntent;
  delete task.recastStop;
  task.automationPaused=stoppedAt?.automationPaused??false;
  task.management={...task.management,paused:stoppedAt?.managementPaused??true};
  if(!extra.filmEditPlan)task.followSubmittedFilmVideo=true;
  const action={id:actionId,kind:extra.filmEditPlan?'compose':'recastContinue',at:Date.now(),
    runId:run.id,revision:task.filmRevision,timelineSha256:task.filmAutoCompose.timelineSha256,scope:task.filmProduction.scope};
  tasks.atomic(()=>{
    tasks.newRun(task,run.number+1,extra.filmEditPlan?'继续已确认的本地合成。':'从已确认的镜头回执继续制作。',{
      ...extra,instructionSource:{kind:'user',actionId,previousRunId:run.id}});
    if(extra.filmEditPlan&&task.filmAutoCompose.runId===run.id)task.filmAutoCompose.runId=task.runId;
    action.resultRunId=task.runId;
    (task.filmActions??=[]).push(action);
    tasks.put('task',task);
  });
  tasks.changed(task);
  queueMicrotask(()=>tasks.tick());
}

const keys={pause:'canPause',resume:'canResume',cancel:'canCancel',restart:'canRestart'};
export function controlRecastProduction(tasks,input){
  if(!input||Object.keys(input).some(k=>!['expectedProject','taskId','runId','filmRevision','action'].includes(k))||
      !input.expectedProject||typeof input.action!=='string'||!Object.hasOwn(keys,input.action)||
      typeof input.taskId!=='string'||typeof input.runId!=='string'||!Number.isSafeInteger(input.filmRevision))
    throw Error('recast_control_unavailable');
  const {expectedProject,taskId,runId,filmRevision,action}=input;
  const state=tasks.projects.validateExpected(expectedProject),task=tasks.row('task',taskId);
  const project=tasks.projects.store.get(task.projectId);
  if(state.focus!=='work'||!state.projectId||state.projectId!==task.projectId||project?.status!=='active'||
      project.workspace!==task.sourceWorkspace)throw Error('project_task_mismatch');
  if(task.runId!==runId||task.filmRevision!==filmRevision)throw Error('recast_control_stale');
  tasks.assertOpen(task);
  if(!task.recastStoryboard||!tasks.filmStatus(taskId).controls?.[keys[action]])throw Error('recast_control_unavailable');
  if(action==='pause')tasks.pause({id:taskId,runId});
  else if(action==='cancel')tasks.cancel(taskId,runId);
  else continueRecastProduction(tasks,task,'recast-'+action+'-'+runId);
  return tasks.filmStatus(taskId,{forReview:true});
}

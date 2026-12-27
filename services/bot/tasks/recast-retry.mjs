import {lstatSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {isHappyWanModel,recastTaskModel,sparkVeda} from '../aesthetic-video-models.mjs';
import {filmEditionConfirmation} from '../film-edition-confirmation.mjs';
import {checkVedaMemory} from '../skills/video-spark.mjs';
import {bindFilmEditionConfirmation} from './film-compose.mjs';
import {prepareFilmEdit} from './film-edit-plan.mjs';
import {filmPlanFingerprint,filmProjectPath,firstSubmissionAvailable,retryDirectory,unsubmittedDestination,updateFilmScope} from './film-production.mjs';

// Only the host's confirmed, sequential generation run can be resumed here.
// An uncertain submission must be reconciled with its original runner first.
export function recastRetryInfo(tasks,task,production,{plan,recipes,workspace,timelineSha256}){
  if(!['failed','interrupted'].includes(task.status))return {};
  const generated=production.shots.filter(s=>s.kind==='generate');
  const failed=generated.find(s=>s.status!=='succeeded');
  const blocked={failureMessage:failed?.failureMessage??production.progress?.summary};
  const missing=generated.find(s=>s.status==='succeeded'&&s.fileStatus!=='available');
  if(missing)return {failureMessage:missing.id+' 已生成的视频缺失或已变化，请先核对原文件。'};
  if(!failed||failed.artifact||
      generated.some(s=>s.following||s!==failed&&!['planned','succeeded'].includes(s.status))||
      task.kind!=='agent'||task.managementReview||task.parentTaskId||task.permission!=='full'||
      task.stopIntent||task.closure?.status||task.automationPaused||task.sourceWorkspace!==workspace||
      task.filmAutoCompose?.timelineSha256!==timelineSha256||
      production.timelineSha256!==timelineSha256||!isDeepStrictEqual(task.recastStoryboard.recipes,recipes)||
      task.filmInitialFingerprint!==filmPlanFingerprint(plan))return blocked;
  const run=tasks.row('run',task.runId),job=tasks.row('job',run.jobId),retake=run.recastRetake;
  if(!run.recastGeneration||run.taskId!==task.id||run.status!==task.status||run.assignmentVersion!==task.assignmentVersion||
      job.status!==task.status||job.cleanupConfirmed!==true)return blocked;
  const mode=failed.status==='planned'?'preflight':failed.recoveryCode?'resume':null;
  if(failed.recoveryCode==='spark_upload_conflict'||
      (failed.recoveryCode?.startsWith('spark_upload_')&&failed.model!==sparkVeda.id))return blocked;
  const uploadResume=['spark_upload_interrupted','spark_upload_memory_changed'].includes(failed.recoveryCode);
  if(mode==='preflight'){
    if(production.preflightShotId!==failed.id||
        (run.recastPreflight?run.recastPreflight.outputDir!==failed.outputDir:!job.cleanupAfterReboot)||
        !unsubmittedDestination(tasks.db,task,failed))return blocked;
  }else{
    if(!failed.recordId||failed.sourceTaskId!==task.id)return blocked;
    if(mode==='resume'){
      if(!failed.remoteTaskId||failed.status!=='unknown')return blocked;
    }else if(failed.status!=='failed'||task.status!=='failed')return blocked;
  }
  if(retake){
    if(!mode||retake.shotId!==failed.id||retake.outputDir!==failed.outputDir||retake.revision!==task.filmRevision||
        !production.output||!['available','outdated'].includes(production.outputStatus)||
        task.filmProduction.scope.allowEdit||!isDeepStrictEqual(task.filmProduction.scope.generateShots,[failed.id])||
        generated.some(s=>s!==failed&&s.status!=='succeeded'))return blocked;
  }else if(production.output||!production.autoCompose||task.filmAutoCompose.runId)return blocked;
  // A previous retry may only have changed a shot's output directory.
  const original={...task.filmProduction,shots:task.filmProduction.shots.map(s=>{
    const first=task.filmAttempts?.find(a=>a.shotId===s.id);
    return first?{...s,outputDir:first.outputDir}:s;
  })};
  if(retake)Object.assign(original,{scope:plan.scope,exportPath:plan.exportPath});
  if(!isDeepStrictEqual(original,plan))return blocked;
  const occupied=generated.find(s=>s!==failed&&s.status==='planned'&&!firstSubmissionAvailable(tasks.db,task,s));
  if(occupied)return {failureMessage:occupied.id+' 的目录里已有生成记录或视频，请先核对原任务。'};
  if(lstatSync(filmProjectPath(task,task.filmProduction.exportPath),{throwIfNoEntry:false}))
    return {failureMessage:'成片路径已有文件，请先核对现有成片。'};
  return {retry:{shotId:failed.id,recordId:failed.recordId,runId:task.runId,filmRevision:task.filmRevision,
    ...(uploadResume?{uploadResume:true}:{}),
    ...(mode?{mode,...(retake?{retake:true}:{}),...(mode==='resume'?{remoteTaskId:failed.remoteTaskId}:{})}:{}),
    message:blocked.failureMessage,remainingShots:generated.filter(s=>s.status!=='succeeded').map(s=>s.id)}};
}

export async function retryRecastStoryboard(tasks,input,readBoard){
  const {taskId,runId,filmRevision,manifestSha256,shotId}=input;
  const id='recast-retry-'+filmPlanFingerprint([taskId,runId,filmRevision,manifestSha256,shotId]);
  function current(){
    const board=readBoard();
    if(!board||board.taskId!==taskId||board.manifestSha256!==manifestSha256)throw Error('recast_retry_stale');
    const task=tasks.row('task',taskId);
    if(task.filmActions?.some(a=>a.id===id&&a.kind==='recastRetry'))return {board,replay:true};
    if(task.runId!==runId||task.filmRevision!==filmRevision)throw Error('recast_retry_stale');
    if(board.production.shots.some(s=>s.status==='succeeded'&&s.fileStatus!=='available'))throw Error('recast_retry_output_missing');
    if(!board.retry||board.retry.shotId!==shotId)throw Error('recast_retry_unavailable');
    // A stale "retrieve only" button cannot authorize starting an unfinished upload.
    if(input.uploadResume!==board.retry.uploadResume)throw Error('recast_retry_stale');
    if(tasks.closed)throw Error('host_stopping');
    if(tasks.applying)throw Error('task_workspace_busy');
    tasks.assertOpen(task);
    return {board,task};
  }
  const initial=current();
  if(initial.replay)return initial.board;
  const model=recastTaskModel(initial.task);
  const shot=initial.board.production.shots.find(s=>s.id===shotId);
  // A completed hybrid download only needs the local renderer. Keep its
  // recovery available even if cloud credentials have since been removed.
  if(isHappyWanModel(model)&&shot.route!=='local'){
    const localPass=initial.board.retry.mode==='resume'&&shot.route==='hybrid'&&
      tasks.video.get('remote',shot.recordId)?.overlayBase;
    if(!localPass)await tasks.video.key('video_generate','bailian');
  }
  const local=await prepareFilmEdit(initial.task,initial.task.filmProduction,{beforeGeneration:true});
  // Re-read the project, manifest and receipts after async media inspection.
  // One transaction covers the fresh path, retained attempt, approval and run.
  const created=tasks.atomic(()=>{
    const {board,task,replay}=current();
    if(replay)return;
    if(recastTaskModel(task)!==model||local.timelineSha256!==board.timelineSha256||!isDeepStrictEqual(local.inputs,task.recastStoryboard.localInputs)||
        !isDeepStrictEqual(board.retry,initial.board.retry))throw Error('recast_storyboard_changed');
    const previous=tasks.row('run',runId);
    const needsVeda=model===sparkVeda.id&&shot.route!=='local';
    if(board.retry.mode){
      const {mode,recordId,remoteTaskId,uploadResume}=board.retry;
      const resume=mode==='resume';
      if((!resume||uploadResume)&&needsVeda)checkVedaMemory(tasks.home,uploadResume?tasks.video.get('remote',recordId):undefined);
      const action={id,kind:'recastRetry',mode,runId,shotId,revision:task.filmRevision,at:Date.now()};
      if(uploadResume)action.uploadResume=true;
      (task.filmActions??=[]).push(action);
      task.followSubmittedFilmVideo=true;
      tasks.newRun(task,previous.number+1,uploadResume?'核验并续传原任务 '+shotId+'，继续制作。':resume?'仅用原任务编号续取 '+shotId+'。':'复检后继续制作 '+shotId+'。',{
        recastGeneration:true,
        ...(resume?{recastResume:{shotId,recordId,remoteTaskId,...(uploadResume?{uploadResume:true}:{})}}:{recastRecheck:shotId,recastRetry:true}),
        ...(previous.recastRetake?{recastRetake:previous.recastRetake}:{}),
        instructionSource:{kind:'user',actionId:id,previousRunId:runId}});
      action.resultRunId=task.runId;
      tasks.put('task',task);
      return task;
    }
    if(needsVeda)checkVedaMemory(tasks.home);
    const outputDir=retryDirectory(tasks.db,task,shotId);
    if(!outputDir)throw Error('recast_retry_unavailable');
    const {version,generateShots,timelineSha256}=board;
    const scope={generateShots,allowEdit:true,retries:[{shotId,outputDir}]};
    updateFilmScope(tasks.db,task,scope,filmRevision,previous);
    bindFilmEditionConfirmation(task,filmEditionConfirmation({version,generateShots,timelineSha256,videoModel:model},task.recastStoryboard.motions));
    task.followSubmittedFilmVideo=true;
    const action={id,kind:'recastRetry',runId,revision:task.filmRevision,scope,timelineSha256,at:Date.now()};
    (task.filmActions??=[]).push(action);
    tasks.newRun(task,previous.number+1,'重试 '+shotId+'，复用已完成的镜头，按已确认的分镜继续生成并自动合成。',{
      recastRetry:true,instructionSource:{kind:'user',actionId:id,previousRunId:runId}});
    action.resultRunId=task.runId;
    tasks.put('task',task);
    return task;
  });
  if(created){
    tasks.changed(created);
    queueMicrotask(()=>tasks.tick());
  }
  return readBoard();
}

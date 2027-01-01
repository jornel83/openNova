// A completed film can receive a new take without reopening the storyboard.
// Feedback is a draft. Only a click bound to the displayed file starts a job.
import {isDeepStrictEqual} from 'node:util';
import {createHash} from 'node:crypto';
import {lstatSync} from 'node:fs';
import {join,relative} from 'node:path';
import {saveJson} from './agent-files.mjs';
import {isHappyWanModel,recastMedia,recastTaskModel,sparkVeda} from '../aesthetic-video-models.mjs';
import {checkVedaMemory} from '../skills/video-spark.mjs';
import {prepareFilmEdit} from './film-edit-plan.mjs';
import {filmPlanFingerprint,filmProjectPath,filmArtifactFileStatus,matchingTake,retryDirectory,updateFilmScope} from './film-production.mjs';
import {filmFeedbackPrefix} from './film-production-evidence.mjs';
import {mergeConstraints} from './recast-exclusions.mjs';
import {motionInput,planMotion,routingVersion} from './recast-motion.mjs';
import {retakeReferences} from './recast-retake-references.mjs';
import {mediaModelBinding} from '../images/media-model-binding.mjs';

const fields=['expectedProject','manifestSha256','taskId','runId','filmRevision','shotId','sha256','recordId','feedbackId','text','reviewFrames'];
const identifier=value=>typeof value==='string'&&/^[\w-]{1,100}$/.test(value);
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const validText=value=>typeof value==='string'&&value.trim().length>0&&value.length<=1000&&!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value);
export function validateRetake(input){
  if(!input||typeof input!=='object'||Object.keys(input).some(key=>!fields.includes(key))||
      !input.expectedProject||!digest(input.manifestSha256)||!digest(input.sha256)||!identifier(input.taskId)||
      !identifier(input.runId)||!identifier(input.recordId)||!Number.isSafeInteger(input.filmRevision)||input.filmRevision<1||
      typeof input.shotId!=='string'||!input.shotId||input.shotId.length>64||!validText(input.text)||
      (input.reviewFrames!==undefined&&typeof input.reviewFrames!=='boolean')||
      (input.feedbackId!==undefined&&!identifier(input.feedbackId)))throw Error('invalid_recast_retake');
}

function drafts(db,task){
  const map=new Map();
  // Use only the user's input. A response, a matching filename, or a short
  // digest in a chat message cannot identify a particular delivered take.
  const rows=db.prepare(`SELECT id,json_extract(body,'$.input') AS input,json_extract(body,'$.filmShot') AS target,
    json_extract(body,'$.createdAt') AS at FROM records WHERE kind='request'
    AND json_extract(body,'$.projectId')=? AND json_extract(body,'$.projectScoped')=1
    AND json_extract(body,'$.source')='web' AND json_extract(body,'$.filmShot.taskId')=?
    AND json_extract(body,'$.filmShot.version')=? ORDER BY at DESC,rowid DESC`);
  for(const row of rows.iterate(task.projectId,task.id,task.filmProduction.version)){
    const ref=JSON.parse(row.target),key=JSON.stringify([ref.shotId,ref.sha256]);
    if(map.has(key)||!identifier(row.id)||!digest(ref.sha256))continue;
    const prefix=filmFeedbackPrefix(ref);
    if(!row.input?.startsWith(prefix))continue;
    const text=row.input.slice(prefix.length).trim();
    if(text)map.set(key,{feedbackId:row.id,feedback:text,feedbackAt:row.at});
  }
  return map;
}

function restored(task){
  const action=task.filmActions?.at(-1);
  return action?.kind==='recastRestore'&&action.runId===task.runId&&action.revision===task.filmRevision;
}

function lastGood(tasks,task,retake){
  const shot=task.filmProduction.shots.find(s=>s.id===retake.shotId);
  if(!shot)return;
  for(const attempt of (task.filmAttempts??[]).toReversed()){
    if(attempt.shotId!==retake.shotId||attempt.taskId!==task.id||attempt.model!==shot.model)continue;
    const remote=tasks.video?.get('remote',attempt.recordId);
    if(remote?.taskId!==task.id||remote.following||remote.remoteStatus!=='succeeded'||
        !matchingTake(task,{...shot,outputDir:attempt.outputDir},remote)||
        remote.outputDir!==filmProjectPath(task,attempt.outputDir)||remote.artifact?.sha256!==retake.sha256)continue;
    if(filmArtifactFileStatus(remote.artifact)==='available')return attempt;
  }
}

// The remote generation already succeeded. Only the post-processing failed.
// Offer reprocessing or rollback, never a second paid submission for this take.
const pendingOverlay=s=>s.route==='hybrid'&&s.status==='unknown'&&s.remoteTaskId&&s.recoveryCode?.startsWith('recast_overlay_');

export function attachRetakes(tasks,task,status,{summary=false}={}){
  if(!task.recastStoryboard)return status;
  if(summary)status.retakeShotIds=[];
  else status.manifestSha256=task.recastStoryboard.manifestSha256;
  if(!['completed','failed'].includes(task.status)||task.kind!=='agent'||task.permission!=='full'||task.managementReview||
      task.parentTaskId||task.stopIntent||task.closure?.status||task.automationPaused||!status.output||
      !['available','outdated'].includes(status.outputStatus)||!status.timelineSha256||
      status.timelineSha256!==task.filmAutoCompose?.timelineSha256||status.output.timelineSha256!==status.timelineSha256)return status;
  const run=tasks.row('run',task.runId),job=tasks.row('job',run.jobId);
  if(run.taskId!==task.id||run.status!==task.status||run.assignmentVersion!==task.assignmentVersion||
      job.status!==task.status||job.cleanupConfirmed!==true)return status;
  const generated=status.shots.filter(s=>s.kind==='generate');
  let model;
  try{model=recastTaskModel(task);}catch{return status;}
  const failed=task.status==='failed'&&!restored(task)?run.recastRetake:null;
  if(task.status==='failed'&&!restored(task)&&(!failed||failed.revision!==status.revision))return status;
  if(restored(task))status.restoredShot=task.filmActions.at(-1).shotId;
  const unfinished=failed&&generated.find(s=>s.id===failed.shotId&&pendingOverlay(s));
  if(generated.some(s=>s.following||s.sourceTaskId!==task.id||!s.recordId||s.model!==model||
      (s.id===failed?.shotId?(s.status!=='failed'&&s!==unfinished)||s.artifact:s.status!=='succeeded'||s.fileStatus!=='available')))return status;
  const eligible=unfinished?[]:generated.filter(s=>!failed||failed.shotId===s.id);
  if(summary){
    status.retakeShotIds=eligible.map(s=>s.id);
    return status;
  }
  if(failed){
    const selected=lastGood(tasks,task,failed);
    if(selected)status.restore={shotId:failed.shotId,sha256:failed.sha256,recordId:selected.recordId};
  }
  const feedback=drafts(tasks.db,task);
  status.retakes=eligible.map(s=>{
    const sha256=failed?.sha256??s.artifact.sha256;
    const prior=feedback.get(JSON.stringify([s.id,sha256]));
    // Never pair a failed attempt's draft with a newer note's attachments.
    const draft=failed&&(!prior||prior.feedbackId===failed.feedbackId)
      ?{feedback:failed.text,feedbackAt:run.createdAt}:null;
    return {shotId:s.id,sha256,recordId:s.recordId,...prior,...draft,...(failed?{failed:true}:{})};
  });
  return status;
}

// Cover both the rewrite and local file verification. A late double click
// while files are being hashed must not trigger a second model request.
const preparing=new WeakMap();
function prepareOnce(tasks,id,submit){
  let pending=preparing.get(tasks);
  if(!pending)preparing.set(tasks,pending=new Map());
  if(!pending.has(id))pending.set(id,submit().finally(()=>pending.delete(id)));
  return pending.get(id);
}

// Keep the latest planning failure per shot in host storage, outside the
// project and model context. Never log the images, feedback or raw reply.
function recordFailure(tasks,task,shot,code,refs,attempts) {
  if(!tasks.home)return;
  const key=filmPlanFingerprint([task.projectId,task.id,shot.id]);
  try{
    saveJson(join(tasks.home,'recast-diagnostics',key+'.json'),{
      at:Date.now(),taskId:task.id,revision:task.filmRevision,shotId:shot.id,code,
      references:refs?.images.map(image=>image.role)??[],analysis:!!refs?.analysis,
      attempts:attempts.map(({status,limitation})=>({
        status,
        limitations:[
          ['first_frame',/首帧|图\s*1|first frame/i],
          ['motion_timing',/时序|时间|动效|运动|节奏|motion|timing/i],
          ['reference',/模板|模版|样例|附图|参考|template|reference/i],
          ['vision',/像素|模糊|分辨率|看不清|vision|pixels|resolution/i],
        ].filter(([,re])=>re.test(limitation??'')).map(([type])=>type),
      })),
    });
  }catch{ /* Diagnostic I/O must not change the submission result. */ }
}

async function retakePrompt(tasks,task,recipe,text,sha256,timeline,feedbackId,providerRef,recordId){
  const shot=task.filmProduction.shots.find(s=>s.id===recipe.id);
  const attempts=[];
  const deadline=AbortSignal.timeout(108000);
  const signal=tasks.recastSignal?AbortSignal.any([tasks.recastSignal,deadline]):deadline;
  let refs;
  try{
    refs=await retakeReferences(tasks,task,shot,{feedbackId,sha256,timeline,signal});
    if(refs.warnings.length)throw Error(refs.warnings[0]);
    const contextId=filmPlanFingerprint([routingVersion,mediaModelBinding(providerRef),feedbackId,refs.analysis,refs.templateTiming,
      refs.images.map(({role,bytes})=>[role,createHash('sha256').update(bytes).digest('hex')])]);
    return await rewriteTake(tasks,task,shot,recipe,text,sha256,timeline,providerRef,signal,{...refs,attempts},contextId,recordId);
  }catch(error){
    const code=tasks.recastSignal?.aborted?'host_stopping':deadline.aborted?'recast_motion_timeout':
      error.message==='recast_motion_unreadable'&&refs?.images.length?'recast_motion_references_unreadable':error.message;
    recordFailure(tasks,task,shot,/^recast_[a-z_]+$/.test(code)?code:'preflight_failed',refs,attempts);
    throw code===error.message?error:Error(code);
  }
}

// The host resolves a clean source from the delivered take, never a model path.
// Re-editing an overlay always starts from the original unmarked source.
function cleanBase(task,shot,record,outputDir,sha256,edited){
  const base=record?.overlayBase??(!edited?record?.artifact:null);
  if(!base||record.taskId!==task.id||!matchingTake(task,{...shot,outputDir},record)||record.following||record.remoteStatus!=='succeeded'||
      record.outputDir!==filmProjectPath(task,outputDir)||record.artifact?.sha256!==sha256||
      filmProjectPath(task,relative(task.sourceWorkspace,base.path))!==base.path||
      filmArtifactFileStatus(base)!=='available')throw Error('recast_overlay_source_invalid');
  return {path:base.path,size:base.size,sha256:base.sha256,
    ...(base.still?{still:true,duration:base.duration,fps:base.fps}:{})};
}

async function rewriteTake(tasks,task,shot,recipe,text,sha256,timeline,providerRef,signal,references,contextId,recordId){
  const takeAt=dir=>task.filmActions?.findLast(a=>a.kind==='recastRetake'&&
    a.retake.shotId===recipe.id&&a.retake.outputDir===dir)?.retake;
  let source={outputDir:shot.outputDir,recordId};
  let prior=takeAt(source.outputDir);
  if(task.status==='failed'&&!restored(task)){
    if(prior?.route&&prior.prompt&&prior.text===text&&prior.sha256===sha256&&prior.contextId===contextId){
      const {prompt,exclude,route,overlay,base}=prior;
      return {prompt,exclude,route,overlay,base,contextId};
    }
    // Edited feedback after a failed render applies to the last actual take.
    source=lastGood(tasks,task,{shotId:recipe.id,sha256});
    if(!source)throw Error('recast_retake_stale');
    prior=takeAt(source.outputDir);
  }
  const segment=timeline.segments.find(s=>s.shot===shot.id);
  const input=motionInput(shot,recipe,segment,task.filmProduction.target.fps);
  const initial=task.recastStoryboard.motions?.find(m=>m.id===shot.id&&m.sha256===shot.firstFrame.sha256);
  input.motion=prior?.prompt??initial?.prompt??recipe.prompt;
  input.feedback=text;
  const previousOverlay=(prior??initial)?.overlay;
  input.routing={hasBase:true,canAnimateStill:false,hasTemplate:!!references.templateTiming,previousOverlay};
  // Earlier builds only saved the user's note, not a clean motion prompt.
  if(prior?.text&&!prior.prompt&&prior.text!==text)input.previousFeedback=prior.text;
  const previous=prior?.exclude??mergeConstraints(initial?.exclude,[],prior?.text);
  const result=await planMotion(tasks,task,shot,input,providerRef,signal,previous,references);
  if(result.route==='local'){
    result.base=cleanBase(task,shot,tasks.video.get('remote',source.recordId),source.outputDir,sha256,!!previousOverlay);
    // No new motion was created. Keep the description of the actual clean clip.
    result.prompt=input.motion;
  }
  return {...result,contextId};
}

function retakeSeed(task,id,shotId){
  const used=new Set([task.recastStoryboard.mediaProfile?.motion?.seed??recastMedia.motion.seed]); // Spark's default for the initial take.
  for(const action of task.filmActions??[])if(action.retake?.shotId===shotId)used.add(action.retake.seed);
  let seed=parseInt(id.slice(-8),16)&0x7fffffff;
  while(used.has(seed))seed=(seed+1)&0x7fffffff;
  return seed;
}

export async function regenerateRecastShot(tasks,input,readBoard,{plan,recipes,timeline,workspace}){
  const {taskId,runId,filmRevision,shotId,recordId,sha256,feedbackId,manifestSha256}=input;
  const text=input.text.trim();
  const id='recast-take-'+filmPlanFingerprint([taskId,runId,filmRevision,manifestSha256,shotId,recordId,sha256,feedbackId,text]);
  function current(){
    const board=readBoard();
    if(!board||board.taskId!==taskId||board.manifestSha256!==manifestSha256)throw Error('recast_retake_stale');
    const task=tasks.row('task',taskId);
    if(task.filmActions?.some(a=>a.kind==='recastRetake'&&a.id===id))return {board,replay:true};
    if(task.runId!==runId||task.filmRevision!==filmRevision)throw Error('recast_retake_stale');
    const target=board.production.retakes?.find(s=>s.shotId===shotId);
    if(!target)throw Error('recast_retake_unavailable');
    if(target.sha256!==sha256||target.recordId!==recordId)throw Error('recast_retake_stale');
    if(target.feedbackId!==feedbackId)throw Error('recast_retake_feedback_changed');
    if(tasks.closed)throw Error('host_stopping');
    if(tasks.applying)throw Error('task_workspace_busy');
    tasks.assertOpen(task);
    if(task.sourceWorkspace!==workspace||task.filmInitialFingerprint!==filmPlanFingerprint(plan)||
        !isDeepStrictEqual(task.recastStoryboard.recipes,recipes)||board.timelineSha256!==board.production.timelineSha256)
      throw Error('recast_storyboard_changed');
    // The host can change the scope and output paths, never the approved frames or cuts.
    const shots=task.filmProduction.shots.map(s=>{
      const first=task.filmAttempts?.find(a=>a.shotId===s.id);
      return first?{...s,outputDir:first.outputDir}:s;
    });
    if(!isDeepStrictEqual({...task.filmProduction,shots,scope:plan.scope,exportPath:plan.exportPath},plan))
      throw Error('recast_storyboard_changed');
    return {task,board};
  }
  const initial=current();
  if(initial.replay)return initial.board;
  await prepareOnce(tasks,id,async()=>{
    const model=recastTaskModel(initial.task);
    const provider=tasks.modelProviderRef();
    const reviewProvider=input.reviewFrames?provider:undefined;
    const {prompt,exclude,contextId,route,overlay,base}=await retakePrompt(tasks,initial.task,recipes.find(r=>r.id===shotId),text,sha256,timeline,feedbackId,provider,recordId);
    if(route!=='local'&&isHappyWanModel(model))await tasks.video.key('video_generate','bailian');
    // Fingerprint local materials after the potentially slow model call.
    const local=await prepareFilmEdit(initial.task,initial.task.filmProduction,{beforeGeneration:true});
    const created=tasks.atomic(()=>{
      const {board,task,replay}=current();
      if(replay)return;
      if(local.timelineSha256!==board.timelineSha256||!isDeepStrictEqual(local.inputs,task.recastStoryboard.localInputs))
        throw Error('recast_storyboard_changed');
      const useVeda=route!=='local'&&model===sparkVeda.id;
      if(useVeda)checkVedaMemory(tasks.home);
      if(route==='local'&&filmArtifactFileStatus(base)!=='available')throw Error('recast_overlay_source_invalid');
      const previous=tasks.row('run',runId),outputDir=retryDirectory(tasks.db,task,shotId);
      if(!outputDir)throw Error('recast_retake_unavailable');
      const scope={generateShots:[shotId],allowEdit:false,retries:[{shotId,outputDir}]};
      updateFilmScope(tasks.db,task,scope,filmRevision,previous);
      // Only reserve a fresh destination. The user authorizes the local export
      // separately after reviewing the new take. The old MP4 remains untouched.
      const revision=task.filmRevision;
      const nextExport=plan.exportPath.slice(0,-4)+'-r'+revision+'.mp4';
      if(lstatSync(filmProjectPath(task,nextExport),{throwIfNoEntry:false}))throw Error('film_output_occupied');
      task.filmProduction.exportPath=nextExport;
      task.followSubmittedFilmVideo=true;
      const retake={shotId,revision,sha256,recordId,text,outputDir,feedbackId,prompt,exclude,contextId,route,
        ...(overlay?{overlay}:{}),...(base?{base}:{}),...(reviewProvider?{reviewProvider}:{}),
        ...(useVeda?{seed:retakeSeed(task,id,shotId)}:{})};
      const action={kind:'recastRetake',id,runId,revision,scope,at:Date.now(),retake,exportPath:nextExport};
      (task.filmActions??=[]).push(action);
      tasks.newRun(task,previous.number+1,'按已确认的修改意见，仅重新生成 '+shotId+' 视频，沿用原首帧，保留原成片。',{
        recastGeneration:true,recastRetake:retake,recastRetry:true,instructionSource:{kind:'user',actionId:id,previousRunId:runId}});
      action.resultRunId=task.runId;
      tasks.put('task',task);
      return task;
    });
    if(created){tasks.changed(created);queueMicrotask(()=>tasks.tick());}
  });
  return readBoard();
}

// Selection is independent of execution. Keep the failed job and its receipt
// for the audit trail. Never enqueue, edit, or delete files during a restore.
export function restoreRecastShot(tasks,input,readBoard){
  const {taskId,runId,shotId,recordId,filmRevision,sha256,manifestSha256}=input;
  const id='restore-'+filmPlanFingerprint([taskId,runId,shotId,recordId,filmRevision,sha256,manifestSha256]);
  const changed=tasks.atomic(()=>{
    const board=readBoard();
    if(!board||board.taskId!==taskId||board.manifestSha256!==manifestSha256)throw Error('recast_retake_stale');
    const task=tasks.row('task',taskId);
    if(task.filmActions?.at(-1)?.id===id)return;
    const offer=board.production.restore;
    if(!offer||task.filmRevision!==filmRevision||task.runId!==runId||offer.shotId!==shotId||
        offer.recordId!==recordId||offer.sha256!==sha256)throw Error('recast_retake_stale');
    tasks.assertOpen(task);
    if(tasks.closed||tasks.applying)throw Error('task_workspace_busy');
    const selected=lastGood(tasks,task,{shotId,sha256});
    if(!selected||selected.recordId!==recordId)throw Error('recast_retake_stale');
    const shot=task.filmProduction.shots.find(s=>s.id===shotId);
    const failed=board.production.shots.find(s=>s.id===shotId);
    if(!failed.recordId||failed.following||failed.artifact||(!pendingOverlay(failed)&&(failed.status!=='failed'||failed.recoveryCode)))
      throw Error('recast_retake_unavailable');
    task.filmAttempts.push({shotId,model:shot.model,taskId,recordId:failed.recordId,outputDir:shot.outputDir});
    shot.outputDir=selected.outputDir;
    task.filmProduction.scope={generateShots:[],allowEdit:false};
    task.filmRevision++;
    task.filmActions.push({id,kind:'recastRestore',shotId,runId,recordId,sha256,at:Date.now(),revision:task.filmRevision});
    task.updatedAt=Date.now();
    tasks.put('task',task);
    return task;
  });
  if(changed)tasks.changed(changed);
  return readBoard();
}

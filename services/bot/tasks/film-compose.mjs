// A workbench click authorizes a local edit of the exact edition displayed.
// Dispatch does not invoke the project conversation or delegate scope to a model.
import {hasFullFilesystemAccess} from './execution.mjs';
import {confirmedFilmTimelineSha,prepareFilmEdit} from './film-edit-plan.mjs';
import {filmEditionConfirmation,isFilmEditionConfirmation} from '../film-edition-confirmation.mjs';
import {recastTaskModel,sparkVeda} from '../aesthetic-video-models.mjs';
import {updateFilmScope} from './film-production.mjs';

const fields=new Set(['id','version','runId','actionId','filmRevision','timelineSha256','expectedProject']);
const identifier=value=>typeof value==='string'&&/^[\w-]{1,100}$/.test(value);

// Legacy plans with allowEdit continue to use their existing execution path.
// Only a click for these shots and this exact timeline enables host dispatch.
export function bindFilmEditionConfirmation(task,input,storyboard=task.recastStoryboard){
  if(!isFilmEditionConfirmation(input))return;
  const line=input.split('\n',1)[0].replace(/：$/u,'');
  const plan=task.filmProduction,shots=plan.shots.filter(shot=>shot.kind==='generate');
  const timelineSha256=confirmedFilmTimelineSha(task);
  // Only the native storyboard can bind consent to send these frames to a cloud model.
  const videoModel=storyboard?recastTaskModel({...task,recastStoryboard:storyboard}):sparkVeda.id;
  const expected=filmEditionConfirmation({version:plan.version,generateShots:shots.map(shot=>shot.id),timelineSha256,videoModel},storyboard?.motions);
  if(!expected||line!==expected||!plan.scope.allowEdit||shots.some(shot=>shot.model!==videoModel||
      !plan.scope.generateShots.includes(shot.id)))throw Error('film_edition_confirmation_mismatch');
  task.filmAutoCompose={revision:task.filmRevision,timelineSha256};
}

export function readyForAutomaticEdit(tasks,task){
  const approval=task.filmAutoCompose;
  if(!approval||approval.revision!==task.filmRevision||approval.runId||!task.filmProduction.scope.allowEdit||
      task.stopIntent||task.closure?.status||task.automationPaused)return false;
  // At creation there is no persisted task to query, or any generated media.
  if(!task.runId)return !task.filmProduction.shots.some(s=>s.kind==='generate');
  const production=tasks.filmStatus(task.id);
  return !production.output&&production.shots.every(s=>s.kind==='local'||(s.status==='succeeded'&&s.fileStatus==='available'));
}

export async function composeFilm(tasks,projects,input){
  if(!input||Object.keys(input).some(key=>!fields.has(key))||
      !identifier(input.id)||!identifier(input.runId)||!identifier(input.actionId)||typeof input.version!=='string'||
      !Number.isSafeInteger(input.filmRevision)||input.filmRevision<1||!input.expectedProject||
      typeof input.timelineSha256!=='string'||!/^[a-f0-9]{64}$/.test(input.timelineSha256))throw Error('invalid_film_compose');
  const {id,version,runId,actionId,filmRevision,timelineSha256,expectedProject}=input;
  const fingerprint=JSON.stringify([version,runId,filmRevision,timelineSha256]);

  function current(){
    const state=projects.validateExpected(expectedProject),task=tasks.row('task',id);
    if(state.focus!=='work'||!state.projectId||task.projectId!==state.projectId)throw Error('project_task_mismatch');
    if(!task.filmProduction||task.managementReview||task.parentTaskId)throw Error('film_production_not_found');
    const actions=task.filmActions??[];
    const byId=actions.find(action=>action.id===actionId);
    if(byId&&(byId.kind!=='compose'||byId.fingerprint!==fingerprint))throw Error('task_id_conflict');
    // Two tabs can send different click IDs for the same displayed run/revision.
    const replay=byId??actions.find(action=>action.kind==='compose'&&action.fingerprint===fingerprint);
    if(replay)return {task,action:replay};
    tasks.assertOpen(task);
    if(tasks.closed)throw Error('host_stopping');
    if(tasks.applying)throw Error('task_workspace_busy');
    if(!hasFullFilesystemAccess(task))throw Error('video_permission_denied');
    if(task.filmProduction.version!==version||task.filmRevision!==filmRevision)throw Error('film_revision_changed');
    if(task.runId!==runId)throw Error('task_run_changed');
    const production=tasks.filmStatus(id);
    if(production.timelineSha256!==timelineSha256)throw Error('film_edit_timeline_changed');
    if(!production.progress.canRequestEdit)throw Error('film_edit_unavailable');
    return {task,production};
  }
  function result(action){
    return {receipt:{taskId:id,runId:action.resultRunId,version,revision:action.revision,
      status:tasks.row('run',action.resultRunId).status,actionId:action.id},production:tasks.filmStatus(id)};
  }

  const initial=current();
  if(initial.action)return result(initial.action);
  const snapshot=await prepareFilmEdit(initial.task,initial.production);
  if(snapshot.timelineSha256!==timelineSha256)throw Error('film_edit_timeline_changed');
  for(const file of initial.task.recastStoryboard?.localInputs??[]){
    if(!snapshot.inputs.some(s=>s.path===file.path&&s.sha256===file.sha256))throw Error('film_edit_input_changed:'+file.shotId);
  }
  // Recheck mutable state after async file reads. Persist authorization,
  // frozen inputs, job, run and the idempotency receipt in one transaction.
  let createdTask;
  const action=tasks.atomic(()=>{
    const {task,action:replay}=current();
    if(replay)return replay;
    const scope={generateShots:[],allowEdit:true};
    updateFilmScope(tasks.db,task,scope,filmRevision);
    const previous=tasks.row('run',runId);
    const receipt={kind:'compose',id:actionId,runId,revision:task.filmRevision,scope,timelineSha256,fingerprint,at:Date.now()};
    (task.filmActions??=[]).push(receipt);
    delete task.stopIntent;
    tasks.newRun(task,previous.number+1,'按本轮已确认的时间线和素材在本地合成成片。',{
      instructionSource:{kind:'user',actionId,previousRunId:runId},filmEditPlan:snapshot});
    receipt.resultRunId=task.runId;
    tasks.put('task',task);
    tasks.ops.put({id:'notice-film-edit-'+task.runId,kind:'task_notification',role:'assistant',source:'task',
      status:'completed',notificationStatus:'film_queued',voiceStatus:'skipped',createdAt:receipt.at,
      projectId:task.projectId,taskId:id,taskTitle:task.title,runId:task.runId,assignmentVersion:task.assignmentVersion??1,
      text:`本地合成已排队（${version}，第 ${previous.number+1} 次执行）。可在任务详情查看剪辑进度和成片。`});
    createdTask=task;
    return receipt;
  });
  if(createdTask){
    tasks.changed(createdTask);
    tasks.events?.publish('task.notification',{id:'notice-film-edit-'+action.resultRunId,taskId:id});
    queueMicrotask(()=>tasks.tick());
  }
  return result(action);
}

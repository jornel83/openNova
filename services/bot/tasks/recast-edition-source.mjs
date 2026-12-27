// Private records contain edit instructions and source provenance. Public boards
// contain only progress and version references, never the draft prompt cache.
import {recastTaskModel} from '../aesthetic-video-models.mjs';
import {closeSync,constants,fstatSync,openSync,readFileSync} from 'node:fs';
import {readJson,saveJson} from './agent-files.mjs';
import {filmByVersion,filmProjectPath,filmArtifactFileStatus,checkFilmFirstFrame} from './film-production.mjs';
import {digest,editionAvailable,editionCandidate,privateFile} from './recast-edition-records.mjs';
import {uploads} from './recast-preparation.mjs';
import {recastStoryboard} from './recast-storyboard.mjs';
import {validateRecastSources} from './recast-quality.mjs';

export const invalid=()=>{throw Error('invalid_recast_edition');};
export const changed=()=>{throw Error('recast_storyboard_changed');};
export const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
export const canonical='analysis/recast-storyboard.json';

export function bytes(task,name,limit=256*1024){
  const fd=openSync(filmProjectPath(task,name),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=fstatSync(fd);
    if(!stat.isFile()||!stat.size||stat.size>limit)changed();
    return readFileSync(fd);
  }finally{closeSync(fd);}
}
export function checkInput(input,extra=[]){
  if(!input?.expectedProject||!hex(input.manifestSha256)||
      Object.keys(input).some(k=>!['expectedProject','manifestSha256',...extra].includes(k))||
      input.taskId!==undefined&&(typeof input.taskId!=='string'||!input.taskId||input.taskId.length>128))invalid();
}
export function completed(tasks,id,project){
  const row=tasks.db.prepare("SELECT body FROM background_task WHERE id=? AND json_extract(body,'$.projectId')=?").get(id,project.id);
  if(!row)throw Error('project_task_mismatch');
  const task=JSON.parse(row.body);
  if(task.sourceWorkspace!==project.workspace||!editionCandidate(task))changed();
  return task;
}
function validProduction(tasks,task,manifest){
  const production=tasks.filmStatus(task.id,{forReview:task.status==='failed'});
  const destinations=task.status==='failed'?[manifest.exportPath,...task.filmActions
    .filter(action=>action.kind==='recastRetake'&&action.exportPath).map(action=>action.exportPath)]:[production.exportPath];
  if(!editionAvailable(task,production)||production.timelineSha256!==task.recastStoryboard.timelineSha256||
      production.output?.timelineSha256!==production.timelineSha256||
      !destinations.some(path=>production.output.path===filmProjectPath(task,path))||
      filmArtifactFileStatus(production.output,{cache:tasks.filmFileCache})!=='available')changed();
  return production;
}
export function verifyManifest(task,manifest,raw){
  const previews=manifest.shots.map(shot=>{
    const preview=manifest.previews.find(p=>p.id===shot.id);
    if(!preview)changed();
    return digest(bytes(task,preview.path,30*1024*1024));
  });
  if(digest(JSON.stringify([digest(raw),task.recastStoryboard.timelineSha256,...previews]))!==task.recastStoryboard.manifestSha256)changed();
}

export async function editionSource(tasks,projects,input,{discard=false}={}){
  const {expectedProject,manifestSha256}=input;
  const board=await recastStoryboard(tasks,projects,{expectedProject});
  projects.validateExpected(expectedProject);
  if(board.manifestSha256!==manifestSha256)changed();
  if(!board.canCreateEdition||!board.recastMode||discard&&board.stage!=='ready')throw Error('recast_revision_unavailable');
  const project=projects.store.active(board.projectId);
  const selected=uploads(projects,project);
  const current={sourceWorkspace:selected.root};
  const raw=bytes(current,canonical);
  const rawSha=digest(raw);
  verifyManifest({...current,recastStoryboard:board},JSON.parse(raw),raw);
  const stored=project.recastPreparation;
  const receipt=stored.nextEdition?.manifestSha256===rawSha?stored.nextEdition:stored;
  const {nextEdition,editionRequest,...base}=receipt;
  if(base.inputKey!==selected.key)changed();

  // The first fork snapshots even legacy boards that have no per-version
  // storyboard.json. The archive file itself is written at publication time.
  const draft=board.stage==='ready';
  const taskId=input.taskId??(!discard&&editionRequest?.taskId||board.taskId||board.edition?.parentTaskId);
  const task=completed(tasks,taskId,project);
  const active=board.taskId===taskId;
  const record=readJson(privateFile(projects,project.id,task.recastStoryboard.manifestSha256));
  if(!active&&(!hex(record?.rawSha)||record.base?.inputKey!==selected.key))changed();
  const source=active?raw:bytes(task,'analysis/.recast-history/'+record.rawSha+'.json');
  if(!active&&digest(source)!==record.rawSha)changed();
  const manifest=JSON.parse(source);
  if(manifest.version!==task.filmProduction.version||manifest.timelinePath!==task.filmProduction.timelinePath)changed();
  const production=validProduction(tasks,task,manifest);
  const timelineBytes=bytes(task,manifest.timelinePath);
  if(digest(timelineBytes)!==task.recastStoryboard.timelineSha256)changed();
  const timeline=JSON.parse(timelineBytes);
  const template=selected.args.template;
  const origins=record?.origins;
  if(task.recastStoryboard.parentTaskId&&!origins)changed();
  const pending=!discard&&savedDraft(projects,project.id,editionRequest,draft&&base.edition);
  const binding={taskId,runId:task.runId,filmRevision:production.revision,outputSha256:production.output.sha256};
  const parentBase=active?base:record.base;
  const parent={manifest,timeline,production,root:selected.root};
  const parentKey=task.recastStoryboard.manifestSha256;
  function checkSource(){
    const now=completed(tasks,taskId,project);
    if(draft&&filmByVersion(tasks.db,project.id,board.version))changed();
    if(now.status!==task.status||now.runId!==task.runId||now.filmRevision!==task.filmRevision||
      now.recastStoryboard.manifestSha256!==parentKey||digest(bytes(current,canonical))!==rawSha||
      digest(bytes(task,manifest.timelinePath))!==task.recastStoryboard.timelineSha256)changed();
  }
  async function verify(){
    checkSource();
    const latest=validProduction(tasks,task,manifest);
    if(latest.output.sha256!==binding.outputSha256||latest.shots.some((shot,i)=>
      shot.recordId!==production.shots[i].recordId||shot.artifact?.sha256!==production.shots[i].artifact?.sha256))changed();
    verifyManifest(task,manifest,source);
    for(const shot of manifest.shots)if(shot.firstFrame)checkFilmFirstFrame(task,shot);
    await validateRecastSources(task,tasks.recastSignal);
    checkSource();
  }
  function saveBase(){
    if(!active)return;
    saveJson(privateFile(projects,project.id,parentKey),{...record,rawSha,base});
  }
  return {board,project,selected,task,binding,base,rawSha,parentBase,source,parent,parentKey,origins,template,checkSource,verify,saveBase,
    ...(pending?.taskId===task.id?{initialEdits:pending.edits}:{})};
}

function savedDraft(projects,id,request,edition){
  const key=request?.key??edition?.key;
  return key&&readJson(privateFile(projects,id,'draft-'+key));
}

function editionHistory(tasks,projects,project,board){
  const history=[];
  const rows=tasks.db.prepare(`SELECT id FROM background_task WHERE json_extract(body,'$.projectId')=?
    AND json_type(body,'$.recastStoryboard')='object' AND json_extract(body,'$.status') IN ('completed','failed')
    AND json_extract(body,'$.closure.status') IS NULL ORDER BY rowid DESC`).all(project.id);
  for(const {id} of rows){
    try{
      const task=completed(tasks,id,project);
      if(id!==board.taskId&&!readJson(privateFile(projects,project.id,task.recastStoryboard.manifestSha256))?.rawSha)continue;
      const status=tasks.filmStatus(id,task.status==='failed'?{forReview:true}:{verify:false});
      if(editionAvailable(task,status))history.push({taskId:id,version:status.version,outputSha256:status.output.sha256,
        ...(status.shots?.some(s=>s.kind==='generate')?{videoModel:recastTaskModel(task)}:{})});
    }catch{ /* A missing historical output does not prevent editing another edition. */ }
  }
  return history;
}

export async function editionOptions(tasks,projects,input){
  if(input?.historyOnly===true){
    checkInput(input,['historyOnly']);
    const board=await recastStoryboard(tasks,projects,{expectedProject:input.expectedProject});
    projects.validateExpected(input.expectedProject);
    if(!board.recastMode||!board.edition||board.manifestSha256!==input.manifestSha256)changed();
    return {history:editionHistory(tasks,projects,projects.store.active(board.projectId),board)};
  }
  checkInput(input,['taskId']);
  const context=await editionSource(tasks,projects,input);
  const {project,binding,parent:{manifest,timeline},template,origins,initialEdits}=context;
  const history=editionHistory(tasks,projects,project,context.board);
  const shots=manifest.shots.map((shot,i)=>{
    const {id,label}=shot,segment=timeline.segments[i],origin=origins?.[id];
    const frames=segment.outFrame-segment.inFrame;
    const direct=segment.source.path===template;
    return {id,label,frames,caption:segment.caption,overlay:!!segment.overlay,template:direct,
      canMotion:Boolean(shot.firstFrame||origin?.firstFrame||segment.source.shotId),
      templateStart:origin?.startFrame??(direct?segment.source.startFrame:undefined)??segment.inFrame,
      templateFrames:origin?.frames??frames};
  });
  const audio=timeline.audio;
  return {...binding,version:manifest.version,history,shots,fps:manifest.target.fps,initialEdits,
    audioLabel:audio==='mute'?'静音':audio?.path??'各段素材音轨'};
}

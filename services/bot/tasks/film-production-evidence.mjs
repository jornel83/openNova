import {createHash} from 'node:crypto';
import {constants,realpathSync,statSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {isAbsolute,relative,resolve,sep} from 'node:path';
import {readPreviewBytes} from '../images/preview.mjs';

const signatureKeys=['size','ino','mtimeMs','ctimeMs'];
const sameFile=(stat,version)=>signatureKeys.every(key=>stat[key]===version?.[key]);
const digestOk=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
// Each explicit new take receives its own output directory. Scope-only
// changes leave the list of inputs for this edition untouched.
function takeSignature(shots){
  return createHash('sha256').update(JSON.stringify(shots.map(s=>[s.id,s.kind,s.outputDir]))).digest('hex');
}

export function initFilmEvidence(db){
  db.exec(`CREATE TABLE IF NOT EXISTS film_production_review (
    task_id TEXT NOT NULL, subject TEXT NOT NULL, sha256 TEXT NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY(task_id,subject,sha256))`);
}

// The video tool has already probed the actual published output. Capture its file
// identity before the model can report, fail or start another run.
export async function verifyFilmExport(task,plan,result){
  const root=realpathSync(task.sourceWorkspace||task.cwd);
  if(!plan.exportPath||result.status!=='completed'||!result.path)throw Error('film_export_receipt_invalid');
  const path=resolve(root,plan.exportPath),local=relative(root,path);
  if(!local||local==='..'||local.startsWith('..'+sep)||isAbsolute(local)||path!==result.path||
      realpathSync(path)!==path||!path.toLowerCase().endsWith('.mp4'))throw Error('film_export_receipt_invalid');
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=await file.stat();
    if(!stat.isFile()||!stat.size||stat.size!==result.size_bytes)throw Error('film_export_receipt_invalid');
    const hash=createHash('sha256');
    for await(const chunk of file.createReadStream({autoClose:false}))hash.update(chunk);
    if(realpathSync(path)!==path||!sameFile(statSync(path),stat))throw Error('film_artifact_changed');
    const version=Object.fromEntries(signatureKeys.map(key=>[key,stat[key]]));
    const {duration,width,height,fps,has_audio}=result.metadata??{};
    if(![duration,width,height,fps].every(n=>Number.isFinite(n)&&n>0))throw Error('film_export_receipt_invalid');
    const target=plan.target;
    const withinTarget=target?width===target.width&&height===target.height&&Math.abs(fps-target.fps)<0.01&&
      Math.abs(duration-target.duration)<=1/target.fps+0.001:null;
    return {path,size:stat.size,sha256:hash.digest('hex'),version,metadata:{duration,width,height,fps,has_audio},withinTarget,
      ...(plan.shots?{takeSignature:takeSignature(plan.shots)}:{})};
  }finally{await file.close();}
}

function exportStatus(output){
  try{
    if(realpathSync(output.path)!==output.path||!sameFile(statSync(output.path),output.version))return 'changed';
    if(output.withinTarget===null)return 'unverified';
    return output.withinTarget?'available':'mismatch';
  }catch(error){return error.code==='ENOENT'||error.code==='ENOTDIR'?'missing':'changed';}
}

// Historical imports supply the original decision ID and quote. UI/user actions
// also bind acceptance to a specific digest: replacing the MP4 clears acceptance
// for the new version without erasing the earlier decision.
export function recordFilmReview(db,{taskId,shotId,recordId,sha256,sourceId,quote,at=Date.now()}){
  if(!taskId||!digestOk(sha256)||!sourceId||typeof quote!=='string'||!quote.trim()||quote.length>2000)throw Error('invalid_film_review');
  const subject=shotId?'shot:'+shotId:'export';
  const review={status:'accepted',sha256,sourceId,quote,at,...(shotId&&recordId?{recordId}:{})};
  db.prepare('INSERT OR IGNORE INTO film_production_review(task_id,subject,sha256,body) VALUES(?,?,?,?)')
    .run(taskId,subject,sha256,JSON.stringify(review));
}

export function enrichFilmStatus(db,task,status,timeline){
  const hasTable=name=>db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const reviews=hasTable('film_production_review')&&db.prepare(
    'SELECT body FROM film_production_review WHERE task_id=? AND subject=? AND sha256=?');
  function attachReview(artifact,subject,sha256){
    const row=reviews?.get(task.id,subject,sha256);
    if(row){
      const {status,at,recordId}=JSON.parse(row.body);
      artifact.review={status,at,sha256,...(recordId?{recordId}:{})};
    }
  }
  for(const shot of status.shots){
    if(shot.fileStatus==='available'&&shot.artifact?.sha256)attachReview(shot,'shot:'+shot.id,shot.artifact.sha256);
  }
  // The scheduler can be initialized before the video service has opened its tables.
  if(!hasTable('task_video_action'))return status;
  const row=db.prepare(`SELECT json_extract(body,'$.result.filmExport') AS receipt,
    json_extract(body,'$.createdAt') AS editStarted,json_extract(body,'$.finishedAt') AS finishedAt FROM task_video_action
    WHERE json_extract(body,'$.taskId')=? AND json_extract(body,'$.name')='video_edit'
    AND json_extract(body,'$.status')='settled' AND json_extract(body,'$.result.status')='completed'
    AND json_type(body,'$.result.filmExport')='object' ORDER BY rowid DESC LIMIT 1`).get(task.id);
  if(row){
    status.output=JSON.parse(row.receipt);
    status.output.readyAt=row.finishedAt??status.output.version?.mtimeMs??row.editStarted??task.createdAt??0;
    status.outputStatus=exportStatus(status.output);
    if(status.outputStatus==='available'){
      if(status.output.takeSignature){
        if(status.output.takeSignature!==takeSignature(status.shots))status.outputStatus='outdated';
      }else if(task.filmAttempts?.length){
        // Older exports lack a take signature. A retry with no job, or a job
        // first submitted after this edit, could not have supplied its footage.
        const retried=new Set(task.filmAttempts.map(attempt=>attempt.shotId));
        const lookup=hasTable('task_video_remote')&&db.prepare("SELECT json_extract(body,'$.createdAt') AS at FROM task_video_remote WHERE id=?");
        for(const shot of status.shots.filter(s=>retried.has(s.id))){
          const created=shot.recordId&&lookup?.get(shot.recordId)?.at;
          if(!shot.recordId||(Number.isFinite(created)&&Number.isFinite(row.editStarted)&&created>row.editStarted)){
            status.outputStatus='outdated';break;
          }
          if(!Number.isFinite(created)||!Number.isFinite(row.editStarted))status.outputStatus='unverified';
        }
      }
      if(status.output.timelineSha256){
        if(!status.timelineSha256)status.outputStatus='unverified';
        else if(status.output.timelineSha256!==status.timelineSha256)status.outputStatus='outdated';
      }else if(task.filmProduction?.timelinePath){
        if(!timeline)status.outputStatus='unverified';
        else if(Number.isFinite(row.editStarted)&&timeline.mtime>row.editStarted)status.outputStatus='outdated';
      }
      if(status.outputStatus==='available')attachReview(status.output,'export',status.output.sha256);
    }
  }
  return status;
}

export function acceptFilmArtifact(tasks,projectId,{id,shotId,sha256,sourceId,quote}){
  const task=tasks.row('task',id);
  if(!projectId||task.projectId!==projectId)throw Error('project_task_mismatch');
  tasks.assertOpen(task);
  const status=tasks.filmStatus(id),shot=shotId&&status?.shots.find(item=>item.id===shotId);
  const artifact=shotId?shot?.artifact:status?.output;
  const fileStatus=shotId?shot?.fileStatus:status?.outputStatus;
  if(!artifact||!digestOk(sha256)||artifact.sha256!==sha256||fileStatus!=='available')throw Error('film_artifact_changed');
  recordFilmReview(tasks.db,{taskId:id,shotId,recordId:shot?.recordId,sha256,sourceId,quote});
  tasks.changed(task);
  return tasks.filmStatus(id);
}

// The human-readable prefix uses a short digest. Persist and compare the full
// verified reference so an acknowledged message can be replayed after replacement.
export function filmShotFeedback({tasks,projects,prior,expectedProject,filmShot,text}){
  const keys=['taskId','version','shotId','sha256'];
  if(!filmShot||typeof filmShot!=='object'||Array.isArray(filmShot)||
      Object.keys(filmShot).some(key=>!keys.includes(key))||
      keys.some(key=>typeof filmShot[key]!=='string'||!filmShot[key].trim()||filmShot[key].length>128)||
      !digestOk(filmShot.sha256)||typeof text!=='string'||!text.trim())throw Error('invalid_request');
  if(!projects||!expectedProject?.projectId)throw Error('project_state_changed');
  const {taskId,version,shotId,sha256}=filmShot;
  if(prior){
    const state=projects.state();
    if(state.focus!=='work'||state.projectId!==expectedProject.projectId||prior.entryProject?.projectId!==state.projectId)throw Error('project_task_mismatch');
    if(!prior.filmShot||keys.some(key=>prior.filmShot[key]!==filmShot[key]))throw Error('request_conflict');
  }else{
    const state=projects.validateExpected(expectedProject),task=tasks.row('task',taskId);
    if(state.focus!=='work'||task.projectId!==state.projectId)throw Error('project_task_mismatch');
    tasks.assertOpen(task);
    if(!task.filmProduction||task.managementReview||task.parentTaskId||task.filmProduction.version!==version)throw Error('film_artifact_changed');
    const shot=tasks.filmStatus(taskId).shots.find(candidate=>candidate.id===shotId);
    if(shot?.fileStatus!=='available'||shot.artifact?.sha256!==sha256)throw Error('film_artifact_changed');
  }
  return filmFeedbackPrefix(filmShot)+text;
}

export function filmFeedbackPrefix({version,shotId,sha256}){
  return `关于 ${version} 的 ${shotId} 样片（文件版本 ${sha256.slice(0,12)}），我的修改意见：\n`;
}

export async function previewFilmArtifact(tasks,{id,sha256,shotId}){
  if(!digestOk(sha256))throw Error('film_artifact_changed');
  const status=tasks.filmStatus(id);
  if(shotId!==undefined){
    const shot=status.shots.find(item=>item.id===shotId);
    if(shot?.kind!=='generate'||shot.fileStatus!=='available'||shot.artifact?.sha256!==sha256)throw Error('film_artifact_changed');
    return tasks.video.preview(shot.sourceTaskId,shot.recordId,sha256);
  }
  if(status?.output?.sha256!==sha256||status.outputStatus!=='available')throw Error('film_artifact_changed');
  return {bytes:await readPreviewBytes(status.output,'film_artifact_changed'),contentType:'video/mp4'};
}

import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstatSync,realpathSync} from 'node:fs';
import {basename,join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {ROOT} from '../../runtime/sources.mjs';
import {videoConfigHash} from '../skills/video.mjs';
import {filmArtifactFileStatus,filmProjectPath,readFilmReceipt} from './film-production.mjs';
import {recordFilmReview} from './film-production-evidence.mjs';
import {projectDecision} from './film-production-history.mjs';

function row(db,table,id) {
  const value=db.prepare(`SELECT body FROM ${table} WHERE id=?`).get(id);
  return value&&JSON.parse(value.body);
}

function probeLocalFile(path) {
  // Invoke only the local metadata reader, which is shared with normal Spark delivery.
  const probe='import sys,json; from pathlib import Path; sys.path.insert(0,sys.argv[1]); from tools.video.tool import probe_video; print(json.dumps(probe_video(Path(sys.argv[2]), local_mp4=True)))';
  const metadata=JSON.parse(execFileSync('python3',['-I','-B','-c',probe,ROOT,path],{timeout:30000,encoding:'utf8'}));
  if(![metadata.duration,metadata.width,metadata.height,metadata.fps].every(n=>Number.isFinite(n)&&n>0))throw Error('film_download_invalid_video');
  return metadata;
}

function ownedAttempt(db,taskId,shotId) {
  const task=row(db,'background_task',taskId);
  const shot=task?.filmProduction?.shots.find(s=>s.id===shotId);
  if(task?.closure?.status||shot?.kind!=='generate'||!shot.outputDir)throw Error('film_download_shot_mismatch');
  const project=row(db,'opennova_project',task.projectId);
  if(!project||realpathSync(project.workspace)!==realpathSync(task.sourceWorkspace??task.cwd))throw Error('film_download_project_mismatch');
  const dir=filmProjectPath(task,shot.outputDir);
  const recordId='video-'+createHash('sha256').update(dir).digest('hex');
  const record=row(db,'task_video_remote',recordId);
  // The CLI journal for a hybrid take signs only its clean source. A manual
  // download reconciliation must never publish that file as the final shot.
  if(!record?.autoGenerate||record.overlayDigest||record.id!==recordId||record.taskId!==taskId||record.outputDir!==dir||!record.remoteTaskId||
      record.provider!=='minimax-h3-veda'||record.model!==record.provider||shot.model!==record.model)throw Error('film_download_attempt_mismatch');
  const run=row(db,'background_run',record.runId);
  const action=row(db,'task_video_action',record.generationActionId);
  if(run?.taskId!==taskId||run.projectId!==task.projectId||action?.name!=='video_generate'||action.status!=='settled'||
      action.taskId!==taskId||action.runId!==run.id||action.videoRecordId!==record.id||
      action.result?.task_id!==record.remoteTaskId||action.result.videoRecordId!==record.id||action.result.output_dir!==dir)throw Error('film_download_action_mismatch');
  if(record.following||!['running','pending','queued','processing','submitted','succeeded'].includes(record.remoteStatus)||
      db.prepare("SELECT 1 FROM task_video_action WHERE json_extract(body,'$.videoRecordId')=? AND json_extract(body,'$.status')='running'").get(recordId))throw Error('film_download_attempt_busy');
  return {task,shot,record,action};
}

function acceptedDownload(db,task,shot,record,decisionId) {
  const {filename,remoteTaskId}=record;
  if(typeof filename!=='string'||filename!==basename(filename)||!filename.toLowerCase().endsWith('.mp4'))throw Error('film_download_filename_mismatch');
  const file=join(shot.outputDir,filename);
  const read=name=>readFilmReceipt(filmProjectPath(task,join(shot.outputDir,name))).value;
  const receipt=read('task.json'),journal=read('generate.json');
  if(receipt.id!==remoteTaskId||receipt.status!=='succeeded'||receipt.provider!==record.provider||
      journal.task_id!==remoteTaskId||journal.filename!==filename||videoConfigHash(read('config.json'))!==record.configHash)throw Error('film_download_receipt_mismatch');
  const path=filmProjectPath(task,file);
  const artifact={name:filename,path,size:lstatSync(path).size,sha256:receipt.sha256};
  if(filmArtifactFileStatus(artifact)!=='available')throw Error('film_download_file_changed');
  const decision=projectDecision(db,task.projectId,decisionId);
  const request=row(db,'records',decision.sourceRequestId);
  const answer=decision.source.quote.trim().replace(/^「[^」\n]+」[：:]\s*/u,'');
  const accepted=answer.match(/^(?:我)?(?:确认)?(?:认可|接受)\s*([A-Za-z0-9_-]+)\s*(?:的)?(?:原版试样|原版样片|样片|原片|镜头)?[。！!]?$/u);
  if(accepted?.[1]!==shot.id||request.input.trim()!==decision.source.quote.trim()||!Number.isFinite(decision.createdAt)||
      decision.createdAt<record.createdAt||![file,remoteTaskId,artifact.sha256].every(value=>decision.text.includes(value)))throw Error('film_download_review_mismatch');
  return {decision,artifact};
}

/** Reconcile a previously downloaded Spark take in a quiescent workbench. Never starts a host or contacts a provider. */
export function syncFilmDownload(db,{taskId,shotId,decisionId},{apply=false}={}) {
  db.exec(apply?'BEGIN IMMEDIATE':'BEGIN');
  try {
    const {task,shot,record,action}=ownedAttempt(db,taskId,shotId);
    const {decision,artifact}=acceptedDownload(db,task,shot,record,decisionId);
    const metadata=probeLocalFile(artifact.path);
    if(filmArtifactFileStatus(artifact)!=='available')throw Error('film_download_file_changed');
    if(record.artifact&&(record.artifact.path!==artifact.path||record.artifact.sha256!==artifact.sha256||record.artifact.size!==artifact.size))throw Error('film_download_artifact_conflict');
    const reviewRow=db.prepare('SELECT body FROM film_production_review WHERE task_id=? AND subject=? AND sha256=?').get(taskId,'shot:'+shotId,artifact.sha256);
    const review=reviewRow&&JSON.parse(reviewRow.body);
    if(review&&(review.status!=='accepted'||review.recordId&&review.recordId!==record.id))throw Error('film_download_review_mismatch');
    const {result}=action;
    if(result.status==='succeeded'&&(result.sha256!==artifact.sha256||result.path!==artifact.path||result.size_bytes!==artifact.size))throw Error('film_download_artifact_conflict');
    const receiptCurrent=record.remoteStatus==='succeeded'&&!!record.artifact&&result.status==='succeeded'&&
      Number.isFinite(record.deliveredAt)&&!record.resumeIntent&&!record.waitingTimedOut&&
      isDeepStrictEqual(result.metadata,metadata)&&result.artifacts?.some(a=>a.path===artifact.path&&a.sha256===artifact.sha256&&a.size===artifact.size);
    if(apply&&!receiptCurrent) {
      const at=Date.now();
      Object.assign(record,{remoteStatus:'succeeded',artifact,following:false,resumeIntent:false,nextPollAt:null,waitingTimedOut:false,lastError:null,
        deliveredAt:at,updatedAt:at,downloadSync:{decisionId,at,previousStatus:record.remoteStatus}});
      action.result={task_id:record.remoteTaskId,output_dir:record.outputDir,videoRecordId:record.id,status:'succeeded',
        path:artifact.path,size_bytes:artifact.size,sha256:artifact.sha256,metadata,artifacts:[artifact]};
      action.finishedAt=at;
      db.prepare('UPDATE task_video_remote SET body=? WHERE id=?').run(JSON.stringify(record),record.id);
      db.prepare('UPDATE task_video_action SET body=? WHERE id=?').run(JSON.stringify(action),action.id);
    }
    if(apply&&!review)recordFilmReview(db,{taskId,shotId,recordId:record.id,sha256:artifact.sha256,sourceId:decisionId,quote:decision.source.quote,at:decision.createdAt});
    db.exec('COMMIT');
    return {changed:apply&&(!receiptCurrent||!review),alreadySynchronized:receiptCurrent&&!!review,shotId,remoteTaskId:record.remoteTaskId,
      artifact,metadata,decisionId,acceptedAt:review?.at??decision.createdAt};
  } catch(error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

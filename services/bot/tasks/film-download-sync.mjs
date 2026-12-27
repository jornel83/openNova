import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstatSync,realpathSync} from 'node:fs';
import {basename,dirname,join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {ROOT} from '../../runtime/sources.mjs';
import {isHappyWanModel,sparkVeda} from '../aesthetic-video-models.mjs';
import {videoConfigHash} from '../skills/video.mjs';
import {approvedHappyWanConfig,filmArtifactFileStatus,filmPlanFingerprint,filmProjectPath,isCurrentFilmVideo,readFilmReceipt} from './film-production.mjs';
import {recordFilmReview} from './film-production-evidence.mjs';
import {projectDecision} from './film-production-history.mjs';

function row(db,table,id) {
  const value=db.prepare(`SELECT body FROM ${table} WHERE id=?`).get(id);
  return value&&JSON.parse(value.body);
}

function probeLocalFile(path,cloud) {
  // Reuse the CLI's local probe and exact journal serialization. The frozen
  // first-frame path is data for the fingerprint, never a path to open here.
  const probe=`import sys,json
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from tools.video.tool import probe_video, generation_fingerprint
from tools.video.happywan import valid_workspace
binding=json.load(sys.stdin)
metadata=probe_video(Path(sys.argv[2]), local_mp4=True)
valid=not binding or (valid_workspace(binding['workspace']) and generation_fingerprint(binding['config'],binding['hashes'])==binding['fingerprint'])
print(json.dumps([metadata,valid]))`;
  const [metadata,valid]=JSON.parse(execFileSync('python3',['-I','-B','-c',probe,ROOT,path],
    {timeout:30000,encoding:'utf8',input:JSON.stringify(cloud??null)}));
  if(!valid||cloud&&!isDeepStrictEqual(metadata,cloud.metadata))throw Error('film_download_receipt_mismatch');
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
      shot.model!==record.model||(isHappyWanModel(shot.model)?
        !task.recastStoryboard||record.provider!=='bailian'||record.route==='hybrid'||!isCurrentFilmVideo(db,task,record):
        record.provider!==sparkVeda.id||record.model!==record.provider))throw Error('film_download_attempt_mismatch');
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
  const receipt=read('task.json'),journal=read('generate.json'),config=read('config.json');
  if(receipt.id!==remoteTaskId||receipt.status!=='succeeded'||receipt.provider!==record.provider||
      journal.task_id!==remoteTaskId||journal.filename!==filename)throw Error('film_download_receipt_mismatch');
  const path=filmProjectPath(task,file);
  const artifact={name:filename,path,size:lstatSync(path).size,sha256:receipt.sha256};
  let cloud;
  if(record.provider==='bailian'){
    // Bailian task.json identifies the remote job. Only generate.json binds
    // that job to the bytes published by the CLI and their measured format.
    const approved=approvedHappyWanConfig(task,shot),frame=shot.firstFrame.sha256;
    const frozen=config.first_frame_path,proof=journal.artifact;
    if(receipt.model!==record.model||proof?.task_id!==remoteTaskId||proof.size_bytes!==artifact.size||
        typeof frozen!=='string'||basename(frozen)!==frame+'.png'||!/^first-frame-[a-zA-Z0-9]{6}$/.test(basename(dirname(frozen)))||
        !isDeepStrictEqual(config,{...approved,first_frame_path:frozen})||videoConfigHash(approved)!==record.configHash||
        filmPlanFingerprint([[approved.first_frame_path,frame]])!==record.referenceDigest)throw Error('film_download_receipt_mismatch');
    artifact.sha256=proof.sha256;
    cloud={config,hashes:{[frozen]:frame},fingerprint:journal.fingerprint??null,workspace:receipt.workspace_id??null,metadata:proof.metadata};
  }else if(videoConfigHash(config)!==record.configHash)throw Error('film_download_receipt_mismatch');
  if(filmArtifactFileStatus(artifact)!=='available')throw Error('film_download_file_changed');
  const decision=projectDecision(db,task.projectId,decisionId);
  const request=row(db,'records',decision.sourceRequestId);
  const answer=decision.source.quote.trim().replace(/^「[^」\n]+」[：:]\s*/u,'');
  const accepted=answer.match(/^(?:我)?(?:确认)?(?:认可|接受)\s*([A-Za-z0-9_-]+)\s*(?:的)?(?:原版试样|原版样片|样片|原片|镜头)?[。！!]?$/u);
  if(accepted?.[1]!==shot.id||request.input.trim()!==decision.source.quote.trim()||!Number.isFinite(decision.createdAt)||
      decision.createdAt<record.createdAt||![file,remoteTaskId,artifact.sha256].every(value=>decision.text.includes(value)))throw Error('film_download_review_mismatch');
  return {decision,artifact,cloud};
}

/** Reconcile a previously downloaded take in a quiescent workbench. Never starts a host or contacts a provider. */
export function syncFilmDownload(db,{taskId,shotId,decisionId},{apply=false}={}) {
  db.exec(apply?'BEGIN IMMEDIATE':'BEGIN');
  try {
    const {task,shot,record,action}=ownedAttempt(db,taskId,shotId);
    const {decision,artifact,cloud}=acceptedDownload(db,task,shot,record,decisionId);
    const metadata=probeLocalFile(artifact.path,cloud);
    if(filmArtifactFileStatus(artifact)!=='available')throw Error('film_download_file_changed');
    if(record.artifact&&(record.artifact.path!==artifact.path||record.artifact.sha256!==artifact.sha256||record.artifact.size!==artifact.size))throw Error('film_download_artifact_conflict');
    const reviewRow=db.prepare('SELECT body FROM film_production_review WHERE task_id=? AND subject=? AND sha256=?').get(taskId,'shot:'+shotId,artifact.sha256);
    const review=reviewRow&&JSON.parse(reviewRow.body);
    if(review&&(review.status!=='accepted'||review.recordId&&review.recordId!==record.id))throw Error('film_download_review_mismatch');
    const {result}=action;
    if(result.status==='succeeded'&&(result.sha256!==artifact.sha256||result.path!==artifact.path||result.size_bytes!==artifact.size))throw Error('film_download_artifact_conflict');
    const receiptCurrent=record.remoteStatus==='succeeded'&&!!record.artifact&&result.status==='succeeded'&&
      Number.isFinite(record.deliveredAt)&&!record.resumeIntent&&!record.waitingTimedOut&&!record.resumeCode&&
      isDeepStrictEqual(result.metadata,metadata)&&result.artifacts?.some(a=>a.path===artifact.path&&a.sha256===artifact.sha256&&a.size===artifact.size);
    if(apply&&!receiptCurrent) {
      const at=Date.now();
      Object.assign(record,{remoteStatus:'succeeded',artifact,following:false,resumeIntent:false,nextPollAt:null,waitingTimedOut:false,lastError:null,
        deliveredAt:at,updatedAt:at,downloadSync:{decisionId,at,previousStatus:record.remoteStatus}});
      delete record.resumeCode;
      delete record.followFailures;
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

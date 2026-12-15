// Only the host publishes the edition. An encoder orphaned by a hard restart
// can finish its private candidate, but cannot replace or create the final MP4.
import {createHash} from 'node:crypto';
import {closeSync,constants,fstatSync,linkSync,lstatSync,mkdirSync,mkdtempSync,openSync,readSync,realpathSync,rmdirSync,unlinkSync} from 'node:fs';
import {basename,dirname,join,relative} from 'node:path';
import {filmProjectPath} from './film-production.mjs';
import {verifyFilmExport} from './film-production-evidence.mjs';

function destination(task,run){
  if(!run.filmEditPlan||run.taskId!==task.id||task.filmProduction.exportPath!==run.filmEditPlan.config.output)
    throw Error('film_export_receipt_invalid');
  return filmProjectPath(task,run.filmEditPlan.config.output);
}

export function allocateFilmCandidate(task,run){
  const target=destination(task,run),parent=dirname(target);
  mkdirSync(parent,{recursive:true});
  if(realpathSync(parent)!==parent)throw Error('film_path_changed');
  const dir=mkdtempSync(join(parent,'.opennova-edit-'+run.id+'-'));
  return join(dir,'candidate.mp4');
}

export function discardFilmCandidate(path){
  if(!path)return;
  try{if(realpathSync(dirname(path))!==dirname(path))return;}catch{return;}
  try{unlinkSync(path);}catch(error){if(error.code!=='ENOENT')return;}
  try{rmdirSync(dirname(path));}catch{} // A still-exiting encoder may own a work directory.
}

export async function preparePublication(task,run,candidate,result){
  const plan={...task.filmProduction,exportPath:relative(task.sourceWorkspace??task.cwd,candidate)};
  const receipt=await verifyFilmExport(task,plan,result);
  if(!receipt.withinTarget)throw Error('film_export_spec_mismatch');
  receipt.timelineSha256=run.filmEditPlan.timelineSha256;
  return {receipt,device:lstatSync(candidate).dev};
}

function verifyRecoveredBytes(path,receipt){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const hash=createHash('sha256'),buffer=Buffer.allocUnsafe(256*1024);
    if(!fstatSync(fd).isFile())throw Error('film_artifact_changed');
    let n;
    while((n=readSync(fd,buffer,0,buffer.length,null))>0)hash.update(buffer.subarray(0,n));
    if(hash.digest('hex')!==receipt.sha256)throw Error('film_artifact_changed');
  }finally{closeSync(fd);}
}

export function publishFilmCandidate(task,run,proof,{recover=false}={}){
  const {receipt,device}=proof,target=destination(task,run),candidate=receipt.path;
  if(receipt.timelineSha256!==run.filmEditPlan.timelineSha256||basename(candidate)!=='candidate.mp4'||
      dirname(dirname(candidate))!==dirname(target)||!basename(dirname(candidate)).startsWith('.opennova-edit-'+run.id+'-'))
    throw Error('film_export_receipt_invalid');
  const same=stat=>stat?.isFile()&&stat.dev===device&&stat.ino===receipt.version.ino&&
    stat.size===receipt.size&&stat.mtimeMs===receipt.version.mtimeMs;
  let existing=lstatSync(target,{throwIfNoEntry:false});
  if(existing&&!same(existing))throw Error('film_output_occupied');
  if(!existing){
    if(recover&&(task.runId!==run.id||!task.filmProduction.scope?.allowEdit||task.assignmentVersion!==run.assignmentVersion||
        task.stopIntent||task.closure||['paused','cancelled','cancelling','pausing'].includes(task.status)))
      throw Error('video_cancelled');
    if(realpathSync(candidate)!==candidate||!same(lstatSync(candidate)))throw Error('film_artifact_changed');
    if(recover)verifyRecoveredBytes(candidate,receipt);
    try{linkSync(candidate,target);} // Exclusive publication on the target volume.
    catch(error){if(error.code==='EEXIST')throw Error('film_output_occupied');throw error;}
  }else if(recover){
    verifyRecoveredBytes(target,receipt);
  }
  if(!same(lstatSync(target)))throw Error('film_artifact_changed');
  const pending=lstatSync(candidate,{throwIfNoEntry:false});
  if(!pending||same(pending))discardFilmCandidate(candidate);
  existing=lstatSync(target); // Unlinking the other hard link changes ctime.
  if(!same(existing))throw Error('film_artifact_changed');
  const version={...receipt.version,ctimeMs:existing.ctimeMs};
  return {status:'completed',path:target,metadata:receipt.metadata,size_bytes:receipt.size,filmExport:{...receipt,path:target,version},
    artifacts:[{name:basename(target),path:target,size:receipt.size,sha256:receipt.sha256}]};
}

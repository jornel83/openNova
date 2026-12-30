/** Read-only verification of ordinary chat picture history after a remount.
 * No file identity, approval or receipt is migrated by this check. */
import {createHash} from 'node:crypto';
import {realpathSync,statSync} from 'node:fs';
import {join,relative} from 'node:path';
import {readChatImage} from '../projects/chat-images.mjs';
import {ordinaryImageTurn} from './chat-image-drafts.mjs';
import {checkedMediaFile,projectPath} from './generator.mjs';
import {hasSparkImageJob} from './providers.mjs';

export const directoryError='image_reference_directory_unverified';
export const historyError='image_reference_history_unverified';
const changed='image_reference_file_changed';
const requireEvidence=(condition,code=historyError)=>{if(!condition)throw Error(code);};
const hash=data=>createHash('sha256').update(data).digest('hex');
const versionKeys=['ino','size','mtimeMs','ctimeMs'];
const suffix={'image/png':'.png','image/jpeg':'.jpg','image/webp':'.webp'};

// A file or database read may also fail because the volume is unavailable
// or access is denied. Only report loss/change when we have that evidence.
export function referenceReadError(error){
  const definite=['ENOENT','ENOTDIR','ELOOP'].includes(error.code)||
    ['chat_image_not_found','chat_image_changed','image_file_changed','invalid_project_media_path',
      'image_reference_changed'].includes(error.message);
  return Error(definite?changed:historyError);
}

export function directoryProof(workspace){
  try{
    const stat=statSync(workspace);
    requireEvidence(stat.isDirectory()&&realpathSync(workspace)===workspace,directoryError);
    return [stat.dev,stat.ino,stat.birthtimeMs];
  }catch{throw Error(directoryError);}
}

// A true result is a demand for additional evidence, never authorization.
export function requiresRemountProof(saved,live){
  requireEvidence([saved,live].every(p=>Array.isArray(p)&&p.length===3&&Number.isSafeInteger(p[0])&&p[0]>=0&&
    Number.isSafeInteger(p[1])&&p[1]>0&&Number.isFinite(p[2])&&p[2]>0)&&
    saved[1]===live[1]&&saved[2]===live[2],directoryError);
  return saved[0]!==live[0];
}

function checkUpload(ops,request,ref,path){
  const source=ops.request(ref.sourceRequestId??request.id);
  requireEvidence(ordinaryImageTurn(source)&&source.status==='completed'&&source.projectId===request.projectId&&
    source.sessionId===request.sessionId&&source.binding.cwd===request.binding.cwd&&
    (!source.binding.sessionId||source.binding.sessionId===source.sessionId));
  const image=source.images?.find(item=>item.id===ref.id);
  requireEvidence(image&&ref.projectId===request.projectId&&
    ['projectId','name','sha256','bytes','contentType'].every(key=>image[key]===ref[key])&&
    ref.id==='img-'+hash(JSON.stringify([ref.projectId,ref.name,ref.sha256]))&&ref.path===path);
  let original;
  try{original=readChatImage(ops,ref.projectId,ref.id);}catch(error){throw referenceReadError(error);}
  requireEvidence(original.contentType===ref.contentType&&original.bytes.length===ref.bytes&&
    hash(original.bytes)===ref.sha256,changed);
}

export function verifyHistoryFiles(ops,projects,slot,entries,live){
  const {workspace,projectId}=slot;
  const project=projects.store.get(projectId);
  requireEvidence(project.status==='active'&&project.workspace===workspace,directoryError);
  // Deduplicate only within this synchronous check. Every async boundary
  // reads the files again, including the results between two edits.
  const checked=new Map();
  function file(path,version,sha256,bytes){
    requireEvidence(version&&versionKeys.every(k=>Number.isFinite(version[k]))&&version.ino>0&&
      version.size===bytes&&/^[a-f0-9]{64}$/.test(sha256)&&projectPath(workspace,path)===path);
    let actual=checked.get(path);
    if(!actual){
      try{actual=checkedMediaFile(path,64*1024*1024);}catch(error){throw referenceReadError(error);}
      checked.set(path,actual);
    }
    requireEvidence(actual.sha256===sha256&&versionKeys.every(k=>version[k]===actual.version[k]),changed);
  }
  for(const [index,{row,plan,request}] of entries.entries()){
    const {artifact:a,file:output,inputs,imagePlan}=row;
    const {envelope}=plan,refs=plan.method==='redraw'?[]:plan.refs;
    requireEvidence(row.phase==='committed'&&row.operationId===row.id&&row.fileValidation?.status==='passed'&&
      row.generation?.status==='succeeded'&&(row.generation.provider!=='spark'||hasSparkImageJob(row.generation))&&
      a.projectId===projectId&&a.requestId===request.id&&
      output?.imageOperationId===row.id&&output.artifactId===a.id&&output.projectId===projectId&&
      output.path===a.path&&output.sha256===a.sha256&&!output.invalid&&
      versionKeys.every(k=>output[k]===a.version?.[k]));
    file(a.path,a.version,a.sha256,a.bytes);
    requireEvidence(envelope?.tool==='image_generate'&&envelope.arguments.outputPath===a.path&&
      envelope.arguments.provider===row.generation.provider&&envelope.arguments.model===row.generation.model&&
      envelope.arguments.mode===row.generation.mode&&envelope.arguments.size===row.generation.size&&
      imagePlan.sourceId===plan.sourceId&&imagePlan.referenceChoice===plan.referenceChoice&&
      (!plan.referenceChoice||plan.referenceChain)&&Array.isArray(inputs)&&inputs.length===refs.length&&
      Array.isArray(envelope.arguments.references)&&envelope.arguments.references.length===refs.length);
    for(const [i,ref] of refs.entries()){
      const input=inputs[i],shown=imagePlan.refs[i];
      // Old review repairs bound only the operation ID, path and digest.
      // The immediately linked completed parent owns that exact file version.
      const parent=plan.sourceId&&plan.sourceId===ref.operationId?entries[index+1]?.row:undefined;
      if(plan.sourceId)requireEvidence(parent&&parent.id===plan.sourceId&&parent.artifact.path===ref.path&&
        parent.artifact.sha256===ref.sha256&&parent.imagePlan?.repairId===row.id);
      const bytes=ref.bytes??parent?.artifact.bytes;
      requireEvidence(input?.path===ref.path&&input.sha256===ref.sha256&&
        (input.bytes===undefined||input.bytes===bytes)&&shown.sha256===ref.sha256);
      if(ref.attachment){
        requireEvidence(Object.hasOwn(suffix,ref.contentType)&&!ref.operationId);
        checkUpload(ops,request,ref,join(workspace,'.chat-'+row.id+'-'+i+suffix[ref.contentType]));
      }else{
        requireEvidence(shown.path===relative(workspace,ref.path));
        if(ref.referenceId){
          const item=projects.store.reference(ref.referenceId);
          requireEvidence(item?.projectId===projectId&&item.path===ref.path&&item.status==='active'&&
            item.revision===ref.referenceRevision);
        }
        if(ref.slot){
          const history=ops.get('social-images-'+projectId),round=history.rounds?.[ref.slot.group-1];
          const candidate=round?.candidates?.find(c=>c.index===ref.slot.index-1);
          requireEvidence(history.projectId===projectId&&round?.id===ref.slot.id&&candidate?.status==='ready'&&
            candidate.file?.sha256===ref.sha256&&projectPath(workspace,candidate.file.path)===ref.path);
        }
      }
      file(ref.path,ref.version??parent?.artifact.version,ref.sha256,bytes);
    }
  }
  requireEvidence(!requiresRemountProof(live,directoryProof(workspace)),directoryError);
}

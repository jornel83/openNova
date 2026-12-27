import {createHash} from 'node:crypto';
import {realpathSync,statSync} from 'node:fs';
import {extname,isAbsolute,relative,sep} from 'node:path';
import {maxDeliveryMediaBytes,resolveDeliveries,resolveDelivery} from './deliveries.mjs';
import {acceptDeliveryVersions,priorDeliveryAction} from './delivery-decisions.mjs';
import {pdfExcerpt} from '../desktop/pdf-evidence.mjs';
import {officeExcerpt} from '../desktop/office-evidence.mjs';
import {readPreviewBytes} from '../images/preview.mjs';
import {filmArtifactFileStatus} from '../tasks/film-production.mjs';

const mime=new Map(Object.entries({
  '.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif','.pdf':'application/pdf',
  '.mp4':'video/mp4','.m4v':'video/mp4','.webm':'video/webm','.mov':'video/quicktime',
  '.mp3':'audio/mpeg','.wav':'audio/wav','.m4a':'audio/mp4','.aac':'audio/aac','.flac':'audio/flac','.ogg':'audio/ogg',
}));
const textFile=new Set('.md .txt .csv .tsv .log .diff .patch .json .jsonl .js .mjs .cjs .ts .tsx .jsx .py .sh .bash .zsh .yaml .yml .toml .xml .html .css .scss .c .h .cpp .hpp .rs .go .java .swift .sql .rb .php'.split(' '));
const textResult=text=>({bytes:Buffer.from(text),contentType:'text/plain; charset=utf-8'});
const validString=(v,n)=>typeof v==='string'&&v.length>0&&v.length<=n&&v.trim()===v&&!/[\u0000-\u001f]/.test(v);
const requestFields={
  '/delivery-preview':['id','version','projectId','expectedProject'],
  '/delivery-open':['id','version','expectedProject','actionId','reveal'],
  '/delivery-apply':['id','version','expectedProject','actionId'],
  '/delivery-cancel':['id','version','expectedProject','actionId'],
  '/delivery-review-run':['id','version','expectedProject','actionId','decision','text'],
  '/delivery-answer':['id','version','expectedProject','actionId','text'],
  '/delivery-accept':['items','expectedProject','actionId'],
};
function reference(value){
  if(!validString(value?.id,400)||!validString(value?.version,400))throw Error('invalid_delivery_action');
  return {id:value.id,version:value.version};
}
function current(projects,expected){
  if(!expected)throw Error('project_state_changed');
  const state=projects.validateExpected(expected);
  if(state.focus!=='work')throw Error('project_state_changed');
  return state.projectId;
}
function inside(root,path){
  if(!root||!path)return false;
  try{const rel=relative(realpathSync(root),path);return !!rel&&rel!=='..'&&!rel.startsWith('..'+sep)&&!isAbsolute(rel);}catch{return false;}
}
function fileDescriptor({ops,tasks,projects},item,artifact,action){
  const source=item.source||{};
  if(source.type==='report'&&source.artifactId){
    const archive=tasks.reports.artifact({id:source.taskId,reportId:source.reportId,artifactId:source.artifactId});
    if(archive.sha256!==artifact?.sha256||!inside(tasks.reports.root,archive.path))throw Error('delivery_version_changed');
    if(action!=='open'&&action!=='preview'&&archive.sourcePath&&archive.sourceStatus!=='available')throw Error('delivery_version_changed');
    artifact=archive;
  }
  if(!artifact?.path)return;
  const roots=[projects.store.get(item.projectId).workspace];
  if(item.archived&&tasks?.reports?.root)roots.push(tasks.reports.root);
  if(source.type==='report'){
    roots.push(tasks.reports.root,tasks.root);
    // Prefer the still-matching original when opening. Historical cards refer
    // to the report archive, even if a newer file has the same name.
    if(action==='open'&&!item.archived&&artifact.sourceStatus==='available'&&
        roots.some(root=>inside(root,artifact.sourcePath))){
      artifact={...artifact,path:artifact.sourcePath};
    }
  }
  if(['task','task_media','video','film'].includes(source.type)){
    roots.push(tasks.root);
    const task=tasks.row('task',source.taskId);roots.push(task.cwd,task.sourceWorkspace);
  }
  if(!roots.some(root=>inside(root,artifact.path))){
    // A locally generated Word/PDF can be explicitly saved outside the project directory.
    // Its independent durable artifact receipt must also match the operation and hashed file.
    const r=source.type==='operation'&&ops.get(source.operationId);
    const doc=r?.operation==='document_generate'&&r.artifact?.id&&ops.get(r.artifact.id);
    if(doc?.kind!=='document_artifact'||doc.projectId!==item.projectId||doc.sha256!==artifact.sha256||
        (doc.path!==artifact.path&&doc.snapshotPath!==artifact.path))throw Error('delivery_version_changed');
  }
  const file={...artifact,size:artifact.size??artifact.bytes};
  if(!/^[a-f0-9]{64}$/.test(file.sha256)||!Number.isSafeInteger(file.size)||file.size<0)throw Error('delivery_version_changed');
  return file;
}
function checkAction(deps,ref,action,resolved){
  if(!resolved?.item||resolved.item.id!==ref.id||resolved.item.version!==ref.version)throw Error('delivery_version_changed');
  const {item}=resolved;
  if(!item.capabilities?.[action]){
    if(item.archived||item.supersededBy||item.status==='unavailable')throw Error('delivery_version_changed');
    throw Error('delivery_action_unavailable');
  }
  if(action==='accept'&&['film','proposal'].includes(item.source?.type))throw Error('delivery_action_unavailable');
  const file=fileDescriptor(deps,item,resolved.artifact,action);
  if(file&&action!=='preview'){
    if(filmArtifactFileStatus(file)!=='available')throw Error('delivery_version_changed');
    if(file.version){
      const current=statSync(file.path);
      if(['size','ino','mtimeMs','ctimeMs'].some(field=>file.version[field]!==current[field]))throw Error('delivery_version_changed');
    }
  }
  return {file,item};
}
function textExcerpt(bytes,ext){
  const limit=ext==='.csv'||ext==='.tsv'?8:64;
  let excerpt=bytes.subarray(0,24000).toString('utf8');
  if(excerpt.includes('\0'))throw Error('delivery_preview_unavailable');
  const lines=excerpt.split(/\r?\n/);
  excerpt=lines.slice(0,limit).join('\n').slice(0,6000);
  return excerpt+(lines.length>limit||bytes.length>24000||excerpt.length===6000?'\n…':'');
}
async function applyPatch(deps,body,projectId){
  const {ops,tasks,projects,events}=deps, ref=reference(body);
  if(!validString(body.actionId,180))throw Error('invalid_delivery_action');
  const fingerprint=JSON.stringify([projectId,'apply',ref.id,ref.version]);
  const old=priorDeliveryAction(ops.db,body.actionId,fingerprint);
  if(old?.status==='applied')return old;
  const resolved=resolveDelivery(deps,projectId,ref), {item}=resolved;
  const {taskId,patchRunId}=item.source;
  if(!patchRunId||item.kind!=='patch'||item.source.type!=='report')throw Error('delivery_action_unavailable');
  const args={id:taskId,runId:patchRunId};
  const actionId='patch-'+createHash('sha256').update(body.actionId).digest('hex');
  let revision=old?.revision;
  if(!revision){
    checkAction(deps,ref,'apply',resolved);
    const diff=await tasks.diff(args);
    if(diff?.empty||diff?.patchSha256!==ref.version)throw Error('delivery_version_changed');
    current(projects,body.expectedProject);
    revision=diff.revision;
    // Persist the reviewed revision before applying. After an interrupted response
    // the workspace journal determines whether the same action was dispatched.
    ops.db.prepare('INSERT INTO project_delivery_action VALUES(?,?,?)').run(body.actionId,fingerprint,JSON.stringify({status:'pending',revision}));
  }
  current(projects,body.expectedProject);
  const priorApplication=old&&tasks.detail?.(taskId)?.applications?.find(r=>r.actionId===actionId&&r.revision===revision);
  if(old&&!priorApplication)checkAction(deps,ref,'apply',resolved);
  const application=priorApplication??(await tasks.applyChanges({...args,actionId,revision})).application;
  if(application?.status!=='applied'||application.revision!==revision)throw Error('task_apply_unknown');
  const result={status:'applied',revision};
  ops.db.prepare('UPDATE project_delivery_action SET result=? WHERE action_id=? AND fingerprint=?').run(JSON.stringify(result),body.actionId,fingerprint);
  events?.publish('delivery.updated',{projectId});
  return result;
}
function taskAction(deps,body,projectId,action){
  const {tasks,ops}=deps,ref=reference(body);
  if(!validString(body.actionId,180))throw Error('invalid_delivery_action');
  const runReview=action==='review-run',decision=runReview?body.decision:action;
  if(runReview&&!['accept','request_changes'].includes(decision))throw Error('invalid_delivery_action');
  const text=body.text??(decision==='accept'?'用户在项目对话中验收本轮交付。':'');
  if(decision!=='cancel'&&(typeof text!=='string'||!text.trim()||text.length>4000))throw Error('invalid_delivery_action');
  const comment=decision==='cancel'?null:text.trim();
  const fingerprint=JSON.stringify([projectId,action,decision,ref.id,ref.version,comment]);
  const old=priorDeliveryAction(ops.db,body.actionId,fingerprint);
  if(old&&old.status!=='pending')return old;
  const capability=runReview?(decision==='accept'?'reviewAccept':'reviewReturn'):action;
  let binding=old?.binding;
  if(!binding){
    const {item}=checkAction(deps,ref,capability,resolveDelivery(deps,projectId,ref));
    const {taskId,runId,reportId,assignmentVersion}=item.source;
    if(!taskId||!runId||decision!=='cancel'&&(!reportId||item.source.type!=='report'||item.source.artifactId))throw Error('delivery_action_unavailable');
    binding={id:taskId,runId,...assignmentVersion?{assignmentVersion}:{},...reportId?{reportId}:{}};
    const task=tasks.row('task',taskId);
    if(task.projectId!==projectId||task.runId!==runId||
        assignmentVersion!==undefined&&assignmentVersion!==(task.assignmentVersion??1))throw Error('task_run_changed');
    ops.db.prepare('INSERT INTO project_delivery_action VALUES(?,?,?)').run(body.actionId,fingerprint,JSON.stringify({status:'pending',binding}));
  }
  let status;
  if(decision!=='cancel'){
    const key='review-'+createHash('sha256').update(body.actionId).digest('hex');
    const args={...binding,action:decision,text:comment,actionId:key};
    const applied=old&&tasks.supervisor.history(binding.id).find(r=>r.projectId===projectId&&r.fingerprint===JSON.stringify(args));
    if(old&&!applied)checkAction(deps,ref,capability,resolveDelivery(deps,projectId,ref));
    status=applied?.status??tasks.review(args,{trustedNativeSpecAnswer:action==='answer'}).decision.status;
  }else{
    // A retry after cancellation may arrive while another run is already active.
    const run=tasks.row('run',binding.runId);
    if(run.taskId!==binding.id)throw Error('task_run_changed');
    if(['cancelling','cancelled'].includes(run.status))status=run.status;
    else{
      if(old)checkAction(deps,ref,capability,resolveDelivery(deps,projectId,ref));
      status=tasks.cancel(binding.id,binding.runId).task.status;
    }
  }
  const result={status};
  ops.db.prepare('UPDATE project_delivery_action SET result=? WHERE action_id=? AND fingerprint=?').run(JSON.stringify(result),body.actionId,fingerprint);
  return result;
}

// Host-only descriptor for a short-lived same-origin media URL. The HTTP
// handler checks this exact file identity again on every range request.
export function resolveDeliveryMedia(deps,body){
  if(!validString(body?.projectId,128)||Object.keys(body).some(key=>!['id','version','projectId'].includes(key)))
    throw Error('invalid_delivery_action');
  const ref=reference(body);
  const {item,file}=checkAction(deps,ref,'preview',resolveDelivery(deps,body.projectId,ref));
  const contentType=mime.get('.'+item.format);
  if(!file||!['video','audio'].includes(item.kind)||!contentType?.startsWith(item.kind+'/')||
      file.size>maxDeliveryMediaBytes)throw Error('delivery_preview_unavailable');
  let stat;
  try{stat=statSync(file.path);}catch{throw Error('delivery_version_changed');}
  const {dev,ino,size,mtimeMs,ctimeMs}=stat;
  const version={dev,ino,size,mtimeMs,ctimeMs};
  if(file.version && typeof file.version==='object' &&
      Object.keys(version).some(key=>file.version[key]!==undefined && file.version[key]!==version[key]))
    throw Error('delivery_version_changed');
  if(filmArtifactFileStatus(file)!=='available')throw Error('delivery_version_changed');
  return {path:file.path,size,sha256:file.sha256,contentType,version};
}

export async function deliveryControl(path,deps,body){
  const {ops,projects,documents,events}=deps;
  if(!body||Object.keys(body).some(key=>!requestFields[path]?.includes(key)))throw Error('invalid_delivery_action');
  const expected=body.expectedProject;
  const scopedRead=path==='/delivery-preview'&&body.projectId!==undefined;
  if(scopedRead&&expected!==undefined)throw Error('invalid_delivery_action');
  const projectId=scopedRead?body.projectId:current(projects,expected);
  if(['/delivery-answer','/delivery-cancel','/delivery-review-run'].includes(path))return taskAction(deps,body,projectId,path.slice('/delivery-'.length));
  if(path==='/delivery-apply')return applyPatch(deps,body,projectId);
  const workspace=projects.store.get(projectId).workspace;
  const recheck=()=>{if(scopedRead){if(projects.store.get(projectId).workspace!==workspace)throw Error('project_state_changed');}else current(projects,expected);};
  if(path==='/delivery-accept'){
    if(!validString(body.actionId,180)||!Array.isArray(body.items)||body.items.length<1||body.items.length>50)throw Error('invalid_delivery_action');
    if(body.items.some(item=>!item||Object.keys(item).length!==2))throw Error('invalid_delivery_action');
    const items=body.items.map(reference),keys=items.map(item=>JSON.stringify(item)).sort();
    if(new Set(keys).size!==items.length)throw Error('invalid_delivery_action');
    const fingerprint=JSON.stringify([projectId,'accept',keys]);
    const prior=priorDeliveryAction(ops.db,body.actionId,fingerprint);
    if(prior)return prior;
    const resolved=resolveDeliveries(deps,projectId,items);
    items.forEach((ref,i)=>checkAction(deps,ref,'accept',resolved[i]));
    current(projects,expected);
    const result=acceptDeliveryVersions(ops.db,projectId,items,body.actionId,fingerprint);
    events?.publish('delivery.updated',{projectId});
    return result;
  }
  const ref=reference(body),action=path==='/delivery-open'?'open':'preview';
  if(action==='open'&&(!validString(body.actionId,180)||body.reveal!==undefined&&typeof body.reveal!=='boolean'))throw Error('invalid_delivery_action');
  const {file}=checkAction(deps,ref,action,resolveDelivery(deps,projectId,ref));
  if(!file)throw Error('delivery_preview_unavailable');
  recheck();
  if(action==='open'){
    const id='delivery-open-'+createHash('sha256').update(body.actionId).digest('hex');
    const opened=await documents.open({id,path:file.path},{
      selectContext:false,allowVideo:true,revealUnsupported:true,reveal:body.reveal===true,
      deliveryVersion:JSON.stringify([projectId,ref.id,ref.version]),
    });
    if(opened.status!=='dispatched')throw Error(opened.error||'open_failed');
    return {status:opened.status};
  }
  const ext=file.format?'.'+file.format.toLowerCase():extname(file.name||file.path).toLowerCase();
  if(file.size>64*1024*1024)throw Error('delivery_preview_unavailable');
  // Do not execute source, HTML, macros or formulas in the web view.
  const bytes=await readPreviewBytes({...file,version:typeof file.version==='object'?file.version:undefined},'delivery_version_changed');
  let result;
  if(ext==='.pdf'){
    const excerpt=await pdfExcerpt(bytes);
    result=excerpt?textResult(excerpt):{bytes,contentType:'application/pdf'};
  }else if(mime.has(ext))result={bytes,contentType:mime.get(ext)};
  else if(ext==='.docx'||ext==='.xlsx')result=textResult(await officeExcerpt(bytes,ext.slice(1)));
  else if(textFile.has(ext))result=textResult(textExcerpt(bytes,ext));
  else throw Error('delivery_preview_unavailable');
  recheck();
  return result;
}

export function prepareDeliveryFeedback(deps,{expectedProject,deliveryRef,prior,input}){
  const ref=reference(deliveryRef);
  if(Object.keys(deliveryRef).length!==2||typeof input!=='string'||!input.trim())throw Error('invalid_delivery_action');
  const projectId=current(deps.projects,expectedProject);
  let title,context;
  if(prior){
    if(prior.deliveryRef?.id!==ref.id||prior.deliveryRef?.version!==ref.version)throw Error('request_conflict');
    title=prior.deliveryTitle;context=prior.deliveryContext;
  }else{
    const {item,file}=checkAction(deps,ref,'feedback',resolveDelivery(deps,projectId,ref));
    title=String(item.title||'项目交付').slice(0,240);
    context={kind:item.kind,source:item.source,...(file?{file:{path:file.path,sha256:file.sha256}}:{})};
  }
  return {ref,title,context,text:`关于「${title}」（交付版本 ${ref.version.slice(0,16)}），我的修改意见：\n${input}`};
}

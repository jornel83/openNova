/** Trust user-bound references, never arbitrary paths suggested by a tool. */
import {createHash} from 'node:crypto';
import {constants,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,extname,join,relative} from 'node:path';
import {readChatImage} from '../projects/chat-images.mjs';
import {inspectStill} from './ai-edit-files.mjs';
import {ordinaryImageTurn} from './chat-image-drafts.mjs';
import {deniesPastPicture,pictureIntent,verifyContinuity} from './chat-image-lineage.mjs';
import {referenceReadError} from './chat-image-evidence.mjs';
export {directoryProof} from './chat-image-evidence.mjs';
import {projectPath,checkedMediaFile} from './generator.mjs';
import {sensitiveBrief,socialMentions} from './social-image-spec.mjs';
import {excludedSocialSource,missingSocialSlot,suggestSocialTarget,socialEditRequest} from './social-image-target.mjs';

const mb=1024*1024;
const mime={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp'};
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const check=(ok,message='image_reference_changed')=>{if(!ok)throw Error(message);};
const image=path=>typeof path==='string'&&Object.hasOwn(mime,extname(path).toLowerCase());
const required=()=>{throw Error('edit_reference_required');};
const get=(ops,id,kind)=>{
  const value=ops.db.prepare('SELECT body FROM records WHERE id=? AND kind=?').get(id,kind);
  return value&&JSON.parse(value.body);
};
function social(ops,projectId){
  const workflow=get(ops,'social-images-'+projectId,'social_image');
  return workflow?.projectId===projectId?workflow.rounds:[];
}
function validPath(cwd,raw){
  const path=projectPath(cwd,raw);
  check(image(path)&&!relative(cwd,path).split('/').some(v=>v.startsWith('.')||v.includes('\\'))&&
    !/^social-image/i.test(basename(path)),'invalid_image_references');
  return path;
}
function attachment(ops,projectId,file){
  check(file.projectId===projectId);
  let original;
  try{original=readChatImage(ops,projectId,file.id);}catch(error){throw referenceReadError(error);}
  const {bytes,contentType}=original;
  check(bytes.length===file.bytes&&digest(bytes)===file.sha256&&contentType===file.contentType);
  return bytes;
}
function match(file,actual){
  check(!file.sha256||file.sha256===actual.sha256);
  const version=file.version??file;
  for(const key of ['ino','ctimeMs','mtimeMs','size'])if(version[key]!==undefined)check(actual.version[key]===version[key]);
}
function checkFile(file){
  let actual;
  try{
    actual=checkedMediaFile(file.path,20*mb);
    match(file,actual);
  }catch(error){throw referenceReadError(error);}
  return actual;
}
// A revoked upload cannot be revived by naming its path. Only ordinary
// project pictures can be selected by name. Protected originals have a
// separate consent and revocation flow in the image editor.
function checkScope(ops,projects,projectId,file,turn){
  if(file.slot){
    const rounds=social(ops,projectId),r=rounds[file.slot.group-1];
    const c=r?.candidates.find(v=>v.index===file.slot.index-1);
    const workspace=projects.store.get(projectId).workspace;
    check(r&&r.id===file.slot.id&&c?.status==='ready'&&c.file&&validPath(workspace,c.file.path)===file.path&&
      c.file.sha256===file.sha256&&(c.file.ino===undefined||c.file.ino===(file.ino??file.version?.ino))&&
      (file.slot.selected===undefined||(r.selected??null)===file.slot.selected));
  }
  if(file.referenceId){
    const ref=projects.store.reference(file.referenceId);
    check(ref?.projectId===projectId&&ref.status==='active'&&ref.path===file.path&&ref.revision===file.referenceRevision);
  }
  if(file.operationId){
    const old=get(ops,file.operationId,'tool');
    check(old?.projectId===projectId&&old.status==='completed'&&old.operation==='image_generate'&&
      !old.imagePlan?.revoked&&!old.supersededBy&&old.artifact?.path===file.path&&old.artifact?.sha256===file.sha256);
    if(turn?.sessionId||old.requestId){
      const origin=get(ops,old.requestId,'request');
      check(ordinaryImageTurn(origin)&&origin.status==='completed'&&origin.projectId===projectId&&
        origin.sessionId===turn?.sessionId&&origin.binding.cwd===turn?.binding?.cwd);
    }
  }
}
function previous(ops,projectId,sessionId){
  const rows=ops.db.prepare("SELECT body FROM records WHERE kind='tool' AND json_extract(body,'$.operation')='image_generate' AND json_extract(body,'$.status')='completed' AND json_extract(body,'$.projectId')=? ORDER BY rowid DESC");
  for(const {body} of rows.iterate(projectId)){
    const row=JSON.parse(body);
    const source=row.requestId?get(ops,row.requestId,'request'):undefined;
    if(source?.sessionId===sessionId&&(!sessionId||source.projectId===projectId))return row;
  }
}
function socialSources(ops,projectId,text){
  const rounds=social(ops,projectId);
  if(!rounds?.length)return;
  const pick=suggestSocialTarget(text,rounds,true);
  const targets=pick?.targets??(pick?.target?[pick.target]:[]);
  if(!targets.length)required();
  return targets.map(({group,index,file,uploaded})=>{
    const r=rounds[group-1],c=r?.candidates.find(v=>v.index===index-1);
    if(uploaded||!r||!c?.file||c.file.id!==file.id)required();
    return {...c.file,slot:{group,index,id:r.id,selected:r.selected??null},
      ...(r.prompt&&!sensitiveBrief.test(r.prompt)&&{history:r.prompt.slice(0,360).toWellFormed()})};
  });
}
function userPaths(cwd,text,proposed,registered){
  // Match whole paths before basenames, then keep the longest token at
  // each span. A name ending with another registered name grants only one.
  const spans=[];
  for(const path of new Set([...registered,...proposed])){
    const rel=relative(cwd,path);
    const forms=[path,rel,'./'+rel,...(registered.includes(path)?[basename(path)]:[])];
    for(const raw of new Set(forms)){
      if(!raw)continue;
      for(let i=text.indexOf(raw);i>=0;i=text.indexOf(raw,i+raw.length)){
        if(/[\w/\\.-]/.test(text[i-1]??'')||/[\w/\\.-]/.test(text[i+raw.length]??''))continue;
        spans.push({path,i,end:i+raw.length});
      }
    }
  }
  const named=[];
  for(const match of spans.sort((a,b)=>a.i-b.i||b.end-a.end)){
    const earlier=named.at(-1);
    if(earlier&&earlier.end>match.i){
      if(earlier.i===match.i&&earlier.end===match.end&&earlier.path!==match.path)required();
      continue;
    }
    named.push(match);
  }
  return [...new Set(named.map(x=>x.path))];
}

function boundFiles(ops,turn,input,cwd,request){
  const {input:text,projectId}=turn;
  const proposed=(input.references??[]).map(p=>validPath(cwd,p));
  if(excludedSocialSource(text))throw Error('image_authorization_required');
  const current=request.binding.context?.kind==='file'?request.binding.context.file:null;
  const currentImage=current&&image(current.path)&&!current.invalid;
  if(turn.images?.length){
    // Older chat tools sometimes echo the last automatically selected
    // output. Never add it to this turn's explicit attachment set.
    if(proposed.length){
      const old=currentImage&&current.imageOperationId&&get(ops,current.imageOperationId,'tool');
      check(proposed.length===1&&proposed[0]===current?.path&&old?.contextSelected&&old.projectId===projectId&&
        old.artifact?.path===current.path&&!userPaths(cwd,text,[],[current.path]).length,'invalid_image_references');
    }
    if(missingSocialSlot(text,turn.images.length))required();
    const {order,text:normalized}=socialMentions(text,turn.images);
    return {input:normalized,files:order.map(i=>({...turn.images[i],attachment:true}))};
  }
  const refs=request.fileReferences??request.binding.projectContext?.references??[];
  const registered=refs.filter(r=>image(r.path)&&(!r.projectId||r.projectId===projectId)).map(r=>r.path);
  if(currentImage&&current.imageOperationId)registered.push(current.path);
  const named=userPaths(cwd,text,proposed,registered);
  const pointing=/(?:上面|刚才|之前|当前|刚刚|上一|前一|这)(?:那|的|个|张|幅|版|个图|图片?|照片|海报)|(?:截断|截取了|截掉了|被裁|没显示全)/u.test(text);
  const numbered=/(?:第[一二三四\d]+[组张幅]|@?图[一二三四\d]+)/u.test(text);
  const intent=pictureIntent(text,input);
  const continuing=turn.sessionId&&['pose','original','unclear'].includes(intent);
  const edit=numbered||intent!=='new'&&
    (proposed.length>0||pointing||input.mode==='edit'||socialEditRequest(text)||continuing||intent==='local');
  if(edit&&deniesPastPicture(text))throw Error('image_authorization_required');
  let files=[];
  let lineage=false;
  if(named.length){
    files=named.map(path=>currentImage&&current.path===path&&current.imageOperationId?
      {...current,operationId:current.imageOperationId}:{path});
  }else if(edit){
    const latest=previous(ops,projectId,turn.sessionId);
    const rounds=social(ops,projectId);
    const candidate=rounds?.at(-1);
    const useSelection=candidate&&candidate.selected!=null&&
      !(currentImage&&current.imageOperationId&&latest?.id===current.imageOperationId&&latest.imagePlan);
    if((numbered||useSelection)&&rounds?.length)files=socialSources(ops,projectId,text);
    else if(currentImage){
      check(!current.projectId||current.projectId===projectId,'image_reference_project_mismatch');
      if(current.imageOperationId&&turn.sessionId){
        const operation=get(ops,current.imageOperationId,'tool');
        if(!operation?.requestId||get(ops,operation.requestId,'request')?.sessionId!==turn.sessionId)required();
      }
      files=[{...current,operationId:current.imageOperationId}];
      lineage=!!current.imageOperationId&&current.imageOperationId===latest?.id&&!!latest.contextSelected&&!!latest.imagePlan;
    }else if(latest?.artifact&&(!rounds?.length||latest.imagePlan)){
      files=[{...latest.artifact,operationId:latest.id}];
      lineage=!!latest.imagePlan;
    }else files=socialSources(ops,projectId,text);
    if(!files?.length&&input.mode==='create'&&!pointing&&!numbered&&!proposed.length&&intent==='pose')return {files:[],input:text};
    if(!files?.length||!lineage&&!rounds?.length&&missingSocialSlot(text,files.length))required();
  }
  files=files.map(f=>{
    const path=validPath(cwd,f.path);
    const ref=refs.find(r=>r.path===path);
    if(ref){
      check(!ref.projectId||ref.projectId===projectId,'image_reference_project_mismatch');
      check((!ref.status||ref.status==='active')&&(!ref.availability||ref.availability==='available'));
      return {...f,path,version:ref.version??f.version,referenceId:ref.id,referenceRevision:ref.revision};
    }
    return {...f,path};
  });
  // Tool arguments may repeat the same references in a different order.
  // Always preserve the user's order and refuse extra or missing identities.
  if(proposed.length)check(proposed.length===files.length&&new Set(proposed).size===files.length&&
    files.every(f=>proposed.includes(f.path)),'invalid_image_references');
  let normalized=files.reduce((value,f,i)=>value.replaceAll(f.path,'图'+(i+1)),text);
  if(numbered&&files.length&&files.every(f=>f.slot)){
    const rounds=social(ops,projectId);
    const byIndex=Array.from({length:Math.max(...files.map(f=>f.slot.index))});
    for(const file of files)byIndex[file.slot.index-1]=file;
    const mapped=socialMentions(normalized,byIndex,rounds);
    if(mapped.order.length!==files.length||mapped.order.some(i=>!byIndex[i]))required();
    files=mapped.order.map(i=>byIndex[i]);
    normalized=mapped.text;
  }
  return {files,input:normalized,lineage};
}

export async function captureImageSources({ops,projects,turn,input,request,signal,live}){
  const {projectId}=turn,cwd=request.binding.cwd;
  const {files,input:text,lineage}=boundFiles(ops,turn,input,cwd,request);
  check(!sensitiveBrief.test(text)&&files.length<=4,'invalid_image_arguments');
  const refs=[],history=[];
  let total=0;
  for(const [i,f] of files.entries()){
    live();
    const limit=(i?8:20)*mb;
    let bytes,source;
    if(f.attachment){
      bytes=attachment(ops,projectId,f);
      source={id:f.id,attachment:true,sourceRequestId:turn.id,projectId,sha256:f.sha256,name:f.name,bytes:f.bytes,contentType:f.contentType};
    }else{
      checkScope(ops,projects,projectId,f,turn);
      const {version,sha256}=checkFile(f);
      check(version.size<=limit,'invalid_image_references');
      bytes=readFileSync(f.path,{flag:constants.O_RDONLY|constants.O_NOFOLLOW});
      check(digest(bytes)===sha256);
      source={name:basename(f.path),path:f.path,version,sha256,bytes:version.size,contentType:mime[extname(f.path).toLowerCase()],
        slot:f.slot,referenceId:f.referenceId,referenceRevision:f.referenceRevision,operationId:f.operationId};
      if(f.history)history.push({group:f.slot.group,selected:f.slot.index,indices:[f.slot.index],prompt:f.history});
    }
    total+=bytes.length;
    check(bytes.length<=limit&&total<=64*mb,'invalid_image_references');
    const {width,height,mime:type}=await inspectStill(bytes,signal);
    live();
    check(type===source.contentType,'invalid_image_references');
    refs.push({...source,width,height});
  }
  return {text,refs,history,lineage};
}

export function verifyImageSources(ops,projects,slot){
  if(slot.refs.length&&!slot.sourceId&&(deniesPastPicture(slot.text)||deniesPastPicture(slot.original))&&
     slot.refs.some(f=>!f.attachment||f.sourceRequestId!==slot.requestId))throw Error('image_authorization_required');
  verifyContinuity(ops,projects,slot);
  for(const f of slot.refs){
    if(f.attachment){
      const source=ops.request(f.sourceRequestId??slot.requestId);
      if(f.sourceRequestId&&f.sourceRequestId!==slot.requestId)
        check(ordinaryImageTurn(source)&&source.status==='completed'&&source.binding.cwd===slot.workspace);
      const original=source.images?.find(r=>r.id===f.id);
      check(source.projectId===slot.projectId&&source.sessionId===ops.request(slot.requestId).sessionId&&!source.shortVideoRef&&!source.computerOnly&&
        !['cancelled','failed','interrupted'].includes(source.status)&&
        original?.sha256===f.sha256&&original.projectId===slot.projectId);
      attachment(ops,slot.projectId,f);
      if(!f.path)continue;
    }
    checkScope(ops,projects,slot.projectId,f,ops.request(slot.requestId));
    check(projectPath(slot.workspace,f.path)===f.path);
    checkFile(f);
  }
}

export function stageChatImages(ops,slot){
  for(const [i,f] of slot.refs.entries()){
    if(!f.attachment||f.path)continue;
    const bytes=attachment(ops,slot.projectId,f);
    const suffix={'image/png':'.png','image/jpeg':'.jpg','image/webp':'.webp'}[f.contentType];
    check(suffix);
    const path=join(slot.workspace,'.chat-'+slot.operationId+'-'+i+suffix);
    writeFileSync(path,bytes,{flag:'wx',mode:0o600});
    Object.assign(f,{path,version:checkedMediaFile(path,8*mb).version});
    match(f,checkedMediaFile(path,8*mb));
  }
}
// Text redraw consent is limited to vision. Never stage a permanent
// generation input in the workspace or put its path into the job envelope.
export async function withVisionSources(ops,slot,describe){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'nova-chat-review-')));
  try{
    const refs=slot.refs.map((f,index)=>{
      if(!f.attachment)return f;
      const suffix={'image/png':'.png','image/jpeg':'.jpg','image/webp':'.webp'}[f.contentType];
      check(suffix);
      const path=join(dir,index+suffix);
      writeFileSync(path,attachment(ops,slot.projectId,f),{flag:'wx',mode:0o600});
      return {...f,path};
    });
    return await describe(refs);
  }finally{rmSync(dir,{recursive:true,force:true});}
}

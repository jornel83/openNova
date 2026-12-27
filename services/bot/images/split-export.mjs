/** Files belonging to a single image-editing batch. No inference or remote generation here. */
import {createHash,randomUUID} from 'node:crypto';
import {constants, lstatSync, linkSync, readFileSync, realpathSync, statSync, unlinkSync} from 'node:fs';
import {basename, dirname, extname, join} from 'node:path';
import {checkedMediaFile,projectPath} from './generator.mjs';
import {runImageGenerator} from './runner.mjs';
import {assertImageDirectory} from './image-directory.mjs';
import {verifyImageEditUpload} from '../projects/assets.mjs';

const mb=1024*1024;
const fail=()=>{throw Error('image_edit_source_changed');};
const identity=path=>{const {dev,ino}=statSync(path);return [dev,ino];};
const exists=path=>Boolean(lstatSync(path,{throwIfNoEntry:false}));

function verifySource(projects,w,g) {
  const path=projectPath(assertImageDirectory(projects,w),g.path);
  const ref=projects.store.reference(g.referenceId);
  verifyImageEditUpload(projects,ref);
  if(ref.projectId!==w.projectId||ref.status!=='active'||ref.path!==path||ref.source?.sha256!==g.sha256||
      checkedMediaFile(path,20*mb).sha256!==g.sha256)fail();
  return path;
}

function outputName(w,g,label,owned=[]) {
  const stem=Array.from(basename(g.name,extname(g.name)).normalize('NFC')
    .replace(/[/\\:\0-\x1f]/g,'_').replace(/^[.\s]+/,'')).slice(0,45).join('')||'图片';
  for(let i=0;i<10000;i++){
    const name=stem+'_'+label+(i?'_'+(i+1):'')+'.png';
    if(owned.includes(name)||!exists(join(w.directory,name)))return name;
  }
  throw Error('image_edit_name_taken');
}

function labels(plan) {
  if(plan.first==='before')return ['前状态','后状态'];
  if(plan.first==='after')return ['后状态','前状态'];
  const sides=plan.axis==='x'?['左图','右图']:['上图','下图'];
  if(plan.regions.length===1&&(plan.regions[0].left||plan.regions[0].top))return [sides[1]];
  return sides;
}

function validateArtifact(file,piece) {
  const info=checkedMediaFile(file,30*mb);
  if(info.sha256!==piece.sha256||info.version.ino!==piece.ino)fail();
  return info;
}

// Keep the same output names and operation IDs across a crash between publish and registration.
export function createSplitExporter({projects,home,ops,getRuntime,runner=runImageGenerator}) {
  const stateDir=join(realpathSync(home),'image-generations');
  async function execute(w,g,work,signal) {
    const sourcePath=verifySource(projects,w,g);
    const outputPath=projectPath(w.directory,work.path);
    const parent=dirname(outputPath);
    if(realpathSync(parent)!==parent)fail();
    const preview=!work.region;
    const args={action:preview?'image_preview':'crop_region',sourcePath,outputPath,
      ...(preview?{}:{region:work.region,maxBytes:30*mb})};
    const binding={projectId:w.projectId,requestId:work.requestId};
    const result=await runner({tool:'media_export',arguments:args,context:{
      workspace:w.directory,operationId:work.id,stateDir,binding,expectedReferenceHashes:{[sourcePath]:g.sha256},
      expectedOutputParentIdentity:identity(parent)}},{signal,snapshot:getRuntime?.(work.skillVersion)});
    signal.throwIfAborted();
    assertImageDirectory(projects,w);
    if(result.status!=='completed')throw Object.assign(Error(result.error?.code||'image_edit_export_failed'),
      {definitive:['failed','cancelled'].includes(result.status)});
    const a=result.artifact;
    if(result.tool!=='media_export'||result.operationId!==work.id||result.binding?.projectId!==w.projectId||
       result.binding?.requestId!==work.requestId||result.generation?.remoteCalls!==0||result.fileValidation?.status!=='passed'||
       a?.path!==outputPath||a.format!==(preview?'jpeg':'png')||!Number.isInteger(a.width)||!Number.isInteger(a.height)||
       a.width<=0||a.height<=0)throw Error('invalid_image_executor_receipt');
    const actual=checkedMediaFile(outputPath,preview?4*mb:30*mb);
    if(a.sha256!==actual.sha256||a.bytes!==actual.version.size)throw Error('invalid_image_executor_receipt');
    return {artifact:{...a,version:actual.version},result};
  }

  async function preview(w,g,signal) {
    const id='photo-'+randomUUID();
    const {artifact}=await execute(w,g,{id,requestId:w.requestId,path:'inputs/.'+id+'.jpg',skillVersion:w.skillVersion},signal);
    const bytes=readFileSync(artifact.path,{flag:constants.O_RDONLY|constants.O_NOFOLLOW});
    if(createHash('sha256').update(bytes).digest('hex')!==artifact.sha256||
      checkedMediaFile(artifact.path,4*mb).version.ino!==artifact.version.ino)fail();
    unlinkSync(artifact.path);
    g.width=artifact.sourceWidth;g.height=artifact.sourceHeight;
    return bytes;
  }

  async function savePieces(w,g,persist,signal) {
    const names=labels(g.plan);
    g.slots??=[];
    for(const [i,region] of g.plan.regions.entries()){
      signal.throwIfAborted();
      if(g.slots[i]?.piece){
        const p=g.slots[i].piece;
        validateArtifact(projectPath(w.directory,p.path),p);
        continue;
      }
      const label=names[i];
      const work=g.slots[i]??={id:'crop-'+randomUUID(),path:outputName(w,g,label),region,requestId:w.requestId,skillVersion:w.skillVersion};
      persist();
      const {artifact,result}=await execute(w,g,work,signal);
      const piece={label,path:work.path,name:work.path,width:artifact.width,height:artifact.height,
        sha256:artifact.sha256,ino:artifact.version.ino,operationId:work.id};
      ops.put({id:work.id,kind:'tool',operation:'media_export',operationId:work.id,imageEdit:true,
        projectId:w.projectId,requestId:work.requestId,status:'completed',description:'图片编辑 · '+label,
        createdAt:Date.now(),finishedAt:Date.now(),artifact,runtime:result.runtime,
        generation:result.generation,fileValidation:result.fileValidation,skillVersion:work.skillVersion});
      work.piece=piece;
      g.pieces=g.slots.map(s=>s?.piece).filter(Boolean);
      persist();
    }
  }
  return {preview,savePieces};
}

// Journal the two moves before touching either output. Exclusive links avoid overwriting
// unrelated files. On restart every step checks both file identity and original content.
export function prepareRelabel(w,g,first) {
  const next=labels({...g.plan,first}),owned=g.pieces.map(p=>p.path);
  g.moves=g.pieces.map((p,i)=>({from:p.path,to:outputName(w,g,next[i],owned),
    label:next[i],stage:'.nova-'+randomUUID()+'.png'}));
  g.plan.first=first;
}

export function applyRelabel(w,g,ops) {
  const file=name=>projectPath(w.directory,name);
  function matches(name,p) {
    const entry=lstatSync(file(name),{throwIfNoEntry:false});
    if(!entry||!entry.isFile()||entry.ino!==p.ino)return false;
    validateArtifact(file(name),p);return true;
  }
  for(const [i,m] of g.moves.entries()){
    const p=g.pieces[i];
    if(matches(m.stage,p)||matches(m.to,p))continue;
    if(!matches(m.from,p))fail();
    linkSync(file(m.from),file(m.stage));
  }
  // Hold both originals until all destinations are safe to publish.
  for(const [i,m] of g.moves.entries()){
    const p=g.pieces[i];
    if(m.from!==m.to&&matches(m.from,p)&&matches(m.stage,p))unlinkSync(file(m.from));
  }
  for(const [i,m] of g.moves.entries()){
    const p=g.pieces[i];
    if(!matches(m.to,p)){
      if(!matches(m.stage,p))fail();
      linkSync(file(m.stage),file(m.to));
    }
  }
  for(const [i,m] of g.moves.entries()){
    const p=g.pieces[i];
    if(matches(m.stage,p))unlinkSync(file(m.stage));
    const version=validateArtifact(file(m.to),p).version;
    const old=ops.get(p.operationId);
    if(old.projectId!==w.projectId||old.artifact?.sha256!==p.sha256)fail();
    ops.put({...old,description:'图片编辑 · '+m.label,artifact:{...old.artifact,path:file(m.to),version}});
    Object.assign(p,{label:m.label,path:m.to,name:m.to});
    g.slots[i].piece=p;
  }
  delete g.moves;
}

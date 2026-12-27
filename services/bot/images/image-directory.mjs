/** Durable directory bindings shared by image editing, AI edits and portrait projects. */
import {accessSync,constants,realpathSync,statSync} from 'node:fs';
import {checkedMediaFile,projectPath} from './generator.mjs';
import {verifyImageEditUpload} from '../projects/assets.mjs';

const mb=1024*1024;
const unavailable=()=>{throw Error('project_directory_unavailable');};
const changed=()=>{throw Error('image_edit_source_changed');};

export function bindImageDirectory(projects,projectId){
  const project=projects.store.active(projectId);
  const directory=project.workspace;
  if(project.sceneId!=='film'||project.recastMode||projects.availability(project)!=='available')unavailable();
  try{
    if(realpathSync(directory)!==directory)unavailable();
    const stat=statSync(directory);
    if(!stat.isDirectory())unavailable();
    return {projectId,directory,parent:[stat.dev,stat.ino],parentBirthtimeMs:stat.birthtimeMs};
  }catch{unavailable();}
}

function currentBinding(projects,w){
  const current=bindImageDirectory(projects,w.projectId);
  if(current.directory!==w.directory||!Array.isArray(w.parent)||w.parent.length!==2||
      !Number.isSafeInteger(w.parent[0])||w.parent[1]!==current.parent[1]||
      (w.parentBirthtimeMs!==undefined&&w.parentBirthtimeMs!==current.parentBirthtimeMs))unavailable();
  return current;
}

// In-flight work must never change its binding, including across awaits.
export function assertImageDirectory(projects,w){
  const current=currentBinding(projects,w);
  if(current.parent[0]!==w.parent[0])unavailable();
  return current.directory;
}

function verifyOriginals(projects,w){
  // AI edits from split photos keep a frozen copy because relabelling a pair
  // can move the original split file. The copy has no upload receipt of its own.
  const base=w.beauty?.base??w.rounds?.[0]?.original;
  if(w.parent&&!w.beauty&&base&&base.path==='inputs/ai-origin-'+base.sha256+'.png'){
    const file=checkedMediaFile(projectPath(w.directory,base.path),30*mb);
    if(file.sha256!==base.sha256)changed();
    return;
  }
  const sources=w.groups??[base];
  if(!sources.length||!sources[0])changed();
  const {groups}=bindImageFiles(projects,w.projectId,sources);
  if(w.groups&&groups.some((g,i)=>g.referenceId!==sources[i].referenceId))changed();
  if(w.beauty&&projects.store.reference(groups[0].referenceId).source.slot!=='beauty-base')changed();
}

// Only call on a freshly loaded workflow. macOS can renumber devices after
// reboot. Keep the previous binding intact until all evidence checks out.
// The next normal workflow transaction persists this, never a state read.
export function restoreImageDirectory(projects,w){
  // Some early Spark receipts predate parent tracking. Only recover these
  // with an independently registered upload, never from a loose copy.
  const legacy=w.parent===undefined&&w.parentBirthtimeMs===undefined&&w.rounds?.length;
  const current=legacy?bindImageDirectory(projects,w.projectId):currentBinding(projects,w);
  if(current.directory!==w.directory)unavailable();
  if(legacy||current.parent[0]!==w.parent[0]){
    try{verifyOriginals(projects,w);}
    catch(error){
      if(error.message==='project_directory_unavailable')throw error;
      changed();
    }
    assertImageDirectory(projects,current);
  }
  Object.assign(w,current);
}

export function bindImageFiles(projects,projectId,files) {
  if(!Array.isArray(files)||!files.length||files.length>20)throw Error('image_edit_invalid');
  const binding=bindImageDirectory(projects,projectId);
  const {directory}=binding;
  try {accessSync(directory,constants.W_OK);}catch{throw Error('project_directory_unavailable');}
  const refs=new Map(projects.store.references(projectId).filter(r=>r.source?.kind==='image_edit_upload')
    .map(r=>[r.path,r]));
  let total=0;
  const groups=files.map((file,index)=>{
    if(!file||typeof file.path!=='string'||!/^inputs\/[^/\\\0]+\.(?:png|jpe?g|webp)$/i.test(file.path))changed();
    const path=projectPath(directory,file.path),ref=refs.get(path);
    if(!ref||ref.projectId!==projectId||ref.source.sha256!==file.sha256||ref.availability!=='available')changed();
    verifyImageEditUpload(projects,ref);
    const actual=checkedMediaFile(path,20*mb);
    if(actual.sha256!==file.sha256)changed();
    total+=actual.version.size;
    if(total>128*mb)throw Error('image_edit_too_large');
    return {index,name:ref.title,path:file.path,referenceId:ref.id,sha256:actual.sha256,status:'pending',pieces:[]};
  });
  assertImageDirectory(projects,binding);
  return {...binding,groups};
}

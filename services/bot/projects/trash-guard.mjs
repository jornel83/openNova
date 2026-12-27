/** Resolve a host-owned project, never a path supplied by a delete request. */
import {existsSync,lstatSync,realpathSync} from 'node:fs';
import {homedir,tmpdir} from 'node:os';
import {dirname,isAbsolute,join,resolve,sep} from 'node:path';
import {ROOT} from '../../runtime/sources.mjs';
import {developmentProfile} from '../tasks/self-development.mjs';
import {installedSource} from './development.mjs';
import {DEFAULT_PROJECT_ID} from './store.mjs';

const protectedTarget=()=>{throw Error('project_delete_protected');};
const changed=()=>{throw Error('project_delete_changed');};
// APFS can resolve different case or Unicode spellings to the same directory.
const key=path=>resolve(path).normalize('NFC').toLowerCase();
const inside=(path,base)=>base===sep||path===base||path.startsWith(base+sep);
const overlaps=(a,b)=>inside(a,b)||inside(b,a);

// Keep the stored path as well as the resolved path. A missing archived
// workspace may still have an existing parent that is now a symlink.
function intersects(target,path){
  if(typeof path!=='string'||!isAbsolute(path))return false;
  if(overlaps(target,key(path)))return true;
  let parent=path;
  while(true){
    try{return overlaps(target,key(realpathSync.native(parent)+path.slice(parent.length)));}
    catch(error){
      if(!['ENOENT','ENOTDIR'].includes(error.code))protectedTarget();
      if(dirname(parent)===parent)return false;
      parent=dirname(parent);
    }
  }
}

function guardSystemPaths(target,managed){
  const user=key(realpathSync(homedir())),temporary=key(realpathSync(tmpdir()));
  if(/^\/[^/]*$|^\/(users|home|volumes)\/[^/]+$/.test(target)||
    /\.(app|payload)(\/|$)|\/(\.trash(es)?|\.git)(\/|$)/.test(target))protectedTarget();
  if((inside(target,'/users')||inside(target,'/home'))&&!inside(target,user)&&!inside(target,'/users/shared'))protectedTarget();
  // Block system trees, volume roots and temporary roots. Independent projects
  // underneath a temporary folder are ordinary project directories.
  if((inside(target,'/private')||inside(target,'/var'))&&
    !/^\/(?:private\/)?(?:tmp|var\/tmp|var\/folders\/[^/]+\/[^/]+\/t)\//.test(target))protectedTarget();
  if(['/applications','/library','/system','/usr','/opt','/bin','/sbin','/etc','/dev','/cores','/network']
    .some(base=>inside(target,base)))protectedTarget();
  if(inside(temporary,target)||inside(user,target))protectedTarget();
  if(!inside(target,user))return;
  const path=target.slice(user.length+1);
  if(/^(desktop|documents|downloads|movies|music|pictures|public|sites)$/.test(path)||
    /^(applications|\.local|\.ssh|\.config|\.codex)(\/|$)/.test(path))protectedTarget();
  // Managed workspaces live in Application Support. For external bindings,
  // permit individual cloud projects but never the cloud sync root itself.
  if(!managed&&/^library(\/|$)/.test(path)&&
    !/^library\/(mobile documents\/com~apple~clouddocs|cloudstorage\/[^/]+)\//.test(path))protectedTarget();
}

function guardPaths(store,project,directory){
  const target=key(directory),home=realpathSync(store.home),profile=dirname(home);
  guardSystemPaths(target,project.managedWorkspace);
  const sensitive=[ROOT,installedSource(home),store.workspace,
    ...['config','auth','accounts','application.lock','feature-upgrades','logs'].map(name=>join(profile,name))];
  if(!project.managedWorkspace)sensitive.push(home);
  if(sensitive.some(path=>intersects(target,path)))protectedTarget();

  // Updating a scene or directory can clear selfDevelopment on the current
  // row. Remember both the project identity and its historic source roots.
  const prior=store.db.prepare(`SELECT body FROM opennova_project_history WHERE entity_type='project'
    AND json_extract(body,'$.selfDevelopment')=1`).all().map(row=>JSON.parse(row.body));
  const others=store.list();
  const conflicts=other=>[...new Set([other.directory,other.workspace,other.legacyWorkspace])].some(path=>intersects(target,path));
  if(prior.some(p=>p.id===project.id||conflicts(p))||
    others.some(p=>(p.selfDevelopment||p.id===DEFAULT_PROJECT_ID)&&conflicts(p)))protectedTarget();
  // Older general-scene development runs predate the project flag. The host
  // recorded the exact checkout used to create their independent worktrees.
  if(store.hasTable('background_task')){
    const sources=store.db.prepare(`SELECT DISTINCT json_extract(body,'$.projectId') AS projectId,
      json_extract(body,'$.candidateReview.source') AS source FROM background_task
      WHERE json_extract(body,'$.selfDevelopment')=1`);
    for(const row of sources.iterate())if(row.projectId===project.id||intersects(target,row.source))protectedTarget();
  }
  // A moved checkout might be opened as an ordinary local project before
  // the installer hint has been refreshed. Never trust the project's name.
  for(let root=directory;root!==dirname(root);root=dirname(root)){
    if(!existsSync(join(root,'services/bot/web/workbench.jsx')))continue;
    try{developmentProfile(root,'development');}catch{continue;}
    protectedTarget();
  }
  if(others.some(p=>p.id!==project.id&&conflicts(p)))throw Error('project_delete_shared');
}

export function inspectTrashTarget(store,project){
  if(project.id===DEFAULT_PROJECT_ID||project.selfDevelopment)protectedTarget();
  if(!/^[\w-]{1,128}$/.test(project.id)||typeof project.managedWorkspace!=='boolean')changed();
  const managed=project.managedWorkspace;
  const location=managed?join(store.home,'projects',project.id,'workspace'):project.directory;
  if(typeof location!=='string'||!isAbsolute(location)||location!==resolve(location)||
    location!==project.workspace||managed&&project.directory!==null||/[\x00-\x1f]/.test(location))changed();
  let directory,expected,stat,parent;
  try{
    expected=managed?join(realpathSync(store.home),'projects',project.id,'workspace'):location;
    directory=realpathSync(location);
    stat=lstatSync(location,{bigint:true});
    parent=lstatSync(dirname(location),{bigint:true});
  }catch{throw Error('project_directory_unavailable');}
  if(directory!==expected||!stat.isDirectory()||!parent.isDirectory())changed();
  if(stat.dev!==parent.dev)protectedTarget();
  guardPaths(store,project,directory);
  return {directory,dev:String(stat.dev),ino:String(stat.ino),birthtimeNs:String(stat.birthtimeNs),
    parentDev:String(parent.dev),parentIno:String(parent.ino),parentBirthtimeNs:String(parent.birthtimeNs)};
}

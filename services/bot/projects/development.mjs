import {existsSync,lstatSync,readFileSync,realpathSync} from 'node:fs';
import {dirname,isAbsolute,join} from 'node:path';
import {requireDeveloperMode} from '../developer-mode.mjs';
import {ROOT} from '../../runtime/sources.mjs';
import {developmentProfile} from '../tasks/self-development.mjs';
import {git} from '../tasks/workspace.mjs';

// The installer records a local hint outside the signed program. Never search
// unrelated directories or use the app's embedded resources as the checkout.
export function installedSource(home){
  const file=join(dirname(home),'config','development-source.json');
  try{
    const stat=lstatSync(file);
    if(!stat.isFile()||stat.size>16384||realpathSync(file)!==file)return;
    const hint=JSON.parse(readFileSync(file,'utf8'));
    if(hint.version===1)return hint.source;
  }catch{} // Moved checkouts and older installs can be linked from the workbench.
}

// A normal local project can point at the same checkout, including via a
// symlink or a subdirectory. A project name alone never identifies our source.
export function isDevelopmentSource(directory,home){
  if(typeof directory!=='string'||!isAbsolute(directory))return false;
  let current;
  try{current=realpathSync(directory);}catch{return false;}
  const hint=home&&installedSource(home);
  let installed;
  if(typeof hint==='string'&&isAbsolute(hint))try{installed=realpathSync(hint);}catch{}
  for(;dirname(current)!==current;current=dirname(current)){
    if(current===installed||current===ROOT)return true;
    if(!existsSync(join(current,'services/bot/tasks/manager.mjs')))continue;
    try{developmentProfile(current,'development');return true;}catch{}
  }
  return false;
}

// ProjectService is also used with lightweight stores (e.g. feedback replay).
// Missing privilege is always standard mode, independently of the store type.
export function developmentLocked(store,project){
  return store.developerMode?.enabled!==true&&
    (project.selfDevelopment===true||isDevelopmentSource(project.directory??project.workspace,store.home));
}

export function assertProjectBinding(store,project){
  if(developmentLocked(store,project))throw Error('developer_mode_required');
}

async function checkout(directory){
  if(typeof directory!=='string'||!isAbsolute(directory)||/[\x00-\x1f]/.test(directory))return;
  try{
    const {source}=developmentProfile(directory,'development');
    if(/\.(app|payload)(\/|$)/i.test(source))return;
    const [top,head]=(await git(source,['rev-parse','--show-toplevel','--verify','HEAD^{commit}'],{timeout:5000})).trimEnd().split('\n');
    if(head&&realpathSync(top)===source)return source;
  }catch(error){
    // A missing Git executable or a timed-out check says nothing about the user's directory.
    if(error.syscall==='spawn git'||error.killed)throw Error('self_development_git_unavailable');
    // The marker files alone do not establish that this is a Git root.
  }
}

export async function openDevelopmentProject(projects,body,sourceRoot=ROOT){
  if(!body||!['local','opennova'].includes(body.kind)||
    Object.keys(body).some(key=>!['kind','actionId','revision','directory'].includes(key)))throw Error('invalid_project_action');
  const {kind,actionId,revision}=body;
  let {directory}=body;
  const selfDevelopment=kind==='opennova';
  if(selfDevelopment){
    requireDeveloperMode(projects.store.developerMode);
    if(directory!==undefined){
      // A manual selection is authoritative. A wrong choice must not silently
      // reopen another checkout.
      directory=await checkout(directory);
    }else{
      const {store}=projects;
      const previous=store.list({includeArchived:false}).filter(p=>p.sceneId==='development'&&p.selfDevelopment);
      directory=await checkout(installedSource(store.home))||await checkout(sourceRoot);
      if(!directory){
        for(const project of previous){
          const candidate=await checkout(project.directory);
          if(!candidate)continue;
          if(directory&&directory!==candidate)throw Error('self_development_source_required');
          directory=candidate;
        }
      }
    }
    if(!directory)throw Error('self_development_source_required');
  }else if(typeof directory!=='string'||!isAbsolute(directory)){
    throw Error('invalid_project_directory');
  }
  return projects.openDevelopment({actionId,revision,directory,selfDevelopment});
}

/** Resolve task paths without confusing a default cwd with an access boundary. */
import {existsSync,realpathSync,statSync} from 'node:fs';
import {dirname,isAbsolute,relative,resolve,sep} from 'node:path';
import {homedir} from 'node:os';
import {inside} from './workspace.mjs';
import {hasFullFilesystemAccess} from './execution.mjs';

export {hasFullFilesystemAccess} from './execution.mjs';

// Match fs-local's user-supplied home prefix. A literal directory named '~'
// remains accessible through './~'. Frozen document paths never expand.
export function homePrefixed(value){
  return value==='~'||value.startsWith('~/')||(process.platform==='win32'&&value.startsWith('~\\'));
}

function assertPhysicalBoundary(root,path){
  // Harness resolves '..' after following symlinks on POSIX. Keep the spelling
  // until realpath, including when validating the parent of a new file.
  let existing=path;
  while(!existsSync(existing)&&existing!==dirname(existing))existing=dirname(existing);
  const actual=realpathSync.native(existing);
  if(!inside(root,actual)||relative(root,actual).split(sep).includes('.git'))throw Error('outside_task_workspace');
}

export function resolveTaskPath(config,value,{directory=false}={}){
  if(typeof value!=='string'||!value||value.includes('\0'))throw Error('invalid_file_path');
  const scoped=!hasFullFilesystemAccess(config)||config.media;
  if(homePrefixed(value)){
    if(scoped||config.documentResearch)throw Error('outside_task_workspace');
    value=homedir()+value.slice(1);
  }
  const path=resolve(config.workspace,value);
  if(scoped){
    // A pinned skill is a separate readable root, never a working directory.
    const skillRoot=!directory&&(config.skills??[]).map(skill=>skill.archiveRoot).find(root=>typeof root==='string'&&inside(root,path));
    const root=skillRoot||config.workspace;
    if(!inside(root,path)||relative(root,path).split(sep).includes('.git'))throw Error('outside_task_workspace');
    const realRoot=realpathSync(root);
    assertPhysicalBoundary(realRoot,path);
    if(sep==='/'&&value.split('/').includes('..'))assertPhysicalBoundary(realRoot,isAbsolute(value)?value:config.workspace+'/'+value);
  }
  if(directory){
    try{if(!statSync(path).isDirectory())throw Error('not_directory');}
    catch{throw Error('invalid_task_workdir');}
  }
  return path;
}

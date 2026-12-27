/** Only the installed main workbench can invoke its own sealed Trash helper. */
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {accessSync,constants,lstatSync,readFileSync,realpathSync} from 'node:fs';
import {dirname,isAbsolute,join,normalize} from 'node:path';
import {ROOT} from '../../runtime/sources.mjs';
import {candidateBuild} from '../tasks/feature-release.mjs';

const resources=dirname(ROOT);
const executable='bin/opennova-project-trash';
const helper=join(resources,'runtime',executable);

export function assertTrashAvailable(){
  try{
    if(!candidateBuild()||realpathSync(helper)!==helper||!lstatSync(helper).isFile())throw Error();
    const release=JSON.parse(readFileSync(join(resources,'release.json'),'utf8'));
    if(createHash('sha256').update(readFileSync(helper)).digest('hex')!==release.runtimeFiles[executable])throw Error();
    accessSync(helper,constants.X_OK);
  }catch{throw Error('project_delete_unavailable');}
}

export function moveProjectToTrash({directory,dev,ino,parentDev,parentIno}){
  assertTrashAvailable();
  if(typeof directory!=='string'||!isAbsolute(directory)||normalize(directory)!==directory||
     directory.endsWith('/')||directory.includes('\0')||
     ![dev,ino,parentDev,parentIno].every(v=>typeof v==='string'&&/^\d{1,20}$/.test(v)))
    throw Error('project_delete_changed');
  // Keep the path out of process listings. No shell, inherited command search
  // path, environment-specified binary, or permanent removal fallback.
  const result=spawnSync(helper,[],{input:JSON.stringify({directory,dev,ino,parentDev,parentIno}),
    cwd:'/',env:{PATH:'/usr/bin:/bin'},encoding:'utf8',maxBuffer:1024,timeout:30000});
  if(result.error?.code==='ENOENT'||result.error?.code==='EACCES')throw Error('project_delete_unavailable');
  if(result.status===2)throw Error('project_delete_changed');
  if(result.status===3)throw Error('project_trash_failed');
  if(result.status!==0||result.error||result.stdout!=='TRASHED\n')throw Error('project_delete_uncertain');
  try{
    const parent=lstatSync(dirname(directory),{bigint:true});
    if(!parent.isDirectory()||String(parent.dev)!==parentDev||String(parent.ino)!==parentIno)throw Error();
  }catch{throw Error('project_delete_uncertain');}
  try{lstatSync(directory);}catch(error){if(error.code==='ENOENT')return;}
  throw Error('project_delete_uncertain');
}

/** Compare applied bytes with the *running* bundle, never the unpackaged checkout. */
import {createHash} from 'node:crypto';
import {friendsBeta} from '../friends-beta.mjs';
import {lstatSync,readFileSync,realpathSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {ROOT} from '../../runtime/sources.mjs';
import {readJson} from './agent-files.mjs';

// Verification is bound to the original source tree. Once applied, start the next
// iteration from a fresh checkout, even after restarting the host.
export function appliedFeature(tasks,task){
  if(task.selfDevelopment)return Object.values(readJson(join(tasks.agentHome(task),'applications.json'),{}))
    .find(receipt=>['applied','unknown','applying'].includes(receipt.status));
}

const mainRoot='/Applications/OpenNova.app/Contents/Resources/app';
const webPath=/^services\/bot\/web\/(?:[\w-]+\/)*[\w-][\w.-]*\.(jsx|mjs|css)$/;
export function appliedWebFiles(application){
  if(!Array.isArray(application?.files))return [];
  return application.files.filter(f=>webPath.test(f.path)&&f.path!=='services/bot/web/build.mjs'&&
    (f.sha256===null||/^[a-f0-9]{64}$/.test(f.sha256)));
}

export function matchesFiles(root,files){
  return files.length>0&&files.every(({path,sha256})=>{
    const file=join(root,path);
    try{
      const stat=lstatSync(file);
      return stat.isFile()&&realpathSync(file)===file&&sha256!==null&&
        createHash('sha256').update(readFileSync(file)).digest('hex')===sha256;
    }catch(error){return error.code==='ENOENT'&&sha256===null;}
  });
}

// Display metadata is fixed at process startup. It cannot enable installation.
export function publicVersion(release){
  const channel=friendsBeta?'friends-beta':'workbench-candidate';
  if(release?.channel!==channel||release.bundleIdentifier!=='local.opennova.'+channel||
    !/^[1-9]\d{0,8}$/.test(release.build)||!/^\d{4}-\d{2}-\d{2}$/.test(release.releaseDate))return;
  const {version,releaseDate}=release;
  const day=new Date(releaseDate);
  if(!Number.isFinite(day.getTime())||day.toISOString().slice(0,10)!==releaseDate||
     version!==releaseDate.slice(2,4)+'.'+releaseDate.slice(5).replace('-','')+'.'+release.build)return;
  return {version,releaseDate};
}

export const appVersion=process.env.OPENNOVA_PACKAGED==='1'
  ?publicVersion(readJson(join(dirname(ROOT),'release.json'))):undefined;

export function candidateBuild(root=ROOT){
  if(root!==mainRoot||process.platform!=='darwin'||process.env.OPENNOVA_PACKAGED!=='1')return;
  const release=readJson(join(dirname(root),'release.json'));
  if(release?.channel==='workbench-candidate'&&release.bundleIdentifier==='local.opennova.workbench-candidate'&&
    /^[1-9]\d{0,8}$/.test(release.build))return Number(release.build);
}

export function featureRelease(application,{root=ROOT,build=candidateBuild(root),upgrade}={}){
  if(!application)return;
  if(application.status!=='applied')return {phase:'unknown'};
  const attempt=upgrade?.patchSha256===application.patchSha256?upgrade:undefined;
  // During a restart the new files can already be on disk while the installed
  // app, health check or served assets still fail verification. An earlier
  // pre-install failure must not mask a later successful manual installation.
  if(attempt?.phase==='installing')return attempt;
  if(attempt?.phase==='failed'&&build&&(build<attempt.targetBuild||
     (build===attempt.targetBuild&&['install','restart','recovery'].includes(attempt.stage))))return attempt;
  if(build&&matchesFiles(root,appliedWebFiles(application)))return {phase:'installed',build,
    ...(appVersion&&root===ROOT?{version:appVersion.version}:{})};
  // Later edits can replace the exact bytes in an older receipt. A newer
  // build retires that retry without claiming the original change is live.
  if(attempt?.phase==='failed'&&!attempt.bindingMismatch&&Number.isSafeInteger(build)&&
     Number.isSafeInteger(attempt.targetBuild)&&attempt.targetBuild>0&&build>attempt.targetBuild){
    return {...attempt,phase:'superseded',currentBuild:build,
      message:'当前版本已高于这次升级的目标版本，无需重新安装。'};
  }
  return attempt??{phase:'applied'};
}

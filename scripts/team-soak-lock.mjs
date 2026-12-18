import {mkdirSync,writeFileSync,readFileSync,rmSync,existsSync,renameSync,lstatSync,rmdirSync} from 'node:fs';
import {join,isAbsolute} from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';

export const teamSoakLock=root=>join(root,'output','team-soak.lock');
const started=pid=>{
  if(!Number.isInteger(pid)||pid<1)throw Error('invalid_lock_owner_pid');
  const result=spawnSync('ps',['-p',String(pid),'-o','lstart='],{encoding:'utf8'});
  if(result.error||![0,1].includes(result.status)||result.stderr?.trim())throw Error('lock_process_identity_unavailable');
  const identity=result.stdout?.trim();
  if(result.status===0&&!identity)throw Error('lock_process_identity_unavailable');
  return identity;
};
export function assertNoTeamSoak(root){
  if(existsSync(teamSoakLock(root)))throw Error('team_soak_owns_build: inspect output/team-soak.lock/owner.json; build or soak already owns the shared artifacts');
}
function acquire(root,owner){
  owner={...owner,processStarted:started(owner.pid)};
  const path=teamSoakLock(root);mkdirSync(join(root,'output'),{recursive:true});
  try{mkdirSync(path);}catch(error){if(error.code==='EEXIST')throw Object.assign(Error('team_soak_already_locked: inspect output/team-soak.lock/owner.json with node scripts/team-soak-lock.mjs --inspect'),{code:'BUILD_LOCKED'});throw error;}
  try{writeFileSync(join(path,'owner.json'),JSON.stringify(owner,null,2),{mode:0o600,flag:'wx'});}catch(error){rmSync(path,{recursive:true,force:true});throw error;}
  const current=()=>{
    const stored=JSON.parse(readFileSync(join(path,'owner.json'),'utf8'));
    if(['runId','pid','purpose','processStarted','home'].some(key=>stored[key]!==owner[key]))throw Error('team_soak_lock_owner_changed');
    return stored;
  };
  const release=()=>{
    current();
    rmSync(path,{recursive:true});
  };
  release.owner=Object.freeze({...owner});
  release.update=patch=>{
    const value={...current(),...patch},temporary=join(path,'owner.tmp');writeFileSync(temporary,JSON.stringify(value,null,2),{mode:0o600});renameSync(temporary,join(path,'owner.json'));
  };
  return release;
}
export const acquireTeamSoak=(root,owner)=>acquire(root,{...owner,purpose:'soak'});
export const acquireBuild=(root,owner)=>acquire(root,{...owner,purpose:'build',children:[],spawning:false});

/** Only a live build can finish on behalf of a second launcher. */
export async function waitForBuild(root){
  const path=teamSoakLock(root);
  let waited=false,missingOwner=0;
  while(existsSync(path)){
    let owner;
    try{owner=JSON.parse(readFileSync(join(path,'owner.json'),'utf8'));}
    catch(error){
      // Acquisition creates the directory just before publishing owner.json.
      if((error.code==='ENOENT'||error instanceof SyntaxError)&&missingOwner++<5){await delay(100);continue;}
      throw Error('构建锁信息不可用，请检查 output/team-soak.lock/owner.json。');
    }
    missingOwner=0;
    if(owner.purpose!=='build')break;
    if(!owner.processStarted||started(owner.pid)!==owner.processStarted){
      if(!existsSync(path))break;
      throw Error('上次构建留下了锁，请检查 output/team-soak.lock/owner.json。');
    }
    if(!waited)console.log('已有构建正在进行，等待完成后继续启动……');
    waited=true;
    await delay(300);
  }
  return waited;
}
export function buildGroupAlive(pid,{kill=process.kill,ps=spawnSync}={}){
  if(!Number.isInteger(pid)||pid<1)throw Error('invalid_build_pid');
  try{kill(process.platform==='win32'?pid:-pid,0);return true;}catch(error){
    if(error.code==='ESRCH')return false;
    if(error.code!=='EPERM')throw error;
    // EPERM is not proof of exit. macOS can briefly return it as a group
    // disappears; only a complete process table with no matching PGID is proof.
    if(process.platform==='win32')return true;
    const result=ps('ps',['-axo','pid=,pgid='],{encoding:'utf8',timeout:1000});
    if(result.error||result.status!==0||!result.stdout?.trim())return true;
    const rows=result.stdout.trim().split('\n').map(line=>line.trim().split(/\s+/));
    if(rows.some(row=>row.length!==2||row.some(value=>!/^\d+$/.test(value)||Number(value)<1)))return true;
    return rows.some(row=>Number(row[1])===pid);
  }
}

/** Read-only, including for malformed records. Never echo arbitrary owner or host output. */
export function inspectTeamSoakLock(root,ownGuard=false){
  const path=teamSoakLock(root),info={lock:'output/team-soak.lock/owner.json',recoverable:false};
  let detail='owner_unavailable';
  try{
    const directory=lstatSync(path,{throwIfNoEntry:false});
    if(!directory)return {...info,reason:'unlocked'};
    if(!directory.isDirectory()||!lstatSync(join(path,'owner.json')).isFile())throw Error();
    const owner=JSON.parse(readFileSync(join(path,'owner.json'),'utf8'));
    info.purpose=['build','soak'].includes(owner.purpose)?owner.purpose:'unknown';
    detail='not_a_soak_lock';
    if(info.purpose!=='soak')throw Error();
    detail='owner_invalid';
    if(typeof owner.runId!=='string'||!/^[-\w.]{1,128}$/.test(owner.runId)||!Number.isSafeInteger(owner.pid)||owner.pid<1||
      !isAbsolute(owner.home)||typeof owner.processStarted!=='string'||!/^\S+\s+\S+\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}$/.test(owner.processStarted))throw Error();
    info.runId=owner.runId;info.pid=owner.pid;
    detail='runner_identity_unavailable';
    if(started(owner.pid)===owner.processStarted)return {...info,reason:'team_soak_runner_still_alive'};
    detail='result_unavailable';
    const file=join(owner.home,'result.json');
    if(!lstatSync(file).isFile())throw Error();
    const result=JSON.parse(readFileSync(file,'utf8'));
    detail='result_mismatch';
    if(result.runId!==owner.runId||result.pid!==owner.pid||(result.home!==undefined&&result.home!==owner.home))throw Error();
    detail='cleanup_unconfirmed';
    if(!Number.isSafeInteger(result.finishedAt)||result.finishedAt<1||result.cleanupConfirmed!==true||result.hostPid!=null||
      (result.status!==undefined&&!['passed','interrupted','failed'].includes(result.status)))throw Error();
    if(!ownGuard&&lstatSync(join(path,'.recovering'),{throwIfNoEntry:false}))return {...info,reason:'team_soak_recovery_in_progress'};
    return {...info,recoverable:true,reason:'team_soak_cleanup_confirmed'};
  }catch{return {...info,reason:'team_soak_cleanup_not_proven',detail};}
}

/** Explicit stale-lock repair requires the same completed run, never just a PID. */
export function recoverTeamSoakLock(root,runId){
  const path=teamSoakLock(root),guard=join(path,'.recovering');
  function verify(ownGuard){
    const info=inspectTeamSoakLock(root,ownGuard);
    if(!runId||runId!==info.runId)throw Error('team_soak_cleanup_not_proven');
    if(!info.recoverable)throw Error(info.reason);
  }
  verify();
  // Serialize concurrent recoveries and re-check after taking the guard. A
  // second recovery must never remove the next build's newly acquired lock.
  const retired=path+'.recovered-'+randomUUID();
  mkdirSync(guard);
  try{verify(true);renameSync(path,retired);}catch(error){rmdirSync(guard);throw error;}
  rmSync(retired,{recursive:true});
}

/** Crash recovery is explicit and refuses an interrupted child-registration gap. */
export function recoverBuildLock(root,runId){
  const path=teamSoakLock(root),owner=JSON.parse(readFileSync(join(path,'owner.json'),'utf8'));
  if(owner.purpose!=='build'||!runId||owner.runId!==runId||owner.spawning||!Array.isArray(owner.children))throw Error('build_cleanup_not_proven');
  const identity=started(owner.pid);
  if(identity&&(!owner.processStarted||identity===owner.processStarted))throw Error('build_runner_still_alive');
  for(const child of owner.children)if(child.cleanupConfirmed!==true&&buildGroupAlive(child.pid))throw Error('build_children_still_alive');
  rmSync(path,{recursive:true});
}

if(process.argv[1]===import.meta.filename){
  const root=join(import.meta.dirname,'..'),[action,runId,...extra]=process.argv.slice(2);
  try{
    if(action==='--inspect'&&runId===undefined)console.log(JSON.stringify(inspectTeamSoakLock(root)));
    else if(action==='--recover'&&runId&&!extra.length){
      recoverTeamSoakLock(root,runId);
      console.log('team_soak_lock_recovered');
    }else throw Error('usage: node scripts/team-soak-lock.mjs --inspect | --recover <runId>');
  }catch(error){console.error(error.code||error.message);process.exitCode=1;}
}

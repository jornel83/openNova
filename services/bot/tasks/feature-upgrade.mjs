/** Host-owned confirmation, exact task binding and handoff to the local macOS installer. */
import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {accessSync,closeSync,constants,existsSync,fstatSync,mkdirSync,openSync,readFileSync,realpathSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {homedir} from 'node:os';
import {ROOT} from '../../runtime/sources.mjs';
import {requireDeveloperMode} from '../developer-mode.mjs';
import {installedSource} from '../projects/development.mjs';
import {readJson,saveJson} from './agent-files.mjs';
import {appliedFeature,appliedWebFiles,appVersion,candidateBuild,featureRelease,matchesFiles} from './feature-release.mjs';

const run=promisify(execFile);
const validId=value=>typeof value==='string'&&/^[\w-]{1,100}$/.test(value);
const enabled=path=>{try{accessSync(path,constants.X_OK);return true;}catch{return false;}};
const defaultPython=()=>[join(homedir(),'.local/bin/python3.11'),'/opt/homebrew/bin/python3.11','/usr/local/bin/python3.11'].find(enabled);
const stages={preflight:'升级前检查',build:'构建',package:'打包',verify:'离线验证',quit:'退出工作台',
  backup:'备份',install:'安装',restart:'重启验证',recovery:'恢复原版本',installed:'版本核对'};

async function nativeConfirmation({source,patchSha256,apply}){
  const action=apply?'应用修改并升级':'升级正式版';
  const message=(apply?'将已验收的修改写入本机源码。\n':'')+
    '将从下列工程运行本机构建脚本，包含工程中其他未提交的修改。仅在信任该工程时继续。\n'+source+
    '\n补丁 '+patchSha256.slice(0,12)+(appVersion?' · 当前版本 '+appVersion.version:'')+
    '\n\n请先保存工作。升级进度将在独立窗口显示。验证通过后会退出 OpenNova，备份数据，安装并自动重启，无需手动打开。升级成功后只保留最近 1 份程序回滚包和 1 份升级数据备份（含外部项目），更早的自动备份将被删除。';
  // Pass text as arguments. Never interpolate paths or model content into script source.
  const script='on run argv\ntry\ndisplay dialog (item 1 of argv) with title "OpenNova 自主开发" buttons {"取消",item 2 of argv} default button 1 cancel button 1 with icon caution giving up after 120\nreturn button returned of result\non error number -128\nreturn ""\nend try\nend run';
  const {stdout}=await run('/usr/bin/osascript',['-e',script,'--',message,action],{timeout:130000});
  return stdout.trim()===action;
}

// Match the installer preflight before applying any patch. A restart must
// open the same main library, even if the next launch preference has changed.
function requireMainProfile(home){
  const profile=process.env.OPENNOVA_DATA_PROFILE;
  if(profile===undefined)return; // Legacy candidate without a space selector.
  if(profile!=='main')throw Error('feature_upgrade_main_required');
  let fd;
  try{
    fd=openSync(join(dirname(dirname(home)),'OpenNova Data Space'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const stat=fstatSync(fd);
    if(stat.isFile()&&stat.uid===process.getuid()&&stat.nlink===1&&!(stat.mode&0o022)&&
       stat.size===4&&readFileSync(fd,'utf8')==='main')return;
  }catch(error){
    if(error.code==='ENOENT')return;
  }finally{if(fd!==undefined)closeSync(fd);}
  throw Error('feature_upgrade_main_required');
}

function launch({python,request,source}){
  const env={OPENNOVA_DATA_PROFILE:'main',HOME:homedir(),USER:process.env.USER,LOGNAME:process.env.LOGNAME,TMPDIR:process.env.TMPDIR,
    LANG:'en_US.UTF-8',PATH:[join(source,'output/verification/general-chat/node-v24.24.0-darwin-arm64/bin'),'/opt/homebrew/opt/node@24/bin',
      join(homedir(),'.local/bin'),'/opt/homebrew/bin','/usr/local/bin','/usr/bin','/bin','/usr/sbin','/sbin'].join(':')};
  return new Promise((resolve,reject)=>{
    const child=spawn(python,['-I','-B',join(ROOT,'scripts/macos/feature_upgrade.py'),'--candidate','--source',source,'--request',request],
      {env,cwd:source,detached:true,stdio:'ignore'});
    child.once('error',reject);
    child.once('spawn',()=>{child.unref();resolve(child.pid);});
  });
}

export class FeatureUpgrade {
  constructor(tasks,{build=candidateBuild(),python=defaultPython(),confirm=nativeConfirmation,start=launch}={}){
    Object.assign(this,{tasks,build,python,confirm,start});
    this.root=join(dirname(tasks.home),'feature-upgrades');
  }
  status(task){
    const ref=readJson(join(this.tasks.agentHome(task),'feature-upgrade.json'));
    if(!ref||ref.runId!==task.runId||!validId(ref.actionId))return;
    const dir=join(this.root,ref.actionId);
    const current=readJson(join(dir,'status.json'));
    const stage=Object.hasOwn(stages,current?.stage)?current.stage:'preflight';
    const targetBuild=ref.targetBuild??current?.build;
    const info={patchSha256:ref.patchSha256,stage,currentBuild:this.build,targetBuild};
    if(appVersion)info.currentVersion=appVersion.version;
    const versions=[info.currentVersion&&'当前版本 '+info.currentVersion,
      current?.version&&current.build===targetBuild&&'目标版本 '+current.version].filter(Boolean).join(' · ');
    const failed=reason=>({phase:'failed',...info,message:[versions,stages[stage]+'失败'].filter(Boolean).join(' · ')+'。'+reason,
      ...(existsSync(join(dir,'upgrade.log'))?{logPath:join(dir,'upgrade.log')}:{})});
    if(ref.launchFailed)return failed('无法启动升级程序，请检查本机 Python 3.11 和开发环境。');
    if(current&&Object.entries({actionId:ref.actionId,taskId:task.id,runId:task.runId,reportId:ref.reportId,
      patchSha256:ref.patchSha256,build:targetBuild,pid:ref.pid}).some(([key,value])=>
        value!=null&&current[key]!=null&&value!==current[key]))return {...failed('升级记录与当前任务不一致，请核对后再安装。'),bindingMismatch:true};
    if(current?.status==='failed')return failed(current.message||'升级失败，请核对构建记录。');
    if(current?.status==='installed')return failed('当前应用与该补丁不一致，请核对运行版本。');
    try{
      if(!Number.isSafeInteger(ref.pid)||ref.pid<=1)throw Error();
      process.kill(ref.pid,0);
    }catch{return failed('升级进程已结束，请核对当前运行版本。');}
    return {phase:'installing',...info,message:[versions,current?.message||'正在准备本机升级。'].filter(Boolean).join(' · ')};
  }
  check(body){
    requireDeveloperMode(this.tasks.developerMode);
    requireMainProfile(this.tasks.home);
    const {tasks}=this,task=tasks.row('task',body.id);
    tasks.assertOpen(task);
    if(!this.build||!this.python||task.selfDevelopment!==true||task.status!=='completed'||task.mode!=='edit'||
      task.candidateReview?.kind!=='workbench-feature')throw Error('feature_upgrade_unavailable');
    if(task.runId!==body.runId)throw Error('task_run_changed');
    const source=task.candidateReview.source;
    if(source!==task.sourceWorkspace||source!==installedSource(tasks.home)||realpathSync(source)!==source||
      readJson(join(tasks.agentHome(task),'workspace.json'))?.source!==source)throw Error('feature_upgrade_source');
    const upgrade=this.status(task);
    if(tasks.closed||tasks.workers.size||tasks.applying||upgrade?.phase==='installing')throw Error('task_workspace_busy');
    const review=tasks.supervisor.summary(task);
    if(review.reviewStatus!=='accepted'||review.reportId!==body.reportId)throw Error('self_development_acceptance_required');
    const report=tasks.reports.assertCurrent(task,review.reportId);
    const gate=report.evidence.candidateReview;
    if(gate?.status!=='passed'||gate.kind!=='workbench-feature'||gate.patchSha256!==body.patchSha256)
      throw Error('task_diff_changed');
    const receipt=appliedFeature(tasks,task);
    if(receipt){
      if(receipt.status!=='applied')throw Error('task_apply_unknown');
      if(receipt.revision!==body.revision||receipt.patchSha256!==gate.patchSha256)throw Error('task_diff_changed');
      const release=featureRelease(receipt,{build:this.build,upgrade});
      if(release.phase==='installed')throw Error('self_development_already_applied');
      if(release.phase==='superseded')throw Error('feature_upgrade_superseded');
      if(!matchesFiles(source,appliedWebFiles(receipt)))throw Error('task_apply_conflict');
    }
    return {task,source,receipt};
  }
  async request(body){
    if(!validId(body?.actionId)||!validId(body.id)||!validId(body.runId)||!validId(body.reportId)||
      typeof body.revision!=='string'||typeof body.patchSha256!=='string'||
      !/^[a-f0-9]{64}$/.test(body.revision)||!/^[a-f0-9]{64}$/.test(body.patchSha256))throw Error('invalid_task_id');
    const {id,runId,reportId,actionId,patchSha256,revision}=body;
    const directory=join(this.root,actionId),request=join(directory,'request.json');
    if(existsSync(directory))throw Error('feature_upgrade_replayed');
    const first=this.check(body);
    if(!first.receipt){
      const diff=await this.tasks.diff({id,runId});
      if(diff.revision!==revision||diff.patchSha256!==patchSha256||diff.empty)throw Error('task_diff_changed');
    }
    if(!await this.confirm({source:first.source,patchSha256,build:this.build,apply:!first.receipt}))return {cancelled:true};
    const {source,task,receipt}=this.check(body);
    if(source!==first.source||!!receipt!==!!first.receipt)throw Error('task_diff_changed');
    mkdirSync(this.root,{recursive:true,mode:0o700});
    if(realpathSync(this.root)!==this.root)throw Error('feature_upgrade_unavailable');
    mkdirSync(directory,{mode:0o700});
    const application=receipt??(await this.tasks.applyChanges({id,runId,revision,actionId})).application;
    const files=appliedWebFiles(application);
    if(application.status!=='applied'||application.patchSha256!==patchSha256||!matchesFiles(source,files))throw Error('task_apply_conflict');
    const binding={actionId,taskId:id,runId,reportId,patchSha256,build:this.build,files};
    saveJson(request,binding);
    // An application receipt already exists. Even a failed spawn must leave
    // this attempt visible and retryable without applying the patch again.
    const ref={actionId,runId,reportId,patchSha256,targetBuild:this.build+1};
    try{ref.pid=await this.start({source,python:this.python,request});}
    catch{ref.launchFailed=true;}
    saveJson(join(this.tasks.agentHome(task),'feature-upgrade.json'),ref);
    this.tasks.changed(task);
    return this.tasks.detail(id);
  }
}

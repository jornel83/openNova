import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,realpathSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {readJson,saveJson} from '../tasks/agent-files.mjs';
import {FeatureUpgrade} from '../tasks/feature-upgrade.mjs';
import {featureRelease,publicVersion} from '../tasks/feature-release.mjs';
import {taskStatusLabel,taskReason,projectTaskStatusLabel} from '../web/task-view.mjs';

function setup(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'feature-upgrade-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const source=join(root,'source'),home=join(root,'main','bot'),agent=join(home,'agent');
  const path='services/bot/web/team-board.css',file=join(source,path);
  mkdirSync(join(source,'services/bot/web'),{recursive:true});
  writeFileSync(file,'old');
  saveJson(join(dirname(home),'config/development-source.json'),{version:1,source});
  saveJson(join(agent,'workspace.json'),{source});
  const body={id:'task',runId:'run',reportId:'report',patchSha256:'a'.repeat(64),revision:'b'.repeat(64),actionId:'user'};
  const candidateReview={status:'passed',patchSha256:body.patchSha256,source,kind:'workbench-feature'};
  const task={id:body.id,runId:body.runId,status:'completed',mode:'edit',sourceWorkspace:source,selfDevelopment:true,candidateReview};
  const review={reviewStatus:'accepted',reportId:body.reportId};
  const files=[{path,sha256:createHash('sha256').update('new').digest('hex')}];
  const application={revision:body.revision,patchSha256:body.patchSha256,files,status:'applied'};
  const calls=[];
  const tasks={home,developerMode:{enabled:true},row:()=>task,agentHome:()=>agent,assertOpen(){},workers:new Map(),
    reports:{assertCurrent:()=>({evidence:{candidateReview}})},supervisor:{summary:()=>review},
    diff:async()=>({revision:body.revision,patchSha256:body.patchSha256,empty:false}),
    applyChanges:async request=>{
      assert.equal(request.revision,body.revision);
      calls.push('apply');writeFileSync(file,'new');saveJson(join(agent,'applications.json'),{user:application});
      return {application};
    },changed(){},detail:()=>({task})};
  const upgrade=new FeatureUpgrade(tasks,{build:63,python:'fixture',confirm:async({apply})=>{
    calls.push(apply?'confirm-apply':'confirm-install');return true;
  },start:async({request})=>{
    const binding=readJson(request);
    assert.equal(binding.taskId,task.id);
    assert.equal(binding.build,63);
    assert.deepEqual(binding.files,files);
    calls.push('launch');return process.pid;
  }});
  return {upgrade,task,tasks,file,source,body,calls,review,application};
}

test('upgrade checks developer mode before prompting and again after local confirmation',async t=>{
  const {upgrade,tasks,body,calls}=setup(t);
  tasks.developerMode.enabled=false;
  await assert.rejects(upgrade.request(body),/developer_mode_required/);
  tasks.developerMode.enabled=true;
  upgrade.confirm=async()=>{tasks.developerMode.enabled=false;return true;};
  await assert.rejects(upgrade.request(body),/developer_mode_required/);
  assert.deepEqual(calls,[]);
});

test('upgrade refuses other spaces and detects a next-launch change before applying a patch',async t=>{
  const {upgrade,body,tasks,calls}=setup(t);
  const original=process.env.OPENNOVA_DATA_PROFILE;
  t.after(()=>{if(original===undefined)delete process.env.OPENNOVA_DATA_PROFILE;else process.env.OPENNOVA_DATA_PROFILE=original;});
  for(const profile of ['beta','test','other']){
    process.env.OPENNOVA_DATA_PROFILE=profile;
    await assert.rejects(upgrade.request(body),/feature_upgrade_main_required/);
  }
  process.env.OPENNOVA_DATA_PROFILE='main';
  const preference=join(dirname(dirname(tasks.home)),'OpenNova Data Space');
  writeFileSync(preference,'main',{mode:0o600});
  upgrade.confirm=async()=>{writeFileSync(preference,'beta');return true;};
  await assert.rejects(upgrade.request(body),/feature_upgrade_main_required/);
  assert.deepEqual(calls,[]);
});

test('reject mismatched runs, unaccepted reports and stale diffs before native approval',async t=>{
  const {upgrade,body,review,calls}=setup(t);
  for(const change of [{actionId:'../'},{runId:'other'},{reportId:'old'},{revision:'c'.repeat(64)},{patchSha256:'c'.repeat(64)}]){
    await assert.rejects(upgrade.request({...body,...change}));
  }
  review.reviewStatus='needs_user';
  await assert.rejects(upgrade.request(body),/acceptance_required/);
  assert.deepEqual(calls,[]);
});

test('cancel leaves source untouched, review is checked again on confirmation',async t=>{
  const {upgrade,body,review,calls}=setup(t);
  upgrade.confirm=async()=>false;
  assert.deepEqual(await upgrade.request(body),{cancelled:true});
  upgrade.confirm=async()=>{review.reviewStatus='stale';return true;};
  await assert.rejects(upgrade.request(body),/acceptance_required/);
  assert.deepEqual(calls,[]);
});

test('retry a failed install without reapplying or using changed source',async t=>{
  const {upgrade,task,body,calls,file}=setup(t);
  await upgrade.request(body);
  assert.deepEqual(calls,['confirm-apply','apply','launch']);
  assert.equal(upgrade.status(task).phase,'installing');
  await assert.rejects(upgrade.request(body),/replayed/);
  const retry={...body,actionId:'second'};
  await assert.rejects(upgrade.request(retry),/busy/);
  saveJson(join(upgrade.root,body.actionId,'status.json'),{status:'failed',message:'构建失败'});
  assert.equal(upgrade.status(task).phase,'failed');
  writeFileSync(file,'some other edit');
  await assert.rejects(upgrade.request(retry),/conflict/);
  writeFileSync(file,'new');
  await upgrade.request(retry);
  assert.deepEqual(calls,['confirm-apply','apply','launch','confirm-install','launch']);
});

test('only verified date-based display metadata reaches the workbench',()=>{
  const manifest={channel:'workbench-candidate',bundleIdentifier:'local.opennova.workbench-candidate',
    version:'26.0109.85',releaseDate:'2026-01-09',build:'85',runtimeFiles:{extra:'private'}};
  assert.deepEqual(publicVersion(manifest),{version:'26.0109.85',releaseDate:'2026-01-09'});
  for(const change of [{build:'86'},{version:'0.1.0'},{releaseDate:'2026-01-08'},
    {releaseDate:'2026-02-30',version:'26.0230.85'},{channel:'workbench-trial'}]){
    assert.equal(publicVersion({...manifest,...change}),undefined);
  }
});

test('record the failed stage and running version, never confuse an interrupted backup with a later manual install',async t=>{
  const {upgrade,task,body,source,application}=setup(t);
  await upgrade.request(body);
  const dir=join(upgrade.root,body.actionId);
  const logPath=join(dir,'upgrade.log');
  writeFileSync(logPath,'private log details');
  saveJson(join(dir,'status.json'),{stage:'backup',status:'failed',build:64,patchSha256:body.patchSha256,
    message:'磁盘空间不足，还需要 2 GiB。'});
  task.featureRelease=upgrade.status(task);
  assert.equal(taskStatusLabel(task,true),'升级未完成');
  assert.equal(task.featureRelease.currentBuild,63);
  assert.equal(task.featureRelease.targetBuild,64);
  assert.match(taskReason(task),/备份失败.*2 GiB/);
  assert.equal(task.featureRelease.logPath,logPath);
  assert.doesNotMatch(JSON.stringify(task.featureRelease),/private log details/);
  assert.equal(featureRelease(application,{root:source,build:63,upgrade:task.featureRelease}).phase,'failed');
  assert.deepEqual(featureRelease(application,{root:source,build:64,upgrade:task.featureRelease}),{phase:'installed',build:64});
});

test('same-version files do not imply that a restart or served-asset check succeeded',async t=>{
  const {upgrade,task,body,source,application}=setup(t);
  await upgrade.request(body);
  upgrade.build=64;
  const path=join(upgrade.root,body.actionId,'status.json');
  const status=(stage,value,build=64)=>{
    saveJson(path,{stage,status:value,build:64,patchSha256:body.patchSha256,message:'核对服务和资源'});
    return featureRelease(application,{root:source,build,upgrade:upgrade.status(task)});
  };
  assert.equal(status('restart','running').phase,'installing');
  assert.equal(status('recovery','running').phase,'installing');
  assert.equal(status('recovery','failed').phase,'failed');
  assert.equal(status('install','failed').phase,'failed');
  assert.equal(status('restart','failed').phase,'failed');
  assert.equal(status('restart','failed',65).phase,'installed');
  assert.equal(status('installed','installed').phase,'installed');
});

test('a newer build retires the old retry without asserting that a changed patch is installed',async t=>{
  const {upgrade,task,body,application,source,calls}=setup(t);
  await upgrade.request(body);
  const dir=join(upgrade.root,body.actionId),logPath=join(dir,'upgrade.log');
  const failed={stage:'backup',status:'failed',build:64,patchSha256:body.patchSha256,message:'备份失败'};
  writeFileSync(logPath,'private log details');
  saveJson(join(dir,'status.json'),failed);
  upgrade.build=65;
  const attempt=upgrade.status(task);
  const release=featureRelease(application,{root:dir,build:65,upgrade:attempt});
  assert.equal(release.phase,'superseded');
  assert.equal(release.logPath,logPath);
  assert.equal(release.stage,'backup');
  assert.equal(release.targetBuild,64);
  assert.equal(release.currentBuild,65);
  task.featureRelease=release;
  assert.equal(taskStatusLabel(task,true),'已有更新版本');
  assert.equal(projectTaskStatusLabel(task,true),'已有更新版本');
  assert.match(taskReason(task),/当前版本已高于.*目标版本.*无需重新安装/);
  assert.doesNotMatch(JSON.stringify(release),/备份失败|已生效|private log details/);
  assert.equal(featureRelease(application,{root:source,build:65,upgrade:attempt}).phase,'installed');
  await assert.rejects(upgrade.request({...body,actionId:'old-page'}),/feature_upgrade_superseded/);
  assert.deepEqual(calls,['confirm-apply','apply','launch']);
  assert.deepEqual(readJson(join(dir,'status.json')),failed);
});

test('only a matching, finished attempt with a strictly older valid target is historical',t=>{
  const {source,application}=setup(t);
  const attempt={phase:'failed',targetBuild:75,patchSha256:application.patchSha256};
  const phase=(build,override)=>featureRelease(application,{root:source,build,upgrade:{...attempt,...override}}).phase;
  for(const build of [undefined,74,75])assert.equal(phase(build),'failed');
  for(const targetBuild of [null,undefined,0,-1,74.5,'75'])assert.equal(phase(76,{targetBuild}),'failed');
  assert.equal(phase(76,{bindingMismatch:true}),'failed');
  assert.equal(phase(76,{phase:'installing'}),'installing');
  assert.equal(phase(76,{patchSha256:'other'}),'applied');
  assert.equal(phase(76),'superseded');
});

test('failed launch leaves the applied receipt available for a new confirmed installation',async t=>{
  const {upgrade,task,body,calls}=setup(t);
  const original=upgrade.start;
  upgrade.start=async()=>{throw Error('spawn failed: private path');};
  await upgrade.request(body);
  assert.equal(upgrade.status(task).phase,'failed');
  assert.match(upgrade.status(task).message,/无法启动升级程序/);
  assert.doesNotMatch(upgrade.status(task).message,/private path/);
  upgrade.start=original;
  await upgrade.request({...body,actionId:'second'});
  assert.deepEqual(calls,['confirm-apply','apply','confirm-install','launch']);
  assert.equal(upgrade.status(task).phase,'installing');
});

test('ignore content of mismatched attempt metadata and refuse retries after acceptance changes',async t=>{
  const {upgrade,task,body,review,calls}=setup(t);
  await upgrade.request(body);
  saveJson(join(upgrade.root,body.actionId,'status.json'),{status:'failed',runId:'different',message:'unrelated'});
  assert.match(upgrade.status(task).message,/记录与当前任务不一致/);
  assert.doesNotMatch(upgrade.status(task).message,/unrelated/);
  review.reviewStatus='stale';
  await assert.rejects(upgrade.request({...body,actionId:'second'}),/acceptance_required/);
  assert.deepEqual(calls,['confirm-apply','apply','launch']);
});

test('application and build numbers alone do not prove a feature is live',t=>{
  const {source,application,file,task}=setup(t);
  const release=()=>featureRelease(application,{root:source,build:64});
  assert.equal(taskStatusLabel(task,true),'开发完成 · 待验收');
  assert.match(taskStatusLabel({...task,reviewStatus:'needs_user'},true),/验收未完成/);
  task.reviewStatus='accepted';
  assert.match(projectTaskStatusLabel(task,true),/待应用/);
  assert.equal(release().phase,'applied');
  writeFileSync(file,'new');
  assert.equal(featureRelease(application,{root:source}).phase,'applied');
  assert.equal(featureRelease({...application,files:[]},{root:source,build:64}).phase,'applied');
  task.featureRelease=release();
  assert.equal(taskStatusLabel(task,true),'已生效');
  assert.match(taskReason(task),/已包含/);
  assert.equal(taskStatusLabel({...task,selfDevelopment:false}),'已完成');
  assert.match(taskReason({...task,closure:{status:'closed'}}),/已从任务列表移除/);
});

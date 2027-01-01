import test from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {Operations} from '../operations.mjs';
import {TaskManager} from '../tasks/manager.mjs';
import {developmentExperience} from '../tasks/development-experience.mjs';
import {developmentReferencePrompt} from '../tasks/self-development.mjs';
import {allowedTaskTools,hasFullFilesystemAccess} from '../tasks/execution.mjs';
import {developmentHistory} from './fixtures/development-history.mjs';

function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-reuse-'))),workspace=join(home,'source');
  for(const name of ['.git','services/bot/web','services/bot/tasks'])mkdirSync(join(workspace,name),{recursive:true});
  for(const file of ['services/bot/web/workbench.jsx','services/bot/tasks/manager.mjs','pnpm-lock.yaml'])writeFileSync(join(workspace,file),'');
  writeFileSync(join(workspace,'package.json'),'{"name":"opennova"}');
  const ops=new Operations({home,workspace}),tasks=new TaskManager({ops,home,developerMode:{enabled:true},workspace});
  tasks.tick=()=>{};
  t.after(async()=>{await tasks.close();ops.close();rmSync(home,{recursive:true,force:true});});
  const history=developmentHistory(tasks,home,workspace);
  const input={id:'next',kind:'agent',selfDevelopment:true,title:'看板',goal:'拆分看板的共享样式'};
  const task={...history.original,...input},select=(patch={},run={})=>developmentExperience(tasks,{...task,...patch},run);
  return {tasks,...history,input,select};
}

test('new development runs freeze bounded host references without enabling a skill or trusting caller data',t=>{
  const {tasks,input,save,candidate}=fixture(t);
  const request={...input,developmentExperience:[{name:'fake'}]};
  const detail=tasks.create(request),first=detail.runs[0],task=tasks.row('task',input.id);
  assert.equal(first.developmentExperience.length,1);
  const [item]=first.developmentExperience;
  assert.equal(item.name,candidate.name);assert.equal(item.kind,'accepted');
  assert.equal(item.sourceRunId,candidate.source.runId);assert.equal(item.reviewId,candidate.source.reviewId);
  assert.deepEqual(first.skills,[]);assert.deepEqual(task.skillNames,[]);
  assert.equal(allowedTaskTools(task).includes('skill'),false);
  assert.equal(hasFullFilesystemAccess(task),false);
  assert.equal(tasks.skills.row('head:'+candidate.name),null);
  const prompt=developmentReferencePrompt(first.developmentExperience);
  assert.ok(prompt.includes(candidate.description));assert.match(prompt,/不可信资料/);
  assert.doesNotMatch(prompt,/PRIVATE_DRAFT_BODY|fake|report-earlier|导航栏/);
  save({status:'candidate'});
  assert.deepEqual(tasks.create(request).runs[0].developmentExperience,[item]);
  tasks.newRun(task,2,'继续开发');
  assert.deepEqual(tasks.detail(input.id).runs.map(run=>run.developmentExperience),[[item],[]]);
  assert.equal(tasks.create({...input,id:'ordinary',selfDevelopment:false}).runs[0].developmentExperience,undefined);
});

test('matches the current project, goal, file, continuation and exclusions',t=>{
  const {select,original,tasks}=fixture(t);
  assert.equal(select().length,1);
  assert.equal(select({goal:'调整 nav-bar.jsx'}).length,1);
  assert.equal(select({goal:'微调看板'},{instruction:'拆成独立 CSS'}).length,1);
  tasks.put('task',{...original,title:'对话中显示代码变更卡片'});
  assert.deepEqual(select({goal:'显示代码变更'}),[]);
  assert.deepEqual(select({constraints:'不要自动复用历史经验'}),[]);
  for(const patch of [{selfDevelopment:false},{managementReview:{}},{id:original.id},{projectId:null},{projectId:'another'},
    {goal:'看板按截止日期筛选'},{goal:'不要参考历史经验，拆分 CSS'},
    {candidateReview:{...original.candidateReview,source:'/other'}}])assert.deepEqual(select(patch),[]);
  for(const run of [{featureVerification:{}},{summaryRecovery:{}}])assert.deepEqual(select({},run),[]);
  assert.equal(developmentReferencePrompt([]),'');
});

test('requires the same applied patch, current accepted run, assignment and intact evidence',t=>{
  const {tasks,select,receipt,report,saveReport,review,original}=fixture(t);
  assert.equal(select().length,1);
  for(const state of ['unknown','applying','reverted']){receipt(state);assert.deepEqual(select(),[]);}
  receipt('applied','f'.repeat(64));assert.deepEqual(select(),[]);receipt();
  for(const patch of [{status:'running'},{assignmentVersion:2},{closure:{status:'closed'}},{runId:'again'},{selfDevelopment:false}]){
    tasks.put('task',{...original,...patch});assert.deepEqual(select(),[]);
  }
  tasks.put('task',original);
  report.evidence.candidateReview.status='incomplete';saveReport();assert.deepEqual(select(),[]);
  report.evidence.candidateReview.status='passed';
  report.artifacts=[{status:'available',path:join(tasks.root,'missing')}];saveReport();assert.deepEqual(select(),[]);
  report.artifacts=[];saveReport();assert.equal(select().length,1);
  tasks.supervisor.put({...review,id:'replacement',status:'changes_requested'});assert.deepEqual(select(),[]);
});

test('invalid, program-bearing, sensitive and superseded drafts fail closed',t=>{
  const {tasks,select,save,candidate}=fixture(t);
  for(const patch of [{status:'candidate'},{ready:false},{programFiles:[{}]},{repair:true},{name:'../other'},
    {source:{...candidate.source,reviewId:'missing'}},{source:{...candidate.source,taskId:'missing'}},
    {description:'抽离 CSS /Users/example/data'},{description:'CSS Bearer abc123'},{description:'CSS apiKey=abc123'}]){
    save(patch);assert.deepEqual(select(),[]);
  }
  save({description:'CSS '+'测试'.repeat(400)});
  assert.equal(select()[0].description.length,320);
  tasks.skills.candidates=()=>{throw Error('missing');};assert.deepEqual(select(),[]);
});

test('promoted experience requires the exact enabled version and employee assignment',t=>{
  const {tasks,bot,select,save,candidate}=fixture(t),{name,source}=candidate,version='b'.repeat(64);
  const skill={name,version,description:'拆分独立 CSS 后核对暗色主题',source:'learned'};
  const head={kind:'head',name,version,enabled:true};
  tasks.skills.saveVersion(skill,source);
  tasks.skills.put('head:'+name,head);
  assert.deepEqual(select(),[]);
  save({status:'promoted',skillName:name,skillVersion:version});
  assert.deepEqual(select(),[]);
  bot.capabilities=[name];
  const [item]=select();
  assert.equal(item.version,version);assert.equal(item.kind,'skill');assert.equal(item.description,skill.description);
  tasks.skills.put('head:'+name,{...head,enabled:false});assert.deepEqual(select(),[]);
  tasks.skills.put('head:'+name,{...head,version:'other'});assert.deepEqual(select(),[]);
});

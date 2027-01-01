import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Operations} from '../operations.mjs';
import {ProjectStore} from '../projects/store.mjs';
import {ProjectService} from '../projects/service.mjs';
import {TaskManager,taskTools} from '../tasks/manager.mjs';
import {prepareWorkspace,applyWorkspace,workspaceDiff,git} from '../tasks/workspace.mjs';
import {developmentProfile,checkDevelopmentWrite} from '../tasks/self-development.mjs';
import {resolveTaskPath} from '../tasks/filesystem.mjs';
import {allowedTaskTools,hasFullFilesystemAccess} from '../tasks/execution.mjs';
import {candidatePatchDigest} from '../team/candidate-patch.mjs';

function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-self-'))),source=join(home,'project');
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  for(const name of ['web','tasks','tests'])mkdirSync(join(source,'services/bot',name),{recursive:true});
  for(const file of ['services/bot/web/workbench.jsx','services/bot/tasks/manager.mjs','pnpm-lock.yaml','services/bot/tests/existing.test.mjs'])
    writeFileSync(join(source,file),'original\n');
  writeFileSync(join(source,'package.json'),'{"name":"opennova"}');
  return {home,source};
}
const goal={kind:'agent',title:'小功能',goal:'改进工作台',selfDevelopment:true};
test('development and legacy projects share the same OpenNova checkout validation',t=>{
  const {source}=fixture(t);
  mkdirSync(join(source,'.git'));
  for(const scene of ['development','general',undefined,null]){
    assert.equal(developmentProfile(source,scene).source,source);
  }
  for(const scene of ['film','social','unknown']){
    assert.throws(()=>developmentProfile(source,scene),/self_development_source_required/);
  }
  writeFileSync(join(source,'package.json'),'{"name":"another-project"}');
  assert.throws(()=>developmentProfile(source,'development'),/self_development_source_required/);
});

test('software development chat binds self-development to its checkout even after switching to a local project',async t=>{
  const {home,source}=fixture(t),workspace=join(home,'default'),other=join(home,'other');
  mkdirSync(join(source,'.git'));mkdirSync(other);
  const ops=new Operations({home,workspace}),store=new ProjectStore({ops,home,workspace,developerMode:{enabled:true}});
  const tasks=new TaskManager({ops,home,developerMode:{enabled:true},workspace});
  tasks.tick=()=>{};
  try{
    let session;
    const projects=new ProjectService({store,ops,context:{capture:()=>({kind:'none'}),restore(){}},
      sessions:{activate({project}){session={sessionId:'test-'+project.id,cwd:project.workspace};},capture:()=>session}});
    tasks.projects=projects;
    const {result:selected}=await projects.openDevelopment({actionId:'select-source',revision:store.state().revision,directory:source,selfDevelopment:true});
    const request={id:'chat',signal:new AbortController().signal};
    const admission=projects.admit({expectedProject:projects.state(),projectScoped:true});
    const record=ops.submit(request.id,'调整团队看板样式','text',admission.context,admission);
    await projects.bind(record,request);
    const [, ,fields,start]=taskTools(tasks,()=>request).find(([name])=>name==='background_agent_start');
    assert.match(fields.selfDevelopment.description,/软件开发/);
    const {result:otherProject}=await projects.openDevelopment({actionId:'select-other',revision:store.state().revision,directory:other,selfDevelopment:false});
    assert.throws(()=>tasks.create({...goal,id:'wrong-source'}),/self_development_source_required/);
    const ordinary=tasks.create({id:'ordinary',kind:'agent',title:'分析',goal:'查看文件'}).task;
    assert.equal(ordinary.projectId,otherProject.id);
    assert.equal(ordinary.selfDevelopment,undefined);
    const saved=tasks.row('task',start({...goal,workspaceMode:'code'}).task.id);
    assert.equal(saved.projectId,selected.id);
    assert.equal(saved.projectContext.project.sceneId,'development');
    assert.equal(saved.projectContext.project.selfDevelopment,true);
    assert.equal(saved.candidateReview.source,source);
    assert.equal(hasFullFilesystemAccess(saved),false);
  }finally{await tasks.close();ops.close();}
});

test('foreground self-development pins the selected OpenNova checkout and cannot grant itself other tools',async t=>{
  const {home,source}=fixture(t),ops=new Operations({home,workspace:source});
  const tasks=new TaskManager({ops,home,developerMode:{enabled:true},workspace:source});
  try{
    const [, ,fields,start]=taskTools(tasks,()=>({id:'request-dev'})).find(([name])=>name==='background_agent_start');
    assert.equal(fields.selfDevelopment.type,'boolean');
    assert.throws(()=>start(goal),/self_development_source_required/);
    mkdirSync(join(source,'.git'));
    for(const changed of [{kind:'command'},{permission:'read-only'},{candidateReview:true},{skillNames:['video-production']},
      {workspaceMode:'general'},{autoContinue:1},{managementEnabled:false},{dependsOn:['other']},{selfDevelopment:'true'}]){
      assert.throws(()=>tasks.spec({...goal,...changed}),/invalid_self_development/);
    }
    const task=start(goal).task;
    const saved=tasks.row('task',task.id);
    assert.equal(saved.workspaceMode,'code');
    assert.equal(saved.management.enabled,true);
    assert.deepEqual(saved.skillNames,[]);
    assert.equal(saved.candidateReview.kind,'workbench-feature');
    assert.equal(saved.candidateReview.source,source);
    assert.equal(task.candidateReview,true);
    assert.equal(start(goal).task.id,task.id);
    assert.throws(()=>tasks.setDependencies({id:task.id,dependsOn:['other']}),/invalid_self_development/);
    assert.equal(hasFullFilesystemAccess(saved),false);
    assert.deepEqual(allowedTaskTools({...saved,networkTools:['web_search'],hostTools:['browser_open'],checksEnabled:true}),
      ['glob','grep','read','write','edit','task_command','task_question']);
    assert.equal(hasFullFilesystemAccess({...saved,candidateReview:undefined,selfDevelopment:false}),true);
  }finally{await tasks.close();ops.close();}
});

test('worktree edits exclude host code, existing tests, links, node_modules and the build entry',t=>{
  const {home,source}=fixture(t),workspace=join(home,'work');
  mkdirSync(join(source,'.git'));mkdirSync(join(workspace,'services/bot/web'),{recursive:true});
  const config={workspace,candidateReview:developmentProfile(source),permission:'full',policyVersion:2};
  const check=name=>checkDevelopmentWrite(config,resolveTaskPath(config,name));
  check('services/bot/web/tools.jsx');check('services/bot/tests/tools.test.mjs');
  symlinkSync(join(home,'missing'),join(workspace,'services/bot/web/dangling.jsx'));
  for(const file of ['services/bot/web/BUILD.mjs','services/bot/web/build.mjs','services/bot/web/dangling.jsx',
    'services/bot/tasks/manager.mjs','services/bot/tests/existing.test.mjs','services/bot/web/node_modules/file.jsx',
    'scripts/candidate/feature.mjs','.git/config','../project/package.json']){
    assert.throws(()=>check(file),/self_development_|outside_task_workspace/);
  }
});

test('applying a feature requires user action, current acceptance and the exact verified patch',async t=>{
  const {home,source}=fixture(t);
  await git(source,['init','-q']);await git(source,['add','.']);
  await git(source,['-c','user.name=Test','-c','user.email=test@localhost','commit','-qm','fixture']);
  const task={...goal,id:'dev',runId:'round',mode:'edit',workspaceMode:'code'};
  const w=await prepareWorkspace({home,source,taskId:task.id,mode:'edit'});
  const file='services/bot/web/workbench.jsx';
  writeFileSync(join(w.path,file),'tested\n');
  writeFileSync(join(w.path,'services/bot/tests/extra.test.mjs'),'new test\n');
  const patchSha256=candidatePatchDigest(w),diff=await workspaceDiff(home,{candidate:true});
  assert.equal(diff.patchSha256,patchSha256);
  const body={id:task.id,runId:task.runId,actionId:'confirm',revision:diff.revision};
  let reviewStatus='pending';
  const host={developerMode:{enabled:true},row:()=>task,summary:()=>({canContinue:true}),workers:new Map(),agentHome:()=>home,changed(){},
    supervisor:{summary:()=>({reviewStatus,reportId:'report'})},detail:()=>({}),
    reports:{assertCurrent:()=>({evidence:{candidateReview:{status:'passed',patchSha256}}})}};
  const manager=Object.assign(Object.create(TaskManager.prototype),host);
  const apply=(options)=>manager.applyChanges(body,options);
  await assert.rejects(apply(),/self_development_acceptance_required/);
  reviewStatus='accepted';
  await assert.rejects(apply({fromConversation:true}),/self_development_acceptance_required/);
  await assert.rejects(applyWorkspace(home,body,'0'.repeat(64)),/task_diff_changed/);
  assert.equal(readFileSync(join(source,file),'utf8'),'original\n');
  assert.equal((await apply()).application.status,'applied');
  assert.equal(readFileSync(join(source,file),'utf8'),'tested\n');
  assert.equal((await apply()).application.patchSha256,patchSha256);
  assert.throws(()=>manager.continue({...body,actionId:'continue'}),/self_development_already_applied/);
  assert.throws(()=>manager.message({id:task.id,messageId:'message',text:'继续优化'}),/self_development_already_applied/);
  assert.throws(()=>manager.newRun(task,2),/self_development_already_applied/);
  await assert.rejects(manager.applyChanges({...body,actionId:'another'}),/self_development_already_applied/);
});

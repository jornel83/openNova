/** No installed copy, external accounts, model or real developer command. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Operations} from '../operations.mjs';
import {Requests} from '../requests.mjs';
import {DeveloperMode} from '../developer-mode.mjs';
import {createControls} from '../controls.mjs';
import {createBridge} from '../http.mjs';
import {ProjectStore} from '../projects/store.mjs';
import {ProjectService} from '../projects/service.mjs';
import {TaskManager,taskTools} from '../tasks/manager.mjs';
import {INSTRUCTIONS,DEVELOPMENT_INSTRUCTIONS} from '../policy.mjs';

const agent={kind:'agent',title:'测试',goal:'只在临时目录验证',workspaceMode:'code'};
function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'nova-dev-mode-')));
  const source=join(root,'source'),alias=join(root,'alias'),local=join(root,'OpenNova example');
  for(const dir of ['.git','services/bot/tasks','services/bot/web'])mkdirSync(join(source,dir),{recursive:true});
  for(const name of ['services/bot/tasks/manager.mjs','services/bot/web/workbench.jsx','pnpm-lock.yaml'])
    writeFileSync(join(source,name),'fixture');
  writeFileSync(join(source,'package.json'),'{"name":"opennova"}');
  mkdirSync(local);symlinkSync(source,alias,'dir');
  const sessions=new Set();
  function open(profile='main',confirm=async()=>true){
    const home=join(root,profile,'bot'),workspace=join(root,profile,'workspace');
    const ops=new Operations({home,workspace}),developerMode=new DeveloperMode(ops.db,{confirm});
    const deps={ops,home,workspace,developerMode},store=new ProjectStore(deps);
    const tasks=new TaskManager({...deps,spawnWorker(){assert.fail('no worker should run');}});
    tasks.tick=()=>{};
    const projects=new ProjectService({ops,store,context:{capture:()=>({kind:'none'}),restore(){}},sessions:{activate(){}}});
    tasks.projects=projects;
    const requests=new Requests(ops,()=>assert.fail('no conversation should run'));
    const handle=createControls({ops,home,requests,projects,tasks});
    const mode=(body={})=>handle('/developer-mode',body,true);
    const close=async()=>{sessions.delete(close);await tasks.close();ops.close();};
    sessions.add(close);
    return {ops,store,projects,requests,tasks,developerMode,handle,mode,close};
  }
  t.after(async()=>{for(const close of sessions)await close();rmSync(root,{recursive:true,force:true});});
  return {root,source,alias,local,open};
}

test('only authenticated workbench writes change this space, with an explicit native approval',async t=>{
  const {open,root}=fixture(t);
  let confirmed=false,prompts=0;
  const f=open('main',async()=>{prompts++;return confirmed;});
  const server=createBridge({token:'offline-test',web:{assets:root},handle:f.handle});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const origin='http://127.0.0.1:'+server.address().port;
  const post=(path,body,headers={})=>fetch(origin+path,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
  const headers={Origin:origin,'X-OpenNova-Web':'1'},url='/web/api/developer-mode';
  const bearer={Authorization:'Bearer offline-test'};
  assert.equal((await post('/developer-mode',{enabled:true,webClient:true,interactiveWeb:true},bearer).then(r=>r.json())).error,'developer_mode_forbidden');
  assert.equal((await post(url,{enabled:true},headers)).status,401);
  const session=await post('/web/session',{},headers);
  headers.Cookie=session.headers.get('set-cookie').split(';')[0];
  assert.equal((await post(url,{enabled:true},headers)).status,403);
  headers['X-OpenNova-CSRF']=(await session.json()).csrf;
  const call=body=>post(url,body,headers).then(r=>r.json());
  assert.deepEqual(await call({}),{enabled:false});
  for(const body of [{enabled:1},{enabled:'true'},{enabled:true,profile:'beta'},{source:'web'}])
    assert.deepEqual(await call(body),{error:'invalid_developer_mode'});
  assert.equal(prompts,0);
  assert.deepEqual(await call({enabled:true}),{error:'developer_mode_cancelled'});
  assert.equal(f.developerMode.enabled,false);
  confirmed=true;
  assert.deepEqual(await call({enabled:true}),{enabled:true});
  assert.deepEqual(await call({enabled:true}),{enabled:true});
  assert.equal(prompts,2);
  assert.deepEqual(await open('beta').mode(),{enabled:false});
  assert.deepEqual(await open('test').mode(),{enabled:false});
  await f.close();
  const restarted=open();
  assert.deepEqual(await restarted.mode(),{enabled:true});
  assert.deepEqual(await restarted.mode({enabled:false}),{enabled:false});
  await restarted.close();
  assert.deepEqual(await open().mode(),{enabled:false});
});

test('source binding is checked by project stores, both local routes, and after a selection change',async t=>{
  const {open,source,alias,local}=fixture(t),{handle,store,projects,mode}=open();
  const input={kind:'opennova',actionId:'dev',revision:store.state().revision};
  for(const interactive of [false,true]){
    await assert.rejects(handle('/project-development-open',input,interactive),/developer_mode_required/);
    await assert.rejects(handle('/project-development-open',{...input,kind:'local',directory:alias},interactive),/developer_mode_required/);
  }
  const create=directory=>store.mutate({action:'create',actionId:'create',name:'fixture',directory}).result;
  for(const path of [source,alias,join(alias,'services/bot')])assert.throws(()=>create(path),/developer_mode_required/);
  const normal=create(local);
  assert.throws(()=>store.mutate({action:'update',actionId:'update',projectId:normal.id,revision:normal.revision,directory:source}),/developer_mode_required/);
  const project=await handle('/project-development-open',{...input,kind:'local',directory:local},true);
  assert.equal(project.result.directory,local);
  await mode({enabled:true});
  const openDev={selfDevelopment:true,actionId:'source',directory:source,revision:store.state().revision};
  const dev=(await projects.openDevelopment(openDev)).result;
  await mode({enabled:false});
  await assert.rejects(projects.openDevelopment(openDev),/developer_mode_required/);
  assert.throws(()=>projects.taskBinding(),/developer_mode_required/);
  assert.throws(()=>projects.admit({expectedProject:store.state(),projectScoped:true}),/developer_mode_required/);
  assert.throws(()=>store.mutate({action:'update',actionId:'detach',projectId:dev.id,revision:dev.revision,directory:local}),/developer_mode_required/);
  assert.equal(projects.detail(dev.id).project.directory,source);
  await projects.initialize();
  assert.equal(projects.state().focus,'daily');
  await assert.rejects(projects.transition({projectId:dev.id}),/developer_mode_required/);
});

test('lightweight project stores replay normal feedback but cannot skip the binding check',t=>{
  const {open,local,alias}=fixture(t),{ops}=open();
  const state={projectId:'feedback',focus:'work',revision:1};
  const project={id:state.projectId,status:'active',workspace:local,revision:1};
  const service=new ProjectService({ops,store:{state:()=>state,get:()=>project},context:{capture:()=>({kind:'none'})}});
  const admit=()=>service.admit({expectedProject:state,projectScoped:true});
  assert.equal(admit().entryProject.projectId,project.id);
  project.workspace=alias;
  assert.throws(admit,/developer_mode_required/);
  project.workspace=local;
  project.selfDevelopment=true;
  assert.throws(admit,/developer_mode_required/);
});

test('a pending native prompt cannot race a second write or publish unconfirmed state',async t=>{
  const {open}=fixture(t),prompt=Promise.withResolvers();
  const {mode}=open('main',()=>prompt.promise);
  const first=mode({enabled:true});
  assert.deepEqual(await mode(),{enabled:false});
  await assert.rejects(mode({enabled:false}),/bot_busy/);
  prompt.resolve(true);
  assert.deepEqual(await first,{enabled:true});
});

test('both development templates are absent from standard tools and rejected on stale and direct calls',async t=>{
  const {open,local}=fixture(t),{mode,developerMode,tasks,projects,store,handle}=open();
  await projects.openDevelopment({directory:local,revision:store.state().revision,actionId:'local'});
  const tool=()=>taskTools(tasks,()=>({id:'model'})).find(([name])=>name==='background_agent_start');
  assert.doesNotMatch(INSTRUCTIONS,/selfDevelopment|candidateReview/);
  assert.match(DEVELOPMENT_INSTRUCTIONS,/selfDevelopment/);
  for(const field of ['selfDevelopment','candidateReview']){
    assert.equal(tool()[2][field],undefined);
    const input={...agent,id:field,[field]:true,expectedProject:store.state()};
    for(const interactive of [true,false])await assert.rejects(handle('/background-task-start',input,interactive),/developer_mode_required/);
  }
  await mode({enabled:true});
  const [name,,properties,start]=tool(),definition=developerMode.projectTool({name,parameters:{properties}});
  assert.equal(definition.parameters.properties.selfDevelopment.type,'boolean');
  await mode({enabled:false});
  assert.equal(definition.parameters.properties.candidateReview,undefined);
  assert.equal(definition.parameters.properties.selfDevelopment,undefined);
  assert.equal(definition.parameters.properties.workspaceMode.type,'string');
  const task=tasks.create({...agent,id:'ordinary'}).task;
  assert.equal(task.status,'queued');
  await mode({enabled:true});
  await mode({enabled:false});
  tasks.projects=undefined;
  assert.throws(()=>start({...agent,selfDevelopment:true}),/developer_mode_required/);
  assert.equal(tasks.queries.nextQueued().id,task.id);
});

test('unfinished work protects mode changes, paused history stays readable, resume and diagnostics are gated',async t=>{
  const {open,source}=fixture(t),{mode,store,tasks,handle,projects}=open();
  await mode({enabled:true});
  await projects.openDevelopment({directory:source,revision:store.state().revision,actionId:'source',selfDevelopment:true});
  const input={...agent,id:'original',selfDevelopment:true};
  const {id,runId}=tasks.create(input).task;
  await assert.rejects(mode({enabled:false}),/developer_mode_busy/);
  tasks.pause({id,runId});
  const job=tasks.jobFor(id,runId);
  tasks.put('job',{...job,cleanupConfirmed:false});
  await assert.rejects(mode({enabled:false}),/developer_mode_busy/);
  tasks.put('job',job);
  tasks.featureUpgrade={status:()=>({phase:'installing'})};
  await assert.rejects(mode({enabled:false}),/developer_mode_busy/);
  tasks.featureUpgrade=undefined;
  const report={id:'report',eventId:'report-event',version:10,runId,taskId:id,assignmentVersion:1,status:'completed',summary:'保留历史',
    artifacts:[{id:'build-log',status:'missing'}],evidence:{candidateReview:{status:'passed',artifactIds:['build-log'],checks:['webBuild']},
      execution:{status:'completed',diagnostic:{reason:'internal'}},commands:[{log:'diagnostics'}]}};
  tasks.db.prepare('INSERT INTO team_report VALUES(?,?)').run(report.id,JSON.stringify(report));
  await mode({enabled:false});
  const saved=tasks.detail(id);
  assert.equal(saved.runs[0].id,runId);
  assert.equal(saved.task.status,'paused');
  assert.equal(saved.task.canContinue,false);
  assert.equal(saved.runs[0].job.logPath,undefined);
  assert.equal(saved.task.featureRelease,undefined);
  assert.equal(saved.teamReview.current.summary,report.summary);
  assert.deepEqual(saved.teamReview.current.artifacts,[]);
  assert.doesNotMatch(JSON.stringify(saved.teamReview),/webBuild|build-log|diagnostics/);
  assert.throws(()=>tasks.reportArtifact({id,reportId:report.id,artifactId:'build-log'}),/developer_mode_required/);
  assert.deepEqual(tasks.reports.raw(report.id),report);
  assert.throws(()=>tasks.create(input),/developer_mode_required/);
  tasks.featureUpgrade={status(){},request:()=>assert.fail('no installer')};
  const body={id,runId,actionId:'action',revision:'fixture'};
  for(const route of ['continue','diff','apply','log','retry','message','feature-upgrade'])
    await assert.rejects(handle('/background-task-'+route,body,true),/developer_mode_required/);
  await assert.rejects(handle('/background-task-feature-upgrade',body),/feature_upgrade_unavailable/);
  await assert.rejects(handle('/background-task-continue',body),/developer_mode_required/);
  const original=tasks.row('task',id);
  assert.throws(()=>tasks.newRun(original,2),/developer_mode_required/);
  assert.equal(tasks.row('task',id).runId,runId);
  await mode({enabled:true});
  assert.equal(tasks.detail(id).task.canContinue,true);
  assert.deepEqual(tasks.detail(id).teamReview.current.evidence.candidateReview.checks,['webBuild']);
});

test('old queued developer and review jobs stay inert without starving normal work',async t=>{
  const {open}=fixture(t),f=open();
  f.tasks.projects=undefined;
  for(const id of ['dev','review','normal'])f.tasks.create({...agent,id});
  const dev=f.tasks.row('task','dev'),review=f.tasks.row('task','review');
  f.tasks.put('task',{...dev,candidateReview:{kind:'workbench-feature'}});
  f.tasks.put('task',{...review,managementReview:{targetTaskId:dev.id}});
  await f.close();
  const {tasks}=open();
  assert.equal(tasks.queries.nextQueued().id,'normal');
  for(const id of [dev.id,review.id]){
    const task=tasks.row('task',id);
    assert.equal(task.status,'queued');
    assert.throws(()=>tasks.launch(task),/developer_mode_required/);
  }
});

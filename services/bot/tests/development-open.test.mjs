import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createControls} from '../controls.mjs';
import {createBridge} from '../http.mjs';
import {Operations} from '../operations.mjs';
import {ProjectStore} from '../projects/store.mjs';
import {ProjectService} from '../projects/service.mjs';
import {openDevelopmentProject} from '../projects/development.mjs';
import {git,prepareWorkspace} from '../tasks/workspace.mjs';
import {reportPatch} from '../team/candidate-patch.mjs';

function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'nova-development-')));
  const home=join(root,'bot'),workspace=join(root,'default'),config=join(root,'config');
  mkdirSync(config);
  const hint=join(config,'development-source.json');
  const ops=new Operations({home,workspace}),store=new ProjectStore({ops,home,workspace,developerMode:{enabled:true}});
  t.after(()=>{ops.close();rmSync(root,{recursive:true,force:true});});
  const sessions={activate({project}){this.cwd=project.workspace;}};
  const projects=new ProjectService({store,ops,sessions,context:{capture:()=>({kind:'none'}),restore(){}}});
  let sequence=0;
  const body=(kind='opennova',directory)=>({kind,actionId:'open-'+ ++sequence,revision:projects.state().revision,
    ...(directory===undefined?{}:{directory})});
  const open=(input=body(),sourceRoot=join(root,'no-source'))=>openDevelopmentProject(projects,input,sourceRoot);
  return {root,hint,ops,store,projects,sessions,body,open,
    install:source=>writeFileSync(hint,JSON.stringify({version:1,source}))};
}

async function checkout(root,name,{commit=true}={}){
  const source=join(root,name);
  for(const folder of ['web','tasks'])mkdirSync(join(source,'services/bot',folder),{recursive:true});
  for(const file of ['pnpm-lock.yaml','services/bot/web/workbench.jsx','services/bot/tasks/manager.mjs'])
    writeFileSync(join(source,file),'test fixture\n');
  writeFileSync(join(source,'package.json'),'{"name":"opennova"}');
  const env={GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'};
  await git(source,['init','-q'],{env});
  if(commit){
    await git(source,['add','.'],{env});
    await git(source,['-c','user.name=Fixture','-c','user.email=test@localhost','commit','-qm','fixture'],{env});
  }
  return source;
}

test('workbench requires a session and CSRF before opening local or installer-linked projects without dispatch',async t=>{
  const f=fixture(t),source=await checkout(f.root,'OpenNova 源码'),local=join(f.root,'普通项目');
  mkdirSync(local);f.install(source);
  let exclusive=0;
  const requests={exclusive(fn){exclusive++;return fn();}};
  const tasks=new Proxy({},{get(){assert.fail('opening a project must not dispatch a task');}});
  const handle=createControls({ops:f.ops,projects:f.projects,requests,tasks});
  const server=createBridge({token:'test-only',web:{assets:join(f.root,'default')},handle});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const origin='http://127.0.0.1:'+server.address().port;
  const post=(path,body,headers={})=>fetch(origin+'/web/'+path,{method:'POST',body:JSON.stringify(body),
    headers:{Origin:origin,'Content-Type':'application/json','X-OpenNova-Web':'1',...headers}});
  const path='api/project-development-open',input=f.body('local',local);
  assert.equal((await post(path,input)).status,401);
  const session=await post('session',{});
  const Cookie=session.headers.get('set-cookie').split(';')[0];
  const auth={Cookie,'X-OpenNova-CSRF':(await session.json()).csrf};
  assert.equal((await post(path,input,{Cookie})).status,403);
  assert.equal(exclusive,0);
  const ordinary=await (await post(path,input,auth)).json();
  assert.equal(ordinary.result.name,'普通项目');
  assert.equal(ordinary.result.sceneId,'development');
  assert.equal(ordinary.result.selfDevelopment,undefined);
  assert.equal(f.sessions.cwd,local);
  const linked=await (await post(path,f.body(),auth)).json();
  assert.equal(linked.result.name,'OpenNova 自主开发');
  assert.equal(linked.result.directory,source);
  assert.equal(linked.state.projectId,linked.result.id);
  assert.equal(linked.state.focus,'work');
  assert.equal(f.projects.taskBinding().projectContext.project.selfDevelopment,true);
  assert.equal(f.sessions.cwd,source);
  assert.equal(exclusive,2);
  assert.equal(f.ops.db.prepare("SELECT count(*) AS total FROM records WHERE kind='request'").get().total,0);
});

test('local folders reopen by canonical path, reject malformed and stale selections and leave the current project intact',async t=>{
  const f=fixture(t),local=join(f.root,'my project'),alias=join(f.root,'link');
  mkdirSync(local);symlinkSync(local,alias);
  const input=f.body('local',local),first=await f.open(input);
  assert.equal((await f.open(input)).replayed,true);
  const second=await f.open(f.body('local',alias));
  assert.equal(second.result.id,first.result.id);
  assert.equal(second.result.directory,local);
  const before=f.store.view();
  await assert.rejects(f.open(input),/project_state_changed/);
  await assert.rejects(f.open({...input,actionId:'stale'}),/project_state_changed/);
  await assert.rejects(f.open({...f.body('local',local),selfDevelopment:true}),/invalid_project_action/);
  await assert.rejects(f.open(f.body('unrecognized',local)),/invalid_project_action/);
  writeFileSync(f.hint,'file');
  for(const value of [undefined,'','../other',f.hint,join(f.root,'missing')]){
    await assert.rejects(f.open(f.body('local',value)),/invalid_project_directory/);
  }
  assert.deepEqual(f.store.view(),before);
});

test('source launches can use their own checkout, ignoring malformed or symlinked installer hints',async t=>{
  const f=fixture(t),source=await checkout(f.root,'from-source');
  writeFileSync(f.hint,'not json');
  await assert.rejects(f.open(),/self_development_source_required/);
  const untrusted=join(f.root,'redirect.json');
  renameSync(f.hint,untrusted);symlinkSync(untrusted,f.hint);
  writeFileSync(untrusted,JSON.stringify({version:1,source}));
  await assert.rejects(f.open(),/self_development_source_required/);
  const opened=await f.open(f.body(),source);
  assert.equal(opened.result.workspace,source);
  assert.equal((await f.open()).result.id,opened.result.id);
});

test('automatic and manual linking and task snapshots survive a parent with stripped Git config keys',async t=>{
  const f=fixture(t),source=await checkout(f.root,'OpenNova 源码');
  f.install(source);
  const parent=process.env;
  process.env={...parent,GIT_CONFIG_COUNT:'1',GIT_CONFIG_VALUE_0:'unused',
    GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'};
  delete process.env.GIT_CONFIG_KEY_0;
  try{
    const first=await f.open();
    assert.equal(first.result.directory,source);
    assert.equal((await f.open(f.body('opennova',source))).result.id,first.result.id);
    process.env.GIT_DIR=join(f.root,'another-repo');
    process.env.GIT_INDEX_FILE=join(f.root,'wrong-index');
    writeFileSync(join(source,'draft.txt'),'uncommitted');
    const workspace=await prepareWorkspace({source,home:join(f.root,'task'),taskId:'git-env',mode:'edit'});
    assert.equal((await git(workspace.path,['show','HEAD:draft.txt'])).trim(),'uncommitted');
    assert.equal((await git(source,['diff','--cached','--name-only'])).trim(),'');
    writeFileSync(join(workspace.path,'draft.txt'),'changed');
    assert.deepEqual(reportPatch(workspace,{candidate:true}).names,['draft.txt']);
  }finally{process.env=parent;}
});

test('a missing Git executable is not reported as an invalid project directory',async t=>{
  const f=fixture(t),source=await checkout(f.root,'valid');
  f.install(source);
  const parent=process.env,before=f.store.view();
  process.env={...parent,PATH:f.root};
  try{
    await assert.rejects(f.open(),/self_development_git_unavailable/);
    assert.deepEqual(f.store.view(),before);
  }finally{process.env=parent;}
});

test('a missing or moved checkout can be picked again and reopened without duplicating its new project',async t=>{
  const f=fixture(t),source=await checkout(f.root,'original'),moved=join(f.root,'moved');
  await assert.rejects(f.open(),/self_development_source_required/);
  f.install(source);
  const original=await f.open();
  renameSync(source,moved);
  await assert.rejects(f.open(),/self_development_source_required/);
  const linked=await f.open(f.body('opennova',moved));
  assert.equal(linked.result.directory,moved);
  assert.equal((await f.open()).result.id,linked.result.id);
  assert.equal(f.store.list().filter(p=>p.directory===moved).length,1);
  assert.equal(f.store.get(original.result.id).directory,source);
  const newer=await checkout(f.root,'another');
  await f.open(f.body('opennova',newer));
  await assert.rejects(f.open(),/self_development_source_required/);
  assert.equal(f.sessions.cwd,newer);
  f.install(moved);
  assert.equal((await f.open(f.body(),newer)).result.id,linked.result.id);
});

test('manual source selection requires a committed OpenNova Git root outside app and staging bundles, with no fallback',async t=>{
  const f=fixture(t),valid=await checkout(f.root,'valid'),empty=await checkout(f.root,'empty',{commit:false});
  const app=await checkout(f.root,'OpenNova.app/Contents/Resources/app');
  const payload=await checkout(f.root,'OpenNova.payload/Contents/Resources/app');
  const alias=join(f.root,'source-link');symlinkSync(app,alias);
  const elsewhere=await checkout(f.root,'wrong-root');
  await git(elsewhere,['config','--local','core.worktree',valid]);
  const wrong=await checkout(f.root,'other');
  writeFileSync(join(wrong,'package.json'),'{"name":"unrelated"}');
  f.install(valid);
  const before=f.store.view();
  for(const bad of [null,'','relative',empty,app,payload,alias,elsewhere,wrong,join(valid,'services'),join(valid,'package.json')]){
    await assert.rejects(f.open(f.body('opennova',bad),valid),/self_development_source_required/);
  }
  assert.deepEqual(f.store.view(),before);
  assert.equal((await f.open()).result.directory,valid);
});

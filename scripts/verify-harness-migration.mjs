#!/usr/bin/env node
/** Exercise two built checkouts or packaged Hosts with one offline Bot home, then restore it. */
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {ROOT,requireBuiltHarness} from '../services/runtime/sources.mjs';
import {git} from '../services/bot/tasks/workspace.mjs';
import {backupState,verifyBackup,restoreState,assertRestoreLocation} from '../tools/bot/state-backup.mjs';

if(![3,4].includes(process.argv.length))throw Error('Usage: node scripts/verify-harness-migration.mjs <previous built OpenNova root or Contents/Resources/app> [candidate Contents/Resources/app]');
const previous=realpathSync(process.argv[2]);
const candidate=process.argv[3]?realpathSync(process.argv[3]):ROOT;
assert.notEqual(requireBuiltHarness(previous).manifest.components.harness.revision,
  requireBuiltHarness(candidate).manifest.components.harness.revision,'Choose a different Harness revision');
const dir=realpathSync(mkdtempSync(join(tmpdir(),'nova-migration-')));
// The desktop Workspace is a sibling of the Bot state, outside the Bot backup.
const home=join(dir,'bot'),workspace=join(dir,'Workspace'),backup=join(dir,'backup');
const workspaceBackup=join(dir,'workspace-backup');
const token=randomUUID();
async function freePort(){
  const server=createServer();server.listen(0,'127.0.0.1');await once(server,'listening');
  const {port}=server.address();await new Promise(resolve=>server.close(resolve));return port;
}
const port=await freePort();let webPort=await freePort();while(webPort===port)webPort=await freePort();
const env={HOME:dir,PATH:dirname(process.execPath)+':'+process.env.PATH,TMPDIR:dir,
  LANG:'en_US.UTF-8',DSH_HOME:join(home,'harness'),OPENNOVA_APP_DATA:dir,OPENNOVA_BOT_HOME:home,OPENNOVA_WORKSPACE:workspace,
  OPENNOVA_CONFIG:join(dir,'voice.json'),OPENNOVA_SECRETS_FILE:join(dir,'secrets.json'),OPENNOVA_SIWC_STORAGE:join(dir,'auth'),
  OPENNOVA_ARK_KEY_FILE:join(dir,'ark.key'),OPENNOVA_GITHUB_TOKEN_FILE:join(dir,'github.token'),
  OPENNOVA_BOT_PORT:String(port),OPENNOVA_BOT_WEB_PORT:String(webPort),OPENNOVA_NODE:process.execPath};
async function api(path,body={}){
  const response=await fetch('http://127.0.0.1:'+port+path,{method:'POST',headers:{
    Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(8000)});
  assert.equal(response.status,200,await response.clone().text());return response.json();
}
let child,logs='';
async function waitFor(fn){
  const deadline=Date.now()+45000;
  while(Date.now()<deadline){
    if(child.exitCode!==null||child.signalCode)throw Error('Bot exited. '+logs);
    const result=await fn();if(result)return result;
    await delay(100);
  }
  throw Error('Bot timeout. '+logs);
}
async function start(root){
  const sources=requireBuiltHarness(root);
  const packaged=root===candidate?!!process.argv[3]:root.endsWith('/Contents/Resources/app')&&existsSync(join(root,'../../Info.plist'));
  const hostEnv=packaged?{...env,OPENNOVA_PACKAGED:'1'}:env;
  const from=file=>import(pathToFileURL(join(root,'services/bot',file)));
  const {botSettings}=await from('settings.mjs'),{runtimePatch}=await from('configuration.mjs');
  const bot={...botSettings(hostEnv),workspace};
  assert.equal(bot.home,home);
  assert.equal(bot.tokenPath,join(home,'client.token'));
  writeFileSync(bot.tokenPath,token,{mode:0o600});
  const patch=runtimePatch({bot,agent:{harnessRoot:sources.harnessRoot},webAssets:join(root,'output/bot/web'),desktop:true});
  const plugins=patch.flatMap(row=>row.insert??[]);
  // Packages omit tests. Resolve both offline providers before starting either
  // Host, keeping the previous checkout's pair only when it is complete.
  const fixturePath=(base,name)=>join(base,'services/bot/tests/fixtures',name+'.mjs');
  const fixtureRoot=!packaged&&root===previous&&['mock-provider','task-provider'].every(name=>existsSync(fixturePath(root,name)))?root:ROOT;
  const fixture=name=>realpathSync(fixturePath(fixtureRoot,name));
  plugins.find(p=>p.id==='opennova-chatgpt').name=fixture('mock-provider');
  plugins.find(p=>p.id==='opennova-bot').config.agentProviderModule=fixture('task-provider');
  console.log(root===previous?'Previous':'Candidate',sources.manifest.components.harness.revision,
    packaged?'packaged':'checkout',fixtureRoot===ROOT?'current offline fixtures':'previous offline fixtures');
  const file=join(dir,'test.patch.json');writeFileSync(file,JSON.stringify(patch));
  logs='';
  child=spawn(process.execPath,[join(sources.harnessRoot,'apps/cli/lib/bin.js'),'--profile','web','--patch',file,
    '--host','127.0.0.1','--port',String(webPort),'--no-open'],{cwd:workspace,stdio:['ignore','pipe','pipe'],
    env:{...hostEnv,
      OPENNOVA_BOT_PLUGIN:sources.botRoot,OPENNOVA_HARNESS_ROOT:sources.harnessRoot,
      NODE_OPTIONS:'--import='+JSON.stringify(join(root,'services/bot/resolve.mjs'))}});
  for(const stream of [child.stdout,child.stderr])stream.on('data',data=>{logs=(logs+data).slice(-6000);});
  return waitFor(async()=>{const health=await api('/health').catch(()=>null);return health?.ready&&health;});
}
async function stop(){
  if(!child||child.exitCode!==null||child.signalCode)return;
  const exited=once(child,'exit');child.kill('SIGTERM');
  const timer=setTimeout(()=>child.kill('SIGKILL'),10000);
  try{await exited;}finally{clearTimeout(timer);}
}
async function ask(id,text='hello'){
  await api('/ask',{id,text,source:'text'});
  return waitFor(async()=>{
    const result=await api('/result',{id});
    if(result.status==='failed')throw Error(JSON.stringify(result)+'\n'+logs);
    return result.status==='completed'&&result;
  });
}
try{
  mkdirSync(home,{mode:0o700});
  mkdirSync(workspace,{recursive:true});await git(workspace,['init','-q']);
  writeFileSync(join(workspace,'sample.txt'),'original\n');
  await git(workspace,['add','sample.txt']);
  await git(workspace,['-c','user.name=Fixture','-c','user.email=test@localhost','commit','-qm','fixture']);
  const first=await start(previous);
  assert.equal((await ask('old-request')).text,'offline:hello');
  // The goal is repeated on every run. Put the history marker only in an old
  // continuation so a fresh session cannot answer the resume probe correctly.
  const request=await ask('old-task','agent:'+JSON.stringify({title:'迁移测试',goal:'FIXTURE_QUESTION',mode:'edit',timeoutMs:60000}));
  const task=await waitFor(async()=>(await api('/background-tasks')).tasks.find(t=>t.requestId==='old-task'&&t.status==='waiting_input'));
  assert.ok(task.sessionId&&task.projectId);
  assert.equal(task.projectId,request.projectId);
  const detail=()=>api('/background-task',{id:task.id});
  const old=await api('/background-task-continue',{id:task.id,runId:task.runId,actionId:'old-answer',text:'FIXTURE_COMMAND REMEMBER_ALPHA'});
  const started=join(old.workspace.path,'started');
  await waitFor(()=>existsSync(started));
  const commandPid=readFileSync(started,'utf8');
  assert.match(commandPid,/^\d+$/);
  await api('/background-task-pause',{id:task.id,runId:old.task.runId});
  await waitFor(async()=>(await detail()).task.status==='paused');
  const paused=await api('/background-task-message',{id:task.id,messageId:'migration-message',text:'RESUME_ONLY'});
  const receipts=d=>d.runs.map(run=>({id:run.id,jobId:run.jobId,status:run.status,
    steps:run.jobs.map(({id,tool,status})=>({id,tool,status}))}));
  const before=receipts(paused);
  assert.deepEqual(before.flatMap(r=>r.steps.map(s=>s.tool)),['task_question','task_command']);
  assert.equal(before[1].steps[0].status,'interrupted');
  assert.equal(paused.messages[0].delivery.status,'pending');
  await stop();
  const {Operations}=await import(pathToFileURL(join(previous,'services/bot/operations.mjs')));
  const {ProjectMemory}=await import(pathToFileURL(join(previous,'services/bot/projects/memory.mjs')));
  const {uploadChatImage}=await import(pathToFileURL(join(previous,'services/bot/projects/chat-images.mjs')));
  const {Readable}=await import('node:stream');
  const {DatabaseSync}=await import('node:sqlite');
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOYebcDAAQRAf+GrCQkAAAAAElFTkSuQmCC','base64');
  const projects={state:()=>({focus:'work',projectId:task.projectId})};
  const ops=new Operations({home,workspace});
  let mem,file,pic;
  try{
    const projectMemory=new ProjectMemory({ops,projects,getRequest:()=>({id:'old-task'})});
    mem=projectMemory.mutate('remember',{scope:'own',text:'fixture project memory'});
    assert.equal(mem.projectId,task.projectId);
    file=ops.writeFile('delivered.md','fixture legacy delivery');
    assert.equal(file.status,'applied');
    pic=await uploadChatImage(ops,projects,{projectId:task.projectId,filename:'test.png',stream:Readable.from([png])});
  }finally{ops.close();}
  const recorded=()=>{
    const db=new DatabaseSync(join(home,'bridge.sqlite'),{readOnly:true});
    try {
      const read=id=>JSON.parse(db.prepare('SELECT body FROM records WHERE id=?').get(id).body);
      const bytes=db.prepare('SELECT data FROM project_chat_image WHERE id=? AND project_id=?').get(pic.id,task.projectId).data;
      assert.ok(Buffer.from(bytes).equals(png));
      assert.equal(readFileSync(join(workspace,'delivered.md'),'utf8'),'fixture legacy delivery');
      return [read(mem.recordId),read(file.id)];
    }finally{db.close();}
  };
  const baseline=recorded();
  assert.equal(baseline[0].text,'fixture project memory');
  console.log('Previous version created project history, a paused command and a pending supplement.');
  await backupState({home,destination:backup,port,repository:previous});
  await verifyBackup({directory:backup});
  cpSync(workspace,workspaceBackup,{recursive:true,verbatimSymlinks:true});
  const checkTask=(d,status)=>{
    const completed=status==='completed';
    assert.equal(d.task.status,status);
    assert.equal(d.task.sessionId,task.sessionId);
    assert.equal(d.task.projectId,task.projectId);
    assert.equal(d.workspace.path,old.workspace.path);
    assert.deepEqual(receipts(d).slice(0,before.length),before);
    assert.equal(d.runs.length,before.length+Number(completed));
    assert.equal(readFileSync(started,'utf8'),commandPid);
    assert.equal(d.messages.length,1);
    assert.equal(d.messages[0].id,'migration-message');
    assert.equal(d.messages[0].delivery.status,completed?'delivered':'pending');
    if(completed){
      const last=d.runs.at(-1);
      assert.equal(d.messages[0].delivery.runId,last.id);
      assert.equal(last.result.text,'resumed; remembered=true');
      assert.deepEqual(last.jobs,[]);
    }else assert.equal(d.task.runId,old.task.runId);
  };
  const check=async(root,status)=>{
    const health=await start(root);
    const origin='http://127.0.0.1:'+port;
    const headers={Origin:origin,'X-OpenNova-Web':'1','Content-Type':'application/json'};
    const session=await fetch(origin+'/web/session',{method:'POST',headers,body:'{}'});
    assert.equal(session.status,200);
    headers.Cookie=session.headers.get('set-cookie').split(';')[0];
    headers['X-OpenNova-CSRF']=(await session.json()).csrf;
    const web=async(name,body)=>{
      const response=await fetch(origin+'/web/api/'+name,{method:'POST',headers,body:JSON.stringify(body),signal:AbortSignal.timeout(8000)});
      assert.equal(response.status,200,name);
      return response;
    };
    const verifyHistory=async()=>{
      assert.deepEqual(recorded(),baseline);
      const preview=await web('project-chat-image-preview',{projectId:task.projectId,id:pic.id});
      assert.ok(Buffer.from(await preview.arrayBuffer()).equals(png));
      checkTask(await detail(),status);
    };
    await verifyHistory();
    if(root===candidate){
      for(const [path,file] of [['/','index.html'],['/workbench','workbench.html'],['/assets/app.js','assets/app.js'],['/assets/workbench.js','assets/workbench.js']]){
        const response=await fetch(origin+path);
        assert.equal(response.status,200,path);
        assert.ok(Buffer.from(await response.arrayBuffer()).equals(readFileSync(join(root,'output/bot/web',file))),file);
      }
      const control=async action=>(await web('computer-use',{action})).json();
      const initial=await control('status');
      assert.equal(initial.enabled,false);
      assert.equal(initial.question,null);
      assert.equal(initial.review,null);
      if(process.argv[3])assert.ok(initial.available&&initial.eligible,initial.reason);
      if(initial.available&&initial.eligible){
        // This switch is local to the isolated Host. No native connection or tool call.
        assert.equal((await control('enable')).enabled,true);
        await verifyHistory();
        console.log('Computer Use default off, both web bundles and on/off history checks passed.');
      }else console.log('Verified default off and both web bundles. Desktop switch unavailable in this configuration.');
    }
    console.log('Project memory, delivered file, receipt and original PNG preview verified.');
    assert.equal(health.botId,first.botId);assert.equal(health.sessionId,first.sessionId);
    assert.equal((await api('/result',{id:'old-request'})).text,'offline:hello');
    assert.equal((await api('/result',{id:'old-task'})).projectId,task.projectId);
  };
  await check(candidate,'paused');
  assert.equal((await ask('new-request')).text,'offline:hello');
  const continuation={id:task.id,runId:old.task.runId,actionId:'migration-resume'};
  await api('/background-task-continue',continuation);
  const resumed=await waitFor(async()=>{
    const d=await detail();if(d.task.status==='failed')throw Error(JSON.stringify(d.runs.at(-1).error));
    return d.task.status==='completed'&&d;
  });
  checkTask(resumed,'completed');
  await stop();await check(candidate,'completed');
  assert.equal((await api('/result',{id:'new-request'})).text,'offline:hello');
  const replay=await api('/background-task-continue',continuation);
  checkTask(replay,'completed');
  assert.deepEqual(receipts(replay),receipts(resumed));
  await stop();console.log('Upgraded history, project, receipts, supplement delivery and idempotent resume after restart verified.');
  writeFileSync(join(workspace,'sample.txt'),'after upgrade\n');
  renameSync(home,join(dir,'upgraded'));
  renameSync(workspace,join(dir,'upgraded-workspace'));
  renameSync(workspaceBackup,workspace);
  assert.equal(readFileSync(join(workspace,'sample.txt'),'utf8'),'original\n');
  assert.equal(readFileSync(join(dir,'upgraded-workspace','sample.txt'),'utf8'),'after upgrade\n');
  const staging=join(dir,'staging');await restoreState({directory:backup,destination:staging});
  assert.throws(()=>assertRestoreLocation(staging));renameSync(staging,home);assertRestoreLocation(home);
  await check(previous,'paused');
  assert.ok(!(await api('/snapshot')).messages.some(m=>m.id==='new-request'));
  assert.equal((await ask('rollback-request')).text,'offline:hello');
  console.log('Rollback at original paths restored pre-upgrade history, task state and the separate Workspace.');
}finally{
  await stop();rmSync(dir,{recursive:true,force:true});
}

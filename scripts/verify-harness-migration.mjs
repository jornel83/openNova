#!/usr/bin/env node
/** Exercise an old and new built checkout with the same offline Bot home, then restore it. */
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {mkdirSync,mkdtempSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {ROOT,requireBuiltHarness} from '../services/runtime/sources.mjs';
import {git} from '../services/bot/tasks/workspace.mjs';
import {backupState,verifyBackup,restoreState,assertRestoreLocation} from '../tools/bot/state-backup.mjs';

if(process.argv.length!==3)throw Error('Usage: node scripts/verify-harness-migration.mjs <previous built OpenNova root>');
const previous=realpathSync(process.argv[2]);
assert.notEqual(requireBuiltHarness(previous).manifest.components.harness.revision,
  requireBuiltHarness().manifest.components.harness.revision,'Choose a different Harness revision');
const dir=realpathSync(mkdtempSync(join(tmpdir(),'nova-migration-')));
const home=join(dir,'bot-state'),workspace=join(home,'workspace'),backup=join(dir,'backup');
const token=randomUUID();
async function freePort(){
  const server=createServer();server.listen(0,'127.0.0.1');await once(server,'listening');
  const {port}=server.address();await new Promise(resolve=>server.close(resolve));return port;
}
const port=await freePort();let webPort=await freePort();while(webPort===port)webPort=await freePort();
const env={HOME:dir,PATH:dirname(process.execPath)+':'+process.env.PATH,TMPDIR:dir,
  LANG:'en_US.UTF-8',DSH_HOME:join(home,'harness'),OPENNOVA_BOT_HOME:home,OPENNOVA_WORKSPACE:workspace,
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
  const from=file=>import(pathToFileURL(join(root,'services/bot',file)));
  const {botSettings}=await from('settings.mjs'),{runtimePatch}=await from('configuration.mjs');
  const bot={...botSettings(env),workspace};
  writeFileSync(bot.tokenPath,token,{mode:0o600});
  const patch=runtimePatch({bot,agent:{harnessRoot:sources.harnessRoot},webAssets:join(root,'output/bot/web'),desktop:true});
  const plugins=patch.flatMap(row=>row.insert??[]);
  const fixture=name=>join(root,'services/bot/tests/fixtures',name+'.mjs');
  plugins.find(p=>p.id==='opennova-chatgpt').name=fixture('mock-provider');
  plugins.find(p=>p.id==='opennova-bot').config.agentProviderModule=fixture('task-provider');
  const file=join(dir,'test.patch.json');writeFileSync(file,JSON.stringify(patch));
  logs='';
  child=spawn(process.execPath,[join(sources.harnessRoot,'apps/cli/lib/bin.js'),'--profile','web','--patch',file,
    '--host','127.0.0.1','--port',String(webPort),'--no-open'],{cwd:workspace,stdio:['ignore','pipe','pipe'],
    env:{...env,OPENNOVA_BOT_PLUGIN:sources.botRoot,OPENNOVA_HARNESS_ROOT:sources.harnessRoot,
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
  mkdirSync(workspace,{recursive:true});await git(workspace,['init','-q']);
  writeFileSync(join(workspace,'sample.txt'),'original\n');
  await git(workspace,['add','sample.txt']);
  await git(workspace,['-c','user.name=Fixture','-c','user.email=test@localhost','commit','-qm','fixture']);
  const first=await start(previous);
  assert.equal((await ask('old-request')).text,'offline:hello');
  await ask('old-task','agent:'+JSON.stringify({title:'迁移测试',goal:'FIXTURE_COMMAND REMEMBER_ALPHA',mode:'edit',timeoutMs:60000}));
  const task=await waitFor(async()=>(await api('/background-tasks')).tasks.find(t=>t.requestId==='old-task'&&t.status==='running'));
  const detail=()=>api('/background-task',{id:task.id});
  await waitFor(async()=>(await detail()).runs[0].jobs?.some(j=>j.tool==='task_command'));
  await api('/background-task-pause',{id:task.id,runId:task.runId});
  await waitFor(async()=>(await detail()).task.status==='paused');
  await stop();
  console.log('Previous version created history and a paused agent task.');
  await backupState({home,destination:backup,port,repository:previous});
  await verifyBackup({directory:backup});
  const check=async(root,status)=>{
    const health=await start(root);
    assert.equal(health.botId,first.botId);assert.equal(health.sessionId,first.sessionId);
    assert.equal((await api('/result',{id:'old-request'})).text,'offline:hello');
    assert.equal((await detail()).task.status,status);
  };
  await check(ROOT,'paused');
  assert.equal((await ask('new-request')).text,'offline:hello');
  await api('/background-task-continue',{id:task.id,runId:task.runId,actionId:'migration-resume',text:'RESUME_ONLY'});
  const resumed=await waitFor(async()=>{
    const d=await detail();if(d.task.status==='failed')throw Error(JSON.stringify(d.runs.at(-1).error));
    return d.task.status==='completed'&&d;
  });
  assert.equal(resumed.runs.length,2);assert.match(resumed.runs[1].result.text,/remembered=true/);
  await stop();await check(ROOT,'completed');
  assert.equal((await api('/result',{id:'new-request'})).text,'offline:hello');
  assert.equal((await detail()).runs.length,2);
  await stop();console.log('Upgraded history, resume and second start verified.');
  renameSync(home,join(dir,'upgraded'));
  const staging=join(dir,'staging');await restoreState({directory:backup,destination:staging});
  assert.throws(()=>assertRestoreLocation(staging));renameSync(staging,home);assertRestoreLocation(home);
  await check(previous,'paused');assert.equal((await detail()).runs.length,1);
  assert.ok(!(await api('/snapshot')).messages.some(m=>m.id==='new-request'));
  assert.equal((await ask('rollback-request')).text,'offline:hello');
  console.log('Rollback at original path restored pre-upgrade history and task state.');
}finally{
  await stop();rmSync(dir,{recursive:true,force:true});
}

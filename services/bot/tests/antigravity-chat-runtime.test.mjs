import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {lifecycleHost} from './fixtures/lifecycle-host.mjs';

test('Antigravity runs project and daily chats and pinned background tasks in isolated CLI sessions', {timeout:90000}, async t => {
  const profile = mkdtempSync(join(tmpdir(), 'opennova-offline-agy-'));
  t.after(() => rmSync(profile, {recursive:true, force:true}));
  const bin = join(profile,'.local','bin');
  mkdirSync(bin, {recursive:true});
  const log = join(profile,'calls.jsonl');
  writeFileSync(log, '');
  writeFileSync(join(bin,'agy'), `#!${process.execPath}
const {appendFileSync} = require('node:fs');
const {randomUUID} = require('node:crypto');
(async () => {
  if (!process.argv.includes('--input-format')) {
    const {statusLine} = JSON.parse(process.argv[process.argv.indexOf('--settings')+1]);
    require('node:child_process').execSync(statusLine.command,{input:JSON.stringify({plan_tier:'Google AI Pro'})});
    return setTimeout(() => {}, 30000);
  }
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const prompt = JSON.parse(input).message.content;
  const data = JSON.parse(prompt.split('\\n').at(-1));
  const at = process.argv.indexOf('--conversation');
  const resume = at < 0 ? null : process.argv[at+1];
  const id = resume ?? randomUUID();
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({input:data.currentUserText, data, cwd:process.cwd(), resume, id, pid:process.pid})+'\\n');
  if (data.currentUserText === 'slow' || data.goal === 'cancel worker') return setTimeout(() => {}, 30000);
  if (data.currentUserText === 'error') process.exit(1);
  if (data.goal && !resume) await new Promise(r=>setTimeout(r,500));
  console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',conversation_id:id,response:'fixture '+(data.currentUserText??data.messages.at(-1)??data.goal)}}));
})();`, {mode:0o700});
  const calls = () => readFileSync(log,'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const host = await lifecycleHost(t, {hostEnv:{HOME:profile}});
  await host.start();
  await host.api('/model-provider-save', {id:'antigravity',active:true});
  const initial = (await host.api('/projects')).state;
  const ask = async (id,text,entry) => {
    await host.api('/ask', {id,source:'web',text,...entry});
    return host.until(async () => {
      const result = await host.api('/result',{id});
      return ['failed','completed','cancelled'].includes(result.status) && result;
    });
  };
  const work = await ask('work-first','project private note', {expectedProject:initial,projectScoped:true});
  assert.equal(work.text,'fixture project private note');
  assert.equal(work.projectId,initial.projectId);
  let daily = (await host.api('/project-action', {action:'select',focus:'daily',projectId:initial.projectId,
    revision:initial.revision,actionId:'select-daily'})).state;
  const first = await ask('daily-first','daily note',{expectedProject:daily});
  assert.equal(first.status,'completed');
  assert.equal(first.projectId,null);
  assert.notEqual(first.sessionId,work.sessionId);
  assert.equal(calls()[1].resume,null);
  assert.ok(!JSON.stringify(calls()[1].data).includes('project private note'));
  await host.stop();
  await host.start();
  daily = (await host.api('/projects')).state;
  const second = await ask('daily-second','continue',{expectedProject:daily});
  assert.equal(second.text,'fixture continue');
  assert.equal(calls()[2].resume,calls()[1].id);
  await host.api('/ask',{id:'cancel-me',text:'slow',expectedProject:daily});
  await host.until(() => calls().some(call => call.input==='slow'));
  const busy = await host.api('/model-provider-remove',{id:'antigravity',fallbackProvider:'chatgpt'},400);
  assert.equal(busy.error,'bot_busy');
  assert.equal((await host.api('/cancel',{id:'cancel-me'})).status,'cancelled');
  const failed = await ask('fail-me','error',{expectedProject:daily});
  assert.equal(failed.status,'failed');
  assert.equal(failed.error,'antigravity_cli_failed');
  const logEntries = calls();
  assert.equal(logEntries.length,5);
  assert.equal(logEntries[4].resume,null);
  assert.ok(logEntries[4].data.history.some(item => item.text==='daily note'));
  assert.notEqual(logEntries[0].cwd,logEntries[1].cwd);
  const retry = await ask('retry-failed','换了地址，再看下',{expectedProject:daily});
  assert.equal(retry.status,'completed');
  assert.deepEqual(calls().at(-1).data.previousAttempt,{status:'failed',error:'antigravity_cli_failed'});
  assert.equal(calls().at(-1).resume,null);

  await host.api('/project-action',{action:'select',focus:'work',projectId:initial.projectId,
    revision:daily.revision,actionId:'return-project'});
  await host.api('/background-task-start',{id:'worker',kind:'agent',title:'Read sample',goal:'sample task',
    managementEnabled:false,skillNames:[],inputFiles:['sample.txt'],permission:'read-only'});
  await host.until(()=>calls().some(call=>call.data.goal==='sample task'));
  await host.api('/background-task-message',{id:'worker',messageId:'amendment',text:'include conclusion'});
  const settled = id => host.until(async()=>{
    const detail=await host.api('/background-task',{id});
    return ['completed','failed','cancelled'].includes(detail.task.status)&&detail.task.cleanupConfirmed&&detail;
  });
  const finished=await settled('worker');
  assert.equal(finished.task.status,'completed',JSON.stringify(finished.runs[0].result));
  assert.equal(finished.messages[0].delivery.status,'delivered');
  let taskCalls=calls().filter(call=>call.data.goal==='sample task');
  assert.equal(taskCalls.length,2);
  assert.equal(taskCalls[0].data.context.inputs[0].text,'original\n');
  assert.equal(taskCalls[1].resume,taskCalls[0].id);
  assert.equal(taskCalls[0].cwd,finished.workspace.path);
  await host.api('/background-task-start',{id:'budgeted',kind:'agent',title:'Budget',goal:'cannot enforce steps',
    managementEnabled:false,skillNames:[],maxSteps:2});
  assert.equal((await settled('budgeted')).runs[0].result.error,'antigravity_host_tools_unsupported');
  assert.ok(!calls().some(call=>call.data.goal==='cannot enforce steps'));
  const running=await host.api('/background-task-start',{id:'cancel-worker',kind:'agent',title:'Cancel',goal:'cancel worker',
    managementEnabled:false,skillNames:[]});
  const started=await host.until(()=>calls().find(call=>call.data.goal==='cancel worker'));
  await host.api('/background-task-cancel',{id:'cancel-worker',runId:running.task.runId});
  assert.equal((await settled('cancel-worker')).task.status,'cancelled');
  assert.throws(()=>process.kill(started.pid,0),{code:'ESRCH'});
  // Another provider becomes the default before the existing task continues.
  await host.api('/model-provider-save',{id:'compatible',active:true,model:'offline',apiKey:'offline',baseUrl:'http://127.0.0.1:1/v1'});
  await host.api('/background-task-continue',{id:'worker',runId:finished.task.runId,actionId:'resume',text:'continue sample'});
  assert.equal((await settled('worker')).task.status,'completed');
  taskCalls=calls().filter(call=>call.data.goal==='sample task');
  assert.equal(taskCalls.at(-1).resume,taskCalls[0].id);
});

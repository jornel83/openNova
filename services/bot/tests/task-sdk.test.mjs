import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {requireBuiltHarness} from '../../runtime/sources.mjs';
import {NOVA_MODEL,NOVA_PROVIDER} from '../../agent/model.mjs';
import {completedReply} from '../../agent/result.mjs';

test('task SDK routes queries as literal text, rejects foreign sessions and resumes the same history',{timeout:60000},async t=>{
  const {harnessRoot}=requireBuiltHarness();
  const {DeepSeekHarness}=await import(pathToFileURL(join(harnessRoot,'packages/sdk/client/lib/index.js')));
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'nova-task-sdk-')));
  const sessionId='session-sdk-test',patch=join(dir,'runtime.patch.json');
  const fixture=path=>fileURLToPath(new URL(path,import.meta.url));
  const config={harnessRoot,sessionId,runDir:dir,workspace:dir,runId:'run-test',allowedTools:[]};
  writeFileSync(join(dir,'agent-ready.json'),JSON.stringify({runId:config.runId}));
  writeFileSync(patch,JSON.stringify([
    ...['sdk-jsonrpc-server','llm-deepseek','persistent-bash','persistent-pwsh','tool-fs'].map(id=>({id,disabled:true})),
    {insert:[
      {id:'fixture-provider',name:fixture('./fixtures/task-provider.mjs'),config},
      {id:'fixture-runtime',name:fixture('../tasks/agent-runtime.mjs'),config},
    ]},
  ]));
  const start=()=>new DeepSeekHarness({profile:'sdk-minimal',patches:[patch],dshHome:join(dir,'harness'),
    processCwd:dir,cwd:dir,provider:NOVA_PROVIDER,model:NOVA_MODEL,initializeTimeoutMs:20000,requestTimeoutMs:15000,
    env:{HOME:dir,PATH:process.env.PATH}});
  let sdk=start();
  t.after(async()=>{await sdk.close();rmSync(dir,{recursive:true,force:true});});
  await sdk.start();
  await assert.rejects(sdk.run('foreign',{sessionId:'wrong'}),/task_session_mismatch/);
  for(const input of [[],[{type:'image'}],[{type:'text',text:'  '}]]){
    await assert.rejects(sdk.run(input,{sessionId}),/task_text_required/);
  }
  const command='/plan 任务目标：REMEMBER_ALPHA';
  const userMessages=events=>events.filter(e=>e.type==='user/message'&&e.data.source.kind==='user');
  const first=await sdk.run(command,{sessionId});
  assert.match(completedReply(first),/remembered=true/);
  assert.deepEqual(userMessages(first.events).map(e=>e.data.content),[[{type:'text',text:command}]]);
  assert.equal(first.events.some(e=>e.type==='command/run'),false);
  await sdk.close();
  sdk=start();
  const next=await sdk.run('用户补充要求：RESUME_ONLY',{sessionId});
  assert.equal(completedReply(next),'resumed; remembered=true');
  assert.equal(userMessages(next.events).length,1);
});

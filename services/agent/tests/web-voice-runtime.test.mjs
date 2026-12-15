import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DeepSeekHarness} from '../../../engine/harness/packages/sdk/client/lib/index.js';
import {voiceSocket} from '../voice-socket.mjs';
import {completedReply} from '../result.mjs';
import {WEB_LIMITS} from '../web-config.mjs';
import {ROOT} from '../../runtime/sources.mjs';

for(const provider of [null,'exa','deepseek-official']){
 test('voice SDK exposes only the selected services and no filesystem or shell: '+(provider??'offline'),{timeout:45000},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'opennova-voice-tools-'));
  const control=await voiceSocket(()=>{});
  t.after(()=>{control.close();rmSync(dir,{recursive:true,force:true});});
  const fixture=join(dir,'test.patch.json');
  writeFileSync(fixture,JSON.stringify([{id:'opennova-chatgpt',disabled:true},
   {insert:[{id:'voice-fixture',name:fileURLToPath(new URL('./fixtures/web-voice-provider.mjs',import.meta.url))}]}]));
  const patch=name=>join(ROOT,'services/agent',name+'.patch.yml');
  const env={HOME:dir,PATH:process.env.PATH,OPENNOVA_HARNESS_ROOT:join(ROOT,'engine/harness'),
   OPENNOVA_WEB_LIMITS:JSON.stringify(WEB_LIMITS),OPENNOVA_VOICE_SOCKET:control.path,
   ...provider?{OPENNOVA_WEB_PROVIDER:provider,[provider==='exa'?'EXA_API_KEY':'DEEPSEEK_API_KEY']:'synthetic-fixture'}:{}};
  const harness=new DeepSeekHarness({profile:'sdk-minimal',patches:[patch('voice'),patch('stream'),...provider?[patch('web')]:[],fixture],
   dshHome:join(dir,'dsh'),processCwd:dir,cwd:dir,env,provider:'voice-fixture',model:'voice',initializeTimeoutMs:15000,requestTimeoutMs:10000});
  try{
   await harness.start();await control.ready();
   const sessionId='session-voice-probe';
   await control.command('arm',1,sessionId);
   const reply=completedReply(await harness.run('show tools',{sessionId}));
   const expected={tools:provider?['web_fetch','web_search']:[],search:provider?[provider]:[],fetch:provider?['opennova-http']:[]};
   assert.deepEqual(JSON.parse(reply),expected);
   if(provider){
    await control.command('arm',2,sessionId);
    const blocked=await harness.run('blocked reads',{sessionId});
    assert.equal(blocked.events.filter(e=>e.type==='tool/result'&&e.data.message.isError).length,2);
    assert.deepEqual(JSON.parse(completedReply(blocked)),{...expected,tools:[]});
    await control.command('arm',3,sessionId);
    const restored=completedReply(await harness.run('show tools',{sessionId}));
    assert.deepEqual(JSON.parse(restored),expected);
   }
  }finally{await harness.close();}
 });
}

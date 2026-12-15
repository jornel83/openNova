import test from 'node:test';
import assert from 'node:assert/strict';
import {lifecycleHost} from './fixtures/lifecycle-host.mjs';

for(const [label,mode,httpAvailable,available,tools] of [
 ['offline','native',false,false,[]],
 ['no search key','native',true,false,['web_fetch']],
 ['native','native',true,true,['web_fetch','web_search']],
 ['legacy','legacy',true,true,['web_fetch','web_request','web_search']],
])test('Web profile selects OpenNova research providers and scopes tools: '+label,{timeout:60000},async t=>{
 const f=await lifecycleHost(t,{foregroundProvider:'research-web-provider.mjs',
  hostEnv:{DEEPSEEK_API_KEY:'synthetic-fixture'},
  research:{mode,httpAvailable,enabled:httpAvailable,available}});
 await f.start();
 const result=await f.foreground('web-profile','inspect',{});
 assert.deepEqual(JSON.parse(result.text),{tools,
  search:available?['deepseek-official']:[],
  fetch:httpAvailable?[mode==='native'?'http':'opennova-http']:[]});
});

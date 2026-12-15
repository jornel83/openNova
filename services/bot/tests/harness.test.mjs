/** Installed-runtime contract tests; no account, model calls, or user state. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {loadSettings} from '../../agent/settings.mjs';
import {executeTool} from '../tool-scope.mjs';
import {textResult} from '../host.mjs';
import {ownResources} from '../lifecycle.mjs';
const require=createRequire(join(loadSettings().harnessRoot,'packages/bundle/base/package.json'));
const moduleOf=name=>import(pathToFileURL(require.resolve(name)).href);
const {Context}=await moduleOf('@deepseek-ai/cordis');
const {default:Tools,defineTool}=await moduleOf('@deepseek-ai/dsh-tools');
async function fixture(t){
 const ctx=new Context();
 t.after(()=>ctx.fiber.dispose());
 for(const name of ['llm','session-store','session-data-persisted','session-projection','system-prompt']){
  const plugin=await moduleOf('@deepseek-ai/dsh-'+name);
  await ctx.plugin(plugin.default??plugin);
 }
 await ctx.plugin(Tools);
 await ctx.plugin(await moduleOf('@deepseek-ai/dsh-tool-registry-native'));
 return ctx;
}
test('memory mutation wrapper satisfies the actual Harness canonical output contract',async t=>{
 const ctx=await fixture(t);
 ctx.tools.register(defineTool({name:'remember',description:'test',parameters:{},output:{schema:{type:'string'},render:(_,value)=>[{type:'text',text:value}]},execute:async()=>assert.fail('wrapper must own mutation execution')}));
 ctx.on('tools/execute',async()=>textResult({id:'mutation',status:'applied'}));
 const result=await executeTool(ctx.tools,{signal:new AbortController().signal,callId:'test',name:'remember',args:{}});
 assert.equal(result.isError,false);assert.equal(JSON.parse(result.value).status,'applied');assert.match(result.content[0].text,/mutation/);
});
test('actual Cordis fiber disposal closes the acquired resource',async()=>{
 const ctx=new Context();let released=0;
 const fiber=ctx.plugin({name:'owned',apply(c){const owner=ownResources(c);owner.add(()=>released++);}});
 await fiber;await fiber.dispose();await new Promise(r=>setImmediate(r));
 assert.equal(released,1);
});
test('browser tool definitions compile and return canonical awaited JSON through actual Harness',async t=>{
 const {createBrowserTools}=await import('../desktop/tools.mjs');
 const ctx=await fixture(t);
 const rows=[],definitions=createBrowserTools({ops:{put:r=>rows.push(r)},context:{},getRequest:()=>({id:'real-request'}),bridge:{execute:async()=>({status:'failed',error:'browser_disconnected'})}});
 for(const [name,description,parameters,execute] of definitions)ctx.tools.register(defineTool({name,description,parameters,output:{schema:{type:'string'},render:(_,v)=>[{type:'text',text:v}]},execute:async args=>JSON.stringify(await execute(args))}));
 const out=await executeTool(ctx.tools,{signal:new AbortController().signal,callId:'browser-call',name:'browser_open',args:{url:'https://example.com/'}});
 assert.equal(out.isError,false);assert.equal(JSON.parse(out.value).error,'browser_disconnected');assert.equal(rows.at(-1).requestId,'real-request');
});
test('approval rejects a batch with the wrong call identity',async()=>{
 const tools={execute:async()=>({results:[{callId:'other',result:{isError:false}}]})};
 await assert.rejects(executeTool(tools,{callId:'approved',name:'remember',args:{}}),/tool_result_mismatch/);
});

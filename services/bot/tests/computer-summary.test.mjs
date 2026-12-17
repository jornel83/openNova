import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {createBridge} from '../http.mjs';
import {Requests} from '../requests.mjs';
import {Operations} from '../operations.mjs';
import {computerReport,createComputerSummary,restoreComputerSummaries} from '../desktop/computer-summary.mjs';

const ref={id:'chatgpt',model:'gpt-6.2-sol',endpointKey:'private-endpoint-hash'};
const scope={focus:'work',projectId:'alpha',sessionId:'session-a'};
const diagnostic={type:'error',code:'model_provider_before_output',modelStep:4,stage:'conversation'};
const record={kind:'request',id:'original',source:'web',input:'private-prompt',computerOnly:true,
  status:'failed',foregroundProvider:'chatgpt',projectId:'alpha',binding:scope,sessionId:scope.sessionId,
  diagnostic,tool:'computer_use',updatedAt:123};
const command={id:record.id,attempt:0};
const summaryText='已核实输入，点击效果需核对。';
function events(id=record.id){
  const rows=[{type:'user/message',data:{source:{kind:'user',rpcId:id}}},
    {type:'user/message',data:{source:{kind:'runtime-context'}}},
    {type:'user/message',data:{source:{kind:'skill-catalog'}}}];
  for(const [i,action] of ['read','fill','click'].entries()){
    const step=i+1,callId='opaque-'+step;
    rows.push({type:'assistant/message',data:{turn:2,step,stream:[{chunk:{replayState:{response:{model:ref.model}}}}]}},
      {type:'tool/call',data:{turn:2,step,callId,name:'computer_use',arguments:JSON.stringify({action,text:'private-input'})}},
      {type:'tool/result',data:{turn:2,step,message:{role:'tool',toolCallId:callId,isError:false,
        source:{kind:'tool',callId},content:[{type:'text',text:JSON.stringify({source:'opennova.computer-use',
          tree:'private-controls',observation:'private-handle',app:'private-app',dispatched:step>1})}]}}});
  }
  rows.push({type:'assistant/attempt',data:{turn:2,step:4,stream:[{chunk:{type:'finish',reason:{kind:'error'}}}]}},
    {type:'turn/end',data:{turn:2,reason:{kind:'error'}}});
  return rows;
}

async function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'opennova-summary-'));
  const ops=new Operations({home,workspace:join(home,'work')});
  const lifetime=new AbortController();
  const state={ops,turns:0,modelCalls:[],provider:ref,scope,reply:async({onDelta})=>{
    onDelta(summaryText);return {text:summaryText};
  }};
  const requests=new Requests(ops,async(r,current)=>{
    state.turns++;
    current.events.push(...events(r.id));
    ops.finish(r.id,{sessionId:scope.sessionId,projectId:scope.projectId,binding:scope,tool:'computer_use'});
    throw Object.assign(Error(diagnostic.code),diagnostic);
  },{admit:()=>({computerOnly:true,computerModelRef:ref,foregroundProvider:ref.id})});
  const summary=createComputerSummary({ops,requests,signal:lifetime.signal,home,
    project:()=>state.scope,hasReview:()=>state.review,models:{activeRef:()=>state.provider,resolveRef:value=>value},
    clientFactory:async options=>{
      assert.deepEqual(options,{capabilities:'text'});
      return {streamResponse:args=>{state.modelCalls.push(args);return state.reply(args);}};
    }});
  t.after(async()=>{lifetime.abort();await requests.close();ops.close();rmSync(home,{recursive:true,force:true});});
  requests.submit(record.id,record.input,'web',{},true);
  await requests.active.work;
  return Object.assign(state,{summary,lifetime,requests,read:()=>ops.request(record.id)});
}

test('model failure after computer operations offers one isolated text summary across both windows',async t=>{
  const f=await fixture(t);
  const before=f.read();
  assert.deepEqual(before.computerReceipts,['read','fill_verified','click_dispatched']);
  assert.deepEqual(before.computerSummary,{status:'ready',attempt:0});
  assert.equal(f.modelCalls.length,0);
  const first=f.summary(command);
  await assert.rejects(f.summary(command),/bot_busy/);
  assert.deepEqual(await first,{computerSummary:{status:'completed',attempt:1,text:summaryText}});
  await assert.rejects(f.summary(command),/computer_summary_stale/);
  await assert.rejects(f.summary({...command,attempt:1}),/computer_summary_stale/);
  assert.equal(f.modelCalls.length,1);
  const [sent]=f.modelCalls;
  assert.equal(sent.model,ref.model);
  assert.equal(sent.tools,undefined);
  assert.equal(sent.input.length,1);
  assert.match(JSON.stringify(sent.input),/已填写/);
  assert.doesNotMatch(JSON.stringify(sent),/private-|opaque-|computer_use|session-a/);
  assert.deepEqual({...f.read(),computerSummary:before.computerSummary},before);
  assert.equal(f.turns,1);
});

test('only a new explicit attempt retries a failed summary, with redaction and no action replay',async t=>{
  const f=await fixture(t);
  f.reply=async({onTransport})=>{
    onTransport({type:'response-headers'});
    throw Error('private-failure');
  };
  const {computerSummary}=await f.summary(command);
  assert.equal(computerSummary.status,'failed');
  assert.equal(computerSummary.diagnostic.code,'model_provider_before_output');
  assert.doesNotMatch(JSON.stringify(computerSummary),/private/);
  await assert.rejects(f.summary(command),/computer_summary_stale/);
  f.reply=async({onDelta})=>{onDelta(summaryText);return {text:summaryText};};
  assert.equal((await f.summary({...command,attempt:1})).computerSummary.status,'completed');
  assert.equal(f.modelCalls.length,2);assert.equal(f.turns,1);
});

test('summary rejects a switched project, unresolved write, changed route, modified payload or untrusted receipt',async t=>{
  const f=await fixture(t);
  f.scope={focus:'work',projectId:'other'};
  await assert.rejects(f.summary(command),/unavailable/);
  f.scope=scope;f.review=true;
  await assert.rejects(f.summary(command),/unavailable/);
  f.review=false;f.provider={...ref,model:'another'};
  await assert.rejects(f.summary(command),/model_changed/);
  f.provider=ref;
  assert.throws(()=>f.summary({...command,text:'anything'}),/unavailable/);
  f.ops.finish(record.id,{computerReceipts:['malicious']});
  await assert.rejects(f.summary(command),/unavailable/);
  assert.equal(f.modelCalls.length,0);
});

test('legacy recovery matches only the original RPC and stops at the turn boundary without auto-resuming',async t=>{
  const f=await fixture(t);
  f.ops.put(record);
  let reads=0;
  const read=async id=>{assert.equal(id,record.sessionId);reads++;return [...events('prior'),...events(),...events('later')];};
  await restoreComputerSummaries(f.ops,read);
  assert.equal(f.read().computerSummary.status,'ready');
  assert.equal(f.read().computerReceipts.length,3);
  assert.equal(f.read().updatedAt,123);
  f.ops.put({...f.read(),computerSummary:{attempt:2,status:'pending'}});
  await restoreComputerSummaries(f.ops,read);
  assert.deepEqual(f.read().computerSummary,{status:'interrupted',attempt:2});
  assert.equal(reads,1);
  assert.equal(f.modelCalls.length,0);
  assert.deepEqual(computerReport(record,events('different')),{});
  assert.deepEqual(computerReport(record,[...events().slice(0,-1),...events('other')]),{});
  const incomplete=events().filter(e=>e.type!=='tool/result'||e.data.step!==3);
  assert.deepEqual(computerReport(record,incomplete),{computerReceipts:['read','fill_verified'],computerOutcome:{status:'uncertain',reason:'incomplete'}});
  assert.equal(computerReport({...record,foregroundProvider:'compatible'},events()).computerSummary,undefined);
});

test('web summary is cookie and CSRF protected, never routed as a bearer command or an ask',async t=>{
  const f=await fixture(t);
  const server=createBridge({token:'offline',handle:()=>{throw Error('unrouted');},
    web:{assets:'.',computerSummary:f.summary}});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const origin='http://127.0.0.1:'+server.address().port;
  const headers={Origin:origin,'X-OpenNova-Web':'1','Content-Type':'application/json'};
  const post=(path,auth=headers,body=command)=>fetch(origin+path,{method:'POST',headers:auth,body:JSON.stringify(body)});
  const path='/web/api/computer-summary';
  assert.equal((await post(path,{Authorization:'Bearer offline'})).status,403);
  const session=await post('/web/session',headers,{});
  headers.Cookie=session.headers.get('set-cookie').split(';')[0];
  assert.equal((await post(path)).status,403);
  headers['X-OpenNova-CSRF']=(await session.json()).csrf;
  assert.equal((await post(path,headers,{...command,action:'click'})).status,400);
  assert.equal(f.modelCalls.length,0);
  assert.equal((await (await post(path)).json()).computerSummary.text,summaryText);
  assert.equal(f.modelCalls.length,1);assert.equal(f.turns,1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {loadSettings} from '../settings.mjs';
import {createSubscriptionAdapter} from '../provider.mjs';
import {completedReply} from '../result.mjs';
import {diagnosticHint,errorEvent} from '../errors.mjs';
import {createModelProviderStore} from '../../bot/model-providers.mjs';
const require=createRequire(join(loadSettings().harnessRoot,'packages/bundle/base/package.json'));
const {defineContentToolFixture}=createRequire(join(loadSettings().harnessRoot,'packages/core/agent-loop/package.json'))('@deepseek-ai/dsh-tool-testkit');
const {Context}=require('@deepseek-ai/cordis'),llm=require('@deepseek-ai/dsh-llm');
const text=value=>({output:[{type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:value}]}]});
const failure=(status=503)=>Object.assign(Error('private provider body'),{code:'api_error',status,requestId:'req_retry_last'});
async function harness(t,entries,{onPreview=()=>{},modelProviderHome}={}){
 const ctx=new Context(),calls=[],previews=[];
 t.after(()=>ctx.fiber.dispose());
 for(const pkg of ['llm','session-store','session-data-persisted','session-projection','system-prompt','tools','agent'])await ctx.plugin(require('@deepseek-ai/dsh-'+pkg).default);
 await ctx.plugin(require('@deepseek-ai/dsh-tool-registry-native'));
 await ctx.plugin(require('@deepseek-ai/dsh-llm-retry'));
 await ctx.plugin(require('@deepseek-ai/dsh-agent-loop').default,{});
 const client={async streamItems(request){calls.push(request);const entry=entries.shift();if(entry instanceof Error)throw entry;if(!entry)throw Error('fixture exhausted');return typeof entry==='function'?entry(request):entry;}};
 const adapter=createSubscriptionAdapter(llm,client,{enableTools:true,allowedTools:['lookup'],modelProviderHome},undefined,frame=>{previews.push(frame);onPreview(frame);});
 ctx.llm.registerAdapter(['opennova-chatgpt'],adapter);
 const agent=await ctx.agentLoop.create('retry-'+crypto.randomUUID(),{provider:'opennova-chatgpt',model:'gpt-6.2-sol'});
 const run=async()=>{agent.followup(llm.createUserMessage({content:[{type:'text',text:'查天气'}],source:{kind:'user'}}));await agent.whenIdle();return agent.session.snapshotEvents();};
 return {ctx,agent,calls,previews,run,adapter};
}
test('DeepSeek thinking survives a Harness tool retry and the next user turn without replaying a tool or logging its reasoning',async t=>{
  const selected={id:'deepseek',model:'deepseek-flash',baseUrl:'https://api.deepseek.com',apiKey:'fixture-secret',thinking:true};
  const bodies=[],executions=[];
  const h=await harness(t,[]);
  // Inject only the selection. Use the actual adapter, agent loop and replay projection.
  const dispatch=h.adapter.stream.bind(h.adapter);
  t.mock.method(h.adapter,'stream',options=>dispatch(options,selected));
  h.ctx.tools.register(defineContentToolFixture({name:'lookup',description:'查询',parameters:{},
    async execute(){executions.push('lookup');return [{type:'text',text:'evidence'}];}}));
  const call=id=>({id,index:0,type:'function',function:{name:'lookup',arguments:'{}'}});
  const sequence=[
    {delta:{reasoning_content:'hidden-one',tool_calls:[call('a')]},finish_reason:'tool_calls'},
    {delta:{reasoning_content:'hidden-dropped',tool_calls:[call('dropped')]}},
    {delta:{reasoning_content:'hidden-two',tool_calls:[call('b')]},finish_reason:'tool_calls'},
    {delta:{reasoning_content:'hidden-answer',content:'确认'},finish_reason:'stop'},
    {delta:{reasoning_content:'hidden-next',content:'继续'},finish_reason:'stop'},
  ];
  t.mock.method(globalThis,'fetch',async(_url,init)=>{
    bodies.push(JSON.parse(init.body));
    const choice=sequence.shift();
    if(!choice)throw Error('fixture exhausted');
    return new Response('data: '+JSON.stringify({choices:[{index:0,...choice}]})+'\n\n',{headers:{'content-type':'text/event-stream'}});
  });
  await h.run();
  const events=await h.run();
  assert.equal(bodies.length,5);
  assert.ok(bodies.every(b=>b.thinking.type==='enabled'&&b.tools.length===1));
  assert.deepEqual(bodies[1],bodies[2]);
  assert.deepEqual(bodies[4].messages.filter(m=>m.role==='assistant').map(m=>m.reasoning_content),
    ['hidden-one','hidden-two','hidden-answer']);
  assert.deepEqual(bodies[4].messages.filter(m=>m.role==='tool').map(m=>m.tool_call_id),['a','b']);
  assert.equal(executions.length,2);
  assert.equal(events.filter(e=>e.type==='llm/retry').length,1);
  assert.doesNotMatch(JSON.stringify([events,h.previews]),/hidden-|fixture-secret|reasoning_content/);
});
const streamEntry=(value,{fail=false}={})=>({onEvent})=>{
 const message={type:'message',id:'answer-'+value,role:'assistant',phase:'final_answer',status:'completed',content:[{type:'output_text',text:value}]};
 onEvent?.({type:'response.output_item.added',output_index:0,item:{...message,status:'in_progress',content:[]}});
 onEvent?.({type:'response.output_text.delta',output_index:0,content_index:0,item_id:message.id,delta:value});
 if(fail)throw failure();
 return {output:[message]};
};
for(const channel of ['chatgpt','compatible'])test(channel+' rejects mismatched tools locally and preserves only trusted names through Harness',async t=>{
 const home=mkdtempSync(join(tmpdir(),'nova-tool-diagnostic-'));
 t.after(()=>rmSync(home,{recursive:true,force:true}));
 if(channel==='compatible')createModelProviderStore(home).save({
   id:channel,model:'local',apiKey:'fixture',baseUrl:'https://unused.invalid',active:true,
 });
 const fetch=t.mock.method(globalThis,'fetch',async()=>assert.fail('must not contact provider'));
 const h=await harness(t,[],{modelProviderHome:home});
 for(const name of ['recast_first_frame','recast_plan','private_tool_name']){
   h.ctx.tools.register(defineContentToolFixture({name,description:'private description',parameters:{},
     async execute(){assert.fail('must not run');}}));
 }
 const events=await h.run();
 assert.equal(h.calls.length,0);
 assert.equal(fetch.mock.calls.length,0);
 assert.equal(events.some(e=>['llm/retry','tool/call'].includes(e.type)),false);
 const reason=events.findLast(e=>e.type==='turn/end').data.reason;
 assert.equal(reason.error.code,'unsupported_tools');
 assert.doesNotMatch(JSON.stringify(reason.error),/private/);
 assert.throws(()=>completedReply({events}),error=>{
   const d=errorEvent(error,'conversation');
   assert.deepEqual(d,{type:'error',code:'unsupported_tools',modelStep:1,stage:'conversation',
     missingTools:['recast_first_frame','recast_plan']});
   assert.match(diagnosticHint(d),/缺少.*recast_first_frame.*recast_plan.*更新/);
   return true;
 });
});
test('a truncated SSE tool call and then an empty response retry the current step with the original tool result',async t=>{
  const home=mkdtempSync(join(tmpdir(),'nova-llm-retry-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const bodies=[];
  const call=id=>({tool_calls:[{index:0,id,type:'function',function:{name:'lookup',arguments:'{}'}}]});
  const choices=[
    {delta:call('first-tool'),finish_reason:'tool_calls'},
    {delta:call('uncommitted-tool'),finish_reason:null},
    {delta:{},finish_reason:'stop'},
    {delta:{content:'资料已核对'},finish_reason:'stop'},
  ];
  const server=createServer(async(req,res)=>{
    const parts=[];
    for await(const part of req)parts.push(part);
    bodies.push(JSON.parse(Buffer.concat(parts)));
    const choice=choices[bodies.length-1];
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.end('data: '+JSON.stringify({choices:[{index:0,...choice}]})+'\n\n'+(choice?.finish_reason?'data: [DONE]\n\n':''));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  createModelProviderStore(home).save({id:'compatible',model:'local',apiKey:'fixture',
    baseUrl:'http://127.0.0.1:'+server.address().port,active:true});
  const h=await harness(t,[],{modelProviderHome:home});
  let executions=0;
  h.ctx.tools.register(defineContentToolFixture({name:'lookup',description:'查询',parameters:{},
    async execute(){executions++;return [{type:'text',text:'existing evidence'}];}}));
  const events=await h.run();
  assert.equal(completedReply({events,finalResponse:'资料已核对'}),'资料已核对');
  assert.equal(executions,1);
  assert.deepEqual(events.filter(e=>e.type==='llm/retry').map(e=>[e.data.step,e.data.retry,e.data.failure.code]),
    [[2,1,'model_stream_interrupted'],[2,2,'model_empty_response']]);
  assert.equal(bodies.length,4);
  assert.deepEqual(bodies[2],bodies[1]);assert.deepEqual(bodies[3],bodies[1]);
  assert.ok(bodies[3].messages.some(message=>message.role==='tool'&&message.content==='existing evidence'));
  assert.equal(events.filter(e=>e.type==='user/message').length,1);
});
const endpointTimeout = () => Object.assign(Error('model_endpoint_timeout'),{requestId:'req_timed_out'});
test('Retry-After is honored by the native step scheduler and a longer provider deadline prevents an early retry',async t=>{
  const home=mkdtempSync(join(tmpdir(),'nova-overload-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  createModelProviderStore(home).save({id:'compatible',model:'local',apiKey:'fixture',baseUrl:'http://127.0.0.1:1',active:true});
  for (const [seconds,recovers] of [[1,true],[180,false]]) {
    let attempts=0;
    const impl=t.mock.method(globalThis,'fetch',async()=>{
      attempts++;
      if(attempts===1)return new Response('private',{status:503,headers:{'retry-after':String(seconds)}});
      return new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n');
    });
    const h=await harness(t,[],{modelProviderHome:home});
    const events=await h.run();
    const retries=events.filter(e=>e.type==='llm/retry');
    assert.deepEqual(retries.map(e=>[e.data.delayMs,e.data.failure.providerRetryAfterMs]),recovers?[[1000,1000]]:[]);
    assert.equal(attempts,recovers?2:1);
    if(recovers)assert.equal(completedReply({events,finalResponse:'ok'}),'ok');
    else assert.throws(()=>completedReply({events}),e=>e.providerRetryAfterMs===180_000 && e.status===503);
    impl.mock.restore();
  }
});
for (const [code, fail] of [
  ['model_service_unavailable',failure],
  ['model_endpoint_timeout',endpointTimeout],
]) {
  test(`${code} after a successful tool retries only the failed model step and keeps its evidence`,async t=>{
    const tool={output:[{type:'function_call',call_id:'lookup-once',name:'lookup',namespace:'opennova',arguments:'{}'}]};
    const h=await harness(t,[tool,fail(),text('资料已核对')]);
    let executions=0;
    h.ctx.tools.register(defineContentToolFixture({
      name:'lookup',description:'天气查询',parameters:{},
      async execute(){
        executions++;
        return [{type:'text',text:'verified weather evidence'}];
      },
    }));
    const events=await h.run();
    assert.equal(completedReply({events,finalResponse:'资料已核对'}),'资料已核对');
    assert.equal(executions,1);
    assert.equal(h.calls.length,3);
    assert.deepEqual(h.calls[1].input,h.calls[2].input);
    assert.ok(h.calls[2].input.some(x=>x.type==='function_call_output'&&x.output==='verified weather evidence'));
    const retries=events.filter(e=>e.type==='llm/retry');
    assert.deepEqual(retries.map(e=>[e.data.step,e.data.failure.code]),[[2,code]]);
    assert.ok(retries[0].data.delayMs>=800 && retries[0].data.delayMs<=1200);
    assert.equal(events.filter(e=>e.type==='user/message').length,1);
    assert.equal(events.filter(e=>e.type==='tool/call').length,1);
  });

  test(`persistent ${code} stops after two retries and retains the final diagnostic`,async t=>{
    const last=fail();
    const h=await harness(t,[fail(),fail(),last,text('must not run')]);
    const events=await h.run();
    assert.equal(h.calls.length,3);
    const delays=events.filter(e=>e.type==='llm/retry').map(e=>e.data.delayMs);
    assert.equal(delays.length,2);
    assert.ok(delays[0]>=800 && delays[0]<=1200 && delays[1]>=1600 && delays[1]<=2400);
    assert.throws(()=>completedReply({events}),e=>e.status===last.status&&e.requestId===last.requestId&&e.modelStep===1);
    const end=events.findLast(e=>e.type==='turn/end');
    assert.equal(errorEvent(end.data.reason.error,'conversation').code,code);
    assert.equal(events.filter(e=>e.type==='assistant/message').length,0);
  });

  test(`cancellation during native backoff for ${code} prevents another model request`,async t=>{
    const h=await harness(t,[fail(),text('must not run')]);
    h.ctx.on('session/event',(s,e)=>{if(s===h.agent.session&&e.type==='llm/retry')h.agent.cancel({kind:'user'});});
    const start=Date.now(),events=await h.run();
    assert.equal(events.filter(e=>e.type==='llm/retry').length,1);
    assert.equal(h.calls.length,1);
    assert.ok(Date.now()-start<900);
    assert.throws(()=>completedReply({events}),/incomplete_agent_turn/);
  });
}
test('503 after provisional text abandons its attempt, retains prior tool evidence and never repeats the tool',async t=>{
 const tool={output:[{type:'function_call',call_id:'lookup-once',name:'lookup',namespace:'opennova',arguments:'{}'}]};
 const h=await harness(t,[tool,streamEntry('旧的部分回答。',{fail:true}),streamEntry('新的完整回答。')]);let executions=0;
 h.ctx.tools.register(defineContentToolFixture({name:'lookup',description:'查询',parameters:{},async execute(){executions++;return [{type:'text',text:'evidence retained'}];}}));
 const events=await h.run();assert.equal(executions,1);assert.equal(h.calls.length,3);
 assert.equal(completedReply({events,finalResponse:'新的完整回答。'}),'新的完整回答。');
 const textFrames=h.previews.filter(p=>p.type==='text');assert.deepEqual(textFrames.map(p=>p.text),['旧的部分回答。','新的完整回答。']);
 assert.notEqual(textFrames[0].attemptId,textFrames[1].attemptId);
 assert.ok(h.previews.some(p=>p.type==='abandoned'&&p.attemptId===textFrames[0].attemptId));
 assert.deepEqual(h.calls[1].input,h.calls[2].input);
 assert.equal(events.filter(e=>e.type==='assistant/message').some(e=>e.data.message.content.some(c=>c.text==='旧的部分回答。')),false);
});
test('client cancellation after abandoned speech prevents native retry and preserves executed tool count',async t=>{
 const tool={output:[{type:'function_call',call_id:'lookup-once',name:'lookup',namespace:'opennova',arguments:'{}'}]};
 let h,executions=0;
 h=await harness(t,[tool,streamEntry('已经播出的部分。',{fail:true}),streamEntry('must not run')],{onPreview:frame=>{
  if(frame.type==='abandoned')h.agent.cancel({kind:'user'});
 }});
 h.ctx.tools.register(defineContentToolFixture({name:'lookup',description:'查询',parameters:{},async execute(){executions++;return [{type:'text',text:'evidence'}];}}));
 const events=await h.run();assert.equal(executions,1);assert.equal(h.calls.length,2);
 assert.throws(()=>completedReply({events}));
});
for(const status of [401,403,429,500,502,504])test(`HTTP ${status} does not expand the retry scope`,async t=>{
 const h=await harness(t,[failure(status),text('must not run')]);const events=await h.run();
 assert.equal(h.calls.length,1);assert.equal(events.filter(e=>e.type==='llm/retry').length,0);
 assert.throws(()=>completedReply({events}),e=>e.status===status);
});
for(const code of ['network_error','stream_interrupted'])test(`${code} is not retried`,async t=>{
 const h=await harness(t,[Object.assign(Error(code),{code}),text('must not run')]);const events=await h.run();
 assert.equal(h.calls.length,1);assert.equal(events.filter(e=>e.type==='llm/retry').length,0);
 assert.throws(()=>completedReply({events}),e=>e.code===code);
});
test('a server error inside an HTTP 200 stream is diagnosed without retrying the model step',async t=>{
 const error=Object.assign(Error('private detail'),{code:'server_error',status:200,requestId:'req_stream'});
 const h=await harness(t,[error,text('must not run')]);
 const events=await h.run();
 assert.equal(h.calls.length,1);
 assert.equal(events.filter(event=>event.type==='llm/retry').length,0);
 assert.throws(()=>completedReply({events}),e=>e.code==='server_error'&&e.status===undefined&&e.requestId==='req_stream');
});
test('an unknown failure after three tools retains only the current attempt and model step, with no implicit retry',async t=>{
 const calls=[1,2,3].map(n=>({output:[{type:'function_call',call_id:'lookup-'+n,name:'lookup',namespace:'opennova',arguments:'{}'}]}));
 const fail=({onTransport})=>{
   onTransport({type:'request-dispatched'});
   onTransport({type:'response-headers'});
   onTransport({type:'model-progress',progressChars:4});
   onTransport({type:'request-ended'});
   onTransport({type:'request-dispatched'});
   onTransport({type:'response-headers',data:'private header'});
   onTransport({type:'model-text',outputChars:0});
   onTransport({type:'request-ended'});
   throw Object.assign(Error('private body'),{code:'private_code',status:200,requestId:'req_trace',param:'private field'});
 };
 const h=await harness(t,[...calls,fail,text('must not run')]);
 let executed=0;
 h.ctx.tools.register(defineContentToolFixture({name:'lookup',description:'查询',parameters:{},
   async execute(){executed++;return [{type:'text',text:'fixture result'}];}}));
 const events=await h.run();
 assert.equal(executed,3);
 assert.equal(h.calls.length,4);
 assert.equal(events.filter(e=>e.type==='llm/retry').length,0);
 assert.doesNotMatch(JSON.stringify([events,h.previews]),/private/);
 assert.throws(()=>completedReply({events}),error=>{
   assert.deepEqual(errorEvent(error,'conversation'),{type:'error',stage:'conversation',modelStep:4,
     code:'model_provider_before_output',requestId:'req_trace'});
   assert.match(diagnosticHint(error),/响应头/);
   return true;
 });
 assert.match(diagnosticHint({code:'model_provider_after_output'}),/部分模型输出/);
 assert.match(diagnosticHint({code:'model_provider_failed'}),/未返回可识别/);
});

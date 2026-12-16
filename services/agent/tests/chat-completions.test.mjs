import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createSubscriptionAdapter} from '../provider.mjs';
import {createModelProviderStore} from '../../bot/model-providers.mjs';
import {chatCompletionChunks} from '../chat-completions.mjs';
import {projectToolRequest} from '../responses-protocol.mjs';
import {errorEvent,diagnosticHint} from '../errors.mjs';
import {loadSettings} from '../settings.mjs';
import {createProjectRouter} from '../../bot/projects/routing.mjs';
import {installModelGate} from '../../bot/model-gate.mjs';
import {filterRequest} from '../../bot/model-policy.mjs';
import {MODEL_BUDGET} from '../../bot/policy.mjs';

const google = {id:'google',model:'google/gemini-3.5-flash'};
const googleAccess = async () => ({baseUrl:'https://aiplatform.googleapis.com/v1/projects/demo/locations/global/endpoints/openapi',accessToken:'synthetic-google-token'});
const tool = {name:'lookup',description:'Lookup',parameters:{type:'object',properties:{x:{type:'integer'}}}};
const options = {model:'gpt-6.2-sol',tools:[tool],messages:[{role:'user',content:[{type:'text',text:'test'}]}]};
const config = {allowedTools:['lookup'],modelProviderHome:'/unused'};
test('both tool protocols distinguish deferred from missing declarations before auth or transport',async()=>{
  const request={...options,tools:[{...tool,name:'document_read',deferLoading:true},
    {...tool,name:'private_name',deferLoading:true},{...tool,name:'recast_plan'},{...tool,name:'recast_plan'}]};
  const allowedTools=['document_read'];
  const check=error=>{
    const d=errorEvent(error,'conversation');
    assert.deepEqual(d,{type:'error',code:'unsupported_tools',stage:'conversation',missingTools:['recast_plan'],deferredTools:['document_read']});
    assert.match(diagnosticHint(d),/缺少 recast_plan.*延迟加载工具 document_read/);
    assert.doesNotMatch(JSON.stringify(error),/private/);
    return true;
  };
  assert.throws(()=>projectToolRequest(request,allowedTools),check);
  await assert.rejects(Array.fromAsync(chatCompletionChunks(google,request,{allowedTools},undefined,{
    googleAccess:assert.fail,fetchImpl:assert.fail,
  })),check);
});
function stream(...choices) {
  const data = choices.map(choice => 'data: '+JSON.stringify({choices:[{index:0,...choice}]})+'\n\n').join('')+'data: [DONE]\n\n';
  return new Response(data,{headers:{'Content-Type':'text/event-stream'}});
}
test('workbench Neon reserves more output while its classifier keeps the explicit route budget',async t => {
  const require=createRequire(join(loadSettings().harnessRoot,'packages/llm/llm/package.json'));
  const {Context}=require('@deepseek-ai/cordis'),llm=require('@deepseek-ai/dsh-llm');
  const home=mkdtempSync(join(tmpdir(),'nova-route-effort-')),ctx=new Context();
  t.after(async()=>{await ctx.fiber.dispose();rmSync(home,{recursive:true,force:true});});
  await ctx.plugin(llm.default);
  writeFileSync(join(home,'google-model-oauth.json'),JSON.stringify({id:'test',projectId:'test-project',
    clientId:'test.apps.googleusercontent.com',clientSecret:'fixture',refreshToken:'fixture',
    accessToken:'fixture',expiresAt:Date.now()+3600_000}));
  const store=createModelProviderStore(home),active={id:'ask',signal:new AbortController().signal};
  const router=createProjectRouter({ctx,activeProvider:store.active});
  installModelGate(ctx,{rt:{chatOf:()=>'current',ownRequest:()=>false},bot:{id:'test'},getActive:()=>active});
  ctx.llm.registerAdapter(['opennova-chatgpt'],createSubscriptionAdapter(llm,{},{
    projectMemory:true,modelProviderHome:home,modelBudget:MODEL_BUDGET,allowedTools:[],
  },filterRequest));
  const bodies=[],deadlines=t.mock.method(AbortSignal,'timeout');
  t.mock.method(globalThis,'fetch',async (_url,init)=>{
    bodies.push(JSON.parse(init.body));
    return stream({delta:{content:'{"focus":"daily","projectId":null}'},finish_reason:'stop'});
  });
  for(const [selection,effort,timeout] of [
    [{id:'google',model:'google/gemini-4-neon'},'low',60_000],
    [{id:'google',model:'gemini-4-neon'},'low',60_000],
    [google,undefined,30_000],
    [{id:'compatible',model:'gemini-4-neon',apiKey:'fixture',baseUrl:'https://example.test/v1'},undefined,30_000],
  ]) {
    store.save({...selection,active:true});
    deadlines.mock.resetCalls();
    const route=await router.classify({active,record:{id:'ask',input:'你好'}});
    assert.equal(route.focus,'daily',JSON.stringify(route));
    assert.equal(deadlines.mock.calls[0].arguments[0],timeout);
    assert.equal(bodies.at(-1).model,selection.model);
    assert.equal(bodies.at(-1).reasoning_effort,effort);
    assert.equal(bodies.at(-1).max_tokens,1200);
    // Even a foreground request with the same prompt and no tools keeps its default effort.
    const ordinary={...options,provider:'opennova-chatgpt',sessionId:'current',tools:[],system:bodies.at(-1).messages[0].content};
    const call=await ctx.llm.prepareCall({provider:ordinary.provider,model:ordinary.model});
    const expectedDefault=selection.id==='google'&&selection.model.endsWith('gemini-4-neon')?8192:4096;
    assert.equal(call.context.contextWindow,64000);
    assert.equal(call.config.maxTokens,expectedDefault);
    assert.equal(call.adapterDefaults.maxTokens,true);
    const chunks=await Array.fromAsync(call.stream({...ordinary,...call.config}));
    assert.equal(chunks.at(-1).reason.kind,'stop');
    assert.equal(bodies.at(-1).reasoning_effort,undefined);
    assert.equal(bodies.at(-1).max_tokens,expectedDefault);
    const explicit=await ctx.llm.prepareCall({provider:ordinary.provider,model:ordinary.model,maxTokens:2048});
    assert.equal(explicit.config.maxTokens,2048);
    assert.equal(explicit.adapterDefaults.maxTokens,undefined);
  }
  store.save({id:'google',model:'google/gemini-4-neon',active:true});
  const background=createSubscriptionAdapter(llm,{},{
    modelProviderHome:home,pinModelProvider:true,modelBudget:{contextWindow:64000,defaultMaxTokens:4096},
  });
  assert.equal((await background.prepareCall('opennova-chatgpt',options.model)).model.defaultMaxTokens,4096);
});
test('only the concise recovery changes the outgoing instruction and the default Neon reasoning effort',async () => {
  const neon={...google,model:'google/gemini-4-neon'},bodies=[];
  const deps={googleAccess,fetchImpl:async(_,init)=>{
    bodies.push(JSON.parse(init.body));
    return stream({delta:{content:'已核对'},finish_reason:'stop'});
  }};
  const original={...options,system:'项目权限',maxTokens:2048};
  for(const policy of [{outputRecovery:'eligible'},{outputRecovery:'short'},{outputRecovery:'short',reasoningEffort:'high'},{outputRecovery:'short',purpose:'compaction'}]){
    await Array.fromAsync(chatCompletionChunks(neon,{...original,...policy},config,undefined,deps));
  }
  assert.deepEqual(bodies.map(b=>b.reasoning_effort),[undefined,'low','high',undefined]);
  assert.deepEqual(bodies.map(b=>b.max_tokens),[2048,2048,2048,2048]);
  assert.equal(bodies[0].messages[0].content,original.system);
  assert.match(bodies[1].messages[0].content,/项目权限[\s\S]+简短/);
  assert.deepEqual(bodies[1].messages.slice(1),bodies[0].messages.slice(1));
  assert.deepEqual(bodies[1].tools,bodies[0].tools);
  assert.equal(bodies[3].messages[0].content,original.system);
});
test('Gemini preserves streamed tool arguments and its thought signature across the tool step',async () => {
  const calls = [], signature = 'signed-provider-replay';
  const fetchImpl = async (url, init) => {
    assert.match(url,/^https:\/\/aiplatform\.googleapis\.com\/.*\/chat\/completions$/);
    assert.equal(init.headers.Authorization,'Bearer synthetic-google-token');
    assert.equal(init.redirect,'error');
    calls.push(JSON.parse(init.body));
    if (calls.length === 1) return stream(
      {delta:{tool_calls:[{index:0,id:'one',type:'function',function:{name:'lookup',arguments:'{"x":'},extra_content:{google:{thought_signature:signature}}}]}},
      {delta:{tool_calls:[{index:0,function:{arguments:'1}'}}]},finish_reason:'tool_calls'});
    return stream({delta:{content:'done'},finish_reason:'stop'});
  };
  const chunks = await Array.fromAsync(chatCompletionChunks(google,options,config,undefined,{fetchImpl,googleAccess}));
  const block = chunks.find(c => c.type === 'block-end').block;
  assert.deepEqual(block,{type:'tool-call',id:'one',name:'lookup',arguments:'{"x":1}'});
  const history = [...options.messages,{role:'assistant',content:[block],source:{replayState:chunks.at(-1).replayState}},
    {role:'tool',toolCallId:'one',content:[{type:'text',text:'found'}]}];
  await Array.fromAsync(chatCompletionChunks(google,{...options,messages:history},config,undefined,{fetchImpl,googleAccess}));
  assert.equal(calls[1].messages[1].tool_calls[0].extra_content.google.thought_signature,signature);
  assert.deepEqual(calls[1].messages[2],{role:'tool',tool_call_id:'one',content:'found'});
  await Array.fromAsync(chatCompletionChunks({id:'deepseek',model:'deepseek-flash',baseUrl:'https://api.deepseek.com',apiKey:'fake'},
    {...options,messages:history},config,undefined,{fetchImpl:async (_,init) => {
      assert.ok(!init.body.includes(signature)); assert.deepEqual(JSON.parse(init.body).thinking,{type:'disabled'});
      return stream({delta:{content:'done'},finish_reason:'stop'});
    }}));
});
test('an unfinished or undeclared tool call never publishes executable output',async () => {
  const partial = {delta:{tool_calls:[{index:0,id:'one',type:'function',function:{name:'other',arguments:'{}'}}]}};
  for (const [choice,error] of [[partial,/model_stream_interrupted/],[{...partial,finish_reason:'tool_calls'},/invalid_tool_call/]]) {
    const chunks = [];
    await assert.rejects(async () => {
      for await (const chunk of chatCompletionChunks(google,options,config,undefined,{fetchImpl:async()=>stream(choice),googleAccess})) chunks.push(chunk);
    },error);
    assert.deepEqual(chunks,[]);
  }
});
test('the terminal reason distinguishes a blank answer, output budget, policy refusal and unknown output', async () => {
  for (const [reason,content,expected] of [
    ['stop','  ','model_empty_response'], ['length','partial','model_output_limit'],
    ['MAX_TOKENS','','model_output_limit'], ['content_filter','','model_content_filtered'],
    ['SAFETY','','model_content_filtered'], ['other','','unsupported_model_output'],
    ['MALFORMED_FUNCTION_CALL','','invalid_tool_call'], ['tool_calls','','invalid_tool_call'],
  ]) {
    const response = stream({delta:{content},finish_reason:reason});
    response.headers.set('x-request-id','req_choice_1');
    const chunks = [];
    await assert.rejects(async () => {
      for await (const chunk of chatCompletionChunks(google,options,config,undefined,{googleAccess,fetchImpl:async()=>response})) chunks.push(chunk);
    }, {message:expected,requestId:'req_choice_1'});
    assert.deepEqual(chunks,[]);
  }
});
test('transport failures before headers, stream read failures and malformed responses stay distinct', async () => {
  const reset = new TypeError('fetch failed',{cause:Object.assign(new Error(),{code:'ECONNRESET'})});
  for (const [fetchImpl,expected] of [
    [async()=>{throw reset;},'model_connection_interrupted'],
    [async()=>{throw new TypeError('fetch failed',{cause:{code:'ENETUNREACH'}});},'model_network_unavailable'],
    [async()=>{throw new TypeError('fetch failed',{cause:new AggregateError([{code:'ENETUNREACH'},{code:'ENETDOWN'}])});},'model_network_unavailable'],
    [async()=>{throw new TypeError('fetch failed',{cause:new AggregateError([{code:'ENETUNREACH'},{code:'ECONNREFUSED'}])});},'model_endpoint_unreachable'],
    [async()=>{throw new TypeError('fetch failed',{cause:{code:'ECONNREFUSED'}});},'model_endpoint_unreachable'],
    [async()=>{throw new TypeError('fetch failed',{cause:{code:'ENOTFOUND'}});},'model_endpoint_unreachable'],
    [async()=>{throw new TypeError('fetch failed',{cause:{code:'CERT_HAS_EXPIRED'}});},'model_endpoint_unreachable'],
    [async()=>new Response(new ReadableStream({start(controller){controller.error(reset);}})),'model_stream_interrupted'],
    [async()=>new Response('data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n'),'model_stream_interrupted'],
    [async()=>new Response('data: {"choices":"wrong type"}\n\n'),'invalid_stream'],
    [async()=>new Response('Bad gateway',{headers:{'content-type':'text/html'}}),'invalid_stream'],
    [async()=>new Response('data: {"error":{"message":"private","code":503}}\n\n'),'model_endpoint_stream_failed'],
  ]) {
    await assert.rejects(Array.fromAsync(chatCompletionChunks(google,options,config,undefined,{googleAccess,fetchImpl,hasAddress:()=>true})),{message:expected});
  }
});
test('DNS failure enters network wait only with corroborating offline interface state',async()=>{
  const fetchImpl=async()=>{throw new TypeError('fetch failed',{cause:{code:'ENOTFOUND'}});};
  for(const [connected,code] of [[true,'model_endpoint_unreachable'],[false,'model_network_unavailable']]){
    await assert.rejects(Array.fromAsync(chatCompletionChunks(google,options,config,undefined,{
      googleAccess,fetchImpl,hasAddress:()=>connected,
    })),{message:code});
  }
});
test('offline OAuth refresh can wait for the network; a rejected grant requires authorization',async()=>{
  for(const [error,expected] of [[new TypeError('fetch failed',{cause:{code:'ENETDOWN'}}),'model_network_unavailable'],
    [Error('google_authorization_required'),'google_authorization_required']]){
    await assert.rejects(Array.fromAsync(chatCompletionChunks(google,options,config,undefined,{
      googleAccess:async()=>{throw error;},fetchImpl:async()=>assert.fail('unreachable'),
    })),{message:expected});
  }
});
test('temporary HTTP failures carry bounded structured advice, preserving billing and auth failures',async t=>{
  t.mock.timers.enable({apis:['Date'],now:new Date('2026-12-06T00:00:00Z')});
  for(const [status,header,body,code,ms] of [
    [504,'15','','model_endpoint_timeout',15_000],
    [502,'Sun, 06 Dec 2026 00:00:35 GMT','','model_temporarily_overloaded',35_000],
    [429,'20','','model_rate_limited',20_000],
    [429,null,'{"error":{"code":"rate_limit_exceeded"}}','model_rate_limited',undefined],
    [429,'invalid','','model_endpoint_rejected',undefined],
    [429,'15','{"error":{"code":"insufficient_quota"}}','model_quota_exhausted',undefined],
    [401,null,'','google_authorization_required',undefined],
  ]) {
    const headers=header?{'retry-after':header}:{};
    await assert.rejects(Array.fromAsync(chatCompletionChunks(google,options,config,undefined,{
      googleAccess,fetchImpl:async()=>new Response(body,{status,headers}),
    })),error=>error.message===code&&error.providerRetryAfterMs===ms&&error.status===status);
  }
});
test('handoff notes can request a shorter note on length and retry an empty stop without committing partial data', async () => {
  const maintenance = {...options,purpose:'compaction'};
  for (const [choice,kind] of [
    [{delta:{content:'part of note'},finish_reason:'length'},'max-tokens'],
    [{delta:{tool_calls:[{index:0,id:'one',function:{name:'lookup',arguments:'{'}}]},finish_reason:'MAX_TOKENS'},'max-tokens'],
    [{delta:{content:'  '},finish_reason:'stop'},'stop'],
  ]) {
    const result = await Array.fromAsync(chatCompletionChunks(google,maintenance,config,undefined,
      {googleAccess,fetchImpl:async()=>stream(choice)}));
    assert.deepEqual(result,[{type:'finish',reason:{kind}}]);
  }
  await assert.rejects(Array.fromAsync(chatCompletionChunks(google,maintenance,config,undefined,{
    googleAccess,fetchImpl:async()=>stream({delta:{content:'partial only'}})
  })),{message:'model_stream_interrupted'});
});
test('a complete terminal choice settles even when the server keeps the event stream open', async () => {
  const controller = new AbortController();
  const timer = setTimeout(()=>controller.abort(),1000);
  const body = new ReadableStream({start(stream){
    stream.enqueue(new TextEncoder().encode('data: {"choices":[{"index":0,"delta":{"content":"complete"},"finish_reason":"stop"}]}\n\n'));
  }});
  try {
    const result = await Array.fromAsync(chatCompletionChunks(google,{...options,signal:controller.signal},config,undefined,
      {googleAccess,fetchImpl:async()=>new Response(body)}));
    assert.equal(result.at(-1).reason.kind,'stop');
    assert.equal(result.find(chunk=>chunk.type==='block-end').block.text,'complete');
  } finally { clearTimeout(timer); }
});
function pendingStream(t, options) {
  t.mock.timers.enable({apis:['setTimeout']});
  let source, signal;
  const frames=[];
  const fetchImpl = async (_,init) => {
    signal = init.signal;
    return new Response(new ReadableStream({start(controller){
      source = controller;
      signal.addEventListener('abort',()=>source.error(signal.reason),{once:true});
    }}),{headers:{'content-type':'text/event-stream','x-request-id':'req_idle'}});
  };
  const response = Array.fromAsync(chatCompletionChunks(google,options,config,frame=>frames.push(frame),{googleAccess,fetchImpl}));
  // Let the SSE reader consume each chunk before advancing the virtual clock.
  const settle = () => new Promise(resolve=>setImmediate(resolve));
  return {response,settle,frames,signal:()=>signal,async send(event){
    source.enqueue(new TextEncoder().encode('data: '+JSON.stringify(event)+'\n\n'));
    await settle();
  }};
}

test('a slow stream with new reasoning, answer text or tool arguments survives the original deadline', async t => {
  const stream = pendingStream(t,options);
  await stream.settle();
  for (const delta of [
    {reasoning_content:'processing the evidence'},
    {content:'checking'},
    {tool_calls:[{index:0,id:'one',function:{name:'lookup',arguments:'{"x":'}}]},
    {tool_calls:[{index:0,function:{arguments:'1}'}}]},
  ]) {
    t.mock.timers.tick(150_000);
    assert.equal(stream.signal().aborted,false);
    await stream.send({choices:[{index:0,delta}]});
  }
  t.mock.timers.tick(150_000);
  await stream.send({choices:[{index:0,delta:{},finish_reason:'tool_calls'}]});
  const chunks = await stream.response;
  assert.ok(chunks.some(c=>c.block?.type==='tool-call'&&c.block.arguments==='{"x":1}'));
  assert.equal(chunks.at(-1).reason.kind,'tool-calls');
  const counts=stream.frames.filter(f=>f.type==='model-progress').map(f=>f.progressChars);
  assert.equal(counts.length,3);
  assert.ok(counts.every((n,i)=>n>(counts[i-1]??0)));
  assert.doesNotMatch(JSON.stringify(stream.frames),/processing the evidence|lookup/);
});

test('a request stalled before headers releases the fetch and reports a step timeout',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const entered=Promise.withResolvers();
  const fetchImpl=async (_, {signal})=>new Promise((_,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    entered.resolve();
  });
  const result=assert.rejects(Array.fromAsync(chatCompletionChunks(google,options,config,undefined,{googleAccess,fetchImpl})),
    {message:'model_first_response_timeout'});
  await entered.promise;
  t.mock.timers.tick(300_000);
  await result;
});

for(const userCancels of [false,true])test('an idle stream with metadata only ends with '+(userCancels?'user cancellation':'step timeout'),async t=>{
  const user = new AbortController();
  const stream = pendingStream(t,{...options,signal:user.signal});
  const result = assert.rejects(stream.response,{message:userCancels?'cancelled':'model_first_response_timeout',...(userCancels?{}:{requestId:'req_idle'})});
  await stream.settle();
  t.mock.timers.tick(90_000);
  await stream.send({choices:[],usage:{completion_tokens:0}});
  await stream.send({choices:[{index:0,delta:{role:'assistant',content:''}}]});
  t.mock.timers.tick(209_999);
  assert.equal(stream.signal().aborted,false);
  if(userCancels)user.abort();
  t.mock.timers.tick(1);
  await result;
});
test('first useful output after four minutes switches to a rolling three-minute idle window',async t=>{
  const stream=pendingStream(t,options);
  const result=assert.rejects(stream.response,{message:'model_stream_idle_timeout',requestId:'req_idle'});
  await stream.settle();
  t.mock.timers.tick(240_000);
  await stream.send({choices:[{index:0,delta:{reasoning_content:'private'}}]});
  t.mock.timers.tick(179_999);
  assert.equal(stream.signal().aborted,false);
  t.mock.timers.tick(1);
  await result;
  assert.deepEqual(stream.frames.map(f=>f.type),['start','request-dispatched','response-headers','model-progress','request-ended']);
});

test('a prepared ChatGPT call retains its selected physical model when settings later change',async t => {
  const home = mkdtempSync(join(tmpdir(),'nova-chatgpt-model-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const store = createModelProviderStore(home);
  store.save({id:'chatgpt',model:'first-chatgpt-model'});
  const requests = [];
  const client = {async streamItems(request) {
    requests.push(request);
    return {output:[{type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'done'}]}]};
  }};
  const adapter = createSubscriptionAdapter({LlmAdapter:class {},LlmError:Error},client,{enableTools:true,allowedTools:['lookup'],modelProviderHome:home});
  const prepared = await adapter.prepareCall('opennova-chatgpt',options.model);
  store.save({id:'chatgpt',model:'second-chatgpt-model'});
  await Array.fromAsync(prepared.stream(options));
  await Array.fromAsync(adapter.stream(options));
  assert.deepEqual(requests.map(request=>request.model),['first-chatgpt-model','second-chatgpt-model']);
  assert.ok(requests.every(request=>request.reasoning===undefined));
});

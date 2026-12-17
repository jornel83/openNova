import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import {siwcModule} from '../siwc.mjs';
import {responseToolChunks} from '../responses-protocol.mjs';
import {responseChunks} from '../provider-core.mjs';
const items=await import(new URL('./items.js',pathToFileURL(siwcModule())));
const text=await import(new URL('./responses.js',pathToFileURL(siwcModule())));
const call=(options={})=>items.streamItems('synthetic-token',{model:'gpt-6.2-sol',input:[{role:'user',content:'hello'}],...options},new AbortController().signal);
const frame=x=>`data: ${JSON.stringify(x)}\n\n`;
const output=[{type:'function_call',id:'fc_1',call_id:'call_1',name:'web_search',namespace:'opennova',arguments:'{"queries":["hello"]}',status:'completed'}];
const done={type:'response.completed',response:{status:'completed',output}};
const response=events=>new Response(events.map(frame).join(''),{headers:{'Content-Type':'text/event-stream'}});
test('installed extension exposes item streaming',()=>assert.equal(typeof items?.streamItems,'function'));
test('both OpenNova stream transports send GPT-6.2 Sol with high effort to Responses',async t=>{
 const bodies=[];
 t.mock.method(globalThis,'fetch',async(_url,init)=>{
   bodies.push(JSON.parse(init.body));
   return response([{type:'response.output_text.delta',delta:'hello'},
     {type:'response.completed',response:{output:[{type:'message',role:'assistant',status:'completed',
       content:[{type:'output_text',text:'hello'}]}]}}]);
 });
 const options={model:'gpt-6.2-sol',messages:[{role:'user',content:[{type:'text',text:'test'}]}]};
 const streamResponse=request=>text.streamResponse('synthetic-token',request,new AbortController().signal);
 for(const stream of [responseToolChunks({streamItems:call},options),responseChunks({streamResponse},options)]){
   assert.equal((await Array.fromAsync(stream)).at(-1).reason.kind,'stop');
 }
 assert.equal(bodies.length,2);
 for(const body of bodies){
   assert.equal(body.model,'gpt-6.2-sol');
   assert.deepEqual(body.reasoning,{effort:'high'});
 }
});
for(const event of [
 {type:'response.failed',response:{error:{code:'server_error',message:'private detail'}}},
 {type:'error',code:'server_error',message:'private detail'},
])test(`explicit ${event.type} over HTTP 200 retains its server error category and trace through the adapter`,async t=>{
 t.mock.method(globalThis,'fetch',async()=>{
   const res=response([event]);
   res.headers.set('x-request-id','req_sse_failure');
   return res;
 });
 const stream=responseToolChunks({streamItems:call},{model:'gpt-6.2-sol',messages:[{role:'user',content:[{type:'text',text:'test'}]}]});
 await assert.rejects(()=>Array.fromAsync(stream),error=>error.code==='server_error'&&error.requestId==='req_sse_failure'&&error.status===undefined&&!JSON.stringify(error).includes('private detail'));
});
test('sends namespaced tools and preserves function events and completed items',async t=>{
 const tools=[{type:'namespace',name:'opennova',tools:[{type:'function',name:'web_search',parameters:{type:'object',properties:{}},strict:false}]}];
 let body;
 t.mock.method(globalThis,'fetch',async(url,init)=>{assert.equal(String(url),'https://api.openai.com/v1/responses');body=JSON.parse(init.body);assert.equal(new Headers(init.headers).get('authorization'),'Bearer synthetic-token');return response([{type:'response.function_call_arguments.delta',delta:'{"queries":'},done]);});
 const events=[];assert.deepEqual(await call({tools,onEvent:e=>events.push(e)}),{output});
 assert.deepEqual(body.tools,tools);assert.equal(body.store,false);assert.equal(body.stream,true);assert.deepEqual(body.include,['reasoning.encrypted_content']);
 assert.equal(body.previous_response_id,undefined);assert.equal(events[0].type,'response.function_call_arguments.delta');
});
for(const [name,events,code] of [
 ['EOF',[{type:'response.output_text.delta',delta:'partial'}],'stream_interrupted'],
 ['incomplete',[{type:'response.incomplete'}],'response_incomplete'],
 ['failed',[{type:'response.failed',response:{error:{code:'model_not_found',message:'private detail'}}}],'model_not_found']]){
 test(`${name} cannot commit output`,async t=>{t.mock.method(globalThis,'fetch',async()=>response(events));await assert.rejects(call(),e=>e.code===code&&!e.message.includes('private detail'));});
}
test('caller abort after event does not report completion',async t=>{
 const c=new AbortController();t.mock.method(globalThis,'fetch',async()=>response([{type:'response.output_text.delta',delta:'hello'},done]));
 await assert.rejects(call({signal:c.signal,onEvent:()=>c.abort()}),e=>e.code==='cancelled');
});
test('subscription sparse completion uses ordered done items, never partial added items',async t=>{
 const empty={type:'response.completed',response:{status:'completed',output:[]}};
 const added={type:'response.output_item.added',output_index:0,item:{...output[0],arguments:'',status:'in_progress'}};
 t.mock.method(globalThis,'fetch',async()=>response([added,{type:'response.function_call_arguments.delta',output_index:0,delta:'{'},{type:'response.output_item.done',output_index:0,item:output[0]},empty]));
 assert.deepEqual(await call(),{output});
 globalThis.fetch=async()=>response([added,empty]);
 await assert.rejects(call(),e=>e.code==='invalid_stream');
});
test('callback failure closes the body and yields a sanitized failure',async t=>{
 let cancelled=false;t.mock.method(globalThis,'fetch',async()=>new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode(frame({type:'response.output_text.delta',delta:'hello'})));},cancel(){cancelled=true;}}),{headers:{'content-type':'text/event-stream'}}));
 await assert.rejects(call({onEvent(){throw Error('private callback');}}),e=>!e.message.includes('private callback'));assert.equal(cancelled,true);
});
for(const name of ['text','items']){
 test(name+' diagnoses unknown SSE failures by observed transport progress, even without a live preview',async t=>{
   const options={model:'gpt-6.2-sol',messages:[{role:'user',content:[{type:'text',text:'fixture'}]}]};
   const run=()=>Array.fromAsync(name==='items'?responseToolChunks({streamItems:call},options):
     responseChunks({streamResponse:request=>text.streamResponse('fixture-token',request,new AbortController().signal)},options));
   let frames;
   t.mock.method(globalThis,'fetch',async()=>response(frames));
   const failure=code=>({type:'response.failed',response:{error:{code,message:'private remote text'}}});
   for (const [prefix,remote,expected] of [
     [[], 'private_remote_code', 'model_provider_before_output'],
     [[{type:'response.created'}], 'model_provider_after_output', 'model_provider_before_output'],
     [[{type:'response.output_text.delta',delta:'partial'}], 'private_remote_code', 'model_provider_after_output'],
     [[{type:'response.function_call_arguments.delta',delta:'private argument'}], 'model_provider_before_output', 'model_provider_after_output'],
     [[{type:'response.reasoning_text.delta',delta:'private reasoning'}], 'rate_limit_exceeded', 'rate_limit_exceeded'],
   ]){
     frames=[...prefix,failure(remote)];
     await assert.rejects(run(),error=>{
       assert.equal(error.code,expected);
       assert.equal(error.status,undefined);
       assert.doesNotMatch(JSON.stringify(error),/private|partial/);
       return true;
     });
   }
 });
 test(name+' adapter parks only on confirmed local SIWC errors before headers or during output',async t=>{
   const options={model:'gpt-6.2-sol',messages:[{role:'user',content:[{type:'text',text:'fixture'}]}]};
   const run=()=>Array.fromAsync(name==='items'?responseToolChunks({streamItems:call},options):
     responseChunks({streamResponse:request=>text.streamResponse('fixture-token',request,new AbortController().signal)},options));
   const offline=()=>new TypeError('private endpoint',{cause:Object.assign(new Error('private endpoint'),{code:'ENETUNREACH'})});
   let reply;
   const mocked=t.mock.method(globalThis,'fetch',async()=>{throw offline();});
   await assert.rejects(run(),error=>error.code==='model_network_unavailable'&&!JSON.stringify(error).includes('private'));
   mocked.mock.mockImplementation(async()=>reply);
   reply=new Response(new ReadableStream({start(c){c.error(offline());}}),{headers:{'content-type':'text/event-stream'}});
   await assert.rejects(run(),{code:'model_network_unavailable'});
   reply=response([{type:'response.failed',response:{error:{code:'model_network_unavailable',localNetworkCodes:['ENETUNREACH']}}}]);
   await assert.rejects(run(),{code:'api_error'});
   mocked.mock.mockImplementation(async()=>{throw new TypeError('proxy refused',{cause:Object.assign(Error(),{code:'ECONNREFUSED'})});});
   await assert.rejects(run(),{code:'network_error'});
 });
}

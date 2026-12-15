// Modified by OpenNova: exercise both public streaming paths with in-memory SSE.
import assert from 'node:assert/strict';
import test from 'node:test';
import {setImmediate as flush} from 'node:timers/promises';
import {streamItems} from '../dist/items.js';
import {streamResponse} from '../dist/responses.js';
import {fetchRemote} from '../dist/errors.js';

const item = {type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'ok'}]};
const complete = {type:'response.completed',response:{output:[item]}};
const frame = event => new TextEncoder().encode('data: '+JSON.stringify(event)+'\n\n');

function mockStream(t, stream) {
  t.mock.timers.enable({apis:['setTimeout']});
  const headers = Promise.withResolvers(), events = [];
  const caller = new AbortController();
  let body;
  t.mock.method(globalThis,'fetch',async (_url,{signal})=>new Response(new ReadableStream({
    start(controller) {
      body = controller;
      signal.addEventListener('abort',()=>body.error(new DOMException('Cancelled','AbortError')),{once:true});
    },
  }),{headers:{'content-type':'text/event-stream'}}));
  const result = stream('fixture-token',{model:'fixture',input:[{role:'user',content:'fixture'}],onTransport(event) {
    events.push(event);
    if (event.type === 'response-headers') headers.resolve();
  }},caller.signal);
  return {events,caller,result,headers:headers.promise,send:event=>body.enqueue(frame(event))};
}

for (const [name, stream] of Object.entries({text:streamResponse,items:streamItems})) {
  test(name+' ignores lifecycle frames until real output and allows five minutes for the first output',async t=>{
    const f=mockStream(t,stream);
    await f.headers;
    t.mock.timers.tick(180_000);
    f.send({type:'response.in_progress',response:{}});
    await flush();
    assert.deepEqual(f.events.map(e=>e.type),['request-dispatched','response-headers']);
    const failure=assert.rejects(f.result,{code:'model_first_response_timeout'});
    t.mock.timers.tick(120_000);
    await failure;
    assert.equal(f.events.at(-1).type,'request-ended');
  });

  test(name+' accepts a long healthy response and renews its idle window on reasoning, tools and text',async t=>{
    const f=mockStream(t,stream);
    await f.headers;
    t.mock.timers.tick(299_999);
    for (const type of ['reasoning_summary_text','function_call_arguments','output_text']) {
      f.send({type:'response.'+type+'.delta',delta:'ok'});
      await flush();
      t.mock.timers.tick(179_999);
    }
    f.send(complete);
    const result=await f.result;
    assert.deepEqual(result,stream===streamResponse?{text:'ok'}:{output:[item]});
    assert.deepEqual(f.events.map(e=>e.type),['request-dispatched','response-headers','model-progress','model-progress','model-text','request-ended']);
  });

  test(name+' times out 180 seconds after the last content',async t=>{
    const f=mockStream(t,stream);
    await f.headers;
    f.send({type:'response.output_text.delta',delta:'partial'});
    await flush();
    t.mock.timers.tick(160_000);
    f.send({type:'response.in_progress',response:{}});
    await flush();
    const failure=assert.rejects(f.result,{code:'model_stream_idle_timeout'});
    t.mock.timers.tick(20_000);
    await failure;
  });

  test(name+' forwards only local OS failure identifiers and honors admission errors',async t=>{
    let fetchError=new TypeError('private DNS lookup',{cause:Object.assign(new Error('private endpoint'),{code:'ENETUNREACH'})});
    let reply;
    t.mock.method(globalThis,'fetch',async ()=>{if(fetchError)throw fetchError;return reply;});
    const run=()=>stream('fixture',{model:'fixture',input:[{role:'user',content:'fixture'}]},new AbortController().signal);
    const evidence=Symbol.for('opennova.siwc.localNetworkCodes');
    await assert.rejects(run(),e=>e.code==='network_error' && e[evidence]?.[0]==='ENETUNREACH' && !JSON.stringify(e).includes('private'));
    await assert.rejects(fetchRemote('https://fixture.invalid/oauth'),e=>e[evidence]?.[0]==='ENETUNREACH');
    fetchError=undefined;
    for(const [status,code,expected] of [[503,'api_error','api_error'],[429,'subscription_sharing_usage_limit_exceeded','subscription_sharing_usage_limit_exceeded'],[401,'invalid_token','invalid_token'],[400,'model_network_unavailable','api_error']]){
      reply=Response.json({error:{code}},{status,headers:{'retry-after':'12'}});
      await assert.rejects(run(),e=>e.code===expected && !e[evidence] && e.providerRetryAfterMs===(status===503?12000:undefined));
    }
  });
}

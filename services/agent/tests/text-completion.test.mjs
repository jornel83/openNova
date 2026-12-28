import test from 'node:test';
import assert from 'node:assert/strict';
import {createTextCompletion} from '../text-completion.mjs';

const input={system:'整理为画面描述',text:'双眼自然看向镜头'};
const selected=id=>({id,model:'fixture-'+id,baseUrl:'https://fixture.invalid/v1',apiKey:'private-key'});
function stream(delta,finish_reason='stop'){
  const event={choices:[{index:0,delta,finish_reason}]};
  return new Response('data: '+JSON.stringify(event)+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
}

test('ChatGPT snapshots the selected text model and returns the completed response once',async()=>{
  const provider=selected('chatgpt'),requests=[];
  const complete=createTextCompletion({
    getProvider:(...args)=>{assert.deepEqual(args,[]);return provider;},
    clientFactory:async options=>{
      assert.deepEqual(options,{capabilities:'text'});
      return {async streamResponse(request){
        requests.push(request);
        request.onDelta('答');request.onDelta('案');
        return {text:'答案'};
      }};
    },
  });
  const pending=complete({...input,model:'ignored',providerRef:selected('openai'),tools:['shell'],images:['private-image']});
  provider.model='new-model';
  assert.equal(await pending,'答案');
  assert.equal(await complete(input),'答案');
  assert.deepEqual(requests.map(r=>r.model),['fixture-chatgpt','new-model']);
  for(const {signal,onDelta,onTransport,model,...body} of requests){
    assert.equal(typeof onTransport,'function');
    assert.deepEqual(body,{instructions:input.system,input:[{role:'user',content:input.text}]});
  }
});

for(const id of ['google','openai','compatible','deepseek'])test(id+' uses only the active channel and one text message',async()=>{
  const calls=[];
  const complete=createTextCompletion({getProvider:()=>selected(id),modelProviderHome:'fixture-home',
    transportOptions:{
      googleAccess:async home=>{
        assert.equal(home,'fixture-home');
        return {accessToken:'grant',baseUrl:'https://vertex.invalid/v1'};
      },
      fetchImpl:async(url,{headers,body})=>{calls.push({url,headers,body:JSON.parse(body)});return stream({content:'完成'});},
    }});
  assert.equal(await complete({...input,tools:['shell'],messages:['private-history'],provider:selected('chatgpt')}),'完成');
  assert.equal(calls.length,1);
  const {url,headers,body}=calls[0];
  assert.equal(url,(id==='google'?'https://vertex.invalid':'https://fixture.invalid')+'/v1/chat/completions');
  assert.equal(headers.Authorization,'Bearer '+(id==='google'?'grant':'private-key'));
  assert.equal(body.model,'fixture-'+id);
  assert.equal(body.tools,undefined);
  assert.deepEqual(body.messages,[{role:'system',content:input.system},{role:'user',content:input.text}]);
  assert.doesNotMatch(JSON.stringify(body),/private-|grant/);
});

test('no transport runs for unsupported providers or non-text input',async()=>{
  let calls=0,id='antigravity';
  const unexpected=()=>{calls++;throw Error('unexpected');};
  const complete=createTextCompletion({getProvider:()=>selected(id),clientFactory:unexpected,transportOptions:{fetchImpl:unexpected}});
  await assert.rejects(complete(input),{code:'antigravity_host_tools_unsupported'});
  id='unknown';
  await assert.rejects(complete(input),{code:'unsupported_model'});
  id='chatgpt';
  await assert.rejects(complete({...input,text:[{type:'image'}]}),{code:'invalid_request'});
  assert.equal(calls,0);
});

test('a partial answer, unsolicited tools, and private error bodies never become results',async()=>{
  const responses=[stream({content:'partial'},'length'),stream({tool_calls:[
    {index:0,id:'id',type:'function',function:{name:'shell',arguments:'{}'}}]},'tool_calls'),
    new Response('private-error',{status:403})];
  const complete=createTextCompletion({getProvider:()=>selected('openai'),transportOptions:{fetchImpl:async()=>responses.shift()}});
  await assert.rejects(complete(input),{code:'model_output_limit'});
  await assert.rejects(complete(input),{code:'invalid_tool_call'});
  await assert.rejects(complete(input),e=>e.status===403&&!JSON.stringify(e).includes('private-error'));
  const native=createTextCompletion({getProvider:()=>selected('chatgpt'),
    clientFactory:()=>({async streamResponse({onDelta}){onDelta('partial');return {text:'other'};}})});
  await assert.rejects(native(input),{code:'incomplete_model_response'});
});

test('cancelling during client initialization prevents dispatch and hides the abort reason',async()=>{
  const controller=new AbortController(),gate=Promise.withResolvers();
  let called=false;
  const complete=createTextCompletion({getProvider:()=>selected('chatgpt'),clientFactory:()=>gate.promise});
  const result=complete({...input,signal:controller.signal});
  controller.abort(Error('private-abort'));
  gate.resolve({async streamResponse(){called=true;}});
  await assert.rejects(result,{code:'cancelled',message:'cancelled'});
  assert.equal(called,false);
});

test('cancellation reaches an in-flight request',async()=>{
  const controller=new AbortController(),started=Promise.withResolvers();
  const complete=createTextCompletion({getProvider:()=>selected('compatible'),transportOptions:{
    fetchImpl:(_, {signal})=>new Promise((resolve,reject)=>{
      started.resolve(signal);
      signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    }),
  }});
  const result=complete({...input,signal:controller.signal});
  const signal=await started.promise;
  controller.abort();
  await assert.rejects(result,{code:'cancelled'});
  assert.equal(signal.aborted,true);
});

test('text timing starts at dispatch only, without exposing credentials, inputs or stream details',async()=>{
  const log=[];
  const onModelRequest=(...args)=>log.push(args);
  const complete=createTextCompletion({getProvider:()=>selected('google'),transportOptions:{
    googleAccess:async()=>{log.push('auth');return {baseUrl:'https://example.invalid',accessToken:'private'};},
    fetchImpl:async()=>{log.push('fetch');return stream({content:'ok'});},
  }});
  assert.equal(await complete({...input,onModelRequest}),'ok');
  assert.deepEqual(log,['auth',[],'fetch']);
  const native=createTextCompletion({getProvider:()=>selected('chatgpt'),clientFactory:async()=>({
    async streamResponse({onTransport,onDelta}){
      onTransport({type:'request-dispatched',private:'fixture'});
      onTransport({type:'request-dispatched'});
      onDelta('ok');
      return {text:'ok'};
    },
  })});
  assert.equal(await native({...input,onModelRequest}),'ok');
  assert.deepEqual(log,['auth',[],'fetch',[]]);
  assert.equal(await native({...input,onModelRequest:async()=>{throw Error('observer failed');}}),'ok');
});

test('validation, login failure and late OAuth after cancellation do not count as a text request',async()=>{
  let reported=0,sent=0;
  const onModelRequest=()=>{reported++;};
  const auth=Promise.withResolvers(),controller=new AbortController();
  const complete=createTextCompletion({getProvider:()=>selected('google'),transportOptions:{
    googleAccess:()=>auth.promise,fetchImpl:async()=>{sent++;return stream({content:'late'});},
  }});
  await assert.rejects(complete({...input,text:'',onModelRequest}),{code:'invalid_request'});
  const pending=complete({...input,onModelRequest,signal:controller.signal});
  controller.abort();
  auth.resolve({accessToken:'late',baseUrl:'https://fixture.invalid'});
  await assert.rejects(pending,{code:'cancelled'});
  const locked=createTextCompletion({getProvider:()=>selected('chatgpt'),clientFactory:async()=>({
    async streamResponse(){throw Error('sign_in_required');},
  })});
  await assert.rejects(locked({...input,onModelRequest}),{code:'sign_in_required'});
  assert.equal(reported,0);
  assert.equal(sent,0);
});

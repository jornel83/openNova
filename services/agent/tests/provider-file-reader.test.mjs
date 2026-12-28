import test from 'node:test';
import assert from 'node:assert/strict';
import {createProviderFileReader} from '../provider-file-reader.mjs';

const reading={status:'read',content:'只根据本次文件核对。',limitation:null};
const source=()=>({bytes:Buffer.from('fixture-picture-bytes'),mime:'image/png',filename:'proof.png',question:'核对文件'});
const privateData='PRIVATE_RESPONSE_TOKEN';
function result(value=reading,finish_reason='stop'){
  const row={choices:[{index:0,delta:{content:typeof value==='string'?value:JSON.stringify(value)},finish_reason}]};
  return new Response('data: '+JSON.stringify(row)+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
}
function fixture(id,options={}){
  let selected={id,model:'fixture/'+id,baseUrl:'https://fixture.invalid/v1',apiKey:'fixture-key'};
  const calls=[],preparations=[],oauth=[],refs=[];
  const prepareDocument=options.prepare??(async()=>({parts:[{type:'text',text:'OCR 文字'}],limitation:'仅提取文件中的文字。'}));
  const read=createProviderFileReader({
    modelProviderHome:'fixture-home',getProvider:ref=>{refs.push(ref);return selected;},
    readChatGPT:options.native??(async()=>{throw Error('unexpected_chatgpt_call');}),
    prepareDocument:async input=>{preparations.push(input);return prepareDocument(input);},
    transportOptions:{
      googleAccess:async(home,{signal})=>{oauth.push(home);signal.throwIfAborted();return {baseUrl:'https://fixture.vertex.invalid/v1',accessToken:'fixture-grant'};},
      fetchImpl:(url,init)=>{
        calls.push({url,headers:init.headers,body:JSON.parse(init.body),signal:init.signal});
        return options.respond?options.respond(calls):Promise.resolve(result());
      },
    },...(options.timeoutMs?{timeoutMs:options.timeoutMs}:{}),
  });
  return {read,calls,preparations,oauth,refs,changeProvider:p=>{selected=p;}};
}

for(const id of ['google','openai','compatible'])test(id+' document_read sends snapshot pixels using only the selected model and credentials',async()=>{
  const f=fixture(id),input=source(),original=Buffer.from(input.bytes),providerRef={id,model:'fixture/'+id};
  const pending=f.read({...input,providerRef});
  input.bytes.fill(0);
  assert.deepEqual(await pending,{...reading,readerModel:'fixture/'+id,readerProvider:id});
  assert.deepEqual(f.refs,[providerRef]);
  assert.equal(f.preparations.length,0);assert.equal(f.calls.length,1);
  const {headers,body,url}=f.calls[0];
  assert.equal(url,(id==='google'?'https://fixture.vertex.invalid':'https://fixture.invalid')+'/v1/chat/completions');
  assert.equal(headers.Authorization,'Bearer '+(id==='google'?'fixture-grant':'fixture-key'));
  assert.deepEqual(f.oauth,id==='google'?['fixture-home']:[]);
  assert.equal(body.model,'fixture/'+id);assert.equal(body.tools,undefined);
  assert.deepEqual(body.messages.map(m=>m.role),['system','user']);assert.match(body.messages[0].content,/不调用工具/);
  assert.equal(body.messages[1].content[0].image_url.url,'data:image/png;base64,'+original.toString('base64'));
  assert.ok(body.messages[1].content[1].text.includes(input.question));
  assert.doesNotMatch(JSON.stringify(body),/fixture-key|fixture-grant|providerRef/);
});

for(const id of ['google','openai','compatible'])test(id+' passes ordered immutable reference pixels without exposing metadata or tools',async()=>{
  const f=fixture(id),input={...source(),requireVision:true,referenceImages:[
    {mime:'image/jpeg',bytes:Buffer.from('feedback'),filename:'private-reference.jpg'},
    {mime:'image/webp',bytes:Uint8Array.of(3,2,1),role:'template'},
  ]};
  const expected=[input,...input.referenceImages].map(i=>'data:'+i.mime+';base64,'+Buffer.from(i.bytes).toString('base64'));
  const pending=f.read(input);
  input.bytes.fill(0);
  input.referenceImages[0].bytes.fill(0);
  input.referenceImages[1].mime='image/png';
  input.referenceImages.reverse();
  assert.equal((await pending).status,'read');
  assert.equal(f.calls.length,1);
  assert.equal(f.preparations.length,0);
  const {body}=f.calls[0],blocks=body.messages[1].content;
  assert.equal(body.tools,undefined);
  assert.deepEqual(body.messages.map(m=>m.role),['system','user']);
  assert.deepEqual(blocks.map(p=>p.type),['image_url','image_url','image_url','text']);
  assert.deepEqual(blocks.slice(0,-1).map(p=>p.image_url.url),expected);
  assert.ok(blocks.at(-1).text.includes(input.question));
  assert.doesNotMatch(JSON.stringify(body),/private-reference|providerRef|fixture-key/);
});

test('vision timing excludes local rejection and reports an attempted HTTP call even on provider error',async()=>{
  const calls=[],onModelRequest=(...args)=>calls.push(args);
  const args={...source(),requireVision:true,onModelRequest};
  assert.equal((await fixture('deepseek').read(args)).status,'unreadable');
  const f=fixture('compatible',{respond:()=>{calls.push('fetch');return new Response('private',{status:503});}});
  await assert.rejects(f.read({...args,bytes:null}),{code:'invalid_request'});
  assert.deepEqual(calls,[]);
  await assert.rejects(f.read(args),{code:'model_endpoint_rejected',status:503});
  assert.deepEqual(calls,[[],'fetch']);
  assert.doesNotMatch(JSON.stringify(f.calls[0].body),/onModelRequest/);
});

test('multimodal references cannot downgrade to OCR or be silently dropped on visual rejection',async()=>{
  const image={mime:'image/jpeg',bytes:Buffer.from('feedback')};
  const data={...source(),requireVision:true,referenceImages:[image]};
  const text=fixture('deepseek');
  assert.equal((await text.read(data)).status,'unreadable');
  assert.equal(text.calls.length,0);
  assert.equal(text.preparations.length,0);
  const rejected=fixture('compatible',{respond:()=>new Response('unsupported',{status:415})});
  assert.equal((await rejected.read(data)).status,'unreadable');
  assert.equal(rejected.calls.length,1);
  assert.equal(rejected.preparations.length,0);
  const invalid=fixture('google');
  for(const change of [{requireVision:undefined},{mime:'application/pdf'},{referenceImages:[null]},
    {referenceImages:[{...image,mime:'text/plain'}]},{referenceImages:[{...image,bytes:Buffer.alloc(8*1024*1024+1)}]}]){
    await assert.rejects(invalid.read({...data,...change}),{code:'invalid_request'});
  }
  assert.equal(invalid.oauth.length,0);
  assert.equal(invalid.calls.length,0);
  assert.equal(invalid.preparations.length,0);
});

test('DeepSeek receives extracted characters plus their limits and never receives raw image bytes',async()=>{
  const f=fixture('deepseek'),input=source();
  const r=await f.read(input);assert.equal(r.status,'partial');assert.equal(r.readerProvider,'deepseek');assert.match(r.limitation,/无法读取图片像素/);
  assert.equal(f.preparations[0].vision,false);assert.deepEqual(f.preparations[0].bytes,input.bytes);
  const body=f.calls[0].body;assert.equal(body.thinking.type,'disabled');
  assert.equal(typeof body.messages[1].content,'string');assert.match(body.messages[1].content,/OCR 文字/);
  assert.doesNotMatch(JSON.stringify(body),/base64|image_url|fixture-picture-bytes/);
});

test('vision-only requests to a text channel, and unreadable OCR, yield no guessed visual result',async()=>{
  const f=fixture('deepseek',{prepare:async()=>({parts:[],limitation:'未识别到文字。'})});
  assert.equal((await f.read({...source(),requireVision:true})).status,'unreadable');
  assert.equal(f.preparations.length,0);
  const bare=await f.read(source());assert.equal(bare.status,'unreadable');assert.match(bare.limitation,/未识别到文字/);
  assert.equal(f.calls.length,0);
});

test('document extraction uses vision appropriately, keeps ordering and preserves host scope limits',async()=>{
  const f=fixture('google',{prepare:async()=>({parts:[{type:'text',text:'第 1 页'},{type:'image',bytes:Buffer.from('page1'),mime:'image/jpeg'}],limitation:'仅提供第 1 页。'})});
  const r=await f.read({...source(),mime:'application/pdf',filename:'a.pdf'});
  assert.equal(r.status,'partial');assert.equal(r.limitation,'仅提供第 1 页。');
  assert.equal(f.preparations[0].vision,true);
  const parts=f.calls[0].body.messages[1].content;
  assert.deepEqual(parts.map(p=>p.type),['text','image_url','text']);assert.match(parts[0].text,/第 1 页/);
  assert.match(parts[1].image_url.url,/^data:image\/jpeg;base64,/);
});
test('OpenAI-compatible image rejection retries once with textual evidence against the pinned model',async()=>{
  const f=fixture('compatible',{respond:calls=>{
    if(calls.length===1){f.changeProvider({id:'google',model:'foreign'});return new Response('rejection',{status:415});}
    return result();
  }});
  const r=await f.read(source());assert.equal(r.status,'partial');assert.equal(r.readerModel,'fixture/compatible');assert.equal(f.refs.length,1);
  assert.deepEqual(f.calls.map(c=>[c.url,c.body.model]),Array(2).fill(['https://fixture.invalid/v1/chat/completions','fixture/compatible']));
  assert.equal(f.preparations[0].vision,false);
  assert.match(f.calls[1].body.messages[1].content,/OCR 文字/);
});
test('rejected visual-only requests stay unreadable and are never evaluated with OCR',async()=>{
  const f=fixture('compatible',{respond:()=>new Response('unsupported',{status:422})});
  const r=await f.read({...source(),requireVision:true});assert.equal(r.status,'unreadable');
  assert.equal(f.calls.length,1);assert.equal(f.preparations.length,0);
});
for(const status of [401,403,429,503])test('HTTP '+status+' does not send an OCR fallback or disclose the error body',async()=>{
  const f=fixture('openai',{respond:()=>new Response(privateData,{status})});
  await assert.rejects(f.read(source()),error=>error.status===status&&!JSON.stringify(error).includes(privateData));
  assert.equal(f.calls.length,1);assert.equal(f.preparations.length,0);
});
test('arbitrary model output and unexpected tool calls never become an attachment receipt',async()=>{
  const f=fixture('openai',{respond:()=>result({...reading,readerModel:privateData})});
  await assert.rejects(f.read(source()),{code:'incomplete_model_response'});
  const g=fixture('google',{respond:()=>new Response('data: '+JSON.stringify({choices:[{index:0,delta:{tool_calls:[{index:0,id:'x',type:'function',function:{name:'shell',arguments:'{}'}}]},finish_reason:'tool_calls'}]})+'\n\n')});
  await assert.rejects(g.read(source()),{code:'invalid_tool_call'});assert.equal(g.calls.length,1);
});
test('read limits apply to structured report content rather than the shorter chat preview',async()=>{
  const f=fixture('openai',{respond:()=>result({...reading,content:'字'.repeat(24000)})});
  assert.equal((await f.read(source())).content.length,24000);
});
test('cancelled file preparation cannot submit a model request late',async()=>{
  const gate=Promise.withResolvers(),entered=Promise.withResolvers(),abort=new AbortController();
  const f=fixture('deepseek',{prepare:async input=>{entered.resolve(input.signal);return gate.promise;}});
  const pending=f.read({...source(),signal:abort.signal});
  const prepSignal=await entered.promise;abort.abort(Error(privateData));
  await assert.rejects(pending,{code:'cancelled'});assert.equal(prepSignal.aborted,true);
  gate.resolve({parts:[{type:'text',text:'delayed extraction'}]});await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.calls.length,0);
});
test('a stalled attachment call observes its budget and sanitized stage timing',async()=>{
  const gate=Promise.withResolvers(),timings=[];
  const f=fixture('compatible',{timeoutMs:12,respond:()=>gate.promise});
  await assert.rejects(f.read({...source(),onTiming:t=>timings.push(t)}),{code:'agent_timeout'});
  assert.equal(f.calls[0].signal.aborted,true);assert.equal(timings[0].stage,'model');assert.equal(timings[0].outcome,'timeout');
  gate.resolve(result());await new Promise(resolve=>setImmediate(resolve));
  assert.equal(timings.length,1);
});
test('native ChatGPT attachment route retains authorization and uses the configured model',async()=>{
  let args;const f=fixture('chatgpt',{native:async input=>{args=input;return reading;}});
  assert.deepEqual(await f.read(source()),{...reading,readerProvider:'chatgpt',readerModel:'fixture/chatgpt'});
  const referenceImages=[{mime:'image/jpeg',bytes:Buffer.from('reference')}];
  await f.read({...source(),requireVision:true,referenceImages});
  assert.equal(args.requireVision,true);
  assert.deepEqual(args.referenceImages,referenceImages);
  assert.equal(args.model,'fixture/chatgpt');assert.equal(f.calls.length,0);assert.equal(f.preparations.length,0);
});

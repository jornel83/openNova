import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {requireBuiltHarness} from '../../runtime/sources.mjs';
import {NOVA_MODEL,NOVA_PROVIDER} from '../model.mjs';
import {modelCapabilities} from '../model-capabilities.mjs';
import {prepareVisionRequest,supportsChatImages} from '../chat-vision.mjs';
import {supportsComputerVision} from '../computer-vision.mjs';
import {chatCompletionChunks} from '../chat-completions.mjs';
import {projectToolRequest} from '../responses-protocol.mjs';
import {createSubscriptionAdapter} from '../provider.mjs';
import {createProviderFileReader} from '../provider-file-reader.mjs';
import {createTextCompletion} from '../text-completion.mjs';

const require=createRequire(join(requireBuiltHarness().harnessRoot,'packages/llm/llm/package.json'));
const llm=require('@deepseek-ai/dsh-llm');
const flash=['deepseek-flash','deepseek-v4-flash','deepseek-v4-flash-vision-exp'];
const provider={id:'deepseek',baseUrl:'https://api.deepseek.com',model:flash[0],apiKey:'synthetic-key',thinking:true};
const tool={name:'lookup',description:'fixture',parameters:{type:'object',properties:{}}};
const config={modelProviderHome:'/fixture/main',allowedTools:['lookup'],enableTools:true};
const source={provider:NOVA_PROVIDER,model:NOVA_MODEL};
const text=text=>({type:'text',text});
const user=value=>llm.createUserMessage({content:[text(value)],source:{kind:'user'}});
const result=id=>llm.createToolResultMessage({callId:id,isError:false,content:[text('receipt-'+id)]});
const options={...source,sessionId:'current',messages:[user('compare')],tools:[tool]};
const call=(index,id,args='{}',name='lookup')=>({index,id,type:'function',function:{name,arguments:args}});
const chunk=(delta,finish_reason=null)=>({index:0,delta,finish_reason});
const end=(content='answer',reasoning_content='hidden-trace')=>chunk({content,reasoning_content},'stop');
const stream=(...choices)=>new Response(choices.map(choice=>'data: '+JSON.stringify({choices:[choice]})+'\n\n').join('')+'data: [DONE]\n\n',
  {headers:{'Content-Type':'text/event-stream'}});
const hidden=/hidden-|synthetic-key|reasoning_content/;

async function run({selection=provider,request=options,settings=config,choices=[end()]}={}){
  const frames=[],blocks=new llm.BlockAssembler();
  let body;
  const chunks=await Array.fromAsync(chatCompletionChunks(selection,request,settings,frame=>frames.push(frame),{
    fetchImpl:async(url,init)=>{
      assert.equal(url,selection.baseUrl+'/chat/completions');
      assert.equal(init.headers.Authorization,'Bearer '+selection.apiKey);
      body=JSON.parse(init.body);
      return stream(...choices);
    },
  }));
  assert.doesNotMatch(JSON.stringify([chunks,frames]),hidden);
  for(const item of chunks)blocks.push(item);
  const assistant=blocks.message({...source,replayState:blocks.replayState});
  assert.doesNotMatch(JSON.stringify(assistant),hidden);
  return {assistant:JSON.parse(JSON.stringify(assistant)),body,finish:chunks.at(-1)};
}

test('capabilities depend on the preset and exact model, independent of activation and thinking preference',()=>{
  const adapter=createSubscriptionAdapter(llm,{}, {enableTools:true});
  for(const [id,model,vision,thinking] of [
    ...flash.map(model=>['deepseek',model,true,true]),
    ['deepseek','deepseek-v4-pro',false,true],['deepseek','deepseek-flash-preview',false,false],
    ['deepseek','DEEPSEEK-FLASH',false,false],['deepseek',undefined,false,false],
    ['unknown',flash[0],false,false],['antigravity',flash[0],false,false],
    ...['chatgpt','compatible','google','openai'].map(id=>[id,flash[0],true,false]),
  ]){
    const value={id,model,thinking:false};
    assert.deepEqual(modelCapabilities(value),{vision,thinking});
    assert.equal(supportsChatImages(value),vision);
    assert.equal(supportsComputerVision(value),vision);
    assert.deepEqual(adapter.info(NOVA_PROVIDER,NOVA_MODEL,value).inputModalities,vision?['text','image']:['text']);
  }
  assert.deepEqual(modelCapabilities(null),{vision:false,thinking:false});
});

test('ordered image references use the Flash chat wire format and cannot bypass Pro or an unknown model',async()=>{
  const image=name=>({type:'image',attachment:{attachmentId:name,mediaType:'image/png',name,width:1,height:1}});
  const content=[text('first'),image('one'),text('next'),image('two')];
  const original={...options,messages:[{role:'user',content}],tools:[]};
  const store={readImageRequest:async ref=>({mediaType:'image/png',data:Buffer.from(ref.name)})};
  for(const model of flash){
    const selection={...provider,model};
    const request=await prepareVisionRequest(original,selection,store);
    const {body,finish}=await run({request,selection});
    assert.equal(body.model,model);assert.deepEqual(body.thinking,{type:'enabled'});
    assert.deepEqual(body.messages[0].content,[text('first'),{type:'image_url',image_url:{url:'data:image/png;base64,b25l'}},
      text('next'),{type:'image_url',image_url:{url:'data:image/png;base64,dHdv'}}]);
    assert.equal(finish.replayState,undefined);
    for(const blocked of ['deepseek-v4-pro','deepseek-flash-new']){
      const plain={...selection,model:blocked};
      await assert.rejects(prepareVisionRequest(original,plain,{readImageRequest:assert.fail}),/chat_image_model_unsupported/);
      await assert.rejects(Array.fromAsync(chatCompletionChunks(plain,request,config,null,{fetchImpl:assert.fail})),/chat_image_model_unsupported/);
    }
  }
  assert.doesNotMatch(JSON.stringify(original),/base64|request-image/);
});

test('thinking tool turns retain interleaved deltas, ordered parallel calls, plain answers and subsequent rounds',async()=>{
  const one=await run({choices:[
    chunk({reasoning_content:'hidden-'}),
    chunk({reasoning_content:'one',content:'checking',tool_calls:[call(1,'b','{'),call(0,'a','{"a":')]}),
    chunk({tool_calls:[{index:0,function:{arguments:'1}'}},{index:1,function:{arguments:'}'}}]},'tool_calls'),
  ]});
  assert.equal(one.finish.reason.kind,'tool-calls');
  assert.equal(one.body.thinking.type,'enabled');
  assert.deepEqual(one.assistant.content,[text('checking'),{type:'tool-call',id:'a',name:'lookup',arguments:'{"a":1}'},
    {type:'tool-call',id:'b',name:'lookup',arguments:'{}'}]);
  const messages=[...options.messages,one.assistant,result('a'),result('b')];
  const two=await run({request:{...options,messages},choices:[
    chunk({reasoning_content:'hidden-two',tool_calls:[call(0,'c')]},'tool_calls')]});
  assert.equal(two.body.messages[1].reasoning_content,'hidden-one');
  assert.deepEqual(two.body.messages[1].tool_calls.map(c=>c.id),['a','b']);
  assert.deepEqual(two.body.messages.slice(2).map(m=>m.tool_call_id),['a','b']);
  messages.push(two.assistant,result('c'));
  const answer=await run({request:{...options,messages},choices:[
    chunk({reasoning_content:'hidden-'}),chunk({reasoning_content:'final',content:'done'},'stop')]});
  assert.equal(answer.body.messages[4].content,null);
  assert.deepEqual(answer.assistant.content,[text('done')]);
  messages.push(answer.assistant,user('follow-up'));
  const next=await run({request:{...options,messages}});
  assert.deepEqual(next.body.messages.filter(m=>m.role==='assistant').map(m=>m.reasoning_content),
    ['hidden-one','hidden-two','hidden-final']);
  assert.ok(next.body.messages.filter(m=>m.role!=='assistant').every(m=>!('reasoning_content' in m)));
  assert.doesNotMatch(JSON.stringify([messages,next.assistant]),hidden);
  assert.doesNotMatch(JSON.stringify(projectToolRequest({...options,messages},['lookup'])),/hidden-|sealed|reasoning_content/);
});

test('old or foreign replay stays empty and other providers never receive reasoning',async()=>{
  const {assistant}=await run();
  const messages=[...options.messages,assistant,user('next')];
  const request={...options,messages};
  for(const changed of [{apiKey:'new-key'},{accountId:'different'},{dataProfile:'beta'},{model:'deepseek-v4-pro'},
    {model:flash[1]},{baseUrl:'https://fixture.invalid'}]){
    const {body}=await run({selection:{...provider,...changed},request});
    assert.equal(body.messages[1].reasoning_content,'');
    assert.equal(body.messages[1].content,'answer');
    assert.doesNotMatch(JSON.stringify(body),/hidden-|sealed/);
  }
  for(const fields of [{sessionId:'another'},{sessionId:undefined}]){
    const {body,finish}=await run({request:{...request,...fields}});
    assert.equal(body.messages[1].reasoning_content,'');
    if(!fields.sessionId)assert.equal(finish.replayState,undefined);
  }
  const otherHome=await run({request,settings:{...config,modelProviderHome:'/fixture/beta'}});
  assert.equal(otherHome.body.messages[1].reasoning_content,'');
  const damaged=structuredClone(assistant);
  damaged.source.replayState.response.sealed='invalid';
  const old={role:'assistant',content:[text('old')],reasoning_content:'hidden-untrusted'};
  for(const message of [old,damaged,{...assistant,content:[text('redacted')]},
    {...assistant,source:{...assistant.source,provider:'foreign'}}]){
    const {body}=await run({request:{...request,messages:[message,user('next')]}});
    assert.equal(body.messages[0].reasoning_content,'');
  }
  for(const changed of [{thinking:false},{thinking:undefined},{thinking:'true'},{model:'unknown'},{id:'compatible'},{id:'openai'}]){
    const {body,finish}=await run({selection:{...provider,...changed},request});
    assert.equal(body.thinking?.type,changed.id?undefined:'disabled');
    assert.equal(finish.replayState,undefined);
    assert.doesNotMatch(JSON.stringify(body),/reasoning_content|sealed|hidden-/);
  }
  for(const change of [{tools:[]},{purpose:'compaction'}]){
    const {body,finish}=await run({request:{...request,...change}});
    assert.equal(body.tools,undefined);assert.equal(finish.replayState,undefined);
    assert.doesNotMatch(JSON.stringify(body),/reasoning_content|sealed|hidden-/);
  }
});

test('restarting restores only the original space, even when the home, credential and session id are identical',t=>{
  const home=mkdtempSync(join(tmpdir(),'nova-deepseek-scope-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const script=`
    import {readFileSync,writeFileSync} from 'node:fs';
    import {chatCompletionChunks} from ${JSON.stringify(new URL('../chat-completions.mjs',import.meta.url).href)};
    const {provider,options,config,save}=JSON.parse(readFileSync(0,'utf8'));
    if(!save)options.messages.unshift(JSON.parse(readFileSync('history.json','utf8')));
    const fetchImpl=async(_url,init)=>{
      const history=JSON.parse(init.body).messages[0];
      if(!save)process.stdout.write(history.reasoning_content==='synthetic-trace'?'restored':
        history.reasoning_content===''&&history.content==='answer'?'isolated':'invalid');
      const choice={index:0,delta:{reasoning_content:'synthetic-trace',content:'answer'},finish_reason:'stop'};
      return new Response('data: '+JSON.stringify({choices:[choice]})+'\\n\\n');
    };
    const chunks=await Array.fromAsync(chatCompletionChunks(provider,options,config,null,{fetchImpl}));
    if(save)writeFileSync('history.json',JSON.stringify({role:'assistant',content:[chunks.find(c=>c.block).block],
      source:{kind:'model',replayState:chunks.at(-1).replayState}}));
  `;
  for(const [profile,expected] of [['main',''],['main','restored'],['beta','isolated'],['test','isolated']]){
    const child=spawnSync(process.execPath,['--input-type=module','-e',script],{
      cwd:home,encoding:'utf8',timeout:10000,input:JSON.stringify({provider,options,config,save:expected===''}),
      env:{HOME:home,TMPDIR:home,OPENNOVA_APP_DATA:home,OPENNOVA_DATA_PROFILE:profile},
    });
    assert.equal(child.status,0,child.stderr);
    assert.equal(child.stdout,expected);
  }
});

test('isolated text and structured file readings use one selection and expose only answer text',async()=>{
  let selection=provider;
  const calls=[],frames=[];
  const reading={status:'read',content:'checked',limitation:null};
  const transportOptions={fetchImpl:async(url,init)=>{
    calls.push(JSON.parse(init.body));
    return stream(chunk({reasoning_content:'hidden-detail'}),end(calls.length===1?'summary':JSON.stringify(reading)));
  }};
  const args={getProvider:()=>selection,transportOptions};
  const complete=createTextCompletion(args);
  const read=createProviderFileReader({...args,prepareDocument:assert.fail});
  assert.equal(await complete({system:'summarize',text:'document',onModelRequest:e=>frames.push(e)}),'summary');
  const input={filename:'ref.png',mime:'image/png',bytes:Buffer.from('one'),requireVision:true,
    referenceImages:[{mime:'image/jpeg',bytes:Buffer.from('two')}],question:'compare',onModelRequest:e=>frames.push(e)};
  const pending=read(input);
  selection={...provider,model:'deepseek-v4-pro'};
  assert.deepEqual(await pending,{...reading,readerModel:flash[0],readerProvider:'deepseek'});
  assert.equal((await read(input)).status,'unreadable');
  assert.equal(calls.length,2);
  assert.ok(calls.every(b=>!b.tools&&b.thinking.type==='enabled'&&b.model===flash[0]));
  assert.deepEqual(calls[1].messages[1].content.slice(0,2),[
    {type:'image_url',image_url:{url:'data:image/png;base64,b25l'}},
    {type:'image_url',image_url:{url:'data:image/jpeg;base64,dHdv'}}]);
  assert.doesNotMatch(JSON.stringify([frames,calls]),hidden);
});

test('interruption, duplicate calls and malformed deltas never publish a tool, partial answer or private metadata',async()=>{
  const pending=chunk({reasoning_content:'hidden-fragment',content:'partial',tool_calls:[call(0,'one')]});
  for(const [choices,error] of [
    [[pending],/model_stream_interrupted/],
    [[pending,chunk({tool_calls:[call(1,'one')]},'tool_calls')],/duplicate_tool_call/],
    [[pending,chunk({tool_calls:[call(0,'other')]},'tool_calls')],/invalid_tool_call/],
    [[pending,chunk({reasoning_content:['hidden-bad']},'tool_calls')],/invalid_stream/],
    [[pending,chunk({},'length')],/model_output_limit/],
    [[chunk({reasoning_content:'hidden-only'},'stop')],/model_empty_response/],
  ]){
    const frames=[],chunks=[];
    await assert.rejects(async()=>{
      for await(const c of chatCompletionChunks(provider,options,config,e=>frames.push(e),{fetchImpl:async()=>stream(...choices)}))chunks.push(c);
    },error);
    assert.deepEqual(chunks,[]);
    assert.doesNotMatch(JSON.stringify(frames),/hidden-|partial|lookup/);
  }
  const abort=new AbortController();
  await assert.rejects(Array.fromAsync(chatCompletionChunks(provider,{...options,signal:abort.signal},config,
    e=>{if(e.type==='model-progress')abort.abort();},{fetchImpl:async()=>stream(pending,end())})),/cancelled/);
  const late=new AbortController();
  const publishing=chatCompletionChunks(provider,{...options,signal:late.signal},config,null,{
    fetchImpl:async()=>stream(chunk({reasoning_content:'hidden-late',tool_calls:[call(0,'late')]},'tool_calls'))});
  assert.equal((await publishing.next()).value.type,'block-start');
  late.abort();
  await assert.rejects(publishing.next(),/cancelled/);
  await assert.rejects(Array.fromAsync(chatCompletionChunks(provider,options,config,null,{
    fetchImpl:async()=>new Response('hidden-server-error',{status:400})})),
    error=>error.message==='model_endpoint_rejected'&&error.status===400&&!JSON.stringify(error).includes('hidden-'));
});

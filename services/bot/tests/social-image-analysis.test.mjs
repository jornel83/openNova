import assert from 'node:assert/strict';
import test from 'node:test';
import {createNativeFileReader} from '../../agent/native-file-reader.mjs';
import {createHostFileReaders} from '../host.mjs';
import {analyzeImageRound} from '../projects/social-image-analysis.mjs';
import {imageAnalysisProgress,imageAnalysisTimeoutMs,imageModelTimeoutMs} from '../projects/social-image-timing.mjs';

const poster={text:'给柚子气泡水做一张夏日海报。易拉罐悬在空中，周围是新鲜柚子切片、绿叶和透明气泡，清爽明亮。',
  refCount:0,frame:'3:4',scene:1,camera:0,tone:0,style:0,count:2};
const creative={intent:'create',textMode:'none',roles:[],
  prompts:['易拉罐悬浮在柚子切片上方，绿叶间气泡透亮。','仰拍饮料罐，柚子与气泡形成圆弧，逆光照亮叶片。']};
const slogan={...poster,text:'帮我在图1里加一句广告语，类似心情气爽的意思',refCount:1,count:1};
const edited={intent:'edit',roles:['修改目标'],textMode:'add',copy:'清爽一口',
  prompts:['在左上角用白色圆体写上「清爽一口」，保留瓶身标签。']};
const ref={id:'chatgpt',model:'test-image-planner'};
const setup=()=>({brief:poster,providerRef:ref,verify(){},allowVision:true,
  models:{resolveRef:r=>r},signal:new AbortController().signal,
  previews:async()=>[{bytes:Buffer.from('mock-input'),mime:'image/jpeg'}]});
const envelope=()=>JSON.stringify({status:'read',limitation:null,content:JSON.stringify(edited)});

test('host applies the image deadline to both readers without changing ordinary attachment or recast deadlines',async()=>{
  const {readSocialImage,readNative,readRecastFrame}=createHostFileReaders({getProvider:r=>r,
    nativeFileReader:o=>createNativeFileReader({...o,clientFactory:async()=>({async streamItems(){
      return {output:[{type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:envelope()}]}]};
    }})})});
  const times=[];
  const input={providerRef:ref,bytes:Buffer.from('image'),mime:'image/jpeg',filename:'input.jpg',requireVision:true,
    question:'观察',onTiming:m=>times.push(m.timeoutMs)};
  for(const reader of [readNative,readRecastFrame,readSocialImage])await reader(input);
  // A provider without vision exits before transport, still reporting its configured deadline.
  await readSocialImage({...input,providerRef:{id:'deepseek',model:'synthetic'}});
  assert.deepEqual(times,[90_000,180_000,120_000,120_000]);
  assert.equal(imageModelTimeoutMs,120_000);
  assert.ok(imageAnalysisTimeoutMs>imageModelTimeoutMs);
});

for(const channel of ['text','vision'])for(const timedOut of [false,true]){
  test(channel+' planner '+(timedOut?'times out at 120s even when an SDK ignores the signal':'accepts 119s through the production adapter'),async t=>{
    const start=1760000000000;
    t.mock.timers.enable({apis:['setTimeout','Date'],now:start});
    t.mock.method(performance,'now',()=>Date.now()-start);
    const gate=Promise.withResolvers(),sent=Promise.withResolvers(),progress=imageAnalysisProgress();
    let count=0;
    async function wait(request){
      count++;
      t.mock.timers.tick(700);
      request.onTransport({type:'request-dispatched',url:'private-address'});
      sent.resolve(request.signal);
      await gate.promise;
    }
    const clientFactory=async()=>({
      async streamResponse(request){
        await wait(request);
        const text=JSON.stringify(creative);
        request.onDelta(text);return {text};
      },
      async streamItems(request){
        await wait(request);
        return {output:[{type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:envelope()}]}]};
      },
    });
    const {readSocialImage}=createHostFileReaders({getProvider:r=>r,
      nativeFileReader:o=>createNativeFileReader({...o,clientFactory})});
    const pending=analyzeImageRound({...setup(),brief:channel==='text'?poster:slogan,progress,clientFactory,readNative:readSocialImage});
    const signal=await sent.promise;
    t.mock.timers.tick(118_300);
    assert.equal(signal.aborted,false);
    assert.deepEqual(progress.timing(),{startedAt:start,elapsedMs:119_000,requestStartedAt:start+700,requestElapsedMs:118_300});
    if(timedOut)t.mock.timers.tick(1000);
    else gate.resolve();
    const report=await pending;
    assert.equal(report.attempted,true);
    assert.equal(report.channel,channel);
    assert.equal(count,1);
    assert.equal(report.timing.elapsedMs,timedOut?120_000:119_000);
    assert.equal(report.timing.requestElapsedMs,report.timing.elapsedMs-700);
    if(timedOut){
      assert.equal(signal.aborted,true);
      assert.equal(report.code,'timeout');
      assert.equal(report.state,'failed');
      gate.resolve();
    }else{
      assert.equal(report.state,'planned',JSON.stringify(report));
      assert.equal(report.prompts.length,channel==='text'?2:1);
    }
    assert.doesNotMatch(JSON.stringify(report),/private-address|mock-input/);
  });
}

test('authorization and initialization errors never claim transport dispatch; clocks and reports are redacted',async()=>{
  const result=await analyzeImageRound({...setup(),clientFactory:async()=>{
    throw Object.assign(Error('secret credentials'),{code:'sign_in_required'});
  }});
  assert.equal(result.code,'login');
  assert.equal(result.attempted,false);
  assert.deepEqual(Object.keys(result.timing),['startedAt','elapsedMs']);
  assert.doesNotMatch(JSON.stringify(result),/secret|credentials|柚子/);
  const cancelled=new AbortController();
  cancelled.abort();
  const early=await analyzeImageRound({...setup(),signal:cancelled.signal,plan:()=>assert.fail()});
  assert.equal(early.code,'cancelled');
  assert.equal(early.canDirect,false);
  assert.equal(early.attempted,false);
});

test('text and vision classify SDK codes and HTTP rejections without returning secrets or remote messages',async()=>{
  for(const [code,status,expected] of [
    ['model_endpoint_rejected',401,'credentials'],['api_error',403,'permission'],['invalid_api_key',null,'credentials'],
    ['refresh_token_expired',null,'login'],['google_authorization_required',null,'login'],
    ['model_endpoint_rejected',429,'rate_limit'],['model_rate_limited',429,'rate_limit'],['model_quota_exhausted',429,'quota'],
    ['model_endpoint_rejected',402,'quota'],['model_endpoint_rejected',400,'rejected'],['server_error',503,'service'],
    ['model_temporarily_overloaded',null,'service'],['model_first_response_timeout',null,'timeout'],['api_error',504,'timeout'],
    ['model_connection_interrupted',null,'transport'],['network_error',null,'transport'],
    ['model_endpoint_unreachable',null,'transport'],['model_empty_response',null,'response'],
    ['incomplete_model_response',null,'response'],['model_output_limit',null,'response'],['model_content_filtered',null,'filtered'],
    ['cancelled',null,'cancelled'],['agent_runtime_failed',null,'provider'],
  ])for(const brief of [poster,slogan]){
    const fail=async({onModelRequest})=>{
      onModelRequest();
      throw Object.assign(Error('sk-secret-value /private/image.jpg'),{code,status});
    };
    const report=await analyzeImageRound({...setup(),brief,plan:fail,readNative:fail});
    assert.equal(report.code,expected,code+' '+status);
    assert.equal(report.attempted,true);
    assert.equal(report.state,'failed');
    assert.doesNotMatch(JSON.stringify(report),/sk-secret|private|柚子|心情气爽|mock-input/);
  }
});

test('compatible HTTP adapters observe one model call, preserve both content types and classify structured 429s',async t=>{
  const provider={id:'compatible',model:'simulated',baseUrl:'https://fixture.invalid/v1',apiKey:'mock-credential'};
  const {readSocialImage}=createHostFileReaders({getProvider:()=>provider,
    nativeFileReader:()=>async()=>assert.fail('unexpected native call')});
  const requests=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    requests.push(JSON.parse(options.body));
    assert.equal(url,provider.baseUrl+'/chat/completions');
    if(requests.length>2){
      const code=requests.length===3?'insufficient_quota':'rate_limit_exceeded';
      return new Response(JSON.stringify({error:{code,message:'mock-private'}}),{status:429});
    }
    const content=requests.length===1?JSON.stringify(creative):envelope();
    const chunk={choices:[{index:0,delta:{content},finish_reason:'stop'}]};
    return new Response('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
  });
  for(const [brief,expected] of [[poster,'planned'],[slogan,'planned'],[poster,'quota'],[slogan,'rate_limit']]){
    const result=await analyzeImageRound({...setup(),brief,providerRef:provider,readNative:readSocialImage});
    assert.equal(result.code||result.state,expected);
    assert.equal(result.attempted,true);
    assert.ok(result.timing.requestStartedAt>=result.timing.startedAt);
    assert.doesNotMatch(JSON.stringify(result),/mock-private|mock-credential|mock-input|data:image/);
  }
  assert.equal(requests.length,4);
  assert.doesNotMatch(JSON.stringify(requests[0]),/image_url/);
  assert.match(JSON.stringify(requests[1]),/image_url/);
});

for(const [code,expected,reason] of [
  ['sharing_not_enabled','sharing_not_enabled',/共享授权未开启/],
  ['chatpass_v2_invalid_authorization_context','login',/授权已失效.*重新登录/],
])for(const [brief,channel] of [[poster,'text'],[slogan,'vision']]){
  test('Astra pre-dispatch '+channel+' authorization failure '+code+' is specific and private',async()=>{
    let calls=0;
    const reject=async()=>{
      calls++;
      throw Object.assign(Error('PRIVATE_NAME'),{code,details:'PRIVATE_CONTEXT'});
    };
    const clientFactory=async()=>({streamResponse:reject,streamItems:reject});
    const {readSocialImage}=createHostFileReaders({getProvider:r=>r,
      nativeFileReader:o=>createNativeFileReader({...o,clientFactory})});
    const result=await analyzeImageRound({...setup(),brief,clientFactory,readNative:readSocialImage});
    assert.equal(calls,1);
    assert.equal(result.channel,channel);
    assert.equal(result.state,'failed');
    assert.equal(result.code,expected);
    assert.equal(result.stage,'模型授权');
    assert.match(result.reason,reason);
    assert.equal(result.attempted,false);
    assert.deepEqual(Object.keys(result.timing),['startedAt','elapsedMs']);
    assert.deepEqual(result.prompts,[]);
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE_NAME|PRIVATE_CONTEXT|mock-input|柚子|心情气爽/);
  });
}

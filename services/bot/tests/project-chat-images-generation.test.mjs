import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,writeFileSync,readFileSync,readdirSync,renameSync,rmSync,realpathSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Operations} from '../operations.mjs';
import {createHostFileReaders} from '../host.mjs';
import {createModelProviderStore} from '../model-providers.mjs';
import {ProjectStore} from '../projects/store.mjs';
import {ProjectService} from '../projects/service.mjs';
import {createWorkContext} from '../desktop/context.mjs';
import {createImageGenerator,checkedMediaFile} from '../images/generator.mjs';
import {imageReferenceNotice} from '../images/chat-image-messages.mjs';
import {referenceReadError} from '../images/chat-image-evidence.mjs';
import {createStaticImagePipeline} from '../images/static-image-pipeline.mjs';
import {runImageGenerator} from '../images/runner.mjs';
import {legacyImagePython} from '../images/runtime.mjs';
import {uploadChatImage} from '../projects/chat-images.mjs';

const hash=b=>createHash('sha256').update(b).digest('hex');
const samples=new Map();
function png(width=888,height=1184,color=55){
  const id=[width,height,color].join('/');
  if(!samples.has(id))samples.set(id,execFileSync(legacyImagePython(),['-I','-B','-c',
    'from PIL import Image; import sys; Image.new("RGB",('+width+','+height+'),('+color+',66,111)).save(sys.stdout.buffer,"PNG")']));
  return samples.get(id);
}
const text='帮我文字重新生成一下，上面这个截取了';
const create={mode:'create',prompt:'不得透传模型工具伪造的内容',outputPath:'新版.png'};
const edit={...create,mode:'edit'};
const prompt='将上方白色标题改为完整的「夏日柚子」，略向内移动，保留饮料罐和气泡。';
const taskId='h3-image-'+'a'.repeat(32);
const caps={version:1,create:['1536x2048'],edit:['1536x2048'],multi:['1536x2048']};
function fixture(t,overrides={}){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'opennova-chat-pictures-')));
  const cwd=join(home,'project');
  mkdirSync(cwd);
  const ops=new Operations({home,workspace:cwd});
  const store=new ProjectStore({home,ops,workspace:cwd});
  let state=store.state(),request,serial=0,g;
  const projectId=state.projectId;
  const context=createWorkContext({});
  const projects=overrides.sessions?new ProjectService({ops,store,context,sessions:overrides.sessions}):
    {state:()=>state,store,saveContext:()=>{}};
  const reads=[],renders=[],plans=[];
  const plan=(count=1)=>({intent:count?'edit':'create',textMode:'add',prompts:[prompt],
    roles:Array.from({length:count},(_,i)=>i?'借鉴配色':'修改目标'),copy:'夏日柚子',keep:'饮料罐'});
  const models=overrides.models?.(home)??{activeRef:()=>({id:'chatgpt',model:'fixture-vision'})};
  const pipeline=createStaticImagePipeline({ops,home,models,
    sparkIdentity:overrides.sparkIdentity??(()=> 'private-spark-identity'),arkIdentity:()=> 'private-ark-identity',
    readH3Image:overrides.readH3Image??(async()=>overrides.caps??caps),completeDelta:overrides.completeDelta,
    plan:async input=>{plans.push(input);return JSON.stringify(plan(0));},
    readNative:async data=>{
      reads.push(data);
      if(overrides.readNative)return overrides.readNative(data);
      const review=data.filename==='result.jpg';
      const value=review?(overrides.review??{status:'passed',reason:'文字清晰完整',suggestion:'',issues:[]}):plan(data.referenceImages.length+1);
      return {status:'read',content:JSON.stringify(value)};
    }});
  const newTurn=(input=text,fields={})=>{
    const id='ask-'+(++serial),binding={...state,cwd,context:context.capture()};
    ops.submit(id,input,'web',binding.context,{entryProject:state,projectId,binding,...fields});
    ops.finish(id,{status:'completed'});
    request={id,inputText:input,projectId,interactiveWeb:true,signal:new AbortController().signal,binding};
    return request;
  };
  function output(env){
    const args=env.arguments;
    const bytes=png(args.width,args.height,100+renders.length);
    writeFileSync(args.outputPath,bytes,{flag:'wx'});
    return {tool:'image_generate',binding:env.context.binding,operationId:env.context.operationId,status:'completed',
      generation:{status:'succeeded',provider:args.provider,model:args.model,size:args.size,mode:args.mode,
        remoteCalls:1,seed:env.context.sparkSeed,
        ...(args.provider==='spark'?{samplingSize:args.size,taskId}:{requestId:'mock-ark'}),
        sourceArtifact:{width:args.width,height:args.height}},
      artifact:{path:args.outputPath,format:'png',width:args.width,height:args.height,bytes:bytes.length,sha256:hash(bytes)},
      fileValidation:{status:'passed'},inputs:args.references.map(originalPath=>({originalPath,sha256:hash(readFileSync(originalPath))}))};
  }
  function open(){
    g=createImageGenerator({home,ops,context,projects,getRequest:()=>request,pipeline,retryDelayMs:overrides.retryDelayMs??1,
      getRuntime:()=>assert.fail('background executor'),getChatRuntime:version=>({version:version??'candidate-static'}),
      runner:async(env,opt)=>{
        renders.push({env,opt});
        return overrides.runner?overrides.runner(env,opt,output):output(env);
      }});
    return g;
  }
  const bind=(name='旧封面.png',color=55)=>{
    const path=join(cwd,name);
    writeFileSync(path,png(888,1184,color));
    const {version,sha256}=checkedMediaFile(path,1024*1024);
    return {path,name,id:'file-'+hash(path),...version,sha256,projectId,width:888,height:1184};
  };
  const social=(selection,files)=>{
    const round={id:'old',selected:selection,prompt:'一张柚子气泡水海报',candidates:files.map((file,index)=>({file:{...file,path:file.name},index,status:'ready'}))};
    ops.put({kind:'social_image',id:'social-images-'+projectId,projectId,rounds:[round]});
  };
  const attach=async(name,color)=>uploadChatImage(ops,projects,{projectId,filename:name,
    stream:Readable.from([png(888,1184,color)])});
  const submit=(args=edit,callId='tool-one')=>g.generate(args,{callId});
  const body=(id,patch)=>({action:'confirm',actionId:'confirm-'+id,operationId:id,expectedProject:state,
    modelRevision:ops.get(id).imagePlan?.modelRevision,allowGeneration:true,allowVision:true,allowReview:true,...patch});
  const confirm=async(id,patch={})=>{
    const result=await g.action(body(id,patch));
    await g.idle();
    return ops.get(result.operationId);
  };
  open();
  t.after(async()=>{await g.close();ops.close();rmSync(home,{recursive:true,force:true});});
  return {home,cwd,ops,store,projectId,context,reads,renders,plans,pipeline,bind,newTurn,submit,body,confirm,attach,social,
    change:patch=>state={...state,...patch},get generator(){return g;},reopen:async()=>{await g.close();open();await g.recover();await g.idle();}};
}

// Keep the actual provider store, attachment reader and streaming request
// builder in the loop. Only the final network and generation calls are fakes.
function deepSeekChat(t,{model='deepseek-flash',thinking=false,runner,onRequest,visualRevision}={}){
  let models;
  const requests=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const body=JSON.parse(options.body);
    requests.push({url,body});
    await onRequest?.(options.signal);
    const result=requests.length===1?
      {intent:'edit',textMode:'add',prompts:[prompt],roles:['修改目标'],copy:'夏日柚子'}:
      {status:'passed',reason:'标题完整，边缘留白',suggestion:'',issues:[]};
    const content=JSON.stringify({status:'read',limitation:null,content:JSON.stringify(result)});
    const chunk={choices:[{index:0,delta:{content,reasoning_content:'private-analysis'},finish_reason:'stop'}]};
    return new Response('data: '+JSON.stringify(chunk)+'\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
  });
  const {readSocialImage}=createHostFileReaders({getProvider:ref=>models.resolveRef(ref),
    nativeFileReader:()=>async()=>assert.fail('must not fall back to ChatGPT')});
  const f=fixture(t,{runner,readNative:readSocialImage,models:home=>{
    models=createModelProviderStore(home);
    if(visualRevision)models.visualRevision=visualRevision;
    return models;
  }});
  const select=patch=>models.save({id:'deepseek',active:true,...patch});
  select({model,apiKey:'mock-api-key',...(thinking&&{thinking})});
  f.context.selectFile(f.bind());
  f.newTurn();
  return {f,requests,select,models};
}

for(const [provider,thinking] of [['spark',false],['ark',true]]){
  test('DeepSeek project chat confirms once, plans from the selected image and reviews the '+provider+' output',async t=>{
    const {f,requests}=deepSeekChat(t,{thinking});
    if(provider==='ark')await f.pipeline.settings({provider,revision:'initial'});
    const {id}=await f.submit();
    assert.equal(f.ops.get(id).imagePlan.analysisModel,'deepseek-flash');
    await assert.rejects(f.confirm(id,{allowVision:false}),/image_authorization_required/);
    assert.equal(requests.length+f.renders.length,0);
    const row=await f.confirm(id);
    assert.equal(row.status,'completed',row.error||row.imagePlan.reason);
    assert.equal(row.visualReview.model,'deepseek-flash');
    assert.equal(row.visualReview.status,'passed');
    await f.confirm(id);
    await f.reopen();
    assert.equal(f.renders.length,1);
    assert.equal(f.renders[0].env.arguments.provider,provider);
    assert.equal(f.renders[0].env.arguments.prompt,prompt);
    assert.equal(requests.length,2);
    assert.deepEqual(f.reads.map(r=>r.filename),['source.jpg','result.jpg']);
    for(const [i,{url,body}] of requests.entries()){
      assert.equal(url,'https://api.deepseek.com/chat/completions');
      assert.equal(body.model,'deepseek-flash');
      assert.equal(body.thinking.type,thinking?'enabled':'disabled');
      assert.equal(body.tools,undefined);
      const {bytes,referenceImages,question}=f.reads[i];
      const parts=body.messages.find(m=>m.role==='user').content;
      const expected=[bytes,...referenceImages.map(r=>r.bytes)];
      assert.equal(expected.length,i+1);
      assert.deepEqual(parts.slice(0,-1).map(part=>part.image_url.url),
        expected.map(image=>'data:image/jpeg;base64,'+image.toString('base64')));
      assert.ok(parts.at(-1).text.includes(question));
      assert.ok(!JSON.stringify(body).includes(f.cwd));
    }
    assert.deepEqual(f.reads[1].referenceImages[0].bytes,f.reads[0].bytes);
    assert.doesNotMatch(JSON.stringify(row),/mock-api-key|private-analysis|data:image/);
  });
}

test('DeepSeek project chat blocks a stale grant after switching model or thinking, and keeps review optional',async t=>{
  const {f,requests,select}=deepSeekChat(t);
  const {id}=await f.submit();
  select({model:'deepseek-v4-flash'});
  await assert.rejects(f.confirm(id),/image_model_changed/);
  select({model:'deepseek-flash',thinking:true});
  await f.reopen();
  await assert.rejects(f.confirm(id),/image_model_changed/);
  assert.equal(requests.length+f.renders.length,0);
  select({thinking:false});
  await assert.rejects(f.confirm(id),/image_model_changed/);
  assert.equal(f.reads.length+requests.length+f.renders.length,0);
  f.newTurn();
  const fresh=await f.submit({...edit,references:['旧封面.png']});
  assert.notEqual(fresh.id,id);
  const row=await f.confirm(fresh.id,{allowReview:false});
  assert.equal(row.status,'completed',row.error);
  assert.equal(row.visualReview.status,'uncertain');
  assert.equal(requests.length,1);
  assert.deepEqual(f.reads.map(r=>r.filename),['source.jpg']);
});

test('DeepSeek project chat rejects stale grants even if a changed account has the same public model reference',async t=>{
  let revision=null;
  const {f,models,requests}=deepSeekChat(t,{visualRevision:()=>revision});
  const original=models.activeRef();
  for(const next of ['1'.repeat(32),'2'.repeat(32)]){
    const {id}=await f.submit({...edit,references:['旧封面.png']});
    assert.equal(f.ops.get(id).imagePlan.refs.length,1);
    const consent=f.body(id);
    revision=next;
    assert.deepEqual(models.activeRef(),original);
    await f.reopen();
    assert.throws(()=>f.generator.action(consent),/image_model_changed/);
    assert.equal(f.reads.length+requests.length+f.renders.length,0);
    f.newTurn();
  }
});

test('DeepSeek Pro cannot analyze project references and never submits the generation',async t=>{
  const {f,requests}=deepSeekChat(t,{model:'deepseek-v4-pro'});
  const row=await f.confirm((await f.submit()).id);
  assert.equal(row.error,'image_analysis_failed');
  assert.match(row.imagePlan.reason,/不支持/);
  assert.equal(f.reads.length+requests.length+f.renders.length,0);
});

test('DeepSeek project chat ignores a late analysis response after cancellation', {timeout:10000},async t=>{
  const sent=Promise.withResolvers(),release=Promise.withResolvers();
  const {f,requests}=deepSeekChat(t,{onRequest:signal=>{sent.resolve(signal);return release.promise;}});
  const {id}=await f.submit();
  const job=f.confirm(id);
  const signal=await sent.promise;
  const closed=f.generator.close();
  release.resolve();
  await closed;
  assert.ok(signal.aborted);
  assert.equal((await job).status,'failed');
  assert.equal(requests.length,1);
  assert.equal(f.renders.length,0);
});

for(const change of ['thinking','same-model revision'])
test('DeepSeek project chat retrieves only the original Spark result after changing '+change,async t=>{
  let revision='1'.repeat(32);
  const {f,requests,select,models}=deepSeekChat(t,{visualRevision:()=>revision,runner:(env,{recoverOnly},done)=>recoverOnly?done(env):{
    tool:env.tool,operationId:env.context.operationId,binding:env.context.binding,status:'pending',
    generation:{provider:'spark',model:'minimax-h3-image',status:'submitted',remoteCalls:1,taskId},
    error:{code:'spark_image_status_unavailable'}}});
  const {id}=await f.submit();
  assert.equal((await f.confirm(id)).status,'pending');
  if(change==='thinking')select({thinking:true});
  else{
    const original=models.activeRef();
    revision='2'.repeat(32);
    assert.deepEqual(models.activeRef(),original);
  }
  const row=await f.confirm(id,{action:'recover',actionId:'retrieve'});
  assert.equal(row.status,'completed',row.error);
  assert.equal(row.visualReview.status,'uncertain');
  assert.equal(row.generation.taskId,taskId);
  assert.deepEqual(f.renders.map(r=>r.opt.recoverOnly),[false,true]);
  assert.deepEqual(f.renders[0].env,f.renders[1].env);
  assert.deepEqual(f.reads.map(r=>r.filename),['source.jpg']);
  assert.equal(requests.length,1);
});

test('partial Spark access blocks new drafts and revoked confirmations while an explicit Ark choice still works',async t=>{
  let permission=false;
  const f=fixture(t,{readH3Image:async()=>{
    if(!permission)throw Error('spark_api_image_not_granted');
    return caps;
  }});
  const config=await f.pipeline.settings({});
  assert.equal(config.provider,'spark');
  assert.deepEqual(config.available,{spark:false,ark:true});
  await assert.rejects(f.pipeline.settings({provider:'spark',revision:'initial'}),/spark_api_image_not_granted/);
  f.newTurn('画一张果汁海报');
  const failed=await f.submit(create);
  assert.equal(failed.error,'spark_api_image_not_granted');
  assert.match(failed.message,/未获 H3 Image 图片权限/);
  permission=true;
  f.newTurn('画一张全新果园海报');
  const next=await f.submit({...create,continuity:'new'});
  assert.equal(next.status,'awaiting_confirmation');
  permission=false;
  const blocked=await f.confirm(next.id);
  assert.equal(blocked.error,'spark_api_image_not_granted');
  assert.deepEqual([f.renders.length,f.reads.length,f.plans.length],[0,0,0]);
  await f.pipeline.settings({provider:'ark',revision:'initial'});
  f.newTurn('画一张饮料海报');
  const ark=await f.submit({...create,continuity:'new'});
  assert.equal((await f.confirm(ark.id)).status,'completed');
  assert.deepEqual(f.renders.map(r=>r.env.arguments.provider),['ark']);
});

test('selected historical 888×1184 receives one native planned edit after explicit consent, never on the tool loop',async t=>{
  const f=fixture(t),a=f.bind(),b=f.bind('选定封面.png',73);
  f.social(1,[a,b]);f.newTurn();
  const [proposal,again]=await Promise.all([f.submit(),f.submit({...create,outputPath:'干扰.png'},'tool-two')]);
  assert.equal(proposal.status,'awaiting_confirmation',proposal.error);
  assert.equal(proposal.id,again.id);
  const {id}=proposal;
  const [view]=f.store.imageGenerationViews(f.projectId,5);
  assert.equal(view.imagePlan.refs[0].path,b.name);
  assert.equal(view.imagePlan.size,'1536x2048');
  assert.equal(view.imagePlan.model,'minimax-h3-image');
  assert.equal(view.imagePlan.text,text);
  assert.ok(!JSON.stringify(view).includes('private-'));
  assert.deepEqual([f.plans.length,f.reads.length,f.renders.length],[0,0,0]);
  await assert.rejects(f.confirm(id,{allowVision:false}),/image_authorization_required/);
  await assert.rejects(f.confirm(id,{allowGeneration:false}),/image_authorization_required/);
  await f.reopen();
  assert.equal(f.ops.get(id).status,'awaiting_confirmation');
  const row=await f.confirm(id);
  assert.equal(row.status,'completed',row.error||row.imagePlan.reason);
  assert.equal(row.visualReview.status,'passed',JSON.stringify(row.visualReview));
  assert.deepEqual(f.reads.map(r=>r.filename),['source.jpg','result.jpg']);
  assert.match(f.reads[0].question,/上面这个截取了/);
  assert.doesNotMatch(f.reads[0].question,/不得透传|private-|选定封面\.png/);
  assert.equal(f.renders.length,1);
  const {env,opt}=f.renders[0];
  assert.deepEqual(env.arguments.references,[b.path]);
  assert.deepEqual([env.arguments.width,env.arguments.height,env.arguments.size],[1536,2048,'1536x2048']);
  assert.equal(env.arguments.prompt,prompt);
  assert.equal(env.context.expectedReferenceHashes[b.path],b.sha256);
  assert.equal(env.context.sparkEditFrame,true);
  assert.equal(opt.snapshot.version,'candidate-static');
  assert.equal((await f.submit({...create,provider:'ark',outputPath:'再生成.png'},'loop')).id,id);
  assert.equal((await f.confirm(id)).id,id);
  await assert.rejects(f.confirm(id,{actionId:'another-confirmation'}),/image_plan_changed/);
  assert.equal(f.renders.length,1);
  assert.equal(f.context.capture().file.path,row.artifact.path);
});

test('the selected project file and user named project path take precedence over tool routing and output dimensions',async t=>{
  for(const mode of ['selected','named','last']){
    const f=fixture(t),a=f.bind();
    if(mode==='selected')f.context.selectFile(a);
    if(mode==='last')f.ops.put({kind:'tool',operation:'image_generate',status:'completed',id:'older-image',projectId:f.projectId,artifact:a});
    f.newTurn(mode==='named'?'帮我将 '+a.name+' 里的标题补全':text);
    const card=await f.submit({...create,size:'2048x1152',width:1280,height:720,provider:'ark',model:'doubao-seedream-5-5-261028',
      ...(mode==='named'&&{references:[a.name]})});
    const row=await f.confirm(card.id);
    assert.equal(row.status,'completed',row.error);
    assert.equal(f.renders[0].env.arguments.provider,'spark');
    assert.deepEqual(f.renders[0].env.arguments.references,[a.path]);
    assert.equal(f.renders[0].env.arguments.size,'1536x2048');
  }
});

test('text-only shape hints resolve to an enabled native canvas, but user proportions and bound images take priority',async t=>{
  const f=fixture(t,{caps:{...caps,create:['1536x2048','2048x1152']}});
  f.newTurn('画一张柚子海报');
  const {id}=await f.submit({...create,size:'2048x1152'});
  const row=await f.confirm(id);
  assert.equal(row.status,'completed',row.error);
  assert.equal(f.renders[0].env.arguments.size,'2048x1152');
  f.newTurn('画一张 3:4 柚子海报');
  const second=await f.submit({...create,size:'2048x1152',outputPath:'竖版.png'});
  assert.equal(f.ops.get(second.id).imagePlan?.size,'1536x2048');
  f.context.selectFile(f.bind());
  f.newTurn('请改成 16:9 横图');
  const refused=await f.submit({...edit,outputPath:'横版.png'});
  assert.equal(refused.error,'unsupported_spark_image_size');
  assert.equal(f.renders.length,1);
});

test('unselected historical group, injected files, project switch and revoked selection stop before analysis',async t=>{
  const f=fixture(t),a=f.bind(),b=f.bind('海报二.png',77);
  f.social(null,[a,b]);f.newTurn();
  const ambiguous=await f.submit(create);
  assert.equal(ambiguous.error,'edit_reference_required');
  f.social(0,[a,b]);f.newTurn();
  assert.equal((await f.submit({...edit,references:[b.name]})).error,'invalid_image_references');
  f.newTurn();
  const card=await f.submit();
  assert.equal(card.status,'awaiting_confirmation');
  const body=f.body(card.id);
  f.change({projectId:'another-project'});
  assert.throws(()=>f.generator.action(body),/project_state_changed/);
  f.change({projectId:f.projectId});
  f.social(1,[a,b]);
  assert.throws(()=>f.generator.action(body),/image_reference_changed/);
  f.social(0,[a,b]);writeFileSync(a.path,png(888,1184,123));
  assert.throws(()=>f.generator.action(body),/image_reference_file_changed/);
  f.newTurn('修改 linked.png');symlinkSync(b.path,join(f.cwd,'linked.png'));
  assert.equal((await f.submit({...edit,references:['linked.png']})).status,'failed');
  assert.deepEqual([f.renders.length,f.reads.length],[0,0]);
});

test('chat uploads stay in approved order and are neither staged nor transmitted before workbench confirmation',async t=>{
  const f=fixture(t),a=await f.attach('甲.png',69),b=await f.attach('乙.png',77);
  f.newTurn('将@图2改成@图1的配色',{images:[a,b]});
  const {id}=await f.submit();
  assert.deepEqual(f.ops.get(id).imagePlan.refs.map(r=>r.id),[b.id,a.id]);
  assert.deepEqual(readdirSync(f.cwd),[]);
  const result=await f.confirm(id);
  assert.equal(result.status,'completed',result.error);
  assert.deepEqual(result.inputs.map(r=>r.sha256),[b.sha256,a.sha256]);
  assert.equal(f.reads[0].referenceImages.length,1);
  f.newTurn('不要将图2发送给模型，只改图1',{images:[a,b]});
  const blocked=await f.submit({...edit,outputPath:'第三.png'});
  assert.equal(blocked.status,'failed');
  assert.equal(f.renders.length,1);
});

test('plain text follows the default Ark route and a changed default cannot dispatch a stale card',async t=>{
  const f=fixture(t);
  f.newTurn('画一张饮料广告');
  const old=await f.submit(create);
  await f.pipeline.settings({provider:'ark',revision:'initial'});
  await assert.rejects(f.confirm(old.id),/image_model_changed/);
  f.newTurn('画一张饮料广告');
  const {id}=await f.submit({...create,provider:'spark',model:'minimax-h3-image'});
  const row=await f.confirm(id,{allowVision:false,allowReview:false});
  assert.equal(row.status,'completed',row.error||row.imagePlan.reason);
  assert.equal(f.renders[0].env.context.staticImage,true);
  assert.equal(f.renders[0].env.arguments.provider,'ark');
  assert.equal(row.visualReview.status,'uncertain');
  assert.equal(f.reads.length,0);
  assert.equal(f.plans.length,1);
  assert.equal(f.plans[0].text,'画一张饮料广告');
});

test('failed visual review permits one independent confirmed repair based on the actual output',async t=>{
  const f=fixture(t,{review:{status:'failed',reason:'右边缺字',issues:['标题末字被截断'],suggestion:'缩小字号，保留留白'}});
  const a=f.bind();
  f.context.selectFile(a);f.newTurn();
  const {id}=await f.submit(),first=await f.confirm(id);
  assert.equal(first.visualReview.status,'failed');
  assert.equal(first.imagePlan.canRepair,true);
  await f.reopen();
  assert.equal(f.renders.length,1);
  const body={action:'repair',actionId:'repair-1'};
  await assert.rejects(f.confirm(id,{...body,allowVision:false}),/image_authorization_required/);
  const next=await f.confirm(id,body);
  assert.equal(next.status,'completed',next.error||next.imagePlan.reason);
  assert.notEqual(next.id,id);
  assert.notEqual(next.artifact.path,first.artifact.path);
  assert.equal(hash(readFileSync(first.artifact.path)),first.artifact.sha256);
  assert.deepEqual(f.renders[1].env.arguments.references,[first.artifact.path]);
  assert.match(f.reads[2].question,/标题末字被截断/);
  assert.match(f.reads[2].question,/原方案指定文案：夏日柚子/);
  assert.equal(f.ops.get(id).imagePlan.repairId,next.id);
  assert.equal((await f.confirm(id,body)).id,next.id);
  await assert.rejects(f.confirm(id,{action:'repair',actionId:'repair-2'}),/image_repair_unavailable/);
  assert.equal(f.renders.length,2);
});

test('a project switch during planning blocks a late generation and a lost Spark reply recovers by lookup only',async t=>{
  let release,started;
  const result=new Promise(resolve=>release=resolve),waiting=new Promise(resolve=>started=resolve);
  const f=fixture(t,{readNative:()=>{started();return result;}});
  f.context.selectFile(f.bind());f.newTurn();
  const card=await f.submit();
  const confirm=f.confirm(card.id);
  await waiting;
  f.change({revision:2});
  release({status:'read',content:JSON.stringify({intent:'edit',textMode:'preserve',prompts:[prompt],roles:['修改目标']})});
  assert.equal((await confirm).status,'failed');
  assert.equal(f.renders.length,0);
  const g=fixture(t,{runner:(env,{recoverOnly},done)=>recoverOnly?done(env):{tool:env.tool,operationId:env.context.operationId,
    binding:env.context.binding,status:'pending',error:{code:'spark_image_status_unavailable'},
    generation:{provider:'spark',model:'minimax-h3-image',status:'pending',taskId}}});
  g.context.selectFile(g.bind());g.newTurn();
  const start=await g.submit(),pending=await g.confirm(start.id);
  assert.equal(pending.status,'pending');
  await g.reopen();
  assert.equal(g.ops.get(start.id).status,'completed');
  assert.equal(g.ops.get(start.id).visualReview.status,'uncertain');
  assert.deepEqual(g.renders.map(r=>r.opt.recoverOnly),[false,true]);
  assert.deepEqual(g.renders[0].env,g.renders[1].env);
  assert.equal(g.reads.length,1);
});

test('an Ark acknowledgement with mismatched source dimensions never becomes a reviewed delivery',async t=>{
  const f=fixture(t,{runner:(env,opt,done)=>{
    const result=done(env);
    result.generation.sourceArtifact.width=2048;
    return result;
  }});
  f.newTurn('使用方舟画一张饮料广告');
  const card=await f.submit(create);
  assert.equal((await f.confirm(card.id)).status,'unknown');
  assert.equal(f.reads.length,0);
  assert.equal(f.renders.length,1);
});

test('legacy social 图2 becomes one physical source and @ order is preserved when two files are meant',async t=>{
  const f=fixture(t),a=f.bind('甲.png'),b=f.bind('乙.png',70);
  f.social(null,[a,b]);
  for(const [index,[input,names]] of [['请把图2修改成蓝色',[b.name]],['用@图2的风格修改第一张',[b.name,a.name]]].entries()){
    f.newTurn(input);
    const {id}=await f.submit({...edit,outputPath:'结果'+index+'.png'});
    assert.deepEqual(f.ops.get(id).imagePlan?.refs.map(r=>r.path),names);
    const row=await f.confirm(id);
    assert.equal(row.status,'completed',row.error||row.imagePlan?.reason);
    assert.deepEqual(f.renders[index].env.arguments.references,names.map(name=>join(f.cwd,name)));
    if(!index)assert.match(f.reads[0].question,/请把图1修改成蓝色/);
  }
});
test('a shorter registered suffix does not authorize reading the wrong picture',async t=>{
  const f=fixture(t),a=f.bind('海报.png'),b=f.bind('柚子海报.png',77);
  const ask=()=>{
    const r=f.newTurn('请给柚子海报.png加一句清爽的广告语');
    r.fileReferences=[a,b].map(({path,projectId,ino,ctimeMs,size,mtimeMs})=>({path,projectId,version:{ino,ctimeMs,size,mtimeMs}}));
  };
  ask();
  const stale=await f.submit({...edit,references:[a.name]});
  assert.equal(stale.status,'failed');
  assert.equal(f.reads.length,0);
  ask();
  const {id}=await f.submit();
  assert.deepEqual(f.ops.get(id).imagePlan.refs.map(f=>f.name),[b.name]);
  const row=await f.confirm(id);
  assert.equal(row.status,'completed',row.error);
  assert.deepEqual(f.renders[0].env.arguments.references,[b.path]);
});
test('manual lookup keeps the same pending task, removes stale errors and cannot be replayed as new',async t=>{
  const f=fixture(t,{runner:(env,{recoverOnly},done)=>recoverOnly?done(env):{tool:env.tool,operationId:env.context.operationId,
    binding:env.context.binding,status:'pending',error:{code:'spark_image_status_unavailable'},
    generation:{provider:'spark',model:'minimax-h3-image',status:'pending',taskId}}});
  f.context.selectFile(f.bind());f.newTurn();
  const {id}=await f.submit(),pending=await f.confirm(id);
  assert.equal(pending.imagePlan.canRecover,true);
  const body={action:'recover',operationId:id,actionId:'lookup',expectedProject:f.store.state()};
  await f.generator.action(body);await f.generator.action(body);await f.generator.idle();
  const row=f.ops.get(id);
  assert.equal(row.status,'completed');
  assert.equal(row.error,undefined);
  assert.equal(row.imagePlan.canRecover,undefined);
  assert.equal(row.visualReview.status,'passed');
  assert.deepEqual(f.reads.map(r=>r.filename),['source.jpg','result.jpg']);
  assert.deepEqual(f.renders.map(r=>r.opt.recoverOnly),[false,true]);
  assert.deepEqual(f.renders[0].env,f.renders[1].env);
});
test('an interrupted repair analysis can be explicitly retried on the same card and never replays the action',async t=>{
  let first=true;
  const f=fixture(t,{readNative:async data=>{
    if(data.filename==='result.jpg')return {status:'read',content:JSON.stringify({status:'failed',reason:'有截断',issues:['缺字'],suggestion:'标题下移'})};
    if(data.question.includes('待核对问题')&&first){first=false;throw Error('timeout');}
    return {status:'read',content:JSON.stringify({intent:'edit',textMode:'add',prompts:[prompt],roles:['目标']})};
  }});
  f.context.selectFile(f.bind());f.newTurn();
  const {id}=await f.submit();
  await f.confirm(id);
  const repair={action:'repair',actionId:'repair'};
  const failed=await f.confirm(id,repair);
  assert.equal(failed.status,'failed');
  assert.equal(failed.imagePlan.canRetry,true);
  assert.equal((await f.confirm(id,repair)).id,failed.id);
  assert.equal(f.renders.length,1);
  const completed=await f.confirm(failed.id);
  assert.equal(completed.status,'completed',completed.error);
  assert.equal((await f.confirm(failed.id)).status,'completed');
  assert.equal(f.renders.length,2);
  assert.deepEqual(f.renders[1].env.arguments.references,[f.ops.get(id).artifact.path]);
});

test('returning status failed after a timeout is not evidence of a rejected generation',async t=>{
  const f=fixture(t,{runner:(env,{recoverOnly},done)=>recoverOnly?done(env):{tool:env.tool,operationId:env.context.operationId,
    binding:env.context.binding,status:'failed',error:{code:'spark_image_download_pending'},
    generation:{provider:'spark',model:'minimax-h3-image',status:'succeeded',remoteCalls:1,taskId}}});
  f.context.selectFile(f.bind());f.newTurn();
  const {id}=await f.submit();
  const row=await f.confirm(id);
  assert.equal(row.status,'unknown');
  assert.equal(row.imagePlan.canRecover,true);
  assert.equal(row.imagePlan.canRetry,false);
  assert.equal((await f.confirm(id,{actionId:'lookup',action:'recover'})).status,'completed');
  assert.deepEqual(f.renders.map(r=>r.opt.recoverOnly),[false,true]);
});

test('a switched Spark identity cannot query a receipt and changing back permits lookup only',async t=>{
  let identity='private';
  const f=fixture(t,{sparkIdentity:()=>identity,runner:(env,{recoverOnly},done)=>recoverOnly?done(env):{
    tool:env.tool,operationId:env.context.operationId,binding:env.context.binding,status:'pending',
    generation:{provider:'spark',model:'minimax-h3-image',status:'submitted',remoteCalls:1,taskId},error:{code:'spark_image_status_unavailable'}}});
  f.context.selectFile(f.bind());f.newTurn();
  const {id}=await f.submit();
  await f.confirm(id);
  identity='different';
  await f.reopen();
  assert.equal(f.ops.get(id).imagePlan.canRecover,true);
  const body={action:'recover',operationId:id,actionId:'retry-lookup',expectedProject:f.store.state()};
  assert.throws(()=>f.generator.action(body),/image_model_changed/);
  assert.equal(f.renders.length,1);
  identity='private';
  await f.generator.action(body);await f.generator.idle();
  assert.equal(f.ops.get(id).status,'completed');
  assert.deepEqual(f.renders.map(r=>r.opt.recoverOnly),[false,true]);
});

for(const fault of ['wrong mode','remote count','missing input','wrong input','wrong seed']){
  test('a receipt cannot substitute the '+fault,async t=>{
    const f=fixture(t,{runner:(env,options,done)=>{
      const r=done(env);
      if(fault==='wrong mode')r.generation.mode='create';
      if(fault==='remote count')r.generation.remoteCalls=2;
      if(fault==='missing input')r.inputs=[];
      if(fault==='wrong input')r.inputs[0].sha256='0'.repeat(64);
      if(fault==='wrong seed')r.generation.seed++;
      return r;
    }});
    f.context.selectFile(f.bind());f.newTurn();
    const {id}=await f.submit();
    const result=await f.confirm(id);
    assert.equal(result.status,'unknown');
    assert.equal(result.artifact,undefined);
    assert.equal(f.reads.length,1);
    assert.equal(f.renders.length,1);
  });
}

for(const stage of ['responded','succeeded','rejected','submitting']){
  test('Ark '+stage+' keeps its request ID and cannot silently dispatch another generation',async t=>{
    const error=stage==='responded'?'seedream_image_size_mismatch':'image_generation_failed';
    const f=fixture(t,{runner:env=>({tool:env.tool,operationId:env.context.operationId,
      binding:env.context.binding,status:'failed',error:{code:error},
      generation:{provider:'ark',model:env.arguments.model,size:env.arguments.size,status:stage,remoteCalls:1,requestId:'receipt-1'}})});
    await f.pipeline.settings({provider:'ark',revision:'initial'});
    f.newTurn('画一张海报');
    const {id}=await f.submit(create);
    const result=await f.confirm(id);
    const definite=stage!=='submitting';
    assert.equal(result.status,definite?'failed':'unknown');
    if(definite)assert.equal(result.error,error);
    assert.equal(result.generation.requestId,'receipt-1');
    assert.ok(!result.imagePlan.canRecover&&!result.imagePlan.canRetry);
    await f.reopen();
    await assert.rejects(f.confirm(id,{actionId:'retry'}),/image_plan_changed/);
    assert.equal(f.renders.length,1);
  });
}

const native1K={'1:1':'1024x1024','3:4':'960x1280','4:3':'1280x960','9:16':'864x1536','16:9':'1536x864'};
const canvases=['1536x2048','2048x2048','2048x1536','1152x2048','2048x1152',...Object.values(native1K)];
const expanded={version:1,create:canvases,edit:canvases,multi:canvases};

test('chat creates all five exact 1K canvases without references, holds the selected dimensions through review',async t=>{
  for(const [ratio,size] of Object.entries(native1K)){
    const f=fixture(t,{caps:expanded});
    f.newTurn('做一张 '+ratio+'、１ｋ 的饮料广告，标题「2K」');
    const card=await f.submit({...create,width:1536,height:2048,size:'2K'});
    assert.equal(card.status,'awaiting_confirmation',card.error);
    const plan=f.ops.get(card.id).imagePlan;
    assert.deepEqual([plan.frame,plan.quality,plan.size,plan.refs],[ratio,'1K',size,[]]);
    const r=await f.confirm(card.id);
    assert.equal(r.status,'completed',r.error);
    assert.equal(r.visualReview.status,'passed');
    const {arguments:a}=f.renders[0].env;
    assert.deepEqual([a.provider,a.model,a.mode,a.size,a.width+'x'+a.height,a.references],
      ['spark','minimax-h3-image','create',size,size,[]]);
    assert.equal(r.generation.samplingSize,size);
    assert.equal(f.renders.length,1);
    assert.deepEqual(f.reads.map(r=>r.filename),['result.jpg']);
  }
});

test('chat honors precise 1K pixels, user tiers, and legacy defaults without importing Spark sizes into Ark',async t=>{
  const grants={caps:expanded},f=fixture(t,grants);
  const resolve=patch=>f.pipeline.resolve({text:'画柚子海报',...patch});
  for(const [input,size] of [
    [{text:'生成 1280 × 960 海报'},'1280x960'],
    [{text:'尺寸：960×1280'},'960x1280'],
    [{text:'色温5000K，画幅：1:1，精度1K'},'1024x1024'],
    [{text:'新建海报，画幅：4:3.'},'2048x1536'],
    [{text:'晚上 8:30 开播的预告，1K 9:16'},'864x1536'],
    [{text:'标题「1K 9:16」'},'1536x2048'],
    [{size:'1K'},'960x1280'],
    [{size:'960x1280'},'960x1280'],
    [{width:1536,height:864},'1536x864'],
    [{width:888,height:1184},'1536x2048'],
    [{text:'画一张1K 9:16 直播海报'},'864x1536'],
    [{refs:[{width:960,height:1280}]},'1536x2048'],
    [{refs:[{width:960,height:1280,operationId:'previous'}]},'960x1280'],
    [{text:'把这张改为 2K',refs:[{width:960,height:1280}],size:'1K'},'1536x2048'],
    [{text:'用1K修改海报',refs:[{width:888,height:1184}],size:'1536x2048'},'960x1280'],
  ])assert.equal((await resolve(input)).size,size);
  for(const text of ['生成 2K 960×1280 海报','用 1K 2K 画海报','画 1K 21:9 海报']){
    await assert.rejects(resolve({text}),/unsupported_spark_image_size/);
  }
  grants.caps=caps;
  await assert.rejects(resolve({text:'用 1K 画 3:4'}),/unsupported_spark_image_size/);
  await assert.rejects(resolve({text:'生成960x1280'}),/unsupported_spark_image_size/);
  await assert.rejects(resolve({refs:[{width:960,height:1280,slot:{index:1}}]}),/unsupported_spark_image_size/);
  grants.caps=expanded;
  await f.pipeline.settings({provider:'ark',revision:'initial'});
  for(const size of Object.values(native1K)){
    await assert.rejects(resolve({text:'生成 '+size}),/unsupported_seedream_size/);
    await assert.rejects(resolve({size}),/unsupported_seedream_size/);
  }
  assert.equal((await resolve({text:'做 3:4 海报'})).size,'1536x2048');
  assert.equal((await resolve({text:'用 Spark 制作 1K 3:4'})).size,'960x1280');
  assert.equal(f.renders.length,0);
});

test('1K selected historical edits, ordered uploads, and approved repairs keep the same native route',async t=>{
  for(const multi of [false,true]){
    const f=fixture(t,{caps:expanded,review:{status:'failed',reason:'截字',issues:['截字'],suggestion:'缩小字号'}});
    const [a,b]=multi?[await f.attach('左.png',52),await f.attach('右.png',63)]:[f.bind(),f.bind('图二.png',73)];
    if(multi)f.newTurn('1K，将@图2改成@图1的配色',{images:[a,b]});
    else{f.social(1,[a,b]);f.newTurn(text+'，1K 输出');}
    const {id}=await f.submit({...edit,width:888,height:1184});
    assert.equal(f.ops.get(id).imagePlan.size,'960x1280');
    await assert.rejects(f.confirm(id,{allowVision:false}),/image_authorization_required/);
    assert.equal(f.renders.length,0);
    const first=await f.confirm(id);
    assert.equal(first.visualReview.status,'failed');
    assert.deepEqual(first.inputs.map(r=>r.sha256),multi?[b.sha256,a.sha256]:[b.sha256]);
    await f.reopen();
    const body={action:'repair',actionId:'repair-confirmed'};
    const next=await f.confirm(id,body);
    assert.equal(next.status,'completed',next.error);
    await f.confirm(id,body);
    assert.deepEqual(f.renders.map(r=>r.env.arguments.size),['960x1280','960x1280']);
    assert.deepEqual(f.renders[1].env.arguments.references,[first.artifact.path]);
  }
});

test('a withdrawn 1K grant cannot drift to 2K, but a pending task still permits lookup without a new grant',async t=>{
  const config={caps:expanded};
  const f=fixture(t,config);
  f.newTurn('做 1K 3:4 的饮料广告');
  const {id}=await f.submit(create);
  config.caps=caps;
  const blocked=await f.confirm(id);
  assert.equal(blocked.error,'unsupported_spark_image_size');
  assert.deepEqual([f.renders.length,f.reads.length,f.plans.length],[0,0,0]);
  config.caps=expanded;
  config.runner=(env,{recoverOnly},done)=>recoverOnly?done(env):{tool:env.tool,operationId:env.context.operationId,
    binding:env.context.binding,status:'pending',error:{code:'spark_image_status_unavailable'},
    generation:{provider:'spark',model:'minimax-h3-image',size:'960x1280',mode:'create',status:'pending',taskId}};
  const pending=await f.confirm(id,{actionId:'explicit-retry'});
  assert.equal(pending.status,'pending',pending.error);
  config.caps=caps;
  await f.reopen();
  assert.equal(f.ops.get(id).status,'completed');
  assert.deepEqual(f.renders.map(({env,opt})=>[env.arguments.size,opt.recoverOnly]),[['960x1280',false],['960x1280',true]]);
  assert.deepEqual(f.renders[0].env,f.renders[1].env);
});

test('after reopening, a 1K result is carried forward as 1K without silently upgrading when the grant is withdrawn',async t=>{
  const config={caps:expanded},f=fixture(t,config);
  f.newTurn('做一张 1K 3:4 海报');
  const first=await f.submit(create),r=await f.confirm(first.id);
  assert.equal(r.status,'completed',r.error);
  await f.reopen();
  config.caps=caps;
  f.newTurn('把这张的标题换成夏日柚子');
  const denied=await f.submit({...edit,outputPath:'未授权.png'});
  assert.equal(denied.error,'unsupported_spark_image_size');
  assert.equal(f.renders.length,1);
  config.caps=expanded;
  f.newTurn('把这张的标题换成夏日柚子');
  const second=await f.submit({...edit,outputPath:'新标题.png'});
  const row=await f.confirm(second.id);
  assert.equal(row.status,'completed',row.error);
  assert.deepEqual(f.renders[1].env.arguments.references,[r.artifact.path]);
  assert.deepEqual(f.renders.map(x=>x.env.arguments.size),['960x1280','960x1280']);
});

const archery='帮我参考上传的图片里的角色，改成射箭的动作';
const portraitPlan={description:'银发精灵，绿色披风和皮革护臂。',prompt:'银发尖耳精灵身穿绿色披风和皮革护臂，侧身拉弓瞄准，完整呈现射箭动作。'};
const continued={intent:'continue',draft:1,change:''};
function characterFixture(t,overrides={}){
  const deltas=[];
  const settings={caps:expanded,
    completeDelta:async({text})=>{deltas.push(JSON.parse(text));return JSON.stringify(continued);},
    readNative:async data=>({status:'read',content:JSON.stringify(data.filename==='character.jpg'?portraitPlan:
      data.filename==='result.jpg'?{status:'passed',reason:'射箭动作清晰',issues:[],suggestion:''}:
      {intent:'edit',textMode:'preserve',prompts:['修改角色为侧身射箭，保留原图服装。'],roles:['修改目标']})}),
    ...overrides};
  const f=fixture(t,settings);
  let serial=0;
  const card=id=>f.ops.get(id).imagePlan;
  const body=(id,action,patch={})=>{
    const {planRevision,modelRevision,method}=card(id);
    return {operationId:id,action,actionId:'step-'+(++serial),planRevision,expectedProject:f.store.state(),
      ...action==='describe'&&{allowVision:true,modelRevision},
      ...action==='confirm'&&{allowGeneration:true,allowReview:false,allowVision:method!=='redraw',modelRevision},...patch};
  };
  async function act(...args){
    const request=body(...args);
    await f.generator.action(request);await f.generator.idle();
    return card(request.operationId);
  }
  async function attach(name='透明精灵.png',width=567,height=800,color=43){
    const id=[width,height,color,'rgba'].join('/');
    if(!samples.has(id))samples.set(id,execFileSync(legacyImagePython(),['-I','-B','-c',
      'from PIL import Image; import sys; a=Image.new("RGBA",('+width+','+height+'),(0,0,0,0)); a.paste(('+color+',127,94,255),(16,16,96,120)); a.save(sys.stdout.buffer,"PNG")']));
    return uploadChatImage(f.ops,{state:()=>f.store.state()},{projectId:f.projectId,filename:name,stream:Readable.from([samples.get(id)])});
  }
  async function turn(input,ref,sessionId='session-a',args=edit){
    f.newTurn(input,{sessionId,...ref&&{images:Array.isArray(ref)?ref:[ref]}});
    return (await f.submit(args)).id;
  }
  return {f,settings,deltas,body,card,act,attach,turn};
}

const independent={...expanded,reference:canvases};
const visualResult=value=>({status:'read',content:JSON.stringify(value)});
const refPlan={intent:'reference',textMode:'none',roles:['借鉴人物装扮'],prompts:[portraitPlan.prompt]};
const refChecks={identity:'passed',action:'passed',framing:'passed'};
const reviewed={status:'passed',reason:'服饰、姿态和取景符合要求',issues:[],suggestion:'',checks:refChecks};
const directVision=async data=>visualResult(data.filename==='result.jpg'?reviewed:refPlan);

const follow=(outputPath,fields={})=>({...edit,outputPath,...fields});
const squat='帮我再生成一个蹲着的射箭动作';
const kneelPlan={...refPlan,prompts:['精灵屈膝蹲下，低重心持弓向前瞄准，衣饰配色按参考图。']};
const editBow={...refPlan,intent:'edit',roles:['修改目标'],prompts:['仅连接弓弦两端，保持人物其他部位。']};
async function runningCharacter(t,{legacy=false,...overrides}={}){
  const fx=characterFixture(t,{caps:independent,readNative:directVision,...overrides});
  const {f,attach,turn,act}=fx;
  const original=await attach(),id=await turn('参考角色外观，画她跑着射箭的动作，16:9 1K',original);
  await act(id,'confirm');
  const row=f.ops.get(id);
  assert.equal(row.status,'completed',row.error);
  if(legacy)as107(f,id);
  return {...fx,original,id,row};
}
function as107(f,id){
  const slot=f.ops.get('chat-image-plan-'+id),row=f.ops.get(id);
  for(const key of ['roles','poseChange','referenceChoices','referenceChoice','referenceChain','previousFrame','sessionId']){
    delete slot[key];delete row.imagePlan[key];
  }
  delete slot.report.roles;
  f.ops.put(slot);f.ops.put(row);
}

test('continuity / .107 role upload → running → confirmed bow repair → squat uses only the original after reopen',async t=>{
  const {f,settings,body,act,turn,card,original,id,row}=await runningCharacter(t,{legacy:true});
  settings.readNative=async()=>visualResult(editBow);
  const repair=await f.generator.action(body(id,'repair',{allowVision:true,allowGeneration:true,allowReview:false,
    modelRevision:card(id).modelRevision}));
  await f.generator.idle();
  assert.deepEqual(f.renders[1].env.arguments.references,[row.artifact.path]);
  as107(f,repair.operationId);
  await f.reopen();
  // The primary model may still name the latest result, just as in .107.
  const result=f.ops.get(repair.operationId).artifact;
  const next=await turn(squat,undefined,'session-a',follow('蹲姿.png',{references:[result.path]}));
  const plan=card(next);
  assert.equal(plan?.referenceChoice,'original',JSON.stringify(f.ops.get(next)));
  assert.equal(plan.size,'1536x864');
  assert.equal(plan.method,'reference');
  assert.deepEqual(plan.roles,['角色外观']);
  assert.equal(plan.refs[0].id,original.id);
  assert.equal(plan.refs[0].sourceRequestId,row.requestId);
  assert.deepEqual([f.reads.length,f.renders.length],[2,2]);
  settings.readNative=async data=>visualResult(data.filename==='result.jpg'?reviewed:kneelPlan);
  await f.reopen();
  await act(next,'confirm',{allowReview:true});
  const done=f.ops.get(next);
  assert.equal(done.status,'completed',done.error);
  assert.deepEqual(done.visualReview.checks,refChecks);
  const args=f.renders.at(-1).env.arguments;
  assert.deepEqual(args.references.map(path=>hash(readFileSync(path))),[original.sha256]);
  assert.notEqual(args.references[0],f.renders[0].env.arguments.references[0]);
  assert.equal(args.prompt,kneelPlan.prompts[0]);
  for(const req of f.reads.slice(-2)){
    assert.match(req.question,/蹲着/);
    assert.doesNotMatch(req.question,/跑着|连接弓弦/);
    assert.match(req.question,/角色外观/);
  }
  assert.equal(f.reads.at(-1).referenceImages.length,1);
  assert.deepEqual(f.renders.map(r=>r.opt.recoverOnly),[false,false,false]);
});

test('continuity / local changes and card-selected result take priority, stale confirmations cannot dispatch',async t=>{
  const {f,settings,body,act,turn,card,original,row}=await runningCharacter(t);
  settings.readNative=async()=>visualResult(editBow);
  const fix=await turn('只修一下弓弦，动作保持不变',undefined,'session-a',follow('修弦.png'));
  assert.equal(card(fix).referenceChoice,'current');
  await act(fix,'confirm');
  assert.equal(f.renders[1].env.arguments.references[0],row.artifact.path);
  await f.reopen();
  const next=await turn('让同一角色做一个舞蹈动作',undefined,'session-a',follow('起舞.png',{mode:'create'}));
  assert.equal(card(next).refs[0].id,original.id);
  const stale=body(next,'confirm');
  await act(next,'configure',{referenceChoice:'current'});
  assert.equal(card(next).refs[0].sha256,f.ops.get(fix).artifact.sha256);
  assert.throws(()=>f.generator.action(stale),/image_plan_changed/);
  await assert.rejects(act(next,'configure',{referenceChoice:'other'}),/image_plan_changed/);
  await assert.rejects(act(next,'configure',{roles:['自由输入']}),/image_action_invalid/);
  await act(next,'configure',{roles:['构图']});
  assert.deepEqual(card(next).roles,['构图']);
  await act(next,'confirm');
  assert.deepEqual(f.renders[2].env.arguments.references,[f.ops.get(fix).artifact.path]);
  assert.deepEqual(JSON.parse(f.reads.at(-1).question.split('\n').at(-1)).bindings.map(b=>b.role),['构图']);
});

test('continuity / source replacement starts a separate character lineage, no previous attachment is sent',async t=>{
  const {f,attach,act,turn,card,original,row}=await runningCharacter(t);
  const other=await attach('另一个角色.png',567,800,135);
  const next=await turn('换一个角色，使用本轮这张图做跳舞动作',other,'session-a',
    follow('跳舞.png',{continuity:'pose',references:[row.artifact.path]}));
  assert.deepEqual(card(next).refs.map(r=>r.id),[other.id]);
  assert.equal(card(next).referenceChoices,undefined);
  await act(next,'confirm');
  await f.reopen();
  const last=await turn('同一人物转身挥手',undefined,'session-a',follow('挥手.png',{continuity:'pose'}));
  assert.deepEqual(card(last).refs.map(r=>r.id),[other.id]);
  await act(last,'confirm');
  assert.deepEqual(f.renders.map(r=>hash(readFileSync(r.env.arguments.references[0]))),[original.sha256,other.sha256,other.sha256]);
});

test('continuity / explicit last result keeps pose intent, rejecting a pose is distinct from rejecting its source',async t=>{
  const {f,act,turn,card,row,original}=await runningCharacter(t);
  for(const [i,[text,choice]] of [
    ['就用上一张，给她换个蹲下射箭的动作','current'],
    ['以刚生成的这张为参考，换成蹲姿射箭','current'],
    ['以返工后的成图为准，改成蹲姿瞄准','current'],
    ['不要沿用上一张的姿势，重新设计下蹲动作','original'],
    ['不要使用上一张图片，改成下蹲的姿势',null],
    ['不要用原图，重新设计一个坐下的姿势',null],
    [squat,'original'],
  ].entries()){
    const next=await turn(text,undefined,'session-a',follow(i+'.png',{continuity:'pose'}));
    if(!choice){
      assert.equal(f.ops.get(next).error,'image_authorization_required',text);
      continue;
    }
    assert.equal(card(next).referenceChoice,choice,text);
    assert.equal(card(next).poseChange,true,text);
    assert.equal(card(next).refs[0].sha256,choice==='current'?row.artifact.sha256:original.sha256);
    await act(next,'discard');
  }
  assert.deepEqual([f.reads.length,f.renders.length],[1,1]);
});

test('continuity / multiple original characters require a choice, no preselected image or hidden generation',async t=>{
  const {f,attach,turn,card,body,act,settings}=characterFixture(t,{caps:independent,
    readNative:async()=>visualResult({...refPlan,roles:['男演员','女演员'],prompts:['<Picture 1> 和 <Picture 2> 一起演出。']})});
  const a=await attach('甲.png'),b=await attach('乙.png',567,800,92);
  const id=await turn('按 @图2 和 @图1 的人物外观，画一张合影',[a,b],'session-a',follow('合影.png',
    {pictureRoles:['角色外观','角色外观']}));
  await act(id,'confirm');
  assert.equal(f.ops.get(id).status,'completed',card(id).reason);
  const next=await turn('再设计一个跳跃动作',undefined,'session-a',follow('跳跃.png'));
  assert.equal(card(next).needsReferenceChoice,true);
  assert.deepEqual(card(next).refs,[]);
  assert.throws(()=>f.generator.action(body(next,'confirm')),/image_plan_changed/);
  await f.reopen();
  await act(next,'configure',{referenceChoice:'original-1'});
  assert.deepEqual(card(next).refs.map(r=>r.id),[b.id]);
  assert.deepEqual([f.reads.length,f.renders.length],[1,1]);
  settings.readNative=directVision;
  await act(next,'confirm');
  assert.deepEqual(f.renders.at(-1).env.arguments.references.map(p=>hash(readFileSync(p))),[b.sha256]);
});

test('continuity / a pending local draft can become a new pose without leaking previous actions into planning',async t=>{
  const {f,settings,act,turn,card,original}=await runningCharacter(t);
  const fix=await turn('只修弓弦，保持跑步姿势',undefined,'session-a',follow('弓弦.png',{continuity:'local'}));
  assert.equal(card(fix).referenceChoice,'current');
  await f.reopen();
  const next=await turn(squat,undefined,'session-a',follow('换动作.png',{continuity:'pose'}));
  assert.equal(card(next).text,squat);
  assert.equal(card(next).refs[0].id,original.id);
  assert.equal(card(fix).revoked,true);
  settings.readNative=async()=>visualResult(kneelPlan);
  await act(next,'confirm');
  assert.doesNotMatch(f.reads.at(-1).question,/只修弓弦|跑步姿势/);
  assert.equal(f.renders.at(-1).env.arguments.prompt,kneelPlan.prompts[0]);
});

test('continuity / explicit filename, a newly selected file, and an unrelated new character override the automatic original',async t=>{
  const {f,act,turn,card,row}=await runningCharacter(t);
  const named=await turn('用新版.png 再换个跳跃动作',undefined,'session-a',follow('点名.png',{continuity:'pose'}));
  assert.equal(card(named).refs[0].sha256,row.artifact.sha256);
  await act(named,'discard');
  const selected=f.bind('另选人物.png',19);
  f.context.selectFile(selected);
  const next=await turn('就用这张换一个姿势',undefined,'session-a',follow('选图.png',{continuity:'pose'}));
  assert.equal(card(next).refs[0].sha256,selected.sha256);
  await act(next,'discard');
  const fresh=await turn('设计一个新的角色在街上骑车',undefined,'session-a',follow('骑车.png',{continuity:'new'}));
  assert.deepEqual(card(fresh).refs,[]);
  assert.equal(card(fresh).method,'create');
  assert.deepEqual([f.reads.length,f.renders.length],[1,1]);
});

test('continuity / a changed displayed reference cannot authorize a different underlying plan',async t=>{
  const {f,turn,body}=await runningCharacter(t);
  const next=await turn(squat,undefined,'session-a',follow('另一张.png'));
  const row=f.ops.get(next);
  row.imagePlan.refs[0].sha256='f'.repeat(64);
  f.ops.put(row);
  assert.throws(()=>f.generator.action(body(next,'confirm')),/image_plan_changed/);
  assert.deepEqual([f.reads.length,f.renders.length],[1,1]);
});

test('continuity / role hints use upload order, explicit mentions control planning, generation and review order',async t=>{
  const {f,attach,turn,card,act}=characterFixture(t,{caps:independent,
    readNative:async data=>visualResult(data.filename==='result.jpg'?reviewed:{...refPlan,
      roles:['图1构图','图2角色','图3动作','图4风格'],prompts:['按 <Picture 1> 构图，用 <Picture 2> 人物、<Picture 3> 姿势和 <Picture 4> 画风。']})});
  const refs=await Promise.all([51,52,53,54].map(n=>attach(n+'.png',567,800,n)));
  const roles=['角色外观','动作','风格','构图'];
  const id=await turn('照 @图4 的构图，用 @图1 的人物、@图2 的动作、@图3 的风格',refs,'session-a',
    follow('造型.png',{pictureRoles:roles,continuity:'pose'}));
  const order=[3,0,1,2];
  assert.deepEqual(card(id).roles,order.map(i=>roles[i]));
  await act(id,'confirm',{allowReview:true});
  assert.equal(f.ops.get(id).status,'completed',card(id).reason);
  for(const read of f.reads)assert.deepEqual(JSON.parse(read.question.split('\n').at(-1)).bindings.map(r=>r.role),order.map(i=>roles[i]));
  assert.deepEqual(f.renders[0].env.arguments.references.map(p=>hash(readFileSync(p))),order.map(i=>refs[i].sha256));
  const next=await turn('再做一个不同的动作',undefined,'session-a',follow('另一动作.png'));
  assert.deepEqual(card(next).refs.map(r=>r.id),[refs[0].id]);
});

test('continuity / revocation, session change, attachment mutation and lost source grants stop before vision',async t=>{
  for(const change of ['turn','session','pixels','grant','withdraw']){
    const {f,original,id,row,body,turn,card}=await runningCharacter(t);
    const next=await turn(squat,undefined,'session-a',follow('下一张.png'));
    assert.equal(card(next).refs[0].id,original.id);
    if(change==='pixels')f.ops.db.prepare('UPDATE project_chat_image SET data=? WHERE id=?').run(png(),original.id);
    else if(change==='grant')f.ops.put({...f.ops.get('chat-image-plan-'+id),allowVision:false});
    else if(change==='withdraw')f.ops.put({...row,imagePlan:{...row.imagePlan,revoked:true}});
    else f.ops.finish(row.requestId,change==='session'?{sessionId:'elsewhere'}:{status:'cancelled'});
    assert.throws(()=>f.generator.action(body(next,'confirm')),
      {message:change==='pixels'?'image_reference_file_changed':'image_reference_history_unverified'});
    assert.deepEqual([f.reads.length,f.renders.length],[1,1]);
  }
});

test('native reference / automatic 567×800 character is authorized once, uses the original pixels and reviews all three checks',async t=>{
  const {f,card,body,attach,turn}=characterFixture(t,{caps:independent,readNative:directVision});
  const source=await attach(),id=await turn(archery,source);
  assert.deepEqual([card(id).method,card(id).size,card(id).editSizes],['auto','960x1280',[]]);
  assert.deepEqual(new Set(card(id).autoSizes),new Set(canvases));
  assert.deepEqual(new Set(card(id).referenceSizes),new Set(canvases));
  assert.throws(()=>f.generator.action(body(id,'confirm',{allowVision:false})),/image_authorization_required/);
  await f.reopen();
  assert.deepEqual([f.reads.length,f.renders.length],[0,0]);
  const confirm=body(id,'confirm',{allowReview:true});
  await Promise.all([f.generator.action(confirm),f.generator.action(confirm)]);
  await f.generator.idle();
  const row=f.ops.get(id);
  assert.equal(row.status,'completed',row.error||row.imagePlan.reason);
  assert.equal(row.imagePlan.method,'reference');
  assert.equal(row.imagePlan.refs[0].role,'参考图');
  assert.equal(row.generation.mode,'reference');
  assert.deepEqual(row.visualReview.checks,refChecks);
  assert.deepEqual(f.reads.map(r=>r.filename),['source.jpg','result.jpg']);
  assert.match(f.reads[0].question,/自动判断用途/);
  assert.equal(f.reads[1].referenceImages.length,1);
  assert.equal(f.renders.length,1);
  const {env:{arguments:args,context}}=f.renders[0];
  assert.deepEqual([args.mode,args.size,args.width,args.height,args.prompt],['reference','960x1280',960,1280,portraitPlan.prompt]);
  assert.equal(args.references.length,1);
  assert.equal(hash(readFileSync(args.references[0])),source.sha256);
  assert.deepEqual(context.expectedReferenceHashes,{[args.references[0]]:source.sha256});
  assert.equal(context.sparkReference,true);
  assert.equal(context.sparkEditFrame,true);
  assert.ok(Number.isInteger(context.sparkSeed));
});

test('native reference / choosing a different mode and canvas expires old consent and follows a new turn',async t=>{
  const {f,card,body,act,attach,turn}=characterFixture(t,{caps:independent,readNative:directVision});
  const id=await turn(archery,await attach()),old=body(id,'confirm');
  await act(id,'configure',{method:'reference',size:'2048x1152'});
  assert.throws(()=>f.generator.action(old),/image_plan_changed/);
  assert.deepEqual([card(id).method,card(id).size],['reference','2048x1152']);
  const next=await turn('继续，人物向左瞄准');
  assert.deepEqual([card(next).method,card(next).size],['reference','2048x1152']);
  assert.deepEqual([f.reads.length,f.renders.length],[0,0]);
  await act(next,'confirm');
  assert.equal(f.ops.get(next).status,'completed',card(next).reason||f.ops.get(next).error);
  assert.equal(f.renders[0].env.arguments.mode,'reference');
  assert.equal(f.renders[0].env.arguments.size,'2048x1152');
  assert.match(f.reads[0].question,/用户选择的用途为 reference/);
});

test('native reference / an incompatible edit blocks generation until a fresh user decision',async t=>{
  const {f,settings,card,act,attach,turn}=characterFixture(t,{caps:independent});
  const id=await turn(archery+'，9:16 1K',await attach());
  assert.equal(card(id).size,'864x1536');
  await act(id,'confirm');
  assert.equal(f.ops.get(id).error,'image_analysis_failed');
  assert.match(card(id).reason,/原图比例/);
  assert.equal(card(id).canRetry,true);
  assert.equal(f.renders.length,0);
  await act(id,'configure',{method:'reference'});
  assert.equal(card(id).size,'864x1536');
  assert.equal(f.renders.length,0);
  settings.readNative=directVision;
  await act(id,'confirm');
  assert.deepEqual(f.renders.map(({env})=>[env.arguments.mode,env.arguments.size]),[['reference','864x1536']]);
});

test('native reference / preserving the original frame is still a normal edit if the model identifies an edit',async t=>{
  const {f,card,act,attach,turn}=characterFixture(t,{caps:independent});
  const id=await turn('保留构图，将披风改为绿色。',await attach('原图.png',888,1184));
  assert.deepEqual([card(id).method,card(id).size],['auto','1536x2048']);
  await act(id,'confirm');
  assert.equal(card(id).method,'edit');
  assert.equal(f.renders[0].env.arguments.mode,'edit');
  assert.equal(f.renders[0].env.context.sparkReference,undefined);
  assert.equal(f.renders[0].env.context.sparkWhite,true);
});

test('native reference / when a grant disappears before consent or during planning the host cannot reinterpret or dispatch',async t=>{
  for(const early of [true,false]){
    const {f,settings,act,attach,turn}=characterFixture(t,{caps:independent});
    const id=await turn(archery,await attach());
    if(early)settings.caps=expanded;
    else settings.readNative=async()=>{settings.caps=expanded;return visualResult(refPlan);};
    await act(id,'confirm');
    assert.equal(f.ops.get(id).error,'unsupported_spark_image_size');
    assert.equal(f.reads.length,early?0:1);
    assert.equal(f.renders.length,0);
  }
});

test('native reference / multiple attachments stay in explicit order even with no ordinary edit or multi grant',async t=>{
  const multi={...refPlan,roles:['参考人物','参考长弓'],prompts:['<Picture 1> 的人物举起 <Picture 2> 的弓向左瞄准。']};
  const {f,act,card,attach,turn}=characterFixture(t,{caps:{...independent,edit:[],multi:[]},
    readNative:async()=>visualResult(multi)});
  const bow=await attach('复合弓.png',512,512,78),elf=await attach();
  const id=await turn('参考@图2的人物和@图1的长弓，画一张16:9 1K射箭插画',[bow,elf]);
  assert.deepEqual(card(id).refs.map(f=>f.id),[elf.id,bow.id]);
  await act(id,'confirm');
  const row=f.ops.get(id);
  assert.equal(row.status,'completed',row.error||row.imagePlan.reason);
  assert.deepEqual(row.inputs.map(r=>r.sha256),[elf.sha256,bow.sha256]);
  assert.deepEqual([row.generation.mode,row.generation.size],['reference','1536x864']);
  assert.equal(f.reads[0].referenceImages.length,1);
});

for(const [followup,normalized] of [
  ['继续，让@图2的弓由@图1的角色左手握住。','继续，让图2的弓由图1的角色左手握住。'],
  ['继续，把@图2的弓改成红色。','继续，把图2的弓改成红色。'],
  ['继续，第二张的弓要有「图3」字样。','继续，图2的弓要有「图3」字样。'],
]){
  test('native reference / follow-up preserves the card slots through planning and submission: '+followup,async t=>{
    const multi={...refPlan,roles:['人物形象','长弓造型'],prompts:['<Picture 1> 的人物左手握住 <Picture 2> 的红色长弓。']};
    const {f,card,turn,act,attach}=characterFixture(t,{caps:{...independent,edit:[],multi:[]},
      completeDelta:async()=>JSON.stringify({...continued,change:'图1的弓由图2的角色拿起'}),
      readNative:async data=>visualResult(data.filename==='result.jpg'?reviewed:multi)});
    const elf=await attach('人物.png'),bow=await attach('弓.png',512,512,78);
    const base=await turn('参考@图1的角色和@图2的弓，画一张16:9 1K射箭插画',[elf,bow]);
    const original=card(base).text;
    await f.reopen();
    const id=await turn(followup);
    const text=original+'\n本轮调整：'+normalized;
    assert.equal(card(id).text,text);
    assert.equal(card(id).size,'1536x864');
    assert.deepEqual(card(id).refs.map(ref=>ref.sha256),[elf.sha256,bow.sha256]);
    assert.deepEqual([f.reads.length,f.renders.length],[0,0]);
    await act(id,'confirm',{allowReview:true});
    const row=f.ops.get(id);
    assert.equal(row.status,'completed',row.error||row.imagePlan.reason);
    const brief=JSON.parse(f.reads[0].question.split('\n').at(-1));
    assert.deepEqual([brief.text,brief.refCount],[text,2]);
    assert.equal(f.reads[1].referenceImages.length,2);
    assert.equal(f.renders.length,1);
    assert.deepEqual(row.inputs.map(r=>r.sha256),[elf.sha256,bow.sha256]);
    assert.equal(f.renders[0].env.arguments.prompt,multi.prompts[0]);
  });
}

test('native reference / multi-image corrections keep initial @ order and reject ambiguous replacements before revocation',async t=>{
  const {f,card,turn,act,attach}=characterFixture(t,{caps:independent});
  const elf=await attach('人物.png'),bow=await attach('弓.png',512,512,78);
  const base=await turn('参考@图2的角色和@图1的弓，画一张射箭插画',[bow,elf]);
  assert.deepEqual(card(base).refs.map(r=>r.id),[elf.id,bow.id]);
  for(const [text,images] of [['使用@图3',null],['继续，用这张图替换',bow],['继续，换用这组',[bow,elf]]]){
    const bad=await turn(text,images);
    assert.equal(f.ops.get(bad).error,'edit_reference_required');
    assert.ok(!card(base).revoked);
  }
  const next=await turn('继续，只改@图2的颜色');
  assert.match(card(next).text,/图1的角色和图2的弓.*\n本轮调整：继续，只改图2的颜色/);
  await act(next,'configure',{text:'让@图2的弓交给第一张的精灵。'});
  assert.equal(card(next).text,'让图2的弓交给图1的精灵。');
  assert.deepEqual(card(next).refs.map(r=>r.id),[elf.id,bow.id]);
  assert.deepEqual([f.reads.length,f.renders.length],[0,0]);
});

test('native reference / missing source echo or wrong mode, seed or sampling cannot publish or trigger a second submission',async t=>{
  for(const mutate of [
    r=>{delete r.inputs;},r=>{r.generation.mode='edit';},
    r=>{delete r.generation.seed;},r=>{r.generation.samplingSize='1536x2048';},
  ]){
    const {f,act,attach,turn}=characterFixture(t,{caps:independent,readNative:directVision,
      runner:(env,opt,done)=>{const result=done(env);mutate(result);return result;}});
    const id=await turn(archery,await attach());
    await act(id,'confirm');
    const row=f.ops.get(id);
    assert.equal(row.error,'invalid_image_executor_receipt');
    assert.equal(row.artifact,undefined);
    await assert.rejects(act(id,'confirm'),/image_plan_changed/);
    assert.equal(f.renders.length,1);
  }
});

test('native reference / a provider change never grants independent reference to Ark',async t=>{
  const {f,act,card,attach,turn}=characterFixture(t,{caps:independent});
  await f.pipeline.settings({provider:'ark',revision:'initial'});
  const id=await turn(archery,await attach());
  assert.equal(card(id).method,'redraw');
  assert.deepEqual(card(id).referenceSizes,[]);
  await assert.rejects(act(id,'configure',{method:'reference',size:'1536x2048'}),/image_plan_changed/);
  assert.deepEqual([f.renders.length,f.reads.length],[0,0]);
});

test('native reference / pending jobs only recover the frozen request when the direct grant disappears',async t=>{
  const {f,settings,act,attach,turn}=characterFixture(t,{caps:independent,readNative:directVision,
    runner:(env,{recoverOnly},done)=>recoverOnly?done(env):{tool:env.tool,operationId:env.context.operationId,
      binding:env.context.binding,status:'pending',error:{code:'spark_image_status_unavailable'},
      generation:{provider:'spark',model:env.arguments.model,size:env.arguments.size,mode:'reference',
        seed:env.context.sparkSeed,status:'pending',taskId}}});
  const id=await turn(archery,await attach());
  await act(id,'confirm');
  assert.equal(f.ops.get(id).status,'pending',f.ops.get(id).error);
  settings.caps=expanded;
  await f.reopen();
  assert.equal(f.ops.get(id).status,'completed',f.ops.get(id).error);
  assert.equal(f.ops.get(id).visualReview.status,'uncertain');
  assert.deepEqual(f.renders.map(({opt})=>opt.recoverOnly),[false,true]);
  assert.deepEqual(f.renders[0].env,f.renders[1].env);
  assert.equal(f.reads.length,1);
});

test('native reference / missing checks require human review and repair edits only the generated result',async t=>{
  const {f,settings,act,attach,turn}=characterFixture(t,{caps:independent,
    readNative:async data=>visualResult(data.filename==='result.jpg'?{...reviewed,checks:undefined}:refPlan)});
  const id=await turn(archery,await attach());
  await act(id,'confirm',{allowReview:true});
  const before=f.ops.get(id);
  assert.equal(before.visualReview.status,'uncertain');
  assert.equal(before.imagePlan.canRepair,true);
  assert.equal(f.renders.length,1);
  settings.readNative=async()=>visualResult({...refPlan,intent:'edit',roles:['修改目标']});
  const decision={action:'repair',actionId:'approved-correction',allowReview:false};
  const after=await f.confirm(id,decision);
  assert.equal(after.status,'completed',after.error);
  assert.equal(after.imagePlan.method,'edit');
  await f.confirm(id,decision);
  assert.equal(f.renders.length,2);
  assert.deepEqual(f.renders[1].env.arguments.references,[before.artifact.path]);
  assert.equal(f.renders[1].env.arguments.mode,'edit');
  assert.equal(f.renders[1].env.context.sparkReference,undefined);
});

test('567×800 transparent character survives follow-up, identical upload, description review and text-only 1K rendering',async t=>{
  const {f,card,act,body,attach,turn,deltas}=characterFixture(t);
  const image=await attach();
  const first=await turn(archery,image);
  assert.equal(f.ops.get(first).error,'unsupported_spark_image_size');
  assert.deepEqual(card(first).editSizes,[]);
  assert.equal(card(first).size,'960x1280');
  assert.equal(card(first).method,'redraw');
  assert.equal(card(first).draft,true);
  assert.equal(card(first).refs[0].id,image.id);
  assert.throws(()=>f.generator.action(body(first,'confirm')),/image_plan_changed/);
  await f.reopen();
  const second=await turn('就按照你的建议来生成吧');
  assert.equal(card(second).text,archery);
  assert.equal(card(second).refs[0].sha256,image.sha256);
  assert.equal(card(first).revoked,true);
  const repeated=await attach();
  assert.equal(repeated.id,image.id);
  const third=await turn('用这个吧',repeated);
  assert.equal(card(third).sameImage,true);
  assert.deepEqual([card(third).text,card(third).size],[archery,'960x1280']);
  assert.equal(deltas.length,2);
  assert.ok(deltas[1].attachments[0].same);
  assert.ok(!JSON.stringify(deltas).includes(image.sha256));
  assert.deepEqual([f.reads.length,f.renders.length],[0,0]);
  assert.throws(()=>f.generator.action(body(third,'describe',{allowVision:false})),/image_authorization_required/);
  const analysis=body(third,'describe');
  await Promise.all([f.generator.action(analysis),f.generator.action(analysis)]);
  await f.generator.action(analysis);
  assert.equal(f.reads.length,1);
  assert.equal(f.reads[0].filename,'character.jpg');
  assert.match(f.reads[0].question,/射箭/);
  assert.equal(f.renders.length,0);
  assert.equal(card(third).description,portraitPlan.description);
  assert.deepEqual(card(third).prompts,[portraitPlan.prompt]);
  assert.deepEqual(readdirSync(f.cwd),[]);
  await f.reopen();
  assert.throws(()=>f.generator.action(body(third,'confirm',{allowGeneration:false})),/image_authorization_required/);
  const approved=body(third,'confirm',{allowReview:true});
  await f.generator.action(approved);
  await f.generator.action(approved);
  await f.generator.idle();
  const final=f.ops.get(third);
  assert.equal(final.status,'completed',final.error);
  assert.equal(final.visualReview.status,'passed');
  assert.deepEqual(f.reads.map(x=>x.filename),['character.jpg','result.jpg']);
  assert.equal(f.reads[1].referenceImages.length,0);
  assert.equal(f.renders.length,1);
  const {env}=f.renders[0];
  assert.deepEqual(env.arguments.references,[]);
  assert.equal(env.arguments.mode,'create');
  assert.equal(env.arguments.prompt,portraitPlan.prompt);
  assert.equal(env.arguments.size,'960x1280');
  assert.ok(!JSON.stringify(env).includes(image.sha256));
  assert.ok(!JSON.stringify(env).includes(image.name));
  assert.equal(env.context.expectedReferenceHashes,undefined);
  assert.deepEqual(readdirSync(f.cwd),['新版.png']);
  await f.reopen();
  assert.equal(f.renders.length,1);
});

test('new compatible upload keeps previous action and native quality while binding only the new original',async t=>{
  const {f,turn,attach,act,card,body}=characterFixture(t);
  const original=await attach(),replacement=await attach('替换图.png',888,1184);
  const first=await turn(archery,original);
  await act(first,'configure',{size:'960x1280'});
  await act(first,'describe');
  const stale=body(first,'confirm');
  await f.reopen();
  const id=await turn('用这个吧',replacement,'session-a',{...edit,size:'2K'});
  assert.equal(card(id).method,'edit');
  assert.equal(card(id).size,'960x1280');
  assert.equal(card(id).text,archery);
  assert.equal(card(id).description,undefined);
  assert.deepEqual(card(id).refs.map(r=>r.id),[replacement.id]);
  assert.throws(()=>f.generator.action(stale),/image_plan_changed/);
  await act(id,'confirm');
  assert.equal(f.ops.get(id).status,'completed');
  assert.match(f.reads.at(-1).question,/射箭/);
  assert.deepEqual(f.renders.map(x=>[x.env.arguments.mode,x.env.arguments.size]),[['edit','960x1280']]);
  assert.deepEqual(Object.values(f.renders[0].env.context.expectedReferenceHashes),[replacement.sha256]);
});

async function legacyCards({f,attach},start=archery,extra='用这个吧',other){
  const image=await attach(),ids=[];
  for(const [input,ref] of [[start,image],['就按照你的建议来生成吧',null],[extra,other??image]]){
    const turn=f.newTurn(input,{sessionId:'historical',...ref&&{images:[ref]}});
    const id='image-'+hash(['old',turn.id].join('/')).slice(0,40);
    f.ops.put({id,kind:'tool',operation:'image_generate',tool:'image_generate',requestId:turn.id,projectId:f.projectId,
      status:'failed',phase:'preparing',workspace:f.cwd,error:ref?'unsupported_spark_image_size':'edit_reference_required',createdAt:Date.now()});
    ids.push(id);
  }
  await f.reopen();
  return ids;
}

test('legacy .105 failed/preparing requests with no plan restore in order with an explicit link to the original action',async t=>{
  const fixture=characterFixture(t);
  const {f,card,act}=fixture;
  const ids=await legacyCards(fixture);
  assert.equal(card(ids[0]).text,archery);
  for(const id of ids.slice(1)){
    assert.equal(card(id).method,'choose');
    assert.equal(card(id).choices[0].text,archery);
    assert.equal(card(id).choices[0].operationId,ids[0]);
  }
  assert.ok(card(ids[2]).sameImage);
  assert.deepEqual([f.reads.length,f.renders.length],[0,0]);
  await act(ids[2],'choose',{sourceId:ids[0]});
  assert.ok(card(ids[2]).text.startsWith(archery));
  assert.equal(card(ids[1]).revoked,true);
  assert.equal(card(ids[2]).size,'960x1280');
  await act(ids[2],'describe');
  await act(ids[2],'confirm');
  assert.equal(f.ops.get(ids[2]).status,'completed');
  assert.equal(f.renders.length,1);
  await assert.rejects(act(ids[1],'choose',{sourceId:ids[0]}),/image_plan_changed/);
});

test('draft: changing 1K to 2K expires every old grant, persists the requested action and holds it through a new turn',async t=>{
  const {f,card,act,body,turn,attach,settings}=characterFixture(t);
  const first=await turn(archery,await attach());
  await act(first,'describe');
  const stale=body(first,'confirm');
  const next=await act(first,'configure',{size:'1536x2048'});
  assert.notEqual(next.planRevision,stale.planRevision);
  assert.deepEqual([next.description,next.prompts,next.quality,next.draft],[undefined,undefined,'2K',true]);
  assert.throws(()=>f.generator.action(stale),/image_plan_changed/);
  assert.throws(()=>f.generator.action(body(first,'confirm')),/image_plan_changed/);
  await f.reopen();
  const id=await turn('手肘自然一点');
  assert.equal(card(id).size,'1536x2048');
  assert.match(card(id).text,/射箭/);
  await act(id,'describe');
  settings.caps={...expanded,create:['960x1280']};
  await act(id,'confirm');
  assert.equal(f.renders.length,0);
  assert.equal(f.ops.get(id).error,'unsupported_spark_image_size');
  assert.equal(card(id).canRetry,true);
  settings.caps=expanded;
  await act(id,'confirm');
  assert.equal(f.ops.get(id).status,'completed');
  assert.deepEqual(f.renders.map(x=>x.env.arguments.size),['1536x2048']);
  assert.equal(f.reads.length,2);
});

test('draft: natural-language delta changes action detail and canvas without using a suggested tool prompt',async t=>{
  const {f,card,act,turn,attach}=characterFixture(t,{completeDelta:async()=>JSON.stringify({
    ...continued,change:'前臂稍微放低，身体朝右',quality:'2K',ratio:'16:9'})});
  await turn(archery,await attach());
  const id=await turn('换成宽屏大图，手臂低些，面向右边');
  assert.equal(card(id).size,'2048x1152');
  assert.match(card(id).text,/射箭.*\n本轮调整：前臂稍微放低，身体朝右/);
  await act(id,'describe');
  assert.match(f.reads[0].question,/射箭.*前臂稍微放低/);
  assert.doesNotMatch(f.reads[0].question,/不得透传/);
  assert.equal(f.renders.length,0);
});

test('continuation: ambiguous tasks need user selection, same-project sessions and discards are isolated',async t=>{
  let intent='new';
  const {f,card,act,turn,attach}=characterFixture(t,{completeDelta:async()=>JSON.stringify(
    intent==='new'?{intent}:continued)});
  const a=await attach(),b=await attach('乙.png',567,800,107);
  const first=await turn(archery,a);
  const second=await turn('让角色跳舞',b);
  await f.reopen();
  intent='continue';
  const isolated=await turn('继续',null,'another-session');
  assert.equal(card(isolated),undefined);
  assert.equal(f.ops.get(isolated).error,'edit_reference_required');
  const id=await turn('继续');
  assert.equal(card(id).method,'choose');
  assert.deepEqual(card(id).choices.map(c=>c.operationId),[second,first]);
  await assert.rejects(act(id,'choose',{sourceId:isolated}),/image_plan_changed/);
  await act(id,'choose',{sourceId:first});
  assert.ok(card(id).text.startsWith(archery));
  assert.equal(card(id).refs[0].id,a.id);
  assert.ok(!card(second).revoked);
  await act(id,'discard');
  await act(second,'discard');
  await f.reopen();
  const missing=await turn('继续');
  assert.equal(f.ops.get(missing).error,'edit_reference_required');
  assert.deepEqual([f.renders.length,f.reads.length],[0,0]);
});

test('continuation: no prior tool call can inherit only the confirmed in-session attachment message, preserving source order',async t=>{
  const {f,card,turn,attach,act,deltas}=characterFixture(t);
  const a=await attach(),b=await attach('乙.png',567,800,105);
  f.newTurn('让@图2的人物用@图1的弓，侧身射箭',{images:[a,b],sessionId:'session-a'});
  await f.reopen();
  const id=await turn('继续设计');
  assert.deepEqual(card(id).refs.map(ref=>ref.id),[b.id,a.id]);
  assert.match(card(id).text,/射箭/);
  await act(id,'discard');
  await f.reopen();
  const again=await turn('上面那张继续');
  assert.equal(card(again),undefined);
  assert.equal(deltas.length,1);
  assert.deepEqual([f.renders.length,f.reads.length],[0,0]);
});

test('draft: partial observation and network failure never fall back to sending a reference or triggering generation',async t=>{
  let online=false;
  const {f,card,act,body,turn,attach}=characterFixture(t,{
    readH3Image:async()=>{if(!online)throw Error('offline');return expanded;},
    readNative:async()=>({status:'partial',content:'unconfirmed'})});
  const image=await attach();
  const id=await turn(archery,image);
  assert.ok(card(id).draft);
  assert.deepEqual(card(id).sizes,[]);
  assert.equal(card(id).refs[0].id,image.id);
  await f.reopen();
  online=true;
  await act(id,'configure');
  assert.equal(card(id).size,'960x1280');
  await assert.rejects(act(id,'configure',{method:'edit'}),/image_plan_changed/);
  assert.throws(()=>f.generator.action(body(id,'configure',{size:'567x800'})),/image_action_invalid/);
  const prev=card(id).planRevision;
  await act(id,'describe');
  assert.equal(f.ops.get(id).error,'image_analysis_failed');
  assert.notEqual(card(id).planRevision,prev);
  assert.ok(card(id).draft);
  assert.equal(card(id).description,undefined);
  await f.reopen();
  assert.equal(f.renders.length,0);
  assert.equal(f.reads.length,1);
});

test('draft: cancelling a pending review prevents late writes; a new session never gets the revoked original',async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const {f,turn,attach,card,body}=characterFixture(t,{readNative:()=>{started.resolve();return release.promise;}});
  const id=await turn(archery,await attach());
  const read=f.generator.action(body(id,'describe'));
  await started.promise;
  const rejection=assert.rejects(read);
  await f.generator.action(body(id,'discard'));
  release.resolve({status:'read',content:JSON.stringify(portraitPlan)});
  await rejection;await f.generator.idle();
  assert.equal(f.ops.get(id).status,'cancelled');
  assert.ok(card(id).revoked);
  assert.equal(card(id).description,undefined);
  assert.equal(f.renders.length,0);
});

test('draft: lost response to text-only redraw uses the original receipt without another analysis or source upload',async t=>{
  const {f,turn,attach,act,card}=characterFixture(t,{runner:(env,{recoverOnly},done)=>recoverOnly?done(env):{
    tool:env.tool,operationId:env.context.operationId,binding:env.context.binding,status:'pending',
    generation:{provider:'spark',model:'minimax-h3-image',status:'pending',taskId},error:{code:'spark_image_status_unavailable'}}});
  const id=await turn(archery,await attach());
  await act(id,'describe');await act(id,'confirm');
  assert.equal(card(id).canRecover,true);
  await f.reopen();
  assert.equal(f.ops.get(id).status,'completed');
  assert.deepEqual(f.renders.map(r=>r.opt.recoverOnly),[false,true]);
  assert.deepEqual(f.renders[0].env,f.renders[1].env);
  assert.deepEqual(f.renders[1].env.arguments.references,[]);
  assert.equal(f.reads.length,1);
});

test('legacy .105 choice without rechecking inherits explicit canvas and entire new user change, not the default',async t=>{
  const fx=characterFixture(t);
  const {f,card,act}=fx;
  const [first,,latest]=await legacyCards(fx,'让图中角色射箭，16:9 2K','用这个吧，改成向左射箭，换成红色披风');
  await act(latest,'choose',{sourceId:first});
  assert.equal(card(latest).size,'2048x1152');
  assert.match(card(latest).text,/让图中角色射箭.*\n.*向左射箭，换成红色披风/);
  await act(latest,'describe');
  assert.match(f.reads[0].question,/向左射箭，换成红色披风/);
  assert.equal(f.renders.length,0);
});

test('legacy .105 refresh or description rebinds dependent choices, and confirmation expires them atomically',async t=>{
  const fx=characterFixture(t);
  const {f,body,act,card}=fx;
  const [first,middle,last]=await legacyCards(fx);
  const stale=body(middle,'choose',{sourceId:first});
  await act(first,'configure');
  assert.notEqual(stale.planRevision,card(middle).planRevision);
  assert.throws(()=>f.generator.action(stale),/image_plan_changed/);
  const old=card(last).planRevision;
  await act(first,'describe');
  assert.notEqual(old,card(last).planRevision);
  await f.reopen();
  await act(middle,'choose',{sourceId:first});
  assert.ok(card(middle).text.startsWith(archery));
  assert.equal(card(last).revoked,true);
  assert.equal(card(first).revoked,true);
  assert.equal(card(middle).description,undefined);
  assert.equal(f.renders.length,0);
});

test('legacy .105 direct confirmation invalidates dependent stale choices even if a response is lost',async t=>{
  const fx=characterFixture(t);
  const {f,body,act,card}=fx;
  const [first,middle,last]=await legacyCards(fx);
  await act(first,'configure');await act(first,'describe');
  const stale=body(middle,'choose',{sourceId:first});
  await f.generator.action(body(first,'confirm'));
  assert.ok(card(middle).revoked&&card(last).revoked);
  assert.throws(()=>f.generator.action(stale),/image_plan_changed/);
  await f.generator.idle();await f.reopen();
  assert.equal(f.renders.length,1);
});

test('legacy .105 different original stays selectable as an independent task',async t=>{
  const fx=characterFixture(t);
  const {turn,card,attach}=fx;
  const [first,,last]=await legacyCards(fx,archery,'转身起跳',await attach('另一张.png',567,800,95));
  assert.equal(card(last).text,'转身起跳');
  assert.notEqual(card(last).refs[0].id,card(first).refs[0].id);
  const next=await turn('继续',null,'historical');
  assert.deepEqual(card(next).choices.map(c=>c.operationId),[last,first]);
});

test('draft: same project with another ProjectService session rejects stale review before checking the provider',async t=>{
  let sessionId='historical',verifies=0;
  const fx=characterFixture(t,{sessions:{scopeOf:()=>({sessionId})}});
  const {f,body,act}=fx;
  const [first]=await legacyCards(fx);
  await act(first,'configure');
  const verify=f.pipeline.verify;
  f.pipeline.verify=(...args)=>{verifies++;return verify(...args);};
  sessionId='other';
  assert.throws(()=>f.generator.action(body(first,'describe')),/project_state_changed/);
  assert.equal(verifies,0);
  assert.equal(f.reads.length,0);
  sessionId='historical';
  await f.reopen();
  await act(first,'describe');
  assert.equal(f.reads.length,1);
  assert.equal(f.renders.length,0);
});

test('continuation: restricted historical attachments never enter delta, choice or generation',async t=>{
  const {f,turn,attach,card,deltas}=characterFixture(t);
  const source=await attach();
  for(const field of ['deliveryRef','filmShot','continuationOf','computerOnly','shortVideoRef','networkResume','detached']){
    f.newTurn('受限历史附件'+field,{sessionId:'session-a',images:[source],[field]:'private'});
  }
  await f.reopen();
  const next=await turn('上面那张继续');
  assert.equal(card(next),undefined);
  assert.equal(f.ops.get(next).error,'edit_reference_required');
  assert.deepEqual([deltas.length,f.reads.length,f.renders.length],[0,0,0]);
});

test('continuation: completed pictures and selected files from a different session are not inherited implicitly',async t=>{
  const {f,turn,act,card}=characterFixture(t);
  const first=await turn('做一张竖屏海报 3:4 1K',null,'session-a',create);
  await act(first,'confirm');
  assert.equal(f.ops.get(first).status,'completed');
  const next=await turn('把上面的图片换个颜色',null,'session-b',{...edit,outputPath:'其他.png'});
  assert.equal(card(next),undefined);
  assert.equal(f.ops.get(next).error,'edit_reference_required');
  assert.equal(f.renders.length,1);
});

test('draft: changing the written brief updates explicit size, preserves a prior quality and rejects phantom source slots',async t=>{
  const {f,turn,act,body,attach,card}=characterFixture(t);
  const id=await turn(archery,await attach());
  await act(id,'describe');
  const stale=body(id,'confirm');
  await act(id,'configure',{text:'朝左射箭，换成红披风，16:9，2K'});
  assert.equal(card(id).size,'2048x1152');
  assert.equal(card(id).description,undefined);
  assert.throws(()=>f.generator.action(stale),/image_plan_changed/);
  await act(id,'configure',{text:'精灵朝左射箭，披红色斗篷'});
  assert.equal(card(id).size,'2048x1152');
  await assert.rejects(act(id,'configure',{text:'射箭，使用图2'}),/edit_reference_required/);
  assert.equal(f.renders.length,0);
});

test('draft: user-selected redraw for a compatible image requires fresh review; switching back releases only explicit edit',async t=>{
  const {turn,attach,act,body,f,card}=characterFixture(t);
  const original=await attach('新原图.png',768,1024,127);
  const id=await turn(archery+'，3:4，1K',original);
  assert.equal(card(id).method,'edit');
  const oldEdit=body(id,'confirm');
  await act(id,'configure',{method:'redraw'});
  assert.equal(card(id).draft,true);
  assert.throws(()=>f.generator.action(oldEdit),/image_plan_changed/);
  await act(id,'describe');
  const oldRedraw=body(id,'confirm');
  await act(id,'configure',{method:'edit'});
  assert.equal(card(id).description,undefined);
  assert.throws(()=>f.generator.action(oldRedraw),/image_plan_changed/);
  await act(id,'confirm');
  assert.equal(f.renders.length,1);
  const args=f.renders[0].env.arguments;
  assert.equal(args.mode,'edit');
  assert.equal(args.size,'960x1280');
  assert.equal(hash(readFileSync(args.references[0])),original.sha256);
});

async function pendingReference(t,{allowReview=true,readNative=directVision,sessions}={}){
  let lookup;
  const fixture=characterFixture(t,{caps:independent,readNative,sessions,
    runner:(env,{recoverOnly},done)=>recoverOnly&&lookup?lookup(env,done):{
      tool:env.tool,operationId:env.context.operationId,binding:env.context.binding,status:'pending',
      error:{code:'spark_image_status_unavailable'},
      generation:{provider:'spark',model:env.arguments.model,size:env.arguments.size,mode:'reference',
        seed:env.context.sparkSeed,status:'pending',taskId}}});
  const {f,act,turn,attach}=fixture;
  const id=await turn('参考角色外观，重新设计蹲姿动作',await attach());
  await act(id,'confirm',{allowReview});
  assert.equal(f.ops.get(id).imagePlan.canRecover,true,f.ops.get(id).error);
  return {...fixture,id,ready:(beforeReturn=()=>{})=>{lookup=async(env,done)=>{await beforeReturn();return done(env);};}};
}

test('manual lookup: a .107 reference receipt after restart reviews once and reports an incorrect pose before repair',async t=>{
  const failed={status:'failed',reason:'仍为跑步姿势',issues:['左腿腾空，没有下蹲'],suggestion:'双膝弯曲，双脚着地',
    checks:{...refChecks,action:'failed'}};
  const {f,id,body,ready}=await pendingReference(t,{
    readNative:async data=>visualResult(data.filename==='result.jpg'?failed:refPlan)});
  const slot=f.ops.get('chat-image-plan-'+id);
  delete slot.sessionId; // Old plans derive the session from the original request.
  f.ops.put(slot);
  await f.reopen();
  assert.equal(f.ops.get(id).imagePlan.canRecover,true);
  assert.equal(f.reads.length,1);
  ready();
  const expectedProject={...f.store.state(),revision:f.store.state().revision+2};
  f.change(expectedProject);
  const lookup=body(id,'recover',{expectedProject});
  await Promise.all([f.generator.action(lookup),f.generator.action(lookup)]);
  await f.generator.idle();
  const row=f.ops.get(id);
  assert.equal(row.visualReview.status,'failed',JSON.stringify(row.visualReview));
  assert.deepEqual(row.visualReview.checks,failed.checks);
  assert.equal(row.contextSelected,true);
  assert.equal(f.context.capture().file.path,row.artifact.path);
  assert.equal(row.visualReview.suggestion,failed.suggestion);
  assert.equal(row.imagePlan.canRepair,true);
  assert.equal(row.imagePlan.repairId,undefined);
  assert.deepEqual(f.reads.map(item=>item.filename),['source.jpg','result.jpg']);
  assert.match(f.reads[1].question,/蹲姿/);
  assert.deepEqual(f.reads[1].referenceImages[0].bytes,f.reads[0].bytes);
  assert.throws(()=>f.generator.action(body(id,'recover',{expectedProject})),/image_plan_changed/);
  await f.generator.action(lookup);
  await f.reopen();
  assert.deepEqual(f.renders.map(r=>r.opt.recoverOnly),[false,true,true]);
  assert.ok(f.renders.every(({env})=>env.context.operationId===id));
  assert.equal(f.reads.length,2);
});

test('manual lookup: a newer proposal or selection is never displaced by an older result',async t=>{
  for(const kind of ['selection','proposal']){
    const {f,id,act,ready}=await pendingReference(t);
    if(kind==='selection')f.context.selectFile(f.bind('另选图片.png'));
    else f.ops.put({kind:'tool',operation:'image_generate',id:'newer-image',projectId:f.projectId,
      status:'awaiting_confirmation'});
    const prior=f.context.capture();
    ready();
    await act(id,'recover');
    const row=f.ops.get(id);
    assert.equal(row.visualReview.status,'passed');
    assert.equal(row.contextSelected,false);
    assert.deepEqual(f.context.capture(),prior);
  }
});

test('manual lookup: a lost or narrowed grant, source, session, project or model keeps the result without sending a preview',async t=>{
  for(const reason of ['no-consent','declined','session','project','model','source','cancelled','revoked','card']){
    let sessionId='session-a';
    const {f,id,act,ready}=await pendingReference(t,{allowReview:reason!=='no-consent',
      ...reason==='session'&&{sessions:{scopeOf:()=>({sessionId})}}});
    if(reason==='card'){
      const row=f.ops.get(id);
      row.imagePlan.refs[0].sourceRequestId='changed';
      f.ops.put(row);
    }
    ready(()=>{
      const row=f.ops.get(id);
      if(reason==='session')sessionId='other';
      if(reason==='project')f.change({revision:f.store.state().revision+1});
      if(reason==='model')return f.pipeline.settings({revision:f.pipeline.preference().revision,provider:'ark'});
      if(reason==='source')f.ops.finish(row.requestId,{images:[]});
      if(reason==='cancelled')f.ops.finish(row.requestId,{status:'cancelled'});
      if(reason==='revoked')f.ops.put({...f.ops.get('chat-image-plan-'+id),allowReview:false});
    });
    await act(id,'recover',{allowReview:reason!=='declined',allowVision:true});
    const row=f.ops.get(id);
    assert.equal(row.status,'completed',reason);
    assert.equal(hash(readFileSync(row.artifact.path)),row.artifact.sha256);
    assert.equal(row.visualReview.status,'uncertain',reason);
    assert.match(row.visualReview.reason,/人工/);
    assert.deepEqual(f.reads.map(item=>item.filename),['source.jpg'],reason);
    assert.deepEqual(f.renders.map(r=>r.opt.recoverOnly),[false,true],reason);
  }
});

test('manual lookup: a project switch during review rejects a late verdict; restart cannot repeat a claimed review',async t=>{
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  const {f,id,body,ready}=await pendingReference(t,{readNative:async data=>{
    if(data.filename!=='result.jpg')return visualResult(refPlan);
    started.resolve();
    await release.promise;
    return visualResult(reviewed);
  }});
  ready();
  const lookup=body(id,'recover');
  await f.generator.action(lookup);
  await started.promise;
  const interrupted=f.ops.get(id);
  assert.equal(interrupted.phase,'reviewing');
  assert.equal(interrupted.status,'completed');
  await f.generator.action(lookup);
  assert.throws(()=>f.generator.action(body(id,'recover')),/image_plan_changed/);
  f.change({revision:f.store.state().revision+1});
  release.resolve();
  await f.generator.idle();
  assert.equal(f.ops.get(id).visualReview.status,'uncertain');
  f.ops.put(interrupted);
  await f.reopen();
  assert.equal(f.ops.get(id).visualReview.status,'uncertain');
  assert.equal(f.reads.length,2);
  assert.deepEqual(f.renders.map(r=>r.opt.recoverOnly),[false,true]);
});

function interruptedDownload(env,code='spark_image_download_timeout',status='downloading'){
  const {binding,operationId,sparkSeed}=env.context,{mode,size,model}=env.arguments;
  return {tool:env.tool,binding,operationId,status:'pending',stage:'awaiting_provider',error:{code},
    generation:{provider:'spark',model,size,mode,seed:sparkSeed,samplingSize:size,status,taskId,remoteCalls:1}};
}
async function downloadCard(t,options){
  const f=fixture(t,options);
  f.newTurn('画一张风景图',{sessionId:'s'});
  const {id}=await f.submit(create);
  return {f,id};
}

test('download / original character, pose and framing review runs once after a read timeout and a failed status check',async t=>{
  const seen=[];
  const {f,act,turn,attach}=characterFixture(t,{caps:independent,readNative:directVision,
    runner:(env,opt,done)=>{
      const attempt=seen.length;
      opt.onSparkProgress('downloading',{downloadedBytes:20+attempt*10,totalBytes:100,bytesPerSecond:10});
      seen.push(f.ops.get(env.context.operationId).imagePlan.download);
      if(!attempt)return interruptedDownload(env);
      if(attempt===1)return interruptedDownload(env,'spark_image_status_unavailable','pending');
      return done(env);
    }});
  const id=await turn('参考角色外观，重新设计蹲姿动作',await attach());
  await act(id,'confirm',{allowReview:true});
  const row=f.ops.get(id);
  assert.equal(row.status,'completed',row.error);
  assert.deepEqual(seen.map(step=>[step.attempt,step.downloadedBytes,step.totalBytes,step.bytesPerSecond]),[[0,20,100,10],[1,30,100,10],[2,40,100,10]]);
  assert.equal(row.imagePlan.download,undefined);
  assert.equal(row.error,undefined);
  assert.deepEqual(row.visualReview.checks,refChecks);
  assert.deepEqual(f.reads.map(v=>v.filename),['source.jpg','result.jpg']);
  assert.match(f.reads[1].question,/蹲姿/);
  assert.deepEqual(f.reads[1].referenceImages[0].bytes,f.reads[0].bytes);
  assert.deepEqual(f.renders.map(x=>x.opt.recoverOnly),[false,true,true]);
  assert.deepEqual(f.renders.map(x=>x.opt.downloadTaskId),[undefined,taskId,taskId]);
  for(const {env} of f.renders)assert.deepEqual(env,f.renders[0].env);
  f.renders[0].opt.onSparkProgress('downloading',{downloadedBytes:100,totalBytes:100,bytesPerSecond:10});
  await f.reopen();
  assert.deepEqual(f.ops.get(id),row);
  assert.equal(f.reads.length,2);
  assert.equal(f.renders.length,3);
});

for(const reason of ['spark_api_unavailable','spark_image_download_pending','spark_image_connect_timeout',
  'spark_image_network_interrupted','spark_image_service_unavailable','spark_image_download_timeout']){
  test('download / '+reason+' uses three extra reads across restarts; one explicit recovery after exhaustion',async t=>{
    let ready=false;
    const {f,id}=await downloadCard(t,{runner:(env,opt,done)=>ready?done(env):interruptedDownload(env,reason)});
    const row=await f.confirm(id);
    assert.equal(row.status,'pending',row.error);
    assert.equal(row.imagePlan.canRecover,true);
    assert.deepEqual(row.imagePlan.download,{state:'manual',reason,attempt:3});
    assert.equal(row.generation.taskId,taskId);
    assert.deepEqual(f.renders.map(x=>x.opt.recoverOnly),[false,true,true,true]);
    await f.reopen();await f.reopen();
    assert.equal(f.renders.length,4);
    assert.equal(f.plans.length,1);assert.equal(f.reads.length,0);
    const failed=await f.confirm(id,{action:'recover',actionId:'one-more'});
    assert.equal(failed.imagePlan.canRecover,true);
    assert.equal(failed.imagePlan.download.attempt,3);
    assert.equal(f.renders.length,5);
    ready=true;
    const body=f.body(id,{action:'recover',actionId:'finish'});
    await Promise.all([f.generator.action(body),f.generator.action(body)]);
    await f.generator.idle();
    const finished=f.ops.get(id);
    assert.equal(finished.status,'completed',finished.error);
    assert.equal(finished.visualReview.status,'passed');
    assert.equal(finished.imagePlan.download,undefined);
    assert.deepEqual(f.renders.map(x=>x.opt.recoverOnly),[false,true,true,true,true,true]);
    assert.equal(f.reads.length,1);
    assert.equal(f.plans.length,1);
  });
}

test('download / no grant or explicit decline on receipt retrieval never triggers review',async t=>{
  for(const initial of [false,true]){
    let ready=false;
    const {f,id}=await downloadCard(t,{runner:(env,opt,done)=>ready||(!initial&&opt.recoverOnly)?done(env):interruptedDownload(env)});
    let row=await f.confirm(id,{allowReview:initial});
    if(initial){
      ready=true;
      row=await f.confirm(id,{actionId:'decline',action:'recover',allowReview:false});
    }
    assert.equal(row.status,'completed',row.error);
    assert.equal(row.visualReview.status,'uncertain');
    assert.equal(f.reads.length,0);
  }
});

test('download / progress alone, non-download errors and non-temporary failures never authorize a retry',async t=>{
  for(const fault of ['queued','submitted','uploading','running','spark_api_unauthorized','spark_api_forbidden',
    'spark_api_rate_limited','spark_image_output_mismatch','spark_image_receipt_mismatch','bad stage','wrong sampling']){
    const early=['queued','submitted','uploading','running'].includes(fault);
    const {f,id}=await downloadCard(t,{runner:(env,opt)=>{
      opt.onSparkProgress('downloading',{downloadedBytes:100,totalBytes:100,bytesPerSecond:1});
      const result=interruptedDownload(env,fault.startsWith('spark_')?fault:'spark_api_unavailable',early?fault:'downloading');
      if(fault==='spark_image_output_mismatch'){result.status='failed';result.generation.status='succeeded';}
      if(fault==='bad stage')result.stage='submitting_spark';
      if(fault==='wrong sampling')result.generation.samplingSize='2048x2048';
      return result;
    }});
    const row=await f.confirm(id);
    assert.equal(row.artifact,undefined);
    assert.equal(f.renders.length,1,fault);
    assert.equal(f.reads.length,0);
    if(early)assert.equal(row.imagePlan.download,undefined);
    else{
      await f.reopen();
      assert.equal(f.renders.length,1,fault);
    }
  }
});

test('download / interrupted retry survives restart, spends only the remaining allowance and never re-sends a preview',async t=>{
  for(const resume of ['complete','exhausted']){
    const accepted=Promise.withResolvers();
    const {f,id}=await downloadCard(t,{runner:async(env,opt,done)=>{
      if(!opt.recoverOnly)return interruptedDownload(env);
      if(f.renders.length===2){
        accepted.resolve();
        await new Promise(resolve=>opt.signal.addEventListener('abort',resolve,{once:true}));
        throw Error('image_executor_interrupted');
      }
      return resume==='complete'?done(env):interruptedDownload(env);
    }});
    const request=f.body(id);
    await f.generator.action(request);
    await accepted.promise;
    const record=f.ops.get(id);
    assert.equal(record.imagePlan.canRecover,false);
    assert.equal(record.downloadRetry.attempt,1);
    assert.equal(record.imagePlan.download.state,'downloading');
    await f.generator.action(request);
    await f.generator.recover();
    assert.throws(()=>f.generator.action(f.body(id,{action:'recover',actionId:'illegal'})),/image_plan_changed/);
    assert.equal(f.renders.length,2);
    await f.reopen();await f.reopen();
    const result=f.ops.get(id);
    if(resume==='complete'){
      assert.equal(result.status,'completed',result.error);
      assert.equal(result.visualReview.status,'uncertain');
      assert.equal(f.renders.length,3);
    }else{
      assert.equal(result.imagePlan.canRecover,true);
      assert.equal(result.imagePlan.download.attempt,3);
      assert.equal(f.renders.length,4);
    }
    assert.equal(f.plans.length,1);assert.equal(f.reads.length,0);
    for(const {env,opt} of f.renders.slice(1)){
      assert.equal(opt.recoverOnly,true);assert.equal(opt.downloadTaskId,taskId);
      assert.deepEqual(env,f.renders[0].env);
    }
  }
});

test('download / .107 pending records without a counter recover only the original job; permanent failures stay manual',async t=>{
  for(const reason of ['spark_api_unavailable','spark_api_forbidden']){
    let previous=true;
    const {f,id}=await downloadCard(t,{runner:(env,opt,done)=>previous?
      interruptedDownload(env,'spark_image_status_unavailable','pending'):done(env)});
    const old=await f.confirm(id);
    old.generation.status='downloading';old.error=reason;
    assert.equal(old.downloadRetry,undefined);
    f.ops.put(old);
    previous=false;
    await f.reopen();await f.reopen();
    const result=f.ops.get(id);
    if(reason==='spark_api_unavailable'){
      assert.equal(result.status,'completed',result.error);
      assert.equal(result.visualReview.status,'uncertain');
      assert.equal(f.renders[1].opt.downloadTaskId,taskId);
      assert.deepEqual(f.renders.map(x=>x.opt.recoverOnly),[false,true]);
    }else{
      assert.equal(f.renders.length,1);
      assert.equal(result.imagePlan.canRecover,true);
    }
    assert.equal(f.reads.length,0);
  }
});

test('download / a change of project, original request, account or task ends the loop; no new dispatch or review',async t=>{
  for(const fault of ['project','account','revoked','request','job','size','hash','permission','grant']){
    let identity='initial';
    const {f,id}=await downloadCard(t,{sparkIdentity:()=>identity,runner:(env,opt,done)=>{
      if(!opt.recoverOnly){
        if(fault==='project')f.change({revision:f.store.state().revision+1});
        if(fault==='account')identity='other';
        if(fault==='revoked'||fault==='request'){
          const slot=f.ops.get('chat-image-plan-'+id);
          if(fault==='revoked')slot.revoked=true;
          else slot.envelope.arguments.prompt='different';
          f.ops.put(slot);
        }
        return interruptedDownload(env);
      }
      if(fault==='grant'){
        const slot=f.ops.get('chat-image-plan-'+id);
        slot.allowReview=false;
        f.ops.put(slot);
        return done(env);
      }
      const response=interruptedDownload(env);
      if(fault==='job')response.generation.taskId='h3-image-'+'b'.repeat(32);
      if(fault==='size')response.generation.size='2048x2048';
      if(fault==='hash'){
        response.status='failed';response.generation.status='succeeded';
        response.error.code='spark_image_output_mismatch';
      }
      if(fault==='permission')response.error.code='spark_api_forbidden';
      return response;
    }});
    const row=await f.confirm(id);
    if(fault==='grant'){
      assert.equal(row.status,'completed',row.error);
      assert.equal(row.visualReview.status,'uncertain');
    }else{
      assert.equal(row.artifact,undefined);
      assert.equal(row.imagePlan.canRecover,true);
      assert.equal(row.imagePlan.download.state,'manual');
      if(fault==='hash')assert.equal(row.error,'spark_image_output_mismatch');
    }
    assert.equal(row.generation.taskId,taskId);
    const count=['project','account','revoked','request'].includes(fault)?1:2;
    await f.reopen();
    assert.equal(f.renders.length,count,fault);
    assert.equal(f.renders.filter(r=>!r.opt.recoverOnly).length,1);
    assert.equal(f.reads.length,0);
  }
});

test('download / real executor guard rejects an absent, uploading or unrelated journal before accessing any transport',async t=>{
  const {f,id}=await downloadCard(t,{runner:env=>interruptedDownload(env,'spark_api_forbidden')});
  await f.confirm(id);
  const {env}=f.renders[0];
  const path=join(env.context.stateDir,id);
  mkdirSync(path,{recursive:true});
  for(const fault of ['missing','submitting_spark','prepared','project','job','calls']){
    const saved=interruptedDownload(env);
    if(fault==='submitting_spark'||fault==='prepared')saved.stage=fault;
    if(fault==='project')saved.binding={...saved.binding,projectId:'another'};
    if(fault==='job')saved.generation.taskId='h3-image-'+'b'.repeat(32);
    if(fault==='calls')saved.generation.remoteCalls=0;
    if(fault!=='missing')writeFileSync(join(path,'operation.json'),JSON.stringify(saved));
    assert.throws(()=>runImageGenerator(env,{recoverOnly:true,downloadTaskId:taskId}),/spark_image_receipt_mismatch/);
  }
});

test('download / an interrupted progress notification without a job or receipt cannot leave a live transfer on restart',async t=>{
  const {f,id}=await downloadCard(t,{runner:env=>interruptedDownload(env,'spark_api_forbidden')});
  const row=await f.confirm(id);
  delete row.downloadRetry;delete row.generation.taskId;delete row.error;
  row.status='running';row.generation.status='submitted';
  row.imagePlan.canRecover=false;
  row.imagePlan.download={state:'downloading',attempt:0,downloadedBytes:25,totalBytes:100,bytesPerSecond:5};
  f.ops.put(row);
  await f.reopen();
  assert.equal(f.ops.get(id).status,'unknown');
  assert.equal(f.ops.get(id).imagePlan.download,undefined);
  assert.equal(f.renders.length,1);
});

test('download / a newer on-disk receipt supersedes the previous timeout and never replays a permanent failure',async t=>{
  for(const fault of ['first','hash','forbidden','mismatch','other-job','other-project','submitting_spark']){
    const {f,id}=await downloadCard(t,{runner:(env,opt,done)=>opt.recoverOnly?done(env):
      interruptedDownload(env,'spark_api_forbidden')});
    const row=await f.confirm(id),{env}=f.renders[0];
    const saved=interruptedDownload(env);
    const path=join(env.context.stateDir,id);
    mkdirSync(path,{recursive:true});
    if(fault==='first'){
      delete row.downloadRetry;delete row.generation.taskId;
      row.generation.status='submitted';row.status='running';
    }else{
      row.downloadRetry.manual=false;row.downloadRetry.attempt=1;
      row.downloadRetry.reason='spark_image_download_timeout';
      if(fault==='hash'){
        saved.generation.status='succeeded';saved.status='failed';saved.error.code='spark_image_output_mismatch';
      }
      if(fault==='forbidden')saved.error.code='spark_api_forbidden';
      if(fault==='mismatch'){saved.error.code='spark_image_receipt_mismatch';saved.status='unknown';saved.stage='unknown';}
      if(fault==='other-job')saved.generation.taskId='h3-image-'+'b'.repeat(32);
      if(fault==='other-project')saved.binding={...saved.binding,projectId:'other'};
      if(fault==='submitting_spark')saved.stage='submitting_spark';
    }
    delete row.error;
    row.imagePlan.download={state:'downloading',attempt:row.downloadRetry?.attempt??0};
    row.imagePlan.canRecover=false;
    writeFileSync(join(path,'operation.json'),JSON.stringify(saved));
    f.ops.put(row);
    await f.reopen();await f.reopen();
    const result=f.ops.get(id);
    if(fault==='first'){
      assert.equal(result.status,'completed',result.error);
      assert.equal(result.visualReview.status,'uncertain');
      assert.equal(f.renders[1].opt.downloadTaskId,taskId);
      assert.deepEqual(f.renders.map(x=>x.opt.recoverOnly),[false,true]);
    }else{
      assert.equal(f.renders.length,1,fault);
      assert.equal(result.imagePlan.canRecover,true);
      assert.equal(result.imagePlan.download.state,'manual');
      assert.equal(result.error,['hash','forbidden'].includes(fault)?saved.error.code:'spark_image_receipt_mismatch');
    }
    assert.equal(f.reads.length,0);
  }
});

test('download / progress and an old pending response cannot reinstate revoked preview consent',async t=>{
  const {f,id}=await downloadCard(t,{runner:(env,opt,done)=>{
    if(opt.recoverOnly)return done(env);
    const row=f.ops.get(id);
    row.imagePlan.allowReview=false;
    f.ops.put(row);
    opt.onSparkProgress('downloading',{downloadedBytes:1,totalBytes:4,bytesPerSecond:2});
    return interruptedDownload(env);
  }});
  const row=await f.confirm(id);
  assert.equal(row.status,'completed',row.error);
  assert.equal(row.imagePlan.allowReview,false);
  assert.equal(row.visualReview.status,'uncertain');
  assert.equal(f.reads.length,0);
});

test('download / a verified unknown receipt keeps the exact permanent reason and expired jobs offer no further lookup',async t=>{
  for(const code of ['spark_api_expired','spark_api_conflict','spark_api_invalid_response','spark_image_receipt_mismatch']){
    const {f,id}=await downloadCard(t,{runner:(env,opt)=>{
      if(!opt.recoverOnly)return interruptedDownload(env);
      return {...interruptedDownload(env,code,'unknown'),status:'unknown',stage:'unknown'};
    }});
    const row=await f.confirm(id);
    assert.equal(row.status,'unknown');
    assert.equal(row.error,code);
    assert.equal(row.imagePlan.download.reason,code);
    assert.equal(row.imagePlan.canRecover,code!=='spark_api_expired');
    if(code==='spark_api_expired')assert.throws(()=>f.generator.action(f.body(id,{action:'recover',actionId:'expired'})),/image_plan_changed/);
    await f.reopen();
    assert.deepEqual(f.renders.map(x=>x.opt.recoverOnly),[false,true]);
    assert.equal(f.reads.length,0);
  }
});

// Model a restart after a volume was reattached. Change only the disposable
// fixture's historical device numbers, never the live file identities.
function oldDevice(f,...ids){
  for(const id of ids){
    const saved=f.ops.get('chat-image-plan-'+id);
    saved.directoryProof[0]+=4;
    f.ops.put(saved);
  }
}
const askPose='帮我再生成一个蹲着射箭的动作，保持原角色的外观和服装不变。';
async function remountedCharacter(t,legacy=true){
  const fx=await runningCharacter(t,{legacy});
  const {f,settings,body,act,turn,card,id}=fx;
  settings.readNative=async()=>visualResult(editBow);
  const {operationId:repair}=await f.generator.action(body(id,'repair',{allowVision:true,allowGeneration:true,
    allowReview:false,modelRevision:card(id).modelRevision}));
  await f.generator.idle();
  assert.equal(f.ops.get(repair).status,'completed');
  // The historical repair bound its parent by operation ID, path and
  // hash. Only that parent stored the full version of this file.
  const oldRepair=f.ops.get('chat-image-plan-'+repair);
  delete oldRepair.refs[0].version;
  delete oldRepair.refs[0].bytes;
  f.ops.put(oldRepair);
  if(legacy)as107(f,repair);
  // The .107 tool chose the most recent repair for the old squat.
  const last=await turn('就用上一张，改成蹲着射箭的动作',undefined,'session-a',follow('旧蹲姿.png',{continuity:'pose'}));
  await act(last,'confirm');
  assert.equal(f.ops.get(last).status,'completed',f.ops.get(last).error);
  assert.equal(f.renders[2].env.arguments.references[0],f.ops.get(repair).artifact.path);
  if(legacy)as107(f,last);
  oldDevice(f,id,repair,last);
  await f.reopen();
  settings.readNative=async data=>visualResult(data.filename==='result.jpg'?reviewed:kneelPlan);
  return {...fx,repair,last};
}

for(const legacy of [true,false]){
  test('remount / '+(legacy?'.107':'.108')+' original → running → repair → old squat → new pose → local edit → pose',async t=>{
    const {f,settings,original,turn,act,card,id,repair,last}=await remountedCharacter(t,legacy);
    const history=()=>[id,repair,last].map(key=>[f.ops.get(key),f.ops.get('chat-image-plan-'+key)]);
    const before=history();
    const next=await turn(askPose,undefined,'session-a',follow('新蹲姿.png',{continuity:'pose'}));
    assert.equal(f.ops.get(next).status,'awaiting_confirmation',f.ops.get(next).error);
    assert.equal(card(next).referenceChoice,'original');
    assert.equal(card(next).refs[0].id,original.id);
    assert.equal(card(next).refs[0].sourceRequestId,f.ops.get(id).requestId);
    assert.deepEqual(card(next).roles,['角色外观']);
    assert.deepEqual([f.reads.length,f.renders.length],[3,3]);
    await f.reopen();
    await act(next,'confirm',{allowReview:true});
    const out=f.ops.get(next);
    assert.equal(out.status,'completed',out.error);
    assert.deepEqual(out.visualReview.checks,refChecks);
    assert.equal(f.renders[3].env.arguments.prompt,kneelPlan.prompts[0]);
    assert.equal(hash(readFileSync(f.renders[3].env.arguments.references[0])),original.sha256);
    assert.deepEqual(f.reads[3].bytes,f.reads[0].bytes);
    assert.deepEqual(f.reads[4].referenceImages[0].bytes,f.reads[0].bytes);
    assert.deepEqual(history(),before);
    await f.reopen();
    settings.readNative=async()=>visualResult(editBow);
    const editId=await turn('这张只修一下弓弦',undefined,'session-a',follow('局部.png',{continuity:'local'}));
    assert.equal(card(editId)?.referenceChoice,'current',f.ops.get(editId).error);
    await act(editId,'confirm');
    assert.deepEqual(f.renders[4].env.arguments.references,[out.artifact.path]);
    await f.reopen();
    const again=await turn('换个向左跳跃的动作',undefined,'session-a',follow('跳跃.png',{continuity:'pose'}));
    assert.equal(card(again)?.refs[0].id,original.id,f.ops.get(again).error);
    assert.deepEqual(history(),before);
    assert.equal(f.renders.length,5);
  });
}

test('remount / changed directory, missing authorization and broken ordered receipts return specific tool advice before analysis',async t=>{
  const {f,id,repair,last,row}=await remountedCharacter(t);
  const first='chat-image-plan-'+id;
  const directory='image_reference_directory_unverified',history='image_reference_history_unverified';
  const cases=[
    [first,p=>p.directoryProof[1]++,directory],
    [first,p=>p.directoryProof[2]++,directory],
    [first,p=>p.directoryProof[0]=null,directory],
    [first,p=>delete p.directoryProof,directory],
    [first,p=>p.workspace=join(f.cwd,'other'),directory],
    [first,p=>p.projectId='another',history],
    [first,p=>p.allowVision=false,history],
    [first,p=>p.method='redraw',history],
    [first,p=>delete p.refs[0].version,history],
    [first,p=>p.envelope.context.expectedReferenceHashes={},history],
    [first,p=>p.refs[0].sourceRequestId='unknown',history],
    [id,r=>r.imagePlan.revoked=true,history],
    [id,r=>delete r.file,history],
    [id,r=>delete r.generation.taskId,history],
    [id,r=>r.inputs=[],history],
    [id,r=>r.inputs[0].sha256='f'.repeat(64),history],
    [repair,r=>r.inputs[0].path=f.ops.get(last).artifact.path,history],
    [repair,r=>r.imagePlan.allowVision=false,history],
    [repair,r=>delete r.artifact.version,history],
    [row.requestId,r=>r.sessionId='another',history],
    [row.requestId,r=>r.deliveryRef={id:'private'},history],
    [row.requestId,r=>r.images=[],history],
    [row.requestId,r=>r.images[0].id='other',history],
  ];
  for(const [key,change,code] of cases){
    const prior=f.ops.get(key),bad=structuredClone(prior);
    change(bad);f.ops.put(bad);
    f.newTurn(askPose,{sessionId:'session-a'});
    const result=await f.submit(follow('新动作.png',{continuity:'pose'}));
    assert.equal(result.status,'failed',String(change));
    assert.equal(result.error,code,String(change));
    assert.equal(result.phase,'preparing');
    assert.match(result.message,code===directory?/目录/:/历史图片/);
    assert.doesNotMatch(result.message,/上传|image_reference_|\.png/);
    f.ops.put(prior);
  }
  await f.reopen();
  assert.deepEqual([f.reads.length,f.renders.length],[3,3]);
});

function replaceSameBytes(path){
  const temp=path+'.new';
  writeFileSync(temp,readFileSync(path),{flag:'wx'});
  renameSync(temp,path);
}

test('remount / old staged file, intermediate and current results must still be the same files, even at the same hash',async t=>{
  for(const target of ['staged','running','repair','current','missing','symlink','upload']){
    const {f,id,repair,last,original}=await remountedCharacter(t);
    const staged=f.ops.get('chat-image-plan-'+id).refs[0].path;
    const path=target==='staged'?staged:f.ops.get(target==='current'?last:target==='running'?id:repair).artifact.path;
    if(target==='missing')rmSync(path);
    else if(target==='symlink'){
      renameSync(path,path+'.moved');symlinkSync(path+'.moved',path);
    }else if(target==='upload')f.ops.db.prepare('UPDATE project_chat_image SET data=? WHERE id=?').run(png(),original.id);
    else replaceSameBytes(path);
    f.newTurn(askPose,{sessionId:'session-a'});
    const result=await f.submit(follow('新动作.png',{continuity:'pose'}));
    assert.equal(result.status,'failed',target);
    assert.equal(result.error,'image_reference_file_changed',target);
    assert.match(result.message,/缺失或发生变化/);
    assert.deepEqual([f.reads.length,f.renders.length],[3,3]);
  }
});

test('remount / preview, confirmation, same-session changes and async planning all revalidate the old files',async t=>{
  const {f,settings,body,turn,card,original,id,repair}=await remountedCharacter(t);
  const next=await turn(askPose,undefined,'session-a',follow('新姿态.png',{continuity:'pose'}));
  assert.equal(card(next).refs[0].id,original.id);
  const before=f.ops.get('chat-image-plan-'+id);
  f.ops.put({...before,allowVision:false});
  assert.throws(()=>f.generator.action(body(next,'confirm')),/image_reference_history_unverified/);
  f.ops.put(before);
  assert.deepEqual([f.reads.length,f.renders.length],[3,3]);
  settings.readNative=async()=>{
    replaceSameBytes(f.ops.get(repair).artifact.path);
    return visualResult(kneelPlan);
  };
  await f.generator.action(body(next,'confirm'));
  await f.generator.idle();
  assert.equal(f.ops.get(next).status,'failed');
  assert.equal(f.ops.get(next).error,'image_reference_file_changed');
  assert.deepEqual([f.reads.length,f.renders.length],[4,3]);
  await f.reopen();
  assert.throws(()=>f.generator.action(body(next,'confirm')),/image_reference_file_changed/);
  assert.deepEqual([f.reads.length,f.renders.length],[4,3]);
});

test('remount / old pending .108 card is still scoped to the same session and origin, including later poses',async t=>{
  const {f,settings,turn,act,card,original,id}=await runningCharacter(t);
  const next=await turn(askPose,undefined,'session-a',follow('蹲姿.png',{continuity:'pose'}));
  oldDevice(f,id,next);
  await f.reopen();
  const old=f.ops.get('chat-image-plan-'+id);
  settings.readNative=async data=>visualResult(data.filename==='result.jpg'?reviewed:kneelPlan);
  settings.runner=(env,opt,done)=>opt.recoverOnly?done(env):interruptedDownload(env);
  await act(next,'confirm',{allowReview:true});
  assert.equal(f.ops.get(next).status,'completed',f.ops.get(next).error);
  assert.equal(f.ops.get(next).visualReview.status,'passed');
  assert.deepEqual(f.renders.map(r=>r.opt.recoverOnly),[false,false,true]);
  assert.equal(hash(readFileSync(f.renders[1].env.arguments.references[0])),original.sha256);
  assert.equal(card(next).referenceChoice,'original');
  assert.deepEqual(f.ops.get('chat-image-plan-'+id),old);
  f.ops.put({...old,allowVision:false});
  const denied=await turn('换成起跳的姿势',undefined,'session-a',follow('跳.png',{continuity:'pose'}));
  assert.equal(f.ops.get(denied).error,'image_reference_history_unverified');
  assert.deepEqual([f.reads.length,f.renders.length],[3,3]);
});

test('remount / inconclusive reads and summarized receipts do not suggest replacing a file or resending a job',t=>{
  const f=fixture(t);
  for(const code of ['EACCES','EIO','SQLITE_BUSY']){
    const error=referenceReadError(Object.assign(Error('private read failed'),{code}));
    assert.equal(error.message,'image_reference_history_unverified');
  }
  for(const [i,extra] of [{receipt:{id:'test'}},{generation:{requestId:'test'}},{artifact:{path:'test'}}].entries()){
    f.ops.put({id:'image-'+String(i).repeat(40),kind:'tool',operation:'image_generate',projectId:f.projectId,
      status:'failed',phase:'preparing',error:'image_reference_changed',...extra});
  }
  const views=f.store.imageGenerationViews(f.projectId,3);
  assert.equal(views.length,3);
  for(const row of views){
    assert.equal(row.hasImageSubmission,true);
    assert.equal(row.receipt,undefined);
    assert.doesNotMatch(imageReferenceNotice(row),/重新发送|缺失|发生变化/);
  }
});

test('remount / replay of an old preflight failure is neutral and read-only, a new turn can use the original',async t=>{
  const {f,original,turn,card}=await runningCharacter(t,{legacy:true});
  const prior=f.newTurn(askPose,{sessionId:'session-a'});
  const failed={id:'image-'+'d'.repeat(40),kind:'tool',operation:'image_generate',tool:'image_generate',
    requestId:prior.id,projectId:f.projectId,workspace:f.cwd,createdAt:Date.now(),
    status:'failed',phase:'preparing',error:'image_reference_changed'};
  f.ops.put(failed);
  await f.reopen();
  const result=await f.submit(follow('不应重新提交.png',{continuity:'pose'}));
  assert.match(result.message,/原对话.*重新发送需求/);
  assert.doesNotMatch(result.message,/缺失|发生变化|重新上传/);
  assert.deepEqual(f.ops.get(failed.id),failed);
  assert.equal(f.store.imageGenerationViews(f.projectId,1)[0].phase,'preparing');
  const next=await turn(askPose,undefined,'session-a',follow('发起新需求.png',{continuity:'pose'}));
  assert.equal(card(next).refs[0].id,original.id);
  assert.deepEqual([f.reads.length,f.renders.length],[1,1]);
  assert.deepEqual(f.ops.get(failed.id),failed);
});

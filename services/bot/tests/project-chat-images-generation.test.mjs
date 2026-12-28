import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,writeFileSync,readFileSync,readdirSync,rmSync,realpathSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Operations} from '../operations.mjs';
import {ProjectStore} from '../projects/store.mjs';
import {createWorkContext} from '../desktop/context.mjs';
import {createImageGenerator,checkedMediaFile} from '../images/generator.mjs';
import {createStaticImagePipeline} from '../images/static-image-pipeline.mjs';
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
  const projects={state:()=>state,store,saveContext:()=>{}};
  const reads=[],renders=[],plans=[];
  const plan=(count=1)=>({intent:count?'edit':'create',textMode:'add',prompts:[prompt],
    roles:Array.from({length:count},(_,i)=>i?'借鉴配色':'修改目标'),copy:'夏日柚子',keep:'饮料罐'});
  const pipeline=createStaticImagePipeline({ops,home,models:{activeRef:()=>({id:'chatgpt',model:'fixture-vision'})},
    sparkIdentity:overrides.sparkIdentity??(()=> 'private-spark-identity'),arkIdentity:()=> 'private-ark-identity',
    readH3Image:async()=>overrides.caps??caps,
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
    g=createImageGenerator({home,ops,context,projects,getRequest:()=>request,pipeline,retryDelayMs:1,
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
  assert.throws(()=>f.generator.action(body),/image_reference_changed/);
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
  f.pipeline.settings({provider:'ark',revision:'initial'});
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
    f.pipeline.settings({provider:'ark',revision:'initial'});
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
  f.pipeline.settings({provider:'ark',revision:'initial'});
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

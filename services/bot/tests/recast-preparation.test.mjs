import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {Operations} from '../operations.mjs';
import {uploadProjectAsset} from '../projects/assets.mjs';
import {ProjectService} from '../projects/service.mjs';
import {ProjectStore} from '../projects/store.mjs';
import {TaskManager} from '../tasks/manager.mjs';
import {createRecastFrameTool,prepareRecastStoryboard} from '../tasks/recast-preparation.mjs';
import {createRecastFrames} from '../tasks/recast-frames.mjs';
import {recastStoryboard} from '../tasks/recast-storyboard.mjs';
import {buildConversationSpec} from '../web/workbench-conversation-spec.mjs';

const shots=[
  {shotId:'S02',frameIndex:73,portrait:'before',purpose:'wardrobe'},
  {shotId:'S04',frameIndex:195,portrait:'before',purpose:'state'},
  {shotId:'S05',frameIndex:275,portrait:'before',purpose:'state'},
  {shotId:'S06',frameIndex:315,portrait:'after',purpose:'wardrobe'},
];

test('fixed preparation binds registered originals once, blocks obsolete plans, and leaves video idle',async t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-fixed-prepare-'))), workspace=join(home,'work');
  mkdirSync(workspace);
  const ops=new Operations({home,workspace});
  const tasks=new TaskManager({ops,home,workspace});
  t.after(async()=>{await tasks.close();ops.close();rmSync(home,{recursive:true,force:true});});
  const store=new ProjectStore({ops,home,workspace});
  const projects=new ProjectService({store,ops});
  const film=store.mutate({action:'create',actionId:'new-film',name:'模板复用',directory:workspace,sceneId:'film'}).result;
  store.select({actionId:'enter-film',projectId:film.id,focus:'work',revision:store.state().revision});
  const expectedProject={projectId:film.id,revision:store.state().revision};
  const input={expectedProject};
  const image=Buffer.from('89504e470d0a1a0a01020304','hex');
  const mp4=Buffer.from('000000186674797069736f6d00000000','hex');
  async function upload(slot,filename,raw){
    return uploadProjectAsset({projects,requests:{exclusive:fn=>fn()}},{projectId:film.id,slot,filename,stream:Readable.from([raw])});
  }
  await assert.rejects(prepareRecastStoryboard(tasks,projects,input,recastStoryboard),/recast_input_unavailable/);
  await upload('template','template.mp4',mp4);await upload('before','old.png',image);await upload('after','new.png',image);
  const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
  const timelinePath='analysis/timeline.json',version='fixed06-0123456789abcdef';
  const canonical='analysis/recast-storyboard.json', firstFrame={path:'analysis/test.png',sha256:hash(image)};
  let runs=0;
  async function render({args}){
    ++runs; await delay(20);
    assert.deepEqual(args,{template:'inputs/template.mp4',before:'inputs/before-old.png',after:'inputs/after-new.png'});
    mkdirSync(join(workspace,'analysis'));writeFileSync(join(workspace,firstFrame.path),image);
    writeFileSync(join(workspace,timelinePath),JSON.stringify({kind:'film_edit_v1',version,firstFrames:{S01:firstFrame},
      audio:'mute',segments:[{shot:'S01',inFrame:0,outFrame:24,source:{shotId:'S01'}}]}));
    const shot={id:'S01',kind:'generate',firstFrame,model:'minimax-h3-veda',outputDir:'exports/S01',prompt:'眨眼',duration:4};
    writeFileSync(join(workspace,canonical),JSON.stringify({kind:'recast_storyboard_v1',version,target:{duration:1,width:96,height:64,fps:24},
      timelinePath,exportPath:'exports/confirmed.mp4',shots:[shot],previews:[{id:'S01',path:firstFrame.path}]}));
    return {stage:'ready',version};
  }
  const prepare=()=>prepareRecastStoryboard(tasks,projects,input,recastStoryboard,render);
  const [first,second]=await Promise.all([prepare(),prepare()]);
  assert.equal(first.stage,'ready');assert.deepEqual(first,second);
  assert.equal(runs,1);assert.equal((await prepare()).manifestSha256,first.manifestSha256);assert.equal(runs,1);
  assert.equal(store.context(film.id).project.recastMode,'fixed-template');
  assert.equal(ops.db.prepare('SELECT count(*) AS n FROM background_task').get().n,0);
  const timeline=readFileSync(join(workspace,timelinePath));
  writeFileSync(join(workspace,timelinePath),Buffer.concat([timeline,Buffer.from(' ')]));
  await assert.rejects(recastStoryboard(tasks,projects,{...input,manifestSha256:first.manifestSha256},{confirm:true}),/recast_storyboard_changed/);
  writeFileSync(join(workspace,timelinePath),timeline);
  await upload('after','changed.png',image);
  assert.equal((await recastStoryboard(tasks,projects,input)).stage,'unprepared');
  await assert.rejects(recastStoryboard(tasks,projects,{...input,manifestSha256:first.manifestSha256},{confirm:true}),/recast_storyboard_changed/);
  const unknown=async()=>({stage:'unsupported_template'});
  const analysis=await prepareRecastStoryboard(tasks,projects,input,recastStoryboard,unknown);
  assert.deepEqual(analysis,{stage:'unsupported_template',projectId:film.id,inputPaths:{
    template:'inputs/template.mp4',before:'inputs/before-old.png',after:'inputs/after-changed.png',
  }});
  // Continue from registered inputs without a form, re-upload or second recognition.
  assert.deepEqual(await prepareRecastStoryboard(tasks,projects,input,recastStoryboard,
    async()=>assert.fail('the existing template receipt must be reused')),analysis);
  const missing=await recastStoryboard(tasks,projects,input);
  assert.equal(missing.stage,'missing');
  assert.ok(missing.needsAnalysis);
  await assert.rejects(recastStoryboard(tasks,projects,{...input,manifestSha256:first.manifestSha256},{confirm:true}),/recast_storyboard_changed/);
  const request={binding:{...expectedProject,focus:'work'},modelProviderRef:{id:'test-vision'}};
  const select=createRecastFrameTool({tasks,projects,getRequest:()=>request})[3];
  tasks.recastFrame=async (selection,shot,{check})=>{
    check();
    assert.deepEqual(selection.providerRef,request.modelProviderRef);
    assert.equal(selection.args.before,'inputs/before-old.png');
    return {stage:'ready',...shot};
  };
  const custom={shotId:'S09',frameIndex:77,portrait:'after',purpose:'wardrobe'};
  for(const change of [{model:'other'},{portrait:'template'},{purpose:'other'},{portrait:undefined},
      {purpose:undefined},{references:['inputs/other.png']},{prompt:'other'}]){
    await assert.rejects(select({...custom,...change}),/invalid_recast_frame/);
  }
  assert.deepEqual(await select(custom),{stage:'ready',...custom});
  await upload('template','new.mp4',mp4);
  await assert.rejects(select(custom),/invalid_recast_frame/);
  const activeShots=[];
  const gate=Promise.withResolvers();
  tasks.recastFrame=async (selection,shot,{check})=>{
    check();
    activeShots.push(shot.shotId);
    await gate.promise;
    return {stage:'ready',...shot,label:shot.shotId,motionPrompt:'根据本镜拟定动作'};
  };
  const discover=async (selection,extra)=>{
    if(!extra)return {stage:'needs_images',shots};
    assert.equal(extra[0],'--images-json');
    assert.deepEqual(JSON.parse(extra[1]).map(({label,motionPrompt,...frame})=>frame),shots);
    return {stage:'ready',version,manifestPath:canonical};
  };
  const start=()=>prepareRecastStoryboard(tasks,projects,input,recastStoryboard,discover);
  assert.equal((await start()).stage,'preparing');
  assert.equal((await start()).shotId,'S02');
  await assert.rejects(recastStoryboard(tasks,projects,{...input,manifestSha256:first.manifestSha256},{confirm:true}),/recast_storyboard_changed/);
  gate.resolve();
  await delay(0);
  assert.equal((await recastStoryboard(tasks,projects,input)).stage,'ready');
  assert.deepEqual(activeShots,['S02','S04','S05','S06']);
  assert.equal((await start()).stage,'ready');
  assert.equal(activeShots.length,4);
  assert.equal(ops.db.prepare('SELECT count(*) AS n FROM background_task').get().n,0);
});

test('each recast frame reads the current scene and edits only the original portrait, reusing its job on resume',async t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-recast-frame-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const root=join(home,'work');
  mkdirSync(root);
  const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
  const selection={root,projectId:'P',key:'template-a',providerRef:{id:'visual'}};
  const calls=[],reads=[],questions=[];
  const opts={home,pollMs:1,getRuntime:()=>({version:'frozen'}),
    readGeometry:()=>({size:'864x1536',checkFrames(){}}),
    readH3Image:()=>({version:1,create:[],edit:['864x1536'],multi:[]}),
    async script({key},args){
    const directory=args[3],frameIndex=Number(args[1]),portrait=args[5];
    assert.equal(args[4],'--portrait');
    mkdirSync(join(root,directory),{recursive:true});
    function save(name,content){
      const path=directory+'/'+name+'.png';
      writeFileSync(join(root,path),content);
      return {path,sha256:hash(content)};
    }
    return {stage:'extracted',frameIndex,portrait,templateFrame:save('template',key+'-'+frameIndex),reference:save(portrait,portrait+'-original')};
  },async readNative({bytes,requireVision,providerRef,question}){
    assert.equal(requireVision,true);
    assert.deepEqual(providerRef,selection.providerRef);
    const scene=bytes.toString();
    reads.push(scene);
    questions.push(question);
    if (scene==='style-example') return {status:'read',content:'style-example'};
    return {status:'read',content:JSON.stringify({label:scene,overview:'Framing follows '+scene+'.',
      changes:'the clothing and setting',motionPrompt:'animate '+scene,exclude:['thick padding'],
      details:question.includes('只把包带改薄')?'A fine gauze layer follows the forehead.':'Light falls evenly across the fabric.'})};
  },async runner({tool,arguments:args,context},{snapshot}){
    assert.equal(snapshot.version,'frozen');
    assert.equal(args.model,'minimax-h3-image');
    assert.equal(args.provider,'spark');
    assert.equal(args.mode,'edit');
    assert.equal('exclude' in args || 'negative_prompt' in args,false);
    assert.equal(args.size,'864x1536');
    assert.equal(args.references.length,1);
    const reference=readFileSync(join(root,args.references[0]),'utf8');
    assert.deepEqual(context.expectedReferenceHashes,{[args.references[0]]:hash(reference)});
    const {binding,operationId}=context;
    calls.push({operationId,prompt:args.prompt,reference});
    const generation={provider:'spark',model:args.model,taskId:'h3-image-'+'a'.repeat(32),size:args.size,samplingSize:args.size};
    if(calls.length===1)return {tool,operationId,binding,status:'pending',generation};
    const path=join(root,args.outputPath);
    writeFileSync(path,args.prompt);
    return {tool,operationId,binding,status:'completed',generation:{...generation,status:'succeeded'},
      artifact:{path,width:864,height:1536,sha256:hash(args.prompt)},fileValidation:{status:'passed'}};
  }};
  const shot={...shots[1],frameIndex:81},options={check:()=>{},waitMs:0};
  const initial=createRecastFrames(opts);
  const pending=initial(selection,shot,options);
  assert.equal(initial(selection,shot,options),pending);
  assert.equal((await pending).stage,'pending');
  const resume=createRecastFrames(opts);
  const first=await resume(selection,shot,options);
  assert.equal(first.motionPrompt,'animate template-a-81');
  assert.equal(calls[0].operationId,calls[1].operationId);
  await resume(selection,{...shots[2],frameIndex:127},options);
  await resume({...selection,key:'template-b'},shot,options);
  assert.deepEqual(reads,['template-a-81','template-a-127','template-b-81']);
  // A custom template can place either state at the same shot number.
  const edited=await resume(selection,shots[0],options);
  const after=await resume(selection,{...shots[0],portrait:'after'},options);
  assert.notEqual(edited.path,after.path);
  assert.match(questions.at(-1),/后状态/);
  assert.match(questions.at(-1),/仅换场景或服装/);
  assert.equal(after.purpose,'wardrobe');
  assert.equal(after.portrait,'after');
  const state=await resume(selection,{...shots[0],purpose:'state'},options);
  assert.notEqual(edited.path,state.path);
  assert.doesNotMatch(questions.at(-1),/仅换场景或服装/);
  const final=await resume(selection,shots[3],options);
  assert.equal(final.portrait,'after');
  assert.match(questions.at(-1),/纹理强度/);
  assert.equal((await resume(selection,shots[3],options)).path,final.path);
  assert.equal(reads.length,7);
  assert.equal(calls.at(-1).operationId,calls.at(-2).operationId);
  const jobs=[...new Map(calls.map(c=>[c.operationId,c])).values()];
  assert.deepEqual(jobs.map(c=>c.reference),['before','before','before','before','after','before','after'].map(p=>p+'-original'));
  for (const [i,job] of jobs.entries()) {
    assert.ok(job.prompt.startsWith('The person in <Picture 1> is <Subject 1>. The target image'));
    assert.ok(job.prompt.includes('Framing follows '+reads[i]+'. <Subject 1> is partially preserved.'));
    assert.ok(job.prompt.endsWith('The changes concern the clothing and setting. Light falls evenly across the fabric.'));
    assert.doesNotMatch(job.prompt,/thick padding|\n|<Picture 2>/);
  }
  const feedback='只把包带改薄，保持其余造型。';
  const revision={key:'revision-a',feedback,reference:{contentType:'image/png',bytes:Buffer.from('style-example')}};
  const editOptions={...options,revision};
  const editedFrame=await resume(selection,shot,editOptions);
  assert.notEqual(editedFrame.path,first.path);
  assert.deepEqual(reads.slice(-2),['style-example','template-a-81']);
  assert.ok(questions.at(-1).includes(feedback));
  assert.ok(questions.at(-1).includes('style-example'));
  assert.ok(questions.at(-1).includes(jobs[0].prompt));
  assert.match(calls.at(-1).prompt,/fine gauze/);
  assert.doesNotMatch(calls.at(-1).prompt,/style-example|只把包带改薄|thick padding/);
  assert.equal(calls.at(-1).reference,'before-original');
  assert.notEqual(calls.at(-1).operationId,calls[0].operationId);
  const retry=await createRecastFrames(opts)(selection,shot,editOptions);
  assert.equal(retry.path,editedFrame.path);
  assert.equal(calls.at(-1).operationId,calls.at(-2).operationId);
  const unavailable=createRecastFrames({...opts,readNative:async()=>{throw Error('model_provider_failed');}});
  const priorCount=calls.length;
  await assert.rejects(unavailable(selection,shot,{...options,revision:{key:'revision-b',feedback}}),/recast_revision_vision_failed/);
  assert.equal(calls.length,priorCount);
  await resume(selection,shot,{...options,revision:{previousKey:'revision-a',key:'revision-c',feedback:'仅修改领口'}});
  assert.match(questions.at(-1),/fine gauze/);
  assert.doesNotMatch(questions.at(-1),/style-example|Light falls evenly/);
  let failures=0;
  const invalid=createRecastFrames({...opts,async readNative(request) {
    const reading=await opts.readNative(request);
    const details=failures++%2?'Thick padding surrounds the chin.':'The subject resembles <Picture 2>.';
    return {...reading,content:JSON.stringify({...JSON.parse(reading.content),details})};
  }});
  await assert.rejects(invalid(selection,{...shot,shotId:'new'},options),/recast_frame_description_invalid/);
  assert.equal(failures,2);
  assert.match(questions.at(-1),/上次输出未通过检查/);
  assert.equal(calls.length,priorCount+1);
  const contradicted=createRecastFrames({...opts,async readNative(request) {
    const reading=await opts.readNative(request);
    const conflict=request.question.includes('上次输出未通过检查')?{motionPrompt:'保持眼镜位置稳定'}:{details:'Do not wear a scarf.'};
    return {...reading,content:JSON.stringify({...JSON.parse(reading.content),...conflict})};
  }});
  await assert.rejects(contradicted(selection,shot,{...options,revision:{key:'revision-d',feedback:'全程不要戴眼镜'}}),
    /recast_frame_description_invalid/);
  assert.equal(calls.length,priorCount+1);
  const corrective=createRecastFrames({...opts,async readNative(request) {
    const reading=await opts.readNative(request);
    if (!request.question.includes('上次输出未通过检查')) {
      const details='Her eyeglasses are round.';
      return {...reading,content:JSON.stringify({...JSON.parse(reading.content),details,exclude:[]})};
    }
    return reading;
  }});
  await corrective(selection,shot,{...options,revision:{key:'revision-d',feedback:'全程不要戴眼镜'}});
  assert.match(questions.at(-1),/上次输出未通过检查/);
  assert.equal(calls.length,priorCount+2);
  assert.doesNotMatch(calls.at(-1).prompt,/glasses|眼镜/);
  const moved=await resume(selection,{...shot,frameIndex:82},options);
  assert.notEqual(moved.path,first.path);
  assert.equal(moved.motionPrompt,'animate template-a-82');
  assert.equal((await resume(selection,shot,options)).path,first.path);
  assert.doesNotMatch(questions.at(-1),/补边|裁切/);
  assert.throws(()=>resume(selection,{...shots[3],portrait:'bogus'},options),/invalid_recast_frame/);
  const wrongSource=createRecastFrames({...opts,script:(s,args)=>opts.script(s,[...args.slice(0,5),'before'])});
  await assert.rejects(wrongSource(selection,{...shots[3],shotId:'S10'},options),/recast_preparation_failed/);
});

test('fixed projects hide legacy choice cards and generated candidate groups while preserving real film reviews',()=>{
  const project={id:'P',sceneId:'film'};
  const form={root:'routes',elements:{routes:{type:'InteractiveFormCard',props:{title:'人物镜头场景路线',fields:[]}}}};
  const messages=[{id:'msg',kind:'request',status:'completed',createdAt:20,text:'```json-render\n'+JSON.stringify(form)+'\n```'}];
  const deliveries=['A','B','C','D','E'].map(id=>({id,projectId:'P',createdAt:26,groupId:'images',kind:'image',status:'ready',version:id,source:{type:'operation',operationId:id}}));
  deliveries.push({id:'final',projectId:'P',taskId:'video',kind:'video',status:'ready',createdAt:27,version:'sha',source:{type:'film',taskId:'video'}});
  const nodes=mode=>Object.values(buildConversationSpec({project:{...project,recastMode:mode},messages,deliveries}).elements);
  assert.ok(nodes(undefined).some(n=>n.type==='InteractiveFormCard'));
  assert.ok(nodes(undefined).some(n=>n.type==='DeliveryGroup'&&n.props.ids.length===5));
  const fixed=nodes('fixed-template');
  assert.ok(!fixed.some(n=>n.type==='InteractiveFormCard'));
  assert.deepEqual(fixed.filter(n=>n.type==='DeliveryGroup').flatMap(n=>n.props.ids),['final']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,renameSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {Operations} from '../operations.mjs';
import {Requests} from '../requests.mjs';
import {ProjectStore} from '../projects/store.mjs';
import {ProjectService} from '../projects/service.mjs';
import {createControls} from '../controls.mjs';
import {legacyImagePython} from '../images/runtime.mjs';
import {inspectStill} from '../images/ai-edit-files.mjs';
import {createImageEditService} from '../projects/image-edit.mjs';
import {createAiEditService} from '../projects/ai-edit.mjs';
import {minimaxCredentials} from '../images/ark-credentials.mjs';
import {listProjectDeliveries} from '../projects/deliveries.mjs';

const python=legacyImagePython();
const local={skip:existsSync(python)?false:'需本地图片运行环境'};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const pixels=(color=0,format='JPEG',w=256,h=256)=>execFileSync(python,['-I','-B','-c',`
from PIL import Image
import sys
im = Image.new("RGB", (${w},${h}), (${color},44,122))
im.save(sys.stdout.buffer,"${format}")`]);

const nativeSizes=['1536x2048','2048x2048','2048x1536','1152x2048','2048x1152','864x1536'];
const h3Image={version:1,edit:nativeSizes,multi:nativeSizes,create:nativeSizes.slice(0,5)};

async function fixture(t,adapters={}){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-ai-')));
  const workspace=join(home,'default'),directory=join(home,'独立改图');
  mkdirSync(directory);
  const ops=new Operations({home,workspace});
  const store=new ProjectStore({ops,home,workspace});
  const sessions={activate:async()=>({sessionId:'new'}),capture:()=>({sessionId:'old'})};
  const context={capture:()=>({kind:'none'}),restore:()=>{}};
  const projects=new ProjectService({store,sessions,ops,context});
  const requests=new Requests(ops,async()=>assert.fail('chat disabled'));
  const posted=[],opened=[];
  const imageEdit=createImageEditService({ops,projects,home,readNative:async()=>({status:'read',
    content:JSON.stringify({intent:'split',axis:'y',first:'before',thenEdit:true,editTarget:'after',editBrief:'换上白色上衣',
      regions:[{left:0,right:10000,top:0,bottom:5000},{left:0,right:10000,top:5000,bottom:10000}]})})});
  const credentials=minimaxCredentials(home,{});
  const deps={home,ops,projects,imageEdit,credentials,pollMs:1,getRuntime:adapters.getRuntime,
    readH3Image:adapters.readH3Image??(async()=>h3Image),
    readNative:adapters.readNative,providerRef:()=>({id:'mock-vision'}),
    cloud:async args=>{
      posted.push(args);
      if(adapters.cloud)return adapters.cloud(args);
      for(let index=args.count-1;index>=0;index--)await args.onImage({index,bytes:pixels(30*(index+1)),width:256,height:256});
      return {requestId:'receipt'};
    },
    runner:adapters.runner??(()=>assert.fail('real Spark disabled')),
    download:adapters.download??(()=>assert.fail('real download disabled')),
  };
  const aiEdit=createAiEditService(deps);
  const handle=createControls({ops,requests,projects,context,imageEdit,aiEdit,
    documents:{open:async (arg,opts)=>{opened.push({arg,opts});return {status:'dispatched'};}}});
  t.after(async()=>{
    await aiEdit.close();await imageEdit.close();await requests.close();ops.close();
    rmSync(home,{recursive:true,force:true});
  });
  const projectId=(await handle('/project-action',{action:'create',actionId:'create-a',
    name:'AI 改图',sceneId:'film',directory})).result.id;
  let uploads=0;
  const upload=async (bytes,slot='ai-base',suffix='.jpg')=>{
    const name='人像'+ ++uploads+suffix;
    const saved=await handle('/project-asset-upload',{projectId,actionId:'asset-'+uploads,slot,
      filename:name,stream:Readable.from([bytes])});
    return {name,path:saved.relativePath,sha256:saved.sha256};
  };
  const base=await upload(pixels());
  await handle('/project-action',{action:'select',projectId,revision:projects.state().revision,actionId:'choose-a'});
  const expectedProject=projects.state();
  const action=body=>handle('/ai-edit-action',{expectedProject,...body});
  const state=async()=>{await aiEdit.idle();return (await handle('/ai-edit-state',{projectId})).workflow;};
  const start={actionId:'start-a',action:'generate',revision:0,brief:'去掉耳环',base,refs:[],ratio:'auto',quality:'4K',
    provider:'cloud',count:1,allowGeneration:true};
  if(!adapters.unconfigured)await handle('/ai-edit-config',{action:'set',apiKey:'test-secret-key'});
  return {action,state,start,base,upload,posted,ops,directory,projectId,projects,aiEdit,deps,handle,opened,imageEdit,expectedProject};
}

test('one batch keeps reference ordinals, candidate order, selected version and isolated branch history',local,async t=>{
  const f=await fixture(t);
  const {action,state,start,posted}=f;
  const ref={...await f.upload(pixels(240),'ai-ref'),number:3};
  const params={...start,refs:[ref],count:4,brief:'去掉耳环，换上图 3 的上衣'};
  await assert.rejects(action({...params,brief:'换上图 2 的上衣'}),/ai_edit_missing_reference/);
  await action(params);
  await action(params);
  const first=await state();
  const r=first.rounds[0];
  assert.equal(posted.length,1);
  assert.equal(posted[0].count,4);
  assert.equal(Object.hasOwn(savedEdit(f).rounds[0],'sparkSeed'),false);
  assert.equal(sha(posted[0].images[1].bytes),ref.sha256);
  assert.match(posted[0].prompt,/图 2 的上衣/);
  assert.equal(r.brief,params.brief);
  assert.deepEqual(r.candidates.map(p=>[p.index,p.status]),[0,1,2,3].map(i=>[i,'ready']));
  for(const c of r.candidates)assert.equal(sha(readFileSync(join(f.directory,c.path))),sha(pixels(30*(c.index+1))));
  const selection={action:'finalize',version:1,index:2,actionId:'select',revision:first.revision};
  await action(selection);
  const final=await state();
  assert.deepEqual(final.final,{version:1,index:2});
  await action({...start,base:r.candidates[1],actionId:'next',revision:final.revision,source:{kind:'continue',version:1,index:1},brief:'换成窗景'});
  const edited=await state();
  assert.equal(sha(posted[1].images[0].bytes),r.candidates[1].sha256);
  assert.equal(edited.rounds[1].original.sha256,f.base.sha256);
  assert.deepEqual(edited.final,final.final);
  const redo={...start,source:{kind:'original',version:1,index:2},actionId:'redo',revision:edited.revision,brief:'恢复耳环'};
  await assert.rejects(action(redo),/ai_edit_history_reference/);
  await action({...redo,refs:[ref]});
  const latest=await state();
  assert.doesNotMatch(posted[2].prompt,/窗景|earrings/);
  assert.match(posted[2].prompt,/恢复耳环/);
  assert.equal(sha(posted[2].images[0].bytes),f.base.sha256);
  assert.equal(listProjectDeliveries(f.deps,{projectId:f.projectId}).items.length,6);
  await action({...selection,action:'open',actionId:'open',revision:latest.revision});
  assert.equal(f.opened[0].arg.path,join(f.directory,r.candidates[2].path));
  assert.equal(f.opened[0].opts.reveal,true);
  assert.equal(f.ops.snapshotOperations({focus:'work',projectId:'other'},[]).length,0);
  assert.doesNotMatch(JSON.stringify(latest),/test-secret-key|operationId|assetUrl/);
});

test('failures keep slots, repeat only an explicitly failed candidate, recover a download without another POST',local,async t=>{
  let calls=0,gets=0;
  const f=await fixture(t,{cloud:async({onImage,onFailure,onAsset,count})=>{
    if(++calls===1){
      await onImage({index:3,bytes:pixels(40)});
      await onFailure({index:1,code:'minimax_quota_exceeded',definitive:true});
      await onAsset({index:0,url:'https://fixture.invalid/signed-secret'});
      await onFailure({index:0,code:'minimax_download_failed',definitive:false});
      throw Error('transport interrupted');
    }
    assert.equal(count,1);
    await onImage({index:0,bytes:pixels(60)});
  },download:async({url})=>{gets++;assert.match(url,/signed-secret/);return pixels(30);}});
  await f.action({...f.start,count:4});
  const first=await f.state();
  assert.deepEqual(first.rounds[0].candidates.map(p=>p.status),['unknown','failed','unknown','ready']);
  assert.doesNotMatch(JSON.stringify(first),/signed-secret/);
  const retry={actionId:'retry',action:'retry',version:1,index:1,revision:first.revision,allowGeneration:true};
  await assert.rejects(f.action({...retry,index:2}),/ai_edit_invalid/);
  await f.action(retry);
  const next=await f.state();
  await f.action(retry);
  await f.action({actionId:'download',action:'recover',version:1,index:0,revision:next.revision});
  const last=await f.state();
  assert.deepEqual(last.rounds[0].candidates.map(p=>p.status),['ready','ready','unknown','ready']);
  assert.equal(calls,2);assert.equal(gets,1);
  assert.deepEqual(last.rounds[0].candidates[3],first.rounds[0].candidates[3]);
});

test('credentials and source checks fail closed, never switch routes',local,async t=>{
  const f=await fixture(t,{unconfigured:true});
  await assert.rejects(f.action(f.start),/ai_edit_key_required/);
  await assert.rejects(f.action({...f.start,allowGeneration:false}),/ai_edit_consent/);
  await assert.rejects(f.action({...f.start,provider:'spark'}),/ai_edit_spark_unsupported/);
  await assert.rejects(f.action({...f.start,count:5}),/ai_edit_invalid/);
  assert.deepEqual(await f.handle('/ai-edit-config',{action:'set',apiKey:'test-key'}),{cloud:true,managed:false});
  assert.deepEqual(await f.handle('/ai-edit-config',{}),{cloud:true,managed:false});
  await assert.rejects(f.action({...f.start,base:{path:'../arbitrary.jpg',sha256:f.base.sha256}}),/image_edit_source_changed/);
  writeFileSync(join(f.directory,f.base.path),'new bytes');
  await assert.rejects(f.action(f.start),/image_edit_source_changed/);
  assert.equal(f.posted.length,0);
  assert.equal(await f.state(),null);
  assert.equal((await f.handle('/ai-edit-config',{action:'clear'})).cloud,false);
});

function replaceDirectory(directory){
  // Keep all the input and output files, changing only the containing directory.
  const previous=directory+'-old';
  renameSync(directory,previous);
  mkdirSync(directory);
  for(const name of readdirSync(previous))renameSync(join(previous,name),join(directory,name));
}

async function splitForEdit(t){
  const f=await fixture(t);
  const edit=body=>f.handle('/image-edit-action',{...body,expectedProject:f.expectedProject});
  const comparison=await f.upload(execFileSync(python,['-I','-B','-c',`
from PIL import Image
import sys
im = Image.new("RGB", (256,256), "blue")
im.paste("red", (0,128,256,256))
im.save(sys.stdout.buffer,"PNG")`]),'image-edit','.png');
  await edit({action:'start',actionId:'split',files:[comparison],brief:'请先拆分前后状态，再给后状态换上白色上衣',allowVision:true});
  await f.imageEdit.idle();
  const split=f.imageEdit.state({projectId:f.projectId}).workflow;
  const group=split.groups[0];
  assert.equal(group.followup.label,'后状态');
  assert.equal(f.posted.length,0);
  const after=group.pieces[1];
  assert.notEqual(group.pieces[0].sha256,after.sha256);
  const request={...f.start,source:{kind:'split',revision:split.revision,index:0,piece:1},
    base:after,brief:group.followup.brief};
  return {f,edit,split,after,request};
}

test('split into edit: the first edit rejects a replaced split directory even with all the original files',local,async t=>{
  const {f,request}=await splitForEdit(t);
  replaceDirectory(f.directory);
  await assert.rejects(f.action(request),/project_directory_unavailable/);
  assert.equal(f.posted.length,0);
  assert.equal(await f.state(),null);
});

test('split into edit: relabel and remount keep the frozen after portrait without auto-generation',local,async t=>{
  const {f,edit,split,after,request}=await splitForEdit(t);
  await f.action(request);
  const first=await f.state();
  assert.equal(first.rounds[0].original.sha256,after.sha256);
  assert.notEqual(first.rounds[0].original.path,after.path);
  assert.equal(sha(f.posted[0].images[0].bytes),after.sha256);
  await edit({action:'swap',index:0,revision:split.revision,actionId:'relabel'});
  await f.imageEdit.idle();
  assert.notEqual(sha(readFileSync(join(f.directory,after.path))),after.sha256);
  const saved=simulateRemount(f,{legacy:true});
  await f.action({...f.start,actionId:'next-from-original',revision:first.revision,
    base:first.rounds[0].original,source:{kind:'original',version:1,index:0}});
  assert.equal((await f.state()).rounds.length,2);
  assert.deepEqual(savedEdit(f).parent,saved.parent);
  assert.equal(f.posted.length,2);
  assert.equal(sha(f.posted[1].images[0].bytes),after.sha256);
});

test('lost cloud connection after first delivery and restart never re-submit',local,async t=>{
  const {promise,resolve}=Promise.withResolvers();
  const f=await fixture(t,{cloud:async({signal,onImage})=>{
    await onImage({index:1,bytes:pixels(100)});
    resolve();
    await new Promise(res=>signal.addEventListener('abort',res,{once:true}));
    signal.throwIfAborted();
  }});
  await f.action({...f.start,count:2});
  await Promise.race([promise,f.aiEdit.idle().then(()=>assert.fail('no first result'))]);
  await f.aiEdit.close();
  const restored=createAiEditService(f.deps);
  restored.recover();
  await restored.idle();
  const w=restored.state({projectId:f.projectId}).workflow;
  assert.deepEqual(w.rounds[0].candidates.map(p=>p.status),['unknown','ready']);
  assert.equal(f.posted.length,1);
  await restored.close();
});

function seriesReceipt({sparkSeries:{taskId,index,count},sparkSeed=42}){
  return {provider:'spark',model:'minimax-h3-image',taskId,
    seriesIndex:index,seriesCount:count,seed:sparkSeed+index,remoteCalls:index===0?1:0};
}

function sparkOutput({tool,context,arguments:{outputPath,size}},taskId,width,height,color=90){
  const png=pixels(color,'PNG',width,height);
  writeFileSync(outputPath,png,{flag:'wx'});
  return {tool,operationId:context.operationId,binding:context.binding,status:'completed',
    generation:{provider:'spark',model:'minimax-h3-image',taskId,status:'succeeded',size,samplingSize:size,
      ...(context.sparkSeed!==undefined&&{seed:context.sparkSeed}),
      ...(context.sparkSeries&&seriesReceipt(context))},
    artifact:{sha256:sha(png),path:outputPath,width,height,format:'png',bytes:png.length},
    fileValidation:{status:'passed'}};
}

function savedEdit(f){
  return JSON.parse(f.ops.db.prepare('SELECT body FROM opennova_ai_edit WHERE project_id=?').get(f.projectId).body);
}

// Simulate a remount without modifying the directory or any file. Old releases
// persisted only [dev, ino] as their directory identity.
function simulateRemount(f,{legacy=false}={}){
  const saved=savedEdit(f);
  const {dev,ino}=statSync(f.directory);
  assert.deepEqual(saved.parent,[dev,ino]);
  const stale={...saved,parent:[dev+1,ino]};
  if(legacy)delete stale.parentBirthtimeMs;
  f.ops.db.prepare('UPDATE opennova_ai_edit SET body=? WHERE project_id=?')
    .run(JSON.stringify(stale),f.projectId);
  return saved;
}

test('remount: a legacy original-image redo keeps the first receipt and submits only one new Spark series',local,async t=>{
  const calls=[];
  const f=await fixture(t,{runner:async(envelope,{recoverOnly})=>{
    const {sparkSeries}=envelope.context;
    calls.push(recoverOnly);
    return sparkOutput(envelope,sparkSeries?.taskId??'h3-image-'+'a'.repeat(32),1024,1024,20*calls.length);
  }});
  const request={...f.start,provider:'spark',ratio:'1:1',quality:'1K'};
  await f.action(request);
  const first=await f.state();
  const saved=simulateRemount(f,{legacy:true});
  const redo={...request,actionId:'redo',revision:first.revision,count:4,source:{kind:'original',version:1,index:0}};
  await f.action(redo);
  const next=await f.state();
  await f.action(redo);
  await f.aiEdit.idle();
  assert.deepEqual(next.rounds[1].candidates.map(c=>c.status),Array(4).fill('ready'));
  assert.deepEqual(calls,[false,false,true,true,true]);
  assert.equal(f.posted.length,0);
  const current=savedEdit(f);
  assert.deepEqual(current.parent,saved.parent);
  assert.equal(current.parentBirthtimeMs,statSync(f.directory).birthtimeMs);
  assert.deepEqual(current.rounds[0],saved.rounds[0]);
  assert.equal(current.rounds.length,2);
});

for(const change of ['replaced directory','changed original']){
  test('remount: a legacy edit from a candidate rejects a '+change,local,async t=>{
    const f=await fixture(t);
    await f.action(f.start);
    const first=await f.state();
    simulateRemount(f,{legacy:true});
    const stale=savedEdit(f);
    const next={...f.start,actionId:'continue',revision:first.revision,base:first.rounds[0].candidates[0],
      source:{kind:'continue',version:1,index:0}};
    if(change==='replaced directory')replaceDirectory(f.directory);
    else writeFileSync(join(f.directory,f.base.path),pixels(75));
    await assert.rejects(f.action(next),change==='replaced directory'?/project_directory_unavailable/:/image_edit_source_changed/);
    assert.deepEqual(savedEdit(f),stale);
    assert.equal(f.posted.length,1);
  });
}

test('Spark keeps the selected candidate as picture 1 and applies the outfit reference without a cloud key',local,async t=>{
  const calls=[];
  const f=await fixture(t,{unconfigured:true,runner:async (envelope,{recoverOnly})=>{
    calls.push({envelope,recoverOnly});
    return sparkOutput(envelope,'h3-image-'+String(calls.length).repeat(32),1024,1024);
  }});
  const start={...f.start,ratio:'1:1',quality:'1K'};
  delete start.provider;
  await f.action(start);
  const first=await f.state();
  const base=first.rounds[0].candidates[0];
  const outfit={...await f.upload(pixels(85,'JPEG',540,810),'ai-ref'),number:2};
  const change={...start,base,actionId:'outfit',revision:first.revision,source:{kind:'continue',version:1,index:0},
    refs:[outfit],brief:'帮我将角色的服装改成图2里的角色服装'};
  await f.action(change);
  await f.action(change);
  const next=await f.state();
  assert.equal(calls.length,2);
  assert.equal(f.posted.length,0);
  const {arguments:args,context}=calls[1].envelope;
  assert.equal(calls[1].recoverOnly,false);
  assert.notEqual(context.sparkSeed,calls[0].envelope.context.sparkSeed);
  assert.equal(args.provider,'spark');
  assert.deepEqual(args.references,[base,outfit].map(asset=>join(f.directory,asset.path)));
  assert.deepEqual(context.expectedReferenceHashes,{[args.references[0]]:base.sha256,[args.references[1]]:outfit.sha256});
  assert.match(args.prompt,/图 1 是唯一的底图/);
  assert.match(args.prompt,/服装改成图 2里的角色服装/);
  assert.doesNotMatch(args.prompt,/灰色补边/);
  assert.match(args.prompt,/完整构图/);
  assert.equal(next.rounds[1].brief,change.brief);
  assert.equal(next.rounds[1].candidates[0].status,'ready');
  assert.equal(next.rounds[1].original.sha256,f.base.sha256);
});

test('single Spark edits and explicit retries choose fresh private seeds, while replay keeps each operation',local,async t=>{
  const calls=[];
  const f=await fixture(t,{runner:async(envelope,{recoverOnly})=>{
    const {tool,context}=envelope;
    calls.push({context,recoverOnly});
    const taskId='h3-image-'+String(calls.length).repeat(32);
    if(calls.length<=2)return {tool,operationId:context.operationId,binding:context.binding,status:'failed',
      generation:{provider:'spark',model:'minimax-h3-image',taskId,status:'failed',seed:context.sparkSeed}};
    return sparkOutput(envelope,taskId,1024,1024);
  }});
  const request={...f.start,provider:'spark',ratio:'1:1',quality:'1K'};
  await assert.rejects(f.action({...request,sparkSeed:100}),/ai_edit_invalid/);
  let state;
  for(let i=0;i<4;i++){
    const action=i===0?request:i===3?{...request,actionId:'again',revision:state.revision}:
      {action:'retry',version:1,index:0,allowGeneration:true,actionId:'retry-'+i,revision:state.revision};
    await f.action(action);
    state=await f.state();
    await f.action(action);
    assert.deepEqual(await f.state(),state);
    assert.equal(calls.length,i+1);
    assert.equal(state.rounds.at(-1).candidates[0].status,i<2?'failed':'ready');
  }
  const seeds=calls.map(c=>c.context.sparkSeed);
  assert.ok(seeds.every(seed=>Number.isInteger(seed)&&seed>=1&&seed<=2147483644));
  assert.equal(new Set([42,43,44,45,...seeds]).size,8);
  assert.ok(calls.every(c=>!c.recoverOnly&&!Object.hasOwn(c.context,'sparkSeries')));
  const [first,second]=savedEdit(f).rounds;
  assert.deepEqual(first.candidates[0].attempts.map(a=>a.seed),seeds.slice(0,2));
  assert.equal(first.sparkSeed,seeds[0]);
  assert.equal(first.candidates[0].sparkSeed,seeds[2]);
  assert.equal(second.sparkSeed,seeds[3]);
  for(const {context} of calls.slice(2))assert.equal(f.ops.get(context.operationId).generation.seed,context.sparkSeed);
  assert.doesNotMatch(JSON.stringify(state),/sparkSeed|attempts/);
});

test('single Spark results require the reserved seed, including after a read-only recovery',local,async t=>{
  const calls=[],taskId='h3-image-'+'8'.repeat(32);
  const f=await fixture(t,{runner:async(envelope,{recoverOnly})=>{
    const {tool,context}=envelope;
    calls.push({envelope,recoverOnly});
    if(calls.length===3)return sparkOutput(envelope,taskId,1024,1024);
    return {tool,operationId:context.operationId,binding:context.binding,status:'pending',
      generation:{provider:'spark',model:'minimax-h3-image',taskId,status:'submitted',
        ...(calls.length===2&&{seed:context.sparkSeed+1})}};
  }});
  await f.action({...f.start,provider:'spark',ratio:'1:1',quality:'1K'});
  for(let i=0;i<2;i++){
    const {rounds,revision}=await f.state();
    assert.equal(rounds[0].candidates[0].status,'unknown');
    assert.equal(rounds[0].candidates[0].canRecover,true);
    assert.equal(calls.length,i+1);
    await f.action({action:'recover',actionId:'recover-'+i,version:1,index:0,revision});
  }
  assert.equal((await f.state()).rounds[0].candidates[0].status,'ready');
  assert.deepEqual(calls.map(c=>c.recoverOnly),[false,true,true]);
  for(const c of calls)assert.deepEqual(c.envelope,calls[0].envelope);
});

test('Spark reorders sparse reference mentions on original redo and rejects changed files before dispatch',local,async t=>{
  const calls=[];
  const f=await fixture(t,{runner:async envelope=>{
    calls.push(envelope);
    return sparkOutput(envelope,'h3-image-'+String(calls.length).repeat(32),1024,1024);
  }});
  const shirt={...await f.upload(pixels(45),'ai-ref'),number:3};
  const window={...await f.upload(pixels(80,'PNG',500,320),'ai-ref','.png'),number:6};
  const start={...f.start,provider:'spark',ratio:'1:1',quality:'1K',refs:[shirt,window],brief:'穿图三的上衣，背景用图 6'};
  await assert.rejects(f.action({...start,brief:'背景用图 2'}),/ai_edit_missing_reference/);
  await f.action(start);
  const first=await f.state();
  assert.deepEqual(first.rounds[0].refs.map(r=>r.number),[3,6]);
  assert.match(calls[0].arguments.prompt,/穿图 2的上衣，背景用图 3/);
  const redo={...start,actionId:'undo',revision:first.revision,source:{kind:'original',version:1,index:0},
    refs:[{...window,number:2},{...shirt,number:5}],brief:'图5衣服换成黑色'};
  await assert.rejects(f.action({...redo,refs:[redo.refs[1]]}),/ai_edit_history_reference/);
  await f.action(redo);
  const second=await f.state();
  assert.deepEqual(calls[1].arguments.references,[f.base,window,shirt].map(a=>join(f.directory,a.path)));
  assert.match(calls[1].arguments.prompt,/穿图 3的上衣，背景用图 2/);
  assert.match(calls[1].arguments.prompt,/图 3衣服换成黑色/);
  writeFileSync(join(f.directory,shirt.path),pixels(95));
  await assert.rejects(f.action({...start,actionId:'changed',revision:second.revision}),/image_edit_source_changed/);
  assert.equal(calls.length,2);
  assert.equal(f.posted.length,0);
});

test('Spark accepts all 15 additional pictures in order and keeps the same input list on recovery',local,async t=>{
  const calls=[];
  const taskId='h3-image-'+'f'.repeat(32);
  const f=await fixture(t,{runner:async (envelope,{recoverOnly})=>{
    calls.push({envelope,recoverOnly});
    if(!recoverOnly){
      // Once Spark has accepted the request, its frozen inputs own recovery.
      rmSync(envelope.arguments.references.at(-1));
      return {tool:envelope.tool,operationId:envelope.context.operationId,binding:envelope.context.binding,
        status:'pending',generation:{provider:'spark',model:'minimax-h3-image',taskId,status:'submitted',seed:envelope.context.sparkSeed}};
    }
    return sparkOutput(envelope,taskId,2048,2048);
  }});
  const refs=[];
  for(let i=0;i<15;i++)refs.push({...await f.upload(pixels(10+i*10),'ai-ref'),number:i+2});
  const params={...f.start,provider:'spark',quality:'2K',ratio:'1:1',refs,brief:'参考第十六张的构图'};
  await assert.rejects(f.action({...params,refs:[...refs,{...refs[0],number:17}]}),/ai_edit_invalid/);
  await f.action(params);
  const [round]=(await f.state()).rounds;
  assert.equal(round.candidates[0].status,'ready');
  assert.equal(f.posted.length,0);
  assert.deepEqual(calls.map(c=>c.recoverOnly),[false,true]);
  const [{envelope}]=calls;
  assert.deepEqual(envelope,calls[1].envelope);
  assert.deepEqual(envelope.arguments.references,[f.base,...refs].map(a=>join(f.directory,a.path)));
  assert.equal(Object.keys(envelope.context.expectedReferenceHashes).length,16);
  assert.match(envelope.arguments.prompt,/参考图 16的构图/);
});

test('native square to two 1K squares defaults to Spark even with a key and resumes only the interrupted candidate',local,async t=>{
  const calls=[],interrupted=Promise.withResolvers();
  const f=await fixture(t,{runner:async (envelope,{recoverOnly,signal})=>{
    calls.push({envelope:structuredClone(envelope),recoverOnly});
    const {tool,context:{binding,operationId,sparkSeries}}=envelope;
    if(calls.length===1||calls.length===3)return {tool,binding,operationId,status:'pending',
      generation:{...seriesReceipt(envelope.context),status:'submitted'}};
    if(calls.length===4){
      interrupted.resolve();
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      signal.throwIfAborted();
    }
    return sparkOutput(envelope,sparkSeries.taskId,1024,1024,calls.length*20);
  }});
  const base=await f.upload(pixels(42,'PNG',1280,1280),'ai-base','.png');
  const params={...f.start,base,brief:'换个长发，半身照，背景换成酒店大堂',ratio:'1:1',quality:'1K',count:2};
  delete params.provider;
  const ref={...await f.upload(pixels(24,'JPEG',400,20),'ai-ref'),number:2};
  await assert.rejects(f.action({...params,refs:[ref]}),/ai_edit_spark_unsupported/);
  await assert.rejects(f.action({...params,quality:'4K'}),/ai_edit_spark_unsupported/);
  assert.equal(calls.length,0);
  await f.action(params);
  await f.action(params);
  await Promise.race([interrupted.promise,f.aiEdit.idle().then(()=>assert.fail('second candidate did not start'))]);
  await f.aiEdit.close();
  const restored=createAiEditService(f.deps);
  restored.recover();
  await restored.idle();
  const {workflow}=restored.state({projectId:f.projectId});
  await restored.close();
  assert.equal(f.posted.length,0);
  assert.equal(workflow.rounds.length,1);
  const [round]=workflow.rounds;
  assert.equal(round.provider,'spark');
  assert.deepEqual([round.base.width,round.base.height],[1280,1280]);
  assert.deepEqual(round.candidates.map(c=>[c.status,c.width,c.height]),[['ready',1024,1024],['ready',1024,1024]]);
  assert.deepEqual(calls.map(c=>c.recoverOnly),[false,true,true,true,true]);
  const [first,firstPoll,second,secondPoll,resumed]=calls.map(c=>c.envelope);
  assert.deepEqual(first,firstPoll);
  assert.deepEqual(second,secondPoll);
  assert.deepEqual(second,resumed);
  assert.notEqual(first.context.operationId,second.context.operationId);
  assert.equal(first.arguments.prompt,second.arguments.prompt);
  assert.equal(first.context.sparkSeed,second.context.sparkSeed);
  assert.equal(first.context.sparkSeed,savedEdit(f).rounds[0].sparkSeed);
  assert.ok(Number.isInteger(first.context.sparkSeed));
  const {taskId}=first.context.sparkSeries;
  assert.match(taskId,/^h3-image-[0-9a-f]{32}$/);
  assert.deepEqual(first.context.sparkSeries,{taskId,leaderOperationId:first.context.operationId,count:2,index:0});
  assert.deepEqual(second.context.sparkSeries,{...first.context.sparkSeries,index:1});
  const path=join(f.directory,base.path);
  assert.equal(sha(readFileSync(path)),base.sha256);
  for(const {arguments:args,context} of [first,second]){
    assert.deepEqual([args.provider,args.model,args.mode],['spark','minimax-h3-image','edit']);
    assert.deepEqual([args.size,args.width,args.height],['2048x2048',1024,1024]);
    assert.equal(context.sparkEditFrame,true);
    assert.deepEqual(args.references,[path]);
    assert.deepEqual(context.expectedReferenceHashes,{[path]:base.sha256});
    assert.ok(args.prompt.includes(params.brief));
    assert.deepEqual(f.ops.get(context.operationId).generation,{...seriesReceipt(context),size:args.size,samplingSize:args.size,status:'succeeded'});
  }
});

test('a four-image Spark series with references survives restart and retries just the failed image',local,async t=>{
  const calls=[],interrupted=Promise.withResolvers();
  const f=await fixture(t,{runner:async (envelope,{recoverOnly,signal})=>{
    calls.push({envelope:structuredClone(envelope),recoverOnly});
    const {tool,context:{binding,operationId,sparkSeries:s}}=envelope;
    if(!s)return sparkOutput(envelope,'h3-image-'+'c'.repeat(32),864,1536);
    if(calls.length===1){
      interrupted.resolve();
      await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      signal.throwIfAborted();
    }
    if(s.index===0&&calls.length===2)throw Error('image_executor_timeout');
    if(s.index===2)return {tool,binding,operationId,status:'failed',
      generation:{...seriesReceipt(envelope.context),status:'failed'},error:{code:'spark_image_generation_failed'}};
    return sparkOutput(envelope,s.taskId,864,1536,30+s.index*20);
  }});
  const refs=[{...await f.upload(pixels(55),'ai-ref'),number:2},{...await f.upload(pixels(125),'ai-ref'),number:4}];
  const base=await f.upload(pixels(42,'JPEG',450,800));
  const request={...f.start,base,provider:'spark',quality:'1K',ratio:'9:16',count:4,refs,brief:'用图2的服装和图4的背景'};
  await f.action(request);
  await Promise.race([interrupted.promise,f.aiEdit.idle().then(()=>assert.fail('first candidate did not start'))]);
  const stored=JSON.parse(f.ops.db.prepare('SELECT body FROM opennova_ai_edit WHERE project_id=?').get(f.projectId).body);
  const [batch]=stored.rounds;
  const {taskId,leaderOperationId}=calls[0].envelope.context.sparkSeries;
  assert.equal(leaderOperationId,batch.candidates[0].operationId);
  assert.ok(Number.isInteger(batch.sparkSeed)&&batch.sparkSeed>=1&&batch.sparkSeed<=2147483644);
  assert.equal(new Set(batch.candidates.map(c=>c.operationId)).size,4);
  for(const c of batch.candidates){
    assert.deepEqual(c.sparkSeries,{taskId,leaderOperationId,index:c.index,count:4});
    assert.equal(c.spark,true);
  }
  await f.aiEdit.close();
  simulateRemount(f);
  const restored=createAiEditService(f.deps);
  t.after(()=>restored.close());
  restored.recover();
  await restored.idle();
  const state=()=>restored.state({projectId:f.projectId}).workflow;
  const first=state();
  assert.deepEqual(savedEdit(f).parent,stored.parent);
  const paths=[base,...refs].map(a=>join(f.directory,a.path));
  const hashes=Object.fromEntries([base,...refs].map((a,i)=>[paths[i],a.sha256]));
  for(const {envelope} of calls){
    assert.equal(envelope.context.sparkSeed,batch.sparkSeed);
    assert.deepEqual(envelope.arguments.references,paths);
    assert.deepEqual(envelope.context.expectedReferenceHashes,hashes);
    assert.match(envelope.arguments.prompt,/用图 2的服装和图 3的背景/);
  }
  assert.deepEqual(first.rounds[0].candidates.map(c=>c.status),['unknown','ready','failed','ready']);
  assert.deepEqual(calls.map(c=>c.recoverOnly),[false,true,true,true,true]);
  assert.deepEqual(calls[0].envelope,calls[1].envelope);
  assert.deepEqual(calls.slice(1).map(c=>c.envelope.context.sparkSeries),batch.candidates.map(c=>c.sparkSeries));
  assert.equal(new Set(calls.map(c=>c.envelope.arguments.prompt)).size,1);
  assert.doesNotMatch(JSON.stringify(first),/leaderOperationId|sparkSeries|sparkSeed|h3-image-/);
  const retry={action:'retry',actionId:'single',allowGeneration:true,index:2,version:1,
    revision:first.revision,expectedProject:f.expectedProject};
  await restored.action(retry);
  await restored.idle();
  await restored.action(retry);
  const retried=state();
  assert.equal(calls.length,6);
  const last=calls.at(-1);
  assert.equal(last.recoverOnly,false);
  assert.equal(Object.hasOwn(last.envelope.context,'sparkSeries'),false);
  const retrySeed=last.envelope.context.sparkSeed;
  assert.ok(Number.isInteger(retrySeed)&&(retrySeed<batch.sparkSeed||retrySeed>batch.sparkSeed+3));
  assert.equal(f.ops.get(last.envelope.context.operationId).generation.seed,retrySeed);
  assert.equal(savedEdit(f).rounds[0].candidates[2].attempts[0].seed,batch.sparkSeed+2);
  assert.notEqual(last.envelope.context.operationId,batch.candidates[2].operationId);
  assert.equal(last.envelope.arguments.prompt,batch.sparkPrompts[2]);
  assert.deepEqual(last.envelope.arguments.references,paths);
  assert.deepEqual(last.envelope.context.expectedReferenceHashes,hashes);
  assert.notEqual(batch.sparkPrompts[2],batch.sparkPrompts[0]);
  for(const i of [0,1,3])assert.deepEqual(retried.rounds[0].candidates[i],first.rounds[0].candidates[i]);
  await restored.action({action:'recover',actionId:'resume',index:0,version:1,revision:retried.revision,expectedProject:f.expectedProject});
  await restored.idle();
  assert.deepEqual(calls.at(-1),calls[1]);
  assert.ok(state().rounds[0].candidates.every(c=>c.status==='ready'));
  assert.equal(f.posted.length,0);
});

test('a Spark leader that definitively did not submit leaves every slot retryable without querying a missing job',local,async t=>{
  const calls=[];
  const f=await fixture(t,{runner:async({tool,context})=>{
    calls.push(context);
    return {tool,operationId:context.operationId,binding:context.binding,status:'failed',
      generation:{...seriesReceipt(context),status:'not_submitted',remoteCalls:0}};
  }});
  await f.action({...f.start,provider:'spark',quality:'2K',ratio:'1:1',count:3});
  const [round]=(await f.state()).rounds;
  assert.equal(calls.length,1);
  assert.equal(calls[0].sparkSeries.count,3);
  assert.ok(round.candidates.every(c=>c.status==='failed'&&!c.canRecover));
});

test('a mismatched Spark series receipt cannot bind another job, slot, count or seed',local,async t=>{
  const calls=[];
  const f=await fixture(t,{runner:async (envelope,{recoverOnly})=>{
    const {tool,context:{operationId,binding,sparkSeries:s}}=envelope;
    calls.push({operationId,recoverOnly});
    const mismatch=[{taskId:'h3-image-'+'b'.repeat(32)},{seriesIndex:0},{seriesCount:3},{seed:42}][s.index];
    return {tool,operationId,binding,status:'failed',generation:{...seriesReceipt(envelope.context),status:'failed',...mismatch}};
  }});
  await f.action({...f.start,provider:'spark',quality:'1K',ratio:'1:1',count:4});
  const [round]=(await f.state()).rounds;
  assert.deepEqual(calls.map(c=>c.recoverOnly),[false,true,true,true]);
  assert.ok(round.candidates.every(c=>c.status==='unknown'&&c.canRecover));
  assert.equal(listProjectDeliveries(f.deps,{projectId:f.projectId}).items.length,0);
});

test('previously framed Spark edits continue to follow their separate tasks using the saved prompt per slot',local,async t=>{
  const calls=[];
  const f=await fixture(t,{runner:async (envelope,{recoverOnly})=>{
    const index=calls.length;
    calls.push({envelope,recoverOnly});
    return sparkOutput(envelope,candidates[index].taskId,1024,1024);
  }});
  const {directory,projectId}=f,base={...f.base,width:256,height:256};
  const candidates=[0,1].map(index=>({index,operationId:'legacy-'+index,requestId:'legacy-edit',target:'legacy-'+index+'.png',
    createdAt:Date.now(),status:'running',spark:true,taskId:'h3-image-'+String(index).repeat(32)}));
  const sparkPrompts=['原有提示','原有提示，细腻自然'];
  const legacy={projectId,directory,revision:5,status:'running',batch:{version:1,indices:[0,1]},
    rounds:[{version:1,base,original:base,refs:[],count:2,provider:'spark',quality:'1K',ratio:'1:1',candidates,
      sparkPrompts,sparkFrame:{size:'2048x2048',width:1024,height:1024}}]};
  f.ops.db.prepare('INSERT INTO opennova_ai_edit VALUES (?,?)').run(projectId,JSON.stringify(legacy));
  f.aiEdit.recover();
  assert.ok((await f.state()).rounds[0].candidates.every(c=>c.status==='ready'));
  assert.deepEqual(calls.map(c=>c.envelope.arguments.prompt),sparkPrompts);
  assert.ok(calls.every(c=>c.recoverOnly&&!Object.hasOwn(c.envelope.context,'sparkSeries')));
  assert.ok(calls.every(c=>!Object.hasOwn(c.envelope.context,'sparkSeed')));
});

test('restoring a legacy Spark series preserves the fixed seed sequence and its original context',local,async t=>{
  const calls=[],taskId='h3-image-'+'9'.repeat(32);
  const f=await fixture(t,{runner:async(envelope,{recoverOnly})=>{
    calls.push({envelope,recoverOnly});
    return sparkOutput(envelope,taskId,1024,1024);
  }});
  const {directory,projectId}=f,base={...f.base,width:256,height:256};
  const candidates=[0,1].map(index=>({index,operationId:'legacy-'+index,requestId:'legacy-series',target:'legacy-'+index+'.png',
    createdAt:Date.now(),status:'running',spark:true,taskId,sparkSeries:{taskId,leaderOperationId:'legacy-0',index,count:2}}));
  const legacy={projectId,directory,revision:5,status:'running',batch:{version:1,indices:[0,1]},
    rounds:[{version:1,base,original:base,refs:[],count:2,provider:'spark',quality:'1K',ratio:'1:1',candidates,
      sparkPrompts:['原有提示','备用提示'],sparkFrame:{size:'2048x2048',width:1024,height:1024}}]};
  f.ops.db.prepare('INSERT INTO opennova_ai_edit VALUES (?,?)').run(projectId,JSON.stringify(legacy));
  f.aiEdit.recover();
  assert.ok((await f.state()).rounds[0].candidates.every(c=>c.status==='ready'));
  assert.deepEqual(calls.map(c=>c.envelope.arguments.prompt),['原有提示','原有提示']);
  assert.ok(calls.every(c=>c.recoverOnly&&!Object.hasOwn(c.envelope.context,'sparkSeed')));
  assert.deepEqual(candidates.map(c=>f.ops.get(c.operationId).generation.seed),[42,43]);
});

test('pre-framing Spark jobs recover with their original prompt, reference and native size',local,async t=>{
  const calls=[],taskId='h3-image-'+'a'.repeat(32);
  const f=await fixture(t,{unconfigured:true,runner:async (envelope,{recoverOnly})=>{
    calls.push({envelope,recoverOnly});
    return sparkOutput(envelope,taskId,2048,2048);
  }});
  const {projectId,directory}=f,base={...f.base,width:256,height:256},prompt='保留原来的背景';
  const candidate={index:0,operationId:'ai-legacy',requestId:'legacy-request',target:'legacy.png',
    createdAt:Date.now(),status:'running',spark:true,taskId};
  const legacy={projectId,directory,revision:3,status:'running',batch:{version:1,indices:[0]},
    rounds:[{version:1,base,original:base,refs:[],brief:prompt,prompt,count:1,provider:'spark',
      quality:'2K',ratio:'auto',shape:'1:1',candidates:[candidate]}]};
  f.ops.db.prepare('INSERT INTO opennova_ai_edit VALUES (?,?)').run(projectId,JSON.stringify(legacy));
  f.aiEdit.recover();
  const state=await f.state();
  assert.equal(state.rounds[0].candidates[0].status,'ready');
  assert.equal(calls.length,1);
  const [{recoverOnly,envelope:{arguments:args,context}}]=calls;
  assert.equal(recoverOnly,true);
  assert.equal(context.operationId,candidate.operationId);
  assert.equal(Object.hasOwn(context,'sparkEditFrame'),false);
  assert.equal(Object.hasOwn(context,'sparkSeed'),false);
  assert.deepEqual(args,{provider:'spark',model:'minimax-h3-image',mode:'edit',size:'2048x2048',prompt,
    references:[join(directory,base.path)],outputPath:join(directory,candidate.target)});
  assert.equal(f.ops.get(candidate.operationId).generation.taskId,taskId);
  assert.equal(f.posted.length,0);
});

test('existing Spark receipt is polled after acceptance or failed publication, never resubmitted',local,async t=>{
  const calls=[];
  const f=await fixture(t,{unconfigured:true,runner:async({tool,arguments:args,context},{recoverOnly})=>{
    calls.push({recoverOnly,operationId:context.operationId});
    assert.equal(tool,'image_generate');
    assert.equal(args.provider,'spark');
    assert.equal(args.size,'2048x2048');
    assert.equal(args.references.length,1);
    const generation={size:args.size,samplingSize:args.size,provider:'spark',model:'minimax-h3-image',taskId:'h3-image-'+'1'.repeat(32),status:'succeeded',seed:context.sparkSeed};
    const result={tool,operationId:context.operationId,binding:context.binding,generation};
    if(calls.length===1)return {...result,status:'pending',generation:{...generation,status:'submitted'}};
    if(calls.length===2)return {...result,status:'failed',error:{code:'spark_image_download_pending'}};
    const png=pixels(90,'PNG',2048,2048);
    writeFileSync(args.outputPath,png,{flag:'wx'});
    return {...result,status:'completed',artifact:{sha256:sha(png),path:args.outputPath,width:2048,height:2048,format:'png',bytes:png.length},
      fileValidation:{status:'passed'}};
  }});
  await f.action({...f.start,provider:'spark',quality:'2K',ratio:'1:1'});
  const first=await f.state();
  assert.equal(first.rounds[0].candidates[0].status,'unknown');
  assert.ok(first.rounds[0].candidates[0].canRecover);
  await assert.rejects(f.action({action:'retry',actionId:'bad',allowGeneration:true,revision:first.revision,index:0,version:1}),/ai_edit_invalid/);
  await f.action({action:'recover',actionId:'recover',version:1,index:0,revision:first.revision});
  const next=await f.state();
  assert.equal(next.rounds[0].candidates[0].status,'ready');
  assert.deepEqual(calls.map(call=>call.recoverOnly),[false,true,true]);
  assert.equal(new Set(calls.map(call=>call.operationId)).size,1);
  assert.equal(f.posted.length,0);
});

const suggestions={status:'ready',title:'自然人像',keep:'表情、光线',
  items:[{area:'眼周',description:'淡化眼下暗部',on:true,level:0,point:[45,39]},
    {area:'轮廓',description:'未确认的修改',on:false,level:1}]};

async function portrait(t,overrides={}){
  const readings=[];
  const f=await fixture(t,{
    cloud:async({count,onImage})=>{
      for(let index=count-1;index>=0;index--)await onImage({index,bytes:pixels(60+index,'JPEG',1016,1016)});
    },
    ...overrides,
    readNative:async input=>{
      readings.push(input);
      return overrides.readNative?overrides.readNative(input):{status:'read',content:JSON.stringify(suggestions)};
    },
  });
  const base=await f.upload(overrides.bytes??pixels(40,'JPEG',508,508),'beauty-base');
  const start={action:'analyze',actionId:'portrait-a',revision:0,allowVision:true,base,brief:''};
  const action=body=>f.handle('/beauty-action',{expectedProject:f.projects.state(),...body});
  const state=async()=>{await f.aiEdit.idle();return (await f.handle('/beauty-state',{projectId:f.projectId})).workflow;};
  const analyze=async()=>{await action(start);return state();};
  const generate=({revision,plan},changes)=>action({action:'generate',actionId:'g-'+revision,revision,plan,
    provider:'cloud',allowGeneration:true,...changes});
  return {...f,readings,portrait:start,send:action,view:state,analyze,generate};
}

test('remount: beauty generates after analysis without repeating vision or losing the saved plan',local,async t=>{
  const f=await portrait(t);
  const analysis=await f.analyze();
  const saved=simulateRemount(f);
  await f.generate(analysis);
  await f.generate(analysis);
  const result=await f.view();
  assert.equal(f.readings.length,1);
  assert.equal(f.posted.length,1);
  assert.equal(result.rounds[0].candidates[0].status,'ready');
  assert.deepEqual(result.rounds[0].plan,analysis.plan);
  assert.deepEqual(savedEdit(f).parent,saved.parent);
});

test('beauty analysis is separately consented, accepts only the verified original and never starts generation',local,async t=>{
  const f=await portrait(t);
  await assert.rejects(f.send({...f.portrait,allowVision:false}),/beauty_consent/);
  await assert.rejects(f.send({...f.portrait,base:f.base}),/image_edit_source_changed/);
  await assert.rejects(f.send({...f.portrait,refs:[]}),/ai_edit_invalid/);
  const {workflow}=await f.send(f.portrait);
  assert.equal(workflow.analysis,'reading');
  await f.send(f.portrait);
  const w=await f.view();
  assert.equal(w.analysis,'ready');
  assert.equal(w.title,suggestions.title);
  assert.equal(f.readings.length,1);
  assert.equal(f.readings[0].requireVision,true);
  assert.equal(f.readings[0].providerRef.id,'mock-vision');
  assert.equal(f.readings[0].mime,'image/jpeg');
  assert.equal(f.readings[0].filename,'portrait.jpg');
  assert.equal(w.base.width,508);
  assert.equal(w.canSpark&&w.canCloud,true);
  assert.equal(await f.state(),null);
  await assert.rejects(f.action({...f.start,revision:w.revision}),/ai_edit_changed/);
  await assert.rejects(f.handle('/image-edit-action',{action:'start',expectedProject:f.projects.state(),
    files:[w.base],actionId:'wrong-workflow'}),/image_edit_changed/);
  for(const body of [{base:w.base},{refs:[]},{ratio:'1:1'},{quality:'1K'},{mode:'same'}])
    await assert.rejects(f.generate(w,body),/ai_edit_invalid/);
  await assert.rejects(f.generate(w,{allowGeneration:false}),/ai_edit_consent/);
  for(const change of [{count:5},{items:[]},{keep:'眼周'}])
    await assert.rejects(f.generate(w,{plan:{...w.plan,...change}}),/beauty_invalid_plan/);
  assert.equal(f.posted.length,0);
  assert.equal(w.rounds.length,0);
});

test('shared beauty batch keeps one plan, resizes to the original, re-edits from it and selects a historical after image',local,async t=>{
  const f=await portrait(t);
  const w=await f.analyze();
  const plan={...w.plan,count:3,note:'光线自然'};
  plan.items[0].level=2;
  await f.generate(w,{plan});
  await f.generate(w,{plan});
  const first=await f.view(),round=first.rounds[0];
  assert.equal(f.posted.length,1);
  const [call]=f.posted;
  assert.equal(call.size,'1016x1016');
  assert.equal(call.count,3);
  assert.equal(call.ratio,undefined);
  assert.equal(call.quality,undefined);
  assert.match(call.prompt,/明显/);
  assert.doesNotMatch(call.prompt,/未确认的修改/);
  assert.equal(first.plan.items[0].level,0);
  assert.deepEqual(round.plan,plan);
  for(const c of round.candidates){
    assert.equal(c.status,'ready');
    assert.deepEqual([c.width,c.height],[508,508]);
    assert.match(c.path,/角色美化_AI演绎_v1_/);
    assert.equal(sha(readFileSync(join(f.directory,c.path))),c.sha256);
  }
  await assert.rejects(f.send({action:'reanalyze',actionId:'new',revision:first.revision,allowVision:true}),/ai_edit_invalid/);
  await f.generate(first,{fromVersion:1});
  const second=await f.view();
  assert.equal(second.rounds[1].fromVersion,1);
  assert.deepEqual(f.posted.map(p=>p.images.map(i=>sha(i.bytes))),[[w.base.sha256],[w.base.sha256]]);
  const pick={action:'finalize',actionId:'pick',revision:second.revision,version:1,index:1};
  await f.send(pick);
  const chosen=await f.view();
  assert.deepEqual(chosen.final,{version:1,index:1});
  assert.equal(listProjectDeliveries(f.deps,{projectId:f.projectId}).items.length,4);
  const restarted=createAiEditService(f.deps);
  restarted.recover();await restarted.idle();
  assert.deepEqual(restarted.beautyState({projectId:f.projectId}).workflow.final,chosen.final);
  await restarted.close();
  writeFileSync(join(f.directory,w.base.path),pixels(10));
  await assert.rejects(f.generate(chosen,{fromVersion:1}),/image_edit_source_changed|invalid_project_asset/);
  assert.equal(f.posted.length,2);
  assert.equal(f.readings.length,1);
});

test('beauty handles an unsuitable photo, explicit reanalysis and unsupported dimensions without changing provider',local,async t=>{
  let calls=0;
  const f=await portrait(t,{bytes:pixels(80,'JPEG',3400,200),readNative:async()=>({status:'read',
    content:JSON.stringify(calls++?suggestions:{status:'replace',reason:'multiple'})})});
  const w=await f.analyze();
  assert.equal(w.analysis,'replace');
  assert.equal(w.plan,undefined);
  await assert.rejects(f.generate(w),/ai_edit_invalid/);
  await f.send({action:'reanalyze',actionId:'again',allowVision:true,revision:w.revision});
  const next=await f.view();
  assert.equal(next.analysis,'ready');
  assert.equal(next.canCloud||next.canSpark,false);
  for(const provider of ['cloud','spark'])await assert.rejects(f.generate(next,{provider}),/beauty_size_unsupported/);
  assert.equal(f.posted.length,0);
});

test('reopening an interrupted portrait does not repeat the vision request',local,async t=>{
  const started=Promise.withResolvers();
  const f=await portrait(t,{readNative:async({signal})=>{
    started.resolve();
    await new Promise(ok=>signal.addEventListener('abort',ok,{once:true}));
    signal.throwIfAborted();
  }});
  await f.send(f.portrait);
  await Promise.race([started.promise,f.aiEdit.idle().then(()=>assert.fail('no vision call'))]);
  await f.aiEdit.close();
  const restarted=createAiEditService(f.deps);
  restarted.recover();await restarted.idle();
  const {workflow}=restarted.beautyState({projectId:f.projectId});
  assert.equal(workflow.analysis,'failed');
  assert.equal(workflow.status,'ready');
  assert.equal(f.readings.length,1);
  assert.equal(f.posted.length,0);
  await restarted.close();
});

test('beauty rejects mismatched geometry, recovers an existing asset and retries only the failed slot',local,async t=>{
  let calls=0;
  const f=await portrait(t,{cloud:async({onImage,onAsset,onFailure})=>{
    if(!calls++){
      await onAsset({index:0,url:'https://example.test/first',width:1016,height:1016});
      await onFailure({index:0,code:'minimax_download_failed',definitive:false});
      await onFailure({index:1,definitive:true});
      await onImage({index:2,bytes:pixels(10,'JPEG',1016,1017)});
    }else await onImage({index:0,bytes:pixels(10,'JPEG',1016,1016)});
  },download:async()=>pixels(20,'JPEG',1016,1016)});
  const w=await f.analyze();
  await f.generate(w,{plan:{...w.plan,count:3}});
  const a=await f.view();
  assert.deepEqual(a.rounds[0].candidates.map(c=>c.status),['unknown','failed','unknown']);
  assert.match(a.rounds[0].candidates[2].reason,/尺寸/);
  await f.send({action:'recover',actionId:'download',revision:a.revision,index:0,version:1});
  const b=await f.view();
  assert.equal(calls,1);
  await f.send({action:'retry',actionId:'retry',allowGeneration:true,revision:b.revision,index:1,version:1});
  const c=await f.view();
  assert.deepEqual(c.rounds[0].candidates.map(c=>c.status),['ready','ready','unknown']);
  assert.equal(f.posted[1].count,1);
  assert.equal(f.posted[1].prompt,f.posted[0].prompt);
});

test('beauty uses Spark native output once, keeps its job and publishes a separate original-sized JPEG',local,async t=>{
  const runs=[];
  const f=await portrait(t,{unconfigured:true,runner:async({tool,arguments:args,context},{recoverOnly})=>{
    runs.push({args,recoverOnly});
    const generation={size:args.size,samplingSize:args.size,provider:'spark',model:'minimax-h3-image',taskId:'h3-image-'+'2'.repeat(32),status:'succeeded'};
    const result={tool,operationId:context.operationId,binding:context.binding,generation};
    if(!recoverOnly)return {...result,status:'pending',generation:{...generation,status:'submitted'}};
    const png=pixels(40,'PNG',2048,2048);
    writeFileSync(args.outputPath,png,{flag:'wx'});
    return {...result,status:'completed',artifact:{sha256:sha(png),path:args.outputPath,width:2048,height:2048,format:'png',bytes:png.length},
      fileValidation:{status:'passed'}};
  }});
  const w=await f.analyze();
  await f.generate(w,{provider:'spark'});
  const c=(await f.view()).rounds[0].candidates[0];
  assert.deepEqual(runs.map(r=>r.recoverOnly),[false,true]);
  assert.deepEqual(runs[0].args.references,[join(f.directory,w.base.path)]);
  assert.ok(existsSync(runs[0].args.outputPath));
  assert.equal(c.status,'ready');
  assert.equal(c.width,508);
  assert.match(c.path,/\.jpg$/);
  assert.equal(f.posted.length,0);
});

test('a previously analyzed landscape defaults to Spark with a cloud key and recovers only the unfinished beauty candidate',local,async t=>{
  const calls=[];
  const f=await portrait(t,{bytes:pixels(42,'JPEG',1280,960),runner:async (envelope,{recoverOnly})=>{
    calls.push({envelope:structuredClone(envelope),recoverOnly});
    const {tool,context:{binding,operationId,sparkSeries}}=envelope;
    if(calls.length===2)return {tool,binding,operationId,status:'failed',error:{code:'spark_image_download_pending'},
      generation:{...seriesReceipt(envelope.context),status:'succeeded'}};
    return sparkOutput(envelope,sparkSeries.taskId,2048,1536,calls.length*20);
  }});
  const w=await f.analyze();
  // Older releases persisted the shape restriction alongside the suggestions.
  f.ops.db.prepare("UPDATE opennova_ai_edit SET body=json_set(body,'$.beauty.canSpark',json('false')) WHERE project_id=?").run(f.projectId);
  const previous=await f.view();
  assert.equal(previous.canSpark,true);
  assert.deepEqual(previous.plan,w.plan);
  const plan={...w.plan,count:2,note:'保留自然光线'};
  const generate={action:'generate',actionId:'beauty-local',allowGeneration:true,revision:previous.revision,plan};
  await f.send(generate);
  await f.send(generate);
  const partial=await f.view();
  assert.deepEqual(partial.rounds[0].candidates.map(c=>c.status),['ready','unknown']);
  assert.equal(partial.rounds[0].candidates[1].canRecover,true);
  await f.send({action:'recover',actionId:'recover-beauty',revision:partial.revision,version:1,index:1});
  const final=await f.view();
  assert.equal(final.rounds.length,1);
  const [round]=final.rounds;
  assert.equal(round.provider,'spark');
  assert.deepEqual(round.plan,plan);
  assert.equal(f.readings.length,1);
  assert.equal(f.posted.length,0);
  assert.deepEqual(calls.map(c=>c.recoverOnly),[false,true,true]);
  assert.equal(calls[0].envelope.arguments.prompt,calls[1].envelope.arguments.prompt);
  assert.deepEqual(calls[1].envelope,calls[2].envelope);
  assert.deepEqual(round.candidates[0],partial.rounds[0].candidates[0]);
  const path=join(f.directory,w.base.path);
  assert.equal(sha(readFileSync(path)),w.base.sha256);
  for(const c of round.candidates){
    const {context,arguments:args}=calls[c.index].envelope;
    assert.equal(Object.hasOwn(context,'sparkSeed'),false);
    assert.equal(context.sparkEditFrame,true);
    assert.deepEqual(args.references,[path]);
    assert.deepEqual(context.expectedReferenceHashes,{[path]:w.base.sha256});
    assert.deepEqual([args.provider,args.model,args.mode],['spark','minimax-h3-image','edit']);
    assert.deepEqual([args.size,args.width,args.height],['2048x1536',2048,1536]);
    assert.match(args.prompt,/淡化眼下暗部/);
    assert.match(args.prompt,/保留自然光线/);
    assert.doesNotMatch(args.prompt,/未确认的修改/);
    assert.deepEqual(await inspectStill(readFileSync(args.outputPath)),{width:2048,height:1536,mime:'image/png'});
    assert.deepEqual([c.status,c.width,c.height],['ready',1280,960]);
    const bytes=readFileSync(join(f.directory,c.path));
    assert.equal(sha(bytes),c.sha256);
    assert.deepEqual(await inspectStill(bytes),{width:1280,height:960,mime:'image/jpeg'});
    assert.deepEqual(context.sparkSeries,{...calls[0].envelope.context.sparkSeries,index:c.index,count:2});
    assert.deepEqual(f.ops.get(context.operationId).generation,{...seriesReceipt(context),size:args.size,samplingSize:args.size,status:'succeeded'});
  }
});

test('Spark beauty restores odd upright dimensions from a larger EXIF-rotated original without a cloud key',local,async t=>{
  const bytes=execFileSync(python,['-I','-B','-c',`
import sys
from PIL import Image
im = Image.new("RGB", (2404,1803), "blue")
exif = im.getexif()
exif[274] = 6
im.save(sys.stdout.buffer, "JPEG", exif=exif)
`]);
  const calls=[];
  const f=await portrait(t,{bytes,unconfigured:true,runner:async envelope=>{
    calls.push(envelope);
    return sparkOutput(envelope,'h3-image-'+'3'.repeat(32),1536,2048);
  }});
  const w=await f.analyze();
  assert.deepEqual([w.base.width,w.base.height,w.canSpark,w.sparkUpscale],[1803,2404,true,true]);
  await f.generate(w,{provider:'spark'});
  const [c]=(await f.view()).rounds[0].candidates;
  assert.equal(calls.length,1);
  assert.equal(calls[0].context.sparkEditFrame,true);
  assert.equal(calls[0].arguments.size,'1536x2048');
  assert.deepEqual([c.status,c.width,c.height],['ready',1803,2404]);
  assert.deepEqual(await inspectStill(readFileSync(join(f.directory,c.path))),{width:1803,height:2404,mime:'image/jpeg'});
  assert.equal(f.posted.length,0);
});

test('a pre-framing beauty receipt keeps its original Spark envelope and native task on restart',local,async t=>{
  const calls=[],taskId='h3-image-'+'4'.repeat(32);
  const f=await portrait(t,{bytes:pixels(40,'JPEG',450,800),runner:async (envelope,{recoverOnly})=>{
    calls.push({envelope,recoverOnly});
    return sparkOutput(envelope,taskId,864,1536);
  }});
  const {base,plan}=await f.analyze();
  const candidate={index:0,operationId:'ai-beauty-legacy',requestId:'old-request',createdAt:Date.now(),
    target:'legacy.jpg',status:'running',spark:true,taskId};
  const prompt='旧版保留原有光线';
  const legacy={projectId:f.projectId,directory:f.directory,revision:3,status:'running',batch:{version:1,indices:[0]},
    beauty:{base,analysis:'ready',plan},rounds:[{version:1,base,original:base,plan,refs:[],prompt,count:1,
      provider:'spark',size:'864x1536',shape:'9:16',candidates:[candidate]}]};
  f.ops.db.prepare('UPDATE opennova_ai_edit SET body=? WHERE project_id=?').run(JSON.stringify(legacy),f.projectId);
  f.aiEdit.recover();
  const [c]=(await f.view()).rounds[0].candidates;
  assert.equal(calls.length,1);
  const [{envelope:{arguments:args,context},recoverOnly}]=calls;
  assert.equal(recoverOnly,true);
  assert.equal(Object.hasOwn(context,'sparkEditFrame'),false);
  assert.deepEqual(args,{provider:'spark',model:'minimax-h3-image',mode:'edit',size:'864x1536',prompt,
    references:[join(f.directory,base.path)],outputPath:join(f.directory,'inputs/.beauty-ai-beauty-legacy.png')});
  assert.equal(f.ops.get(candidate.operationId).generation.taskId,taskId);
  assert.deepEqual([c.status,c.width,c.height],['ready',450,800]);
  assert.equal(f.posted.length,0);
});

test('H3 uses the verified 3:4 canvas and preserves all edges; unsupported bases never submit',local,async t=>{
  const runs=[];
  const f=await fixture(t,{runner:async(env,opt)=>{
    runs.push({env,opt});
    return sparkOutput(env,'h3-image-'+'6'.repeat(32),1536,2048);
  }});
  const base=await f.upload(pixels(45,'PNG',888,1184),'ai-base','.png');
  const start={...f.start,provider:'spark',base,quality:'2K'};
  const odd=await f.upload(pixels(41,'PNG',1280,854),'ai-base','.png');
  const ref={...await f.upload(pixels(40,'PNG',500,520),'ai-ref','.png'),number:2};
  for(const variant of [{ratio:'1:1'},{base:odd},{refs:[ref]}]){
    await assert.rejects(f.action({...start,...variant}),/ai_edit_spark_unsupported/);
  }
  assert.equal(runs.length,0);
  await f.action(start);
  assert.equal((await f.state()).rounds[0].candidates[0].status,'ready');
  assert.equal(runs.length,1);
  const {env:{arguments:args,context},opt}=runs[0];
  assert.equal(opt.recoverOnly,false);
  assert.equal(args.size,'1536x2048');
  assert.deepEqual([args.width,args.height],[1536,2048]);
  assert.equal(context.expectedReferenceHashes[args.references[0]],base.sha256);
  assert.doesNotMatch(args.prompt,/灰色补边|居中裁切|扩图/);
});
test('an explicit 1K edit sends 960x1280 for a legacy 888x1184 base, never substituting 2K on a grant change',local,async t=>{
  for(const revoke of [false,true]){
    const runs=[];
    let checks=0;
    const caps={...h3Image,edit:[...nativeSizes,'960x1280']};
    const f=await fixture(t,{
      readH3Image:async()=>++checks===1||!revoke?caps:h3Image,
      runner:async env=>{
        runs.push(env);
        return sparkOutput(env,'h3-image-'+'5'.repeat(32),960,1280);
      },
    });
    const base=await f.upload(pixels(45,'PNG',888,1184),'ai-base','.png');
    await f.action({...f.start,provider:'spark',base,quality:'1K'});
    const candidate=(await f.state()).rounds[0].candidates[0];
    assert.equal(checks,2);
    assert.equal(candidate.status,revoke?'failed':'ready');
    assert.equal(runs.length,revoke?0:1);
    if(revoke)continue;
    const {arguments:args,context}=runs[0];
    assert.deepEqual([args.size,args.width,args.height],['960x1280',960,1280]);
    assert.equal(context.expectedReferenceHashes[args.references[0]],base.sha256);
    assert.deepEqual(savedEdit(f).rounds[0].sparkFrame,{size:'960x1280',width:960,height:1280});
  }
});

test('H3 loss of multi capability before submission fails every unstarted candidate without a remote request',local,async t=>{
  let checks=0,runs=0;
  const f=await fixture(t,{readH3Image:async()=>++checks===1?h3Image:{...h3Image,multi:[]},runner:()=>{runs++;}});
  const refs=[{...await f.upload(pixels(16),'ai-ref'),number:2}];
  await f.action({...f.start,provider:'spark',count:2,quality:'2K',refs});
  const candidates=(await f.state()).rounds[0].candidates;
  assert.equal(checks,2);
  assert.equal(runs,0);
  assert.ok(candidates.every(c=>c.status==='failed'&&!c.canRecover));
});
test('sampling proof mismatch keeps the existing job for lookup only and cannot be retried as new',local,async t=>{
  const calls=[];
  let checks=0,receipt;
  const f=await fixture(t,{readH3Image:async()=>++checks<=2?h3Image:null,runner:async(env,{recoverOnly})=>{
    calls.push({recoverOnly,id:env.context.operationId});
    receipt??=sparkOutput(env,'h3-image-'+'8'.repeat(32),2048,2048);
    return recoverOnly?receipt:{...receipt,generation:{...receipt.generation,samplingSize:'1536x2048'}};
  }});
  await f.action({...f.start,provider:'spark',quality:'2K'});
  const first=await f.state(),candidate=first.rounds[0].candidates[0];
  assert.equal(candidate.status,'unknown');
  assert.equal(candidate.canRecover,true);
  assert.match(candidate.reason,/采样画布/);
  await assert.rejects(f.action({action:'retry',actionId:'bad',allowGeneration:true,revision:first.revision,index:0,version:1}),/ai_edit_invalid/);
  await f.action({action:'recover',actionId:'recover',version:1,index:0,revision:first.revision});
  assert.equal((await f.state()).rounds[0].candidates[0].status,'ready');
  assert.equal(checks,2);
  assert.deepEqual(calls.map(c=>c.recoverOnly),[false,true]);
  assert.equal(calls[0].id,calls[1].id);
});

test('an explicit retry pins the upgraded executor to its own slot, leaving the old round unchanged',local,async t=>{
  const calls=[];
  let release='old';
  const f=await fixture(t,{getRuntime:(version=release)=>({version}),runner:async(env,{snapshot})=>{
    calls.push(snapshot.version);
    if(calls.length===1)return {tool:env.tool,operationId:env.context.operationId,binding:env.context.binding,
      status:'failed',generation:{provider:'spark',model:'minimax-h3-image',status:'failed',seed:env.context.sparkSeed}};
    return sparkOutput(env,'h3-image-'+'d'.repeat(32),2048,2048);
  }});
  await f.action({...f.start,provider:'spark',quality:'2K'});
  const first=await f.state();
  assert.equal(first.rounds[0].candidates[0].status,'failed');
  release='native';
  await f.action({action:'retry',actionId:'retry',allowGeneration:true,revision:first.revision,index:0,version:1});
  assert.equal((await f.state()).rounds[0].candidates[0].status,'ready');
  const saved=savedEdit(f).rounds[0];
  assert.equal(saved.skillVersion,'old');
  assert.equal(saved.candidates[0].skillVersion,'native');
  assert.deepEqual(calls,['old','native']);
});

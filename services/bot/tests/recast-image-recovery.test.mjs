import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createRecastFrames} from '../tasks/recast-frames.mjs';
import {frameConstraints} from '../tasks/recast-preparation.mjs';

const hash=data=>createHash('sha256').update(data).digest('hex');
const shot={shotId:'S04',frameIndex:195,portrait:'before',purpose:'state'};
const version='fixed06-0123456789abcdef';
const generation={provider:'spark',model:'minimax-h3-image',taskId:'h3-image-'+'a'.repeat(32)};

function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'recast-recovery-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const root=join(home,'project');
  mkdirSync(root);
  const selection={projectId:'P',key:'abc',root};
  const calls=[],reads=[],responses=[];
  const options={home,pollMs:1,getRuntime:(v='current')=>({version:v}),
    readGeometry:()=>({size:'864x1536',checkFrames(){}}),
    readH3Image:()=>({version:1,create:[],edit:['864x1536'],multi:[]}),
    async script(_,args){
      const dir=args[3];
      mkdirSync(join(root,dir),{recursive:true});
      function save(name){
        const path=dir+'/'+name+'.png';
        writeFileSync(join(root,path),name);
        return {path,sha256:hash(name)};
      }
      return {stage:'extracted',frameIndex:Number(args[1]),portrait:'before',
        templateFrame:save('template'),reference:save('before')};
    },
    async readNative({question}){
      reads.push(question);
      const details=question.includes('调整衣领')||question.includes('加回眼镜')?
        'The person wears glasses.':'The eyes are clearly visible.';
      return {status:'read',content:JSON.stringify({label:'正面近景',overview:'A woman faces the camera.',
        changes:'the styling',details,motionPrompt:'轻轻眨眼',exclude:[]})};
    },
    async runner({context,arguments:args,tool},{recoverOnly,snapshot}){
      const {operationId,binding}=context;
      calls.push({operationId,recoverOnly,snapshot,args});
      const next=responses.shift()??{};
      const job={operationId,binding,tool,generation:{...generation,size:args.size,samplingSize:args.size,status:'succeeded',...next.generation}};
      if(next.status)return {...next,...job};
      const path=join(root,args.outputPath);
      writeFileSync(path,operationId);
      return {...job,status:'completed',artifact:{path,width:864,height:1536,sha256:hash(operationId)},
        fileValidation:{status:'passed'}};
    },
  };
  const run=(revision,waitMs=2000)=>createRecastFrames(options)(selection,shot,{check(){},revision,waitMs});
  const constraints=(key,feedback)=>frameConstraints({projects:{store:{home}}},{id:'P',workspace:root,recastPreparation:{
    stage:'ready',version,inputKey:'abc',framePromptKeys:key?[{shotId:'S04',key}]:[]}},version,feedback);
  return {home,root,selection,options,calls,reads,responses,run,constraints};
}

const healthy={availableKiB:106*1024*1024,someAvg10:0,fullAvg10:0};
const pressure={status:'failed',generation:{status:'failed'},error:{code:'spark_image_memory_pressure'}};
function editionFixture(t){
  const f=fixture(t);
  const samples=[],waits=[],progress=[],probes=[];
  let now=1_000;
  Object.assign(f.options,{
    now:()=>now,
    async sleep(ms){waits.push(ms);now+=ms;},
    async readMemory({snapshot,timeoutMs}){
      probes.push({snapshot,timeoutMs});
      return samples.shift()??healthy;
    },
  });
  const options={check(){},edition:true,geometry:'video',revision:{key:'edition',feedback:'修改衣领'},
    waitMs:720_000,onProgress:(phase,details)=>progress.push({phase,...details})};
  const submit=(extra={})=>createRecastFrames(f.options)(f.selection,shot,{...options,...extra});
  return {...f,samples,waits,progress,probes,submit};
}

test('edition admission waits for capacity AND pressure relief before a single submission',async t=>{
  const f=editionFixture(t);
  f.samples.push({...healthy,availableKiB:healthy.availableKiB-1},{...healthy,someAvg10:10},
    {...healthy,someAvg10:6,fullAvg10:5},{...healthy,someAvg10:9.99,fullAvg10:4.99});
  assert.equal((await f.submit()).stage,'ready');
  assert.deepEqual(f.waits,[15_000,15_000,15_000]);
  assert.deepEqual(f.progress.filter(p=>p.phase==='cooling').map(p=>p.retryAt),[16_000,31_000,46_000]);
  assert.equal(f.probes.length,4);
  assert.equal(f.calls.length,1);
  assert.equal(f.progress.at(-1).phase,'submitting');
  assert.equal((await f.submit()).stage,'ready');
  assert.equal(f.probes.length,4,'completed operations bypass admission');
  assert.equal(f.calls[1].recoverOnly,true);
});

test('unavailable metrics, sustained pressure or a short deadline cannot authorize a job',async t=>{
  const f=editionFixture(t);
  f.samples.push({},...Array(10).fill({...healthy,someAvg10:30}));
  await assert.rejects(f.submit(),/spark_image_memory_unavailable/);
  await assert.rejects(f.submit(),/spark_image_memory_busy/);
  assert.equal(f.waits.length,7);
  await assert.rejects(f.submit({waitMs:4_000}),/spark_image_memory_busy/);
  assert.equal(f.probes.at(-1).timeoutMs,4_000);
  f.options.readMemory=async()=>{throw Error('private connection info');};
  await assert.rejects(f.submit(),{message:'spark_image_memory_unavailable'});
  assert.equal(f.calls.length,0);
  assert.equal(f.reads.length,1);
});

test('confirmed memory failure after polling cools once and retries only that operation with its saved prompt',async t=>{
  const f=editionFixture(t);
  f.responses.push({status:'pending',generation:{status:'running'}},pressure,
    {generation:{taskId:'h3-image-'+'b'.repeat(32)}});
  f.samples.push(healthy,{...healthy,someAvg10:35.996});
  assert.equal((await f.submit()).stage,'ready');
  assert.deepEqual(f.waits,[60_000,15_000]);
  assert.deepEqual(f.calls.map(c=>c.recoverOnly),[false,true,false]);
  assert.equal(f.calls[0].operationId,f.calls[1].operationId);
  assert.equal(f.calls[2].operationId,f.calls[0].operationId.replace(/-1$/,'-2'));
  assert.deepEqual(f.calls[0].args,f.calls[2].args);
  assert.equal(f.reads.length,1);
  assert.equal(f.probes.length,3);
  assert.deepEqual(f.progress.find(p=>p.phase==='retry_wait'),{
    phase:'retry_wait',retryAttempt:1,retryLimit:1,retryAt:61_000,retryReason:'spark_image_memory_pressure'});
});

test('a second pressure failure stops at one automatic retry per shot',async t=>{
  const f=editionFixture(t);
  f.responses.push(pressure,pressure);
  await assert.rejects(f.submit(),/spark_image_memory_pressure/);
  assert.deepEqual(f.waits,[60_000]);
  assert.equal(f.calls.length,2);
});

test('a prepared but unsubmitted older operation must still pass admission on the current reader',async t=>{
  const f=editionFixture(t);
  f.samples.push({});
  await assert.rejects(f.submit(),/spark_image_memory_unavailable/);
  const id='frame-'+hash(JSON.stringify(['portrait-v2','P','abc','S04','revision-v1','edition','frame-v4',195])).slice(0,40);
  const folder=join(f.home,'recast-images',id+'-1');
  mkdirSync(folder);
  const journal=join(f.home,'recast-images',id+'.json');
  writeFileSync(journal,JSON.stringify({...JSON.parse(readFileSync(journal)),skillVersion:'old'}));
  writeFileSync(join(folder,'operation.json'),JSON.stringify({status:'running',stage:'prepared',generation:{status:'not_submitted'}}));
  assert.equal((await f.submit()).stage,'ready');
  assert.equal(f.probes.length,2);
  assert.equal(f.probes[1].snapshot.version,'current');
  assert.equal(f.calls[0].snapshot.version,'old');
  assert.equal(f.calls.length,1);
});

test('exhausting the shot window during vision does not report memory pressure or send a job',async t=>{
  const f=editionFixture(t),read=f.options.readNative;
  let now=1_000;
  f.options.now=()=>now;
  f.options.readNative=async input=>{now+=8_000;return read(input);};
  await assert.rejects(f.submit({waitMs:5_000}),/recast_edition_frame_timeout/);
  assert.equal(f.probes.length,0);
  assert.equal(f.calls.length,0);
});

test('a changed task ID cannot authorize another attempt even if the status code is pressure',async t=>{
  const f=editionFixture(t);
  f.responses.push({status:'pending',generation:{status:'running'}},
    {...pressure,generation:{status:'failed',taskId:'h3-image-'+'b'.repeat(32)}});
  await assert.rejects(f.submit(),/recast_image_status_unknown/);
  assert.deepEqual(f.calls.map(c=>c.recoverOnly),[false,true]);
  assert.deepEqual(f.waits,[]);
});

test('vision timeout retries the read only, sharing the shot retry budget with Spark',async t=>{
  const f=editionFixture(t),read=f.options.readNative;
  let attempts=0;
  f.options.readNative=async input=>{
    if(++attempts===1)throw Object.assign(Error('private diagnostics'),{code:'agent_timeout'});
    return read(input);
  };
  f.responses.push(pressure);
  await assert.rejects(f.submit(),/spark_image_memory_pressure/);
  assert.equal(attempts,2);
  assert.deepEqual(f.waits,[5_000]);
  assert.equal(f.progress[0].retryReason,'recast_revision_vision_timeout');
  assert.equal(f.calls.length,1);
});

test('persistent vision timeouts and authentication failures are classified before submission',async t=>{
  const f=editionFixture(t);
  let attempts=0;
  f.options.readNative=async()=>{attempts++;throw Error('agent_timeout');};
  await assert.rejects(f.submit(),/recast_revision_vision_timeout/);
  assert.equal(attempts,2);
  f.options.readNative=async()=>{attempts++;throw Error('invalid_api_key');};
  await assert.rejects(f.submit(),/recast_revision_vision_failed/);
  assert.equal(attempts,3);
  assert.deepEqual(f.waits,[5_000]);
  assert.equal(f.probes.length,0);
  assert.equal(f.calls.length,0);
});

test('a stopped observer or changed source prevents a cooled submission',async t=>{
  const f=editionFixture(t),stop=new AbortController();
  f.selection.followSignal=stop.signal;
  f.samples.push({...healthy,someAvg10:30});
  f.options.sleep=async()=>stop.abort();
  await assert.rejects(f.submit(),{name:'AbortError'});
  assert.equal(f.calls.length,0);
  delete f.selection.followSignal;
  let active=true;
  f.responses.push(pressure);
  f.options.sleep=async()=>{active=false;};
  await assert.rejects(f.submit({check(){if(!active)throw Error('recast_storyboard_changed');}}),/recast_storyboard_changed/);
  assert.equal(f.calls.length,1);
});

test('uncertain delivery or a pressure code on a previously submitted job cannot create a second job',async t=>{
  const f=editionFixture(t);
  f.responses.push({...pressure,status:'unknown'},pressure);
  await assert.rejects(f.submit(),/recast_image_status_unknown/);
  await assert.rejects(f.submit(),/spark_image_memory_pressure/);
  assert.equal(f.probes.length,1);
  assert.deepEqual(f.calls.map(c=>c.recoverOnly),[false,true]);
  assert.equal(f.calls[0].operationId,f.calls[1].operationId);
  assert.deepEqual(f.waits,[]);
});

for(const [kind,change] of Object.entries({
  cancelled:{status:'cancelled'},missingId:{generation:{status:'failed',taskId:''}},
  artifact:{artifact:{}},succeeded:{generation:{status:'succeeded'}},unrelated:{error:{code:'invalid_request'}},
}))test('edition does not automatically retry '+kind,async t=>{
  const f=editionFixture(t);
  f.responses.push({...pressure,...change});
  await assert.rejects(f.submit());
  assert.equal(f.calls.length,1);
  assert.deepEqual(f.waits,[]);
});

test('pause on uncertainty or repeated disconnects and follow the exact original job on retry',async t=>{
  const {run,calls,reads,responses}=fixture(t);
  responses.push({status:'unknown'},...Array(3).fill({status:'pending',error:{code:'spark_image_status_unavailable'}}));
  await assert.rejects(run(),/recast_image_status_unknown/);
  await assert.rejects(run(),/recast_image_disconnected/);
  assert.equal((await run()).stage,'ready');
  assert.deepEqual(calls.map(c=>c.recoverOnly),[false,true,true,true,true]);
  assert.equal(new Set(calls.map(c=>c.operationId)).size,1);
  assert.equal(reads.length,1);
});

test('revision recovery requires both matching receipts and can never submit a new task',async t=>{
  const {home,run,calls,reads,responses,options,selection}=fixture(t);
  const revision={key:'rev',feedback:'换浅色衣领'};
  const recover=()=>createRecastFrames(options)(selection,shot,{check(){},revision,recoverOnly:true});
  await assert.rejects(recover(),/recast_image_status_unknown/);
  assert.equal(reads.length,0);
  assert.equal(calls.length,0);
  responses.push({status:'pending'});
  assert.equal((await run(revision,0)).stage,'pending');
  const {operationId}=calls[0];
  const dir=join(home,'recast-images',operationId);
  const file=join(dir,'operation.json');
  const journal=dir.slice(0,-2)+'.json';
  const plan=JSON.parse(readFileSync(journal));
  writeFileSync(journal,JSON.stringify({...plan,recoverOnly:false}));
  await assert.rejects(recover(),/recast_image_status_unknown/);
  mkdirSync(dir);
  const record={operationId,tool:'image_generate',binding:{projectId:'P'},status:'failed',
    generation:{...generation,status:'failed'}};
  for(const change of [{operationId:'other'},{binding:{projectId:'other'}},{generation:{...generation,taskId:'bad'}}]){
    writeFileSync(file,JSON.stringify({...record,...change}));
    await assert.rejects(recover(),/recast_image_status_unknown/);
  }
  assert.equal(calls.length,1);
  writeFileSync(file,JSON.stringify(record));
  responses.push(record);
  await assert.rejects(recover(),/recast_image_failed/);
  assert.equal(calls[1].recoverOnly,true);
  assert.equal(calls[1].operationId,operationId);
  await assert.rejects(recover(),/recast_image_status_unknown/);
  assert.equal(calls.length,2);
  assert.equal((await run(revision)).stage,'ready');
  assert.notEqual(calls[2].operationId,operationId);
  assert.equal(calls[2].recoverOnly,false);
  assert.equal(reads.length,1);
});

test('a failed local delivery never advances the generation attempt and a failed render can retry',async t=>{
  const {run,calls,reads,responses}=fixture(t);
  responses.push({status:'failed',generation:{status:'failed'}},{status:'failed',generation:{status:'succeeded'}},
    {status:'failed',generation:{sourceArtifact:{sha256:'a'.repeat(64)}}});
  await assert.rejects(run(),/recast_image_failed/);
  await assert.rejects(run(),/recast_image_download_failed/);
  await assert.rejects(run(),/recast_image_delivery_failed/);
  assert.equal((await run()).stage,'ready');
  assert.deepEqual(calls.map(c=>c.recoverOnly),[false,false,true,true]);
  assert.notEqual(calls[0].operationId,calls[1].operationId);
  assert.equal(calls[1].operationId,calls[2].operationId);
  assert.equal(calls[2].operationId,calls[3].operationId);
  assert.equal(reads.length,1);
});

test('a pre-upgrade publication receipt recovers locally on the current reader, without rewriting the old prompt',async t=>{
  const {home,root,run,reads,calls,options,responses}=fixture(t);
  options.readH3Image=options.readGeometry=()=>assert.fail('old jobs need no new size or capability probe');
  responses.push({generation:{size:undefined,samplingSize:undefined}});
  const id='frame-'+hash(JSON.stringify(['portrait-v2','P','abc','S04'])).slice(0,40);
  const state=join(home,'recast-images'),dir='analysis/recast-images/'+id;
  mkdirSync(join(root,dir),{recursive:true});
  mkdirSync(join(state,id+'-1'),{recursive:true});
  writeFileSync(join(state,id+'.json'),JSON.stringify({...shot,attempt:2,skillVersion:'legacy',
    templateFrame:{path:dir+'/template.png'},reference:{path:dir+'/before.png',sha256:hash('source')},
    label:'正面近景',motionPrompt:'轻轻眨眼',imagePrompt:'Original sealed prompt.'}));
  writeFileSync(join(state,id+'-1','operation.json'),JSON.stringify({status:'failed',generation:{
    ...generation,status:'succeeded',sourceArtifact:{sha256:hash('original')}}}));
  assert.equal((await run()).stage,'ready');
  assert.equal(reads.length,0);
  assert.equal(calls[0].operationId,id+'-1');
  assert.equal(calls[0].snapshot.version,'current');
  assert.equal(calls[0].recoverOnly,true);
  assert.equal(calls[0].args.prompt,'Original sealed prompt.');
});

test('flat renders are quarantined until an explicit retry, and previous bytes survive',async t=>{
  const {root,run,calls,responses}=fixture(t);
  responses.push({generation:{frameIntegrity:'empty'}});
  await assert.rejects(run(),/recast_image_blank/);
  assert.equal(calls.length,1);
  const next=await run();
  assert.notEqual(next.path,calls[0].args.outputPath);
  assert.equal(readFileSync(join(root,calls[0].args.outputPath),'utf8'),calls[0].operationId);
  assert.equal((await run()).path,next.path);
});

test('edits retain prior exclusions locally across model responses until the user reverses them',async t=>{
  const {run,reads,calls,constraints,root}=fixture(t);
  await run();
  const result=await run({key:'a',feedback:'去掉她的眼镜'});
  const feedback=new Map();
  assert.deepEqual(constraints('a',feedback).get('S04'),['eyeglasses']);
  assert.deepEqual([...feedback],[['S04','去掉她的眼镜']]);
  assert.doesNotMatch(readFileSync(join(root,result.path,'..','record.json'),'utf8'),/initialFeedback|去掉她的眼镜/);
  const unrelated=new Map();
  constraints('other',unrelated);
  assert.equal(unrelated.size,0);
  assert.equal(constraints('other').size,0);
  await assert.rejects(run({key:'b',previousKey:'a',feedback:'调整衣领'}),/recast_frame_description_invalid/);
  assert.match(reads.at(-1),/eyeglasses/);
  assert.equal(calls.length,2);
  assert.doesNotMatch(calls[1].args.prompt,/eyeglasses/);
  await run({key:'c',previousKey:'a',feedback:'加回眼镜'});
  assert.equal(constraints('c').size,0);
  assert.match(calls.at(-1).args.prompt,/wears glasses/);
});

test('immediate resume waits for the original worker receipt and never cancels the worker or submits twice',async t=>{
  const {options,selection,calls,responses,reads}=fixture(t);
  const worker=options.runner,started=Promise.withResolvers(),delayed=Promise.withResolvers();
  const statuses=[];
  const host=new AbortController();
  const follow=new AbortController();
  options.runner=async (request,ctx)=>{
    if (!ctx.recoverOnly) {
      started.resolve();
      await delayed.promise;
      assert.equal(ctx.signal,host.signal);
      assert.ok(!ctx.signal.aborted);
    }
    const result=await worker(request,ctx);
    const dir=join(request.context.stateDir,result.operationId);
    mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'operation.json'),JSON.stringify(result));
    return result;
  };
  const render=createRecastFrames(options);
  const run=(controller,recoverOnly)=>render({...selection,followSignal:controller.signal},shot,{
    signal:host.signal,recoverOnly,check(){controller.signal.throwIfAborted();},
    onProgress:phase=>statuses.push(phase),
  });
  responses.push({status:'pending',generation:{status:'queued'}},{status:'pending',generation:{status:'queued'}},
    {status:'pending',generation:{status:'running'}},
    {status:'pending',generation:{status:'running'},error:{code:'spark_image_status_unavailable'}},
    {status:'pending',generation:{status:'succeeded'},error:{code:'spark_image_download_pending'}});
  const first=run(follow,false);
  await started.promise;
  follow.abort(Error('paused'));
  const resumed=run(new AbortController(),true);
  const stopped=assert.rejects(first,/paused/);
  delayed.resolve();
  await stopped;
  assert.equal((await resumed).stage,'ready');
  assert.deepEqual(statuses,['submitting','checking','queued','running','unknown','downloading']);
  assert.deepEqual(calls.map(call=>call.recoverOnly),[false,true,true,true,true,true]);
  assert.equal(new Set(calls.map(c=>c.operationId)).size,1);
  assert.equal(reads.length,1);
});

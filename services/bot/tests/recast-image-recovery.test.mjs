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
      const job={operationId,binding,tool,generation:{...generation,status:'succeeded',...next.generation}};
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
  const {home,root,run,reads,calls}=fixture(t);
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

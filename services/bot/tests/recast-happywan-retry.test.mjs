import assert from 'node:assert/strict';
import test,{beforeEach} from 'node:test';
import {noteRecastFailure,recastReceiptMatches,recoveryMessage} from '../tasks/recast-recovery.mjs';
import {digest,fixture,revisedMotion} from './fixtures/recast-retake.mjs';

beforeEach(t=>{
  const settings={OPENNOVA_PACKAGED:'0',OPENNOVA_VEDA_MEMORY_GIB:'invalid'};
  for(const [name,value] of Object.entries(settings)){
    const prior=process.env[name];
    process.env[name]=value;
    t.after(()=>{if(prior===undefined)delete process.env[name];else process.env[name]=prior;});
  }
});

function retry(f,{runId,filmRevision,shotId},extra={}){
  return f.control('/recast-storyboard-retry',{expectedProject:f.expectedProject,taskId:f.taskId,
    manifestSha256:f.manifestSha256,runId,filmRevision,shotId,...extra});
}

test('cloud recovery never offers a Spark upload repair or adopts another model’s receipt',()=>{
  const cloud={provider:'bailian',model:'happywan'};
  assert.equal(recastReceiptMatches(cloud,'happywan'),true);
  assert.equal(recastReceiptMatches(cloud,'happywan-prime'),false);
  assert.equal(recastReceiptMatches({...cloud,provider:'minimax-h3-veda'},'happywan'),false);
  assert.equal(recastReceiptMatches({...cloud,provider:'local-overlay',route:'local'},'happywan'),true);
  assert.equal(recastReceiptMatches({provider:'minimax-h3-veda'},'minimax-h3-veda'),true);
  assert.equal(noteRecastFailure(cloud,'spark_upload_interrupted','uploading').resumeCode,'video_receipt_invalid');
  assert.equal(noteRecastFailure(cloud,'timeout','uploading').resumeCode,undefined);
  for(const code of ['video_poll_stalled','video_download_stalled','happywan_invalid_response','bailian_credentials_unavailable']){
    const message=recoveryMessage('S01',code,'happywan-prime');
    assert.match(message,/百炼/);
    assert.doesNotMatch(message,/Spark|Veda|续传/);
  }
});

test('HappyWan Prime retrieves an interrupted shot by ID, then retries only an explicitly failed shot',async t=>{
  const calls=[];
  const f=await fixture(t,{videoModel:'happywan-prime',beforeConfirm({video}){
    const transport=video.transport;
    video.transport=async request=>{
      if(request.name==='video_edit')return transport(request);
      const {task_id}=request.args;
      calls.push(request);
      if(task_id==='remote-1'&&calls.length===2)
        throw Object.assign(Error('untrusted body'),{resumeCode:'happywan_invalid_response'});
      if(task_id==='remote-2')return {status:'failed',task_id,error:'rejected'};
      return transport(request);
    };
  }});
  const first=await f.settled(),{retry:resume}=await f.read();
  assert.equal(first.taskStatus,'failed');
  assert.equal(resume.mode,'resume');
  assert.equal(resume.remoteTaskId,'remote-1');
  assert.equal(resume.uploadResume,undefined);
  assert.match(resume.message,/百炼/);
  assert.doesNotMatch(resume.message,/untrusted body|Spark|Veda/);
  await assert.rejects(retry(f,resume,{uploadResume:true}),/recast_retry_stale/);
  const receipt=f.video.get('remote',resume.recordId);
  for(const changed of [{model:'happywan'},{provider:'minimax-h3-veda'},{resumeCode:'spark_upload_interrupted'}]){
    f.video.put('remote',{...receipt,...changed});
    assert.equal((await f.read()).retry,undefined);
  }
  f.video.put('remote',receipt);
  const key=f.video.bailianCredential;
  f.video.bailianCredential=()=>undefined;
  await assert.rejects(retry(f,resume),/bailian_credentials_unavailable/);
  assert.equal(f.tasks.filmStatus(f.taskId).runId,first.runId);
  assert.equal(calls.length,2);
  f.video.bailianCredential=key;
  await Promise.all([retry(f,resume),retry(f,resume)]);
  const second=await f.settled(),{retry:failed}=await f.read();
  assert.equal(second.shots[0].recordId,resume.recordId);
  assert.equal(second.shots[0].status,'succeeded');
  assert.equal(failed.shotId,'S02');
  assert.equal(failed.mode,undefined);
  assert.equal(f.submitted.length,2);
  await Promise.all([retry(f,failed),retry(f,failed)]);
  const done=await f.settled();
  assert.equal(done.outputStatus,'available',JSON.stringify(done.progress));
  assert.equal(done.shots[0].recordId,resume.recordId);
  assert.equal(done.shots[1].previousAttempts[0].recordId,failed.recordId);
  assert.deepEqual(calls.map(c=>c.args.task_id??c.args.config.model),[
    'happywan-prime','remote-1','remote-1','happywan-prime','remote-2','happywan-prime','remote-3',
  ]);
  assert.ok(calls.every(c=>c.provider==='bailian'&&!c.uploadResume&&!(c.args.task_id&&c.args.config)));
  assert.equal(f.submitted[2].frame,f.submitted[1].frame);
  assert.equal(f.submitted[2].prompt,f.submitted[1].prompt);
  assert.equal(f.exports.length,1);
});

test('a HappyWan retake keeps the approved model and frame, and restores the matching delivery offline',async t=>{
  const f=await fixture(t,{videoModel:'happywan',failFirstRetake:true});
  const film=await f.settled(),shot=film.shots[1];
  const click={expectedProject:f.expectedProject,taskId:f.taskId,manifestSha256:f.manifestSha256,
    runId:film.runId,filmRevision:film.revision,shotId:shot.id,sha256:shot.artifact.sha256,
    recordId:shot.recordId,text:'全程不戴眼镜'};
  await assert.rejects(f.regenerate({...click,videoModel:'happywan-prime'}),/invalid_recast_retake/);
  const key=f.video.bailianCredential;
  f.video.bailianCredential=()=>undefined;
  await assert.rejects(f.regenerate(click),/bailian_credentials_unavailable/);
  assert.equal(f.tasks.filmStatus(f.taskId).runId,film.runId);
  assert.equal(f.submitted.length,2);
  f.video.bailianCredential=key;
  await Promise.all([f.regenerate(click),f.regenerate(click)]);
  const failed=await f.settled();
  assert.equal(failed.taskStatus,'failed');
  assert.equal(f.submitted.length,3);
  const submitted=f.submitted.at(-1);
  assert.equal(submitted.model,'happywan');
  assert.equal(submitted.frame,shot.firstFrame.sha256);
  assert.equal(submitted.prompt,revisedMotion);
  assert.equal(submitted.seed,undefined);
  assert.equal(Object.hasOwn(f.tasks.row('run',failed.runId).recastRetake,'seed'),false);
  const original=f.video.get('remote',shot.recordId);
  for(const changed of [{model:'happywan-prime'},{route:'hybrid'}]){
    f.video.put('remote',{...original,...changed});
    assert.equal((await f.read()).production.restore,undefined);
  }
  f.video.put('remote',original);
  f.video.bailianCredential=()=>assert.fail('unexpected credential lookup for local restore');
  const {production}=await f.read();
  assert.equal(production.restore.recordId,shot.recordId);
  const restored=await f.control('/recast-storyboard-restore',{expectedProject:f.expectedProject,taskId:f.taskId,
    manifestSha256:f.manifestSha256,runId:failed.runId,filmRevision:failed.revision,...production.restore});
  assert.equal(restored.production.shots[1].recordId,shot.recordId);
  assert.equal(restored.production.shots[1].model,'happywan');
  assert.equal(digest(film.output.path),film.output.sha256);
  assert.equal(f.submitted.length,3);
  assert.equal(f.exports.length,1);
});

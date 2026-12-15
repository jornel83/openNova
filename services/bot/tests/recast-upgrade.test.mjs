import assert from 'node:assert/strict';
import {test} from 'node:test';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {fixture,digest} from './fixtures/recast-retake.mjs';
import {mergeConstraints,conflictsWithExclusions} from '../tasks/recast-exclusions.mjs';
import {rewriteMotionPlan} from '../tasks/recast-prompt.mjs';
import {preflightRecast} from '../tasks/recast-quality.mjs';

test('an inherited visual exclusion survives a motion-only edit, and can be explicitly withdrawn',async()=>{
  const previous=mergeConstraints([],[],'去掉她的眼镜，摘掉耳环');
  assert.deepEqual(previous,['eyeglasses','earrings']);
  assert.deepEqual(mergeConstraints([],[],'不要保留原来的眼镜'),['eyeglasses']);
  assert.deepEqual(mergeConstraints(previous,[],'不要去掉眼镜但去掉耳环'),['earrings']);
  const complete=async()=>JSON.stringify({prompt:'The woman wears glasses and breathes softly.',exclude:[]});
  const input={feedback:'呼吸幅度小一点',motion:'She breathes softly.',duration:4};
  await assert.rejects(rewriteMotionPlan(complete,input,undefined,1000,previous),/recast_prompt_invalid/);
  await assert.rejects(rewriteMotionPlan(complete,{motion:'保留眼镜'},undefined,1000,previous),/recast_prompt_invalid/);
  await assert.rejects(rewriteMotionPlan(async()=>JSON.stringify({prompt:'The woman smiles slowly.',other:[]}),input),/recast_prompt_invalid/);
  const next=await rewriteMotionPlan(complete,{...input,feedback:'保留眼镜'},undefined,1000,previous);
  assert.deepEqual(next.exclude,['earrings']);
  assert.ok(conflictsWithExclusions('White bandages surround her face.',mergeConstraints([],[],'去掉绷带')));
});

function take(shot,status,{taskId,expectedProject,manifestSha256}){
  return {expectedProject,taskId,manifestSha256,runId:status.runId,filmRevision:status.revision,
    shotId:shot.id,sha256:shot.artifact.sha256,recordId:shot.recordId,text:'全程不戴眼镜'};
}

test('restore selects the prior verified render locally, keeps the failed receipt and permits further edits',async t=>{
  const context=await fixture(t,{failFirstRetake:true});
  const {expectedProject,taskId,manifestSha256,submitted,exports,regenerate,settled,read,control}=context;
  const initial=await settled(),shot=initial.shots[1];
  await regenerate(take(shot,initial,context));
  const failed=await settled();
  const action=(await read()).production.restore;
  assert.deepEqual(action,{shotId:shot.id,recordId:shot.recordId,sha256:shot.artifact.sha256});
  const body={...action,expectedProject,taskId,manifestSha256,filmRevision:failed.revision,runId:failed.runId};
  const restore=arg=>control('/recast-storyboard-restore',arg);
  await assert.rejects(restore({...body,sha256:'0'.repeat(64)}),/recast_retake_stale/);
  const {production:result}=await restore(body);
  assert.equal(result.restoredShot,shot.id);
  assert.equal(result.revision,failed.revision+1);
  assert.equal(result.shots[1].recordId,shot.recordId);
  assert.equal(result.shots[1].artifact.sha256,shot.artifact.sha256);
  assert.deepEqual(result.shots[1].previousAttempts.map(s=>s.recordId),[failed.shots[1].recordId]);
  assert.equal((await restore(body)).production.revision,result.revision);
  assert.equal(result.retakes.length,2);
  assert.equal(submitted.length,3);
  assert.equal(exports.length,1);
  assert.equal(digest(initial.output.path),initial.output.sha256);
  await regenerate(take(result.shots[0],result,context));
  const revised=await settled();
  assert.equal(revised.taskStatus,'completed');
  assert.equal(revised.shots[1].recordId,shot.recordId);
  assert.equal(submitted.length,4);
  await regenerate(take(revised.shots[1],revised,context));
  const next=await settled();
  assert.equal(next.taskStatus,'completed');
  assert.deepEqual(next.shots[1].previousAttempts.map(s=>s.recordId),[shot.recordId,failed.shots[1].recordId]);
  assert.equal(submitted.length,5);
});

test('frame review is local by default and an opt-in advisory neither retries nor overwrites the film',async t=>{
  const context=await fixture(t);
  const {tasks,submitted,exports,regenerate,settled}=context;
  const initial=await settled();
  assert.deepEqual(initial.shots[1].quality,{status:'local',samples:5});
  const original=tasks.recastVision,requests=[];
  tasks.recastVision=async req=>{
    if(req.filename!=='samples.png')return original(req);
    requests.push(req);
    return {status:'read',content:JSON.stringify({issue:'inconsistent',detail:'中段疑似再次出现镜框。'})};
  };
  await regenerate({...take(initial.shots[1],initial,context),reviewFrames:true});
  const result=await settled();
  assert.equal(result.taskStatus,'completed');
  assert.equal(requests.length,1);
  assert.match(requests[0].question,/eyeglasses/);
  assert.equal(requests[0].bytes.readUInt32BE(16),256*5);
  assert.deepEqual(result.shots[1].quality,{status:'attention',samples:5,message:'中段疑似再次出现镜框。'});
  assert.equal(submitted.length,3);
  assert.equal(exports.length,1);
  assert.equal(digest(initial.output.path),initial.output.sha256);
  const task=tasks.row('task',context.taskId);
  writeFileSync(join(task.sourceWorkspace,'broken.mp4'),'invalid');
  await assert.rejects(preflightRecast(task,{segments:[{shot:'A',source:{path:'broken.mp4'},inFrame:0,outFrame:12}]},[]),/recast_media_invalid:A/);
  await assert.rejects(preflightRecast(task,{segments:[{shot:'B',source:{path:'S03.mp4'},inFrame:0,outFrame:24}]},[]),/recast_media_short:B/);
});

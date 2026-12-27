import assert from 'node:assert/strict';
import {join} from 'node:path';
import {readFileSync,writeFileSync} from 'node:fs';
import test from 'node:test';
import {fixture} from './fixtures/recast-retake.mjs';
import {filmEditionConfirmation} from '../film-edition-confirmation.mjs';
import {recastTaskModel,recastMediaFor,sparkVeda,happywan,happywanPrime} from '../aesthetic-video-models.mjs';

test('only the native choice can change the model for a new edition',()=>{
  const base={version:'v1',timelineSha256:'a'.repeat(64),generateShots:['S01']};
  const local=filmEditionConfirmation(base);
  assert.equal(local,filmEditionConfirmation({...base,videoModel:sparkVeda.id}));
  assert.equal(filmEditionConfirmation({...base,videoModel:'ark-extra'}),null);
  for(const {id,label} of [happywan,happywanPrime]){
    const cloud=filmEditionConfirmation({...base,videoModel:id});
    assert.ok(cloud.includes(label));assert.notEqual(local,cloud);
    const task={recastStoryboard:{mediaProfile:recastMediaFor(id)},aestheticVideoModel:id,
      filmProduction:{shots:[{kind:'generate',model:id},{kind:'local'}]}};
    assert.equal(recastTaskModel(task),id);
    assert.throws(()=>recastTaskModel({...task,aestheticVideoModel:sparkVeda.id}),/recast_video_model_conflict/);
    assert.throws(()=>recastTaskModel({...task,recastStoryboard:{}}),/recast_video_model_conflict/);
  }
});

test('Bailian needs a key and an explicit choice, then pins that approval and follows the original edition',async t=>{
  const videoModel=happywanPrime.id;
  const f=await fixture(t,{videoModel,async beforeConfirm({control,video,workspace,read,expectedProject,manifestSha256,selection,tasks}){
    const input={expectedProject,manifestSha256};
    const confirm=extra=>control('/recast-storyboard-confirm',{...input,...extra});
    for(const invalid of ['','happywan-unknown',null,'ark',{},'HAPPYWAN'])
      await assert.rejects(confirm({videoModel:invalid}),/invalid_recast_storyboard/);
    const path=join(workspace,'analysis/recast-storyboard.json'),bytes=readFileSync(path);
    const tampered=JSON.parse(bytes);
    tampered.shots[0].model=videoModel;
    writeFileSync(path,JSON.stringify(tampered));
    await assert.rejects(read(),/invalid_recast_storyboard/);
    writeFileSync(path,bytes);
    const credential=video.bailianCredential;
    video.bailianCredential=()=> '';
    const first=confirm(selection);
    await assert.rejects(confirm({videoModel:sparkVeda.id}),/recast_video_model_conflict/);
    await assert.rejects(first,/bailian_credentials_unavailable/);
    assert.equal(tasks.db.prepare('select count(*) as n from task_video_remote').get().n,0);
    const ready=await read();
    assert.equal(ready.stage,'ready');
    assert.deepEqual(ready.planning,{videoModel,completed:2,running:false});
    video.bailianCredential=credential;
  }});
  const production=await f.settled();
  assert.equal(production.outputStatus,'available',JSON.stringify(production));
  const board=await f.read();
  assert.equal(board.videoModel,videoModel);
  assert.equal(board.production.aestheticVideoModel,videoModel);
  for(const shot of f.submitted){
    assert.equal(shot.model,videoModel);
    assert.doesNotMatch(shot.prompt,/Picture 1|integrated_multimodal_description|soundscape/);
    assert.equal(shot.seed,undefined);
  }
  const replay={expectedProject:f.expectedProject,manifestSha256:f.manifestSha256};
  f.video.bailianCredential=()=>assert.fail('reading a completed edition must not look up the key');
  await assert.rejects(f.control('/recast-storyboard-confirm',{...replay,videoModel:'happywan'}),/recast_video_model_conflict/);
  assert.equal((await f.control('/recast-storyboard-confirm',{...replay,videoModel})).taskId,f.taskId);
  assert.equal(f.submitted.length,2);
});

test('a cloud selection with only local graphics never reads a cloud key or contacts a provider',async t=>{
  const still={route:'local',overlay:{elements:[{kind:'arrow',points:[[0.1,0.2],[0.7,0.8]],width:0.04,fade:0.05,slide:[-0.1,0]}]},baseMode:'still'};
  const f=await fixture(t,{videoModel:'happywan',initialRoutes:{S01:still,S02:still},beforeConfirm({video}){
    video.bailianCredential=()=>assert.fail('local-only processing must not read the key');
  }});
  const production=await f.settled();
  assert.equal(production.outputStatus,'available',JSON.stringify(production));
  assert.equal(f.submitted.length,0);
  for(const shot of production.shots.filter(s=>s.kind==='generate')){
    assert.equal(f.video.get('remote',shot.recordId).provider,'local-overlay');
    assert.equal(shot.model,'happywan');
  }
});

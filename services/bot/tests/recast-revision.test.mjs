import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {Operations} from '../operations.mjs';
import {uploadProjectAsset} from '../projects/assets.mjs';
import {initChatImages} from '../projects/chat-images.mjs';
import {ProjectService} from '../projects/service.mjs';
import {ProjectStore} from '../projects/store.mjs';
import {TaskManager} from '../tasks/manager.mjs';
import {createRecastFrames} from '../tasks/recast-frames.mjs';
import {controlRecastPreparation, prepareRecastStoryboard, revisionFlights} from '../tasks/recast-preparation.mjs';
import {recastStoryboard} from '../tasks/recast-storyboard.mjs';
import {reviseRecastStoryboard} from '../tasks/recast-revision.mjs';
import {createControls} from '../controls.mjs';

const sha=data=>createHash('sha256').update(data).digest('hex');
const png=Buffer.from('89504e470d0a1a0a01020304','hex');
const old='fixed06-0123456789abcdef',next='fixed06-1111111111111111';
async function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'recast-change-'))),workspace=join(home,'project');
  mkdirSync(workspace);
  const ops=new Operations({home,workspace}),tasks=new TaskManager({ops,home,workspace});
  initChatImages(ops.db);
  t.after(async()=>{await tasks.close();ops.close();rmSync(home,{recursive:true,force:true});});
  const store=new ProjectStore({ops,home,workspace}),projects=new ProjectService({store,ops});
  const film=store.mutate({action:'create',actionId:'film',name:'改单镜',directory:workspace,sceneId:'film',recastMode:'fixed-template'}).result;
  store.select({actionId:'enter',projectId:film.id,focus:'work',revision:store.state().revision});
  const expectedProject={projectId:film.id,revision:store.state().revision};
  const upload=(slot,filename,bytes)=>uploadProjectAsset({projects,requests:{exclusive:fn=>fn()}},
    {projectId:film.id,slot,filename,stream:Readable.from([bytes])});
  await upload('template','video.mp4',Buffer.from('000000186674797069736f6d00000000','hex'));
  await upload('before','before.png',png);
  await upload('after','after.png',png);
  const canonical=join(workspace,'analysis/recast-storyboard.json');
  function stage(version,corrupt=false){
    const dir='analysis/'+version, timelinePath=dir+'/timeline.json';
    mkdirSync(join(workspace,dir),{recursive:true});
    const bytes=Buffer.concat([png,Buffer.from(version)]);
    const firstFrame={path:dir+'/portrait.png',sha256:sha(bytes)};
    writeFileSync(join(workspace,firstFrame.path),corrupt?png:bytes);
    const shot={id:'S04',kind:'generate',model:'minimax-h3-veda',outputDir:'exports/'+version+'/shots/S04',prompt:'眨眼',duration:4,firstFrame};
    writeFileSync(join(workspace,timelinePath),JSON.stringify({kind:'film_edit_v1',version,firstFrames:{S04:firstFrame},
      audio:'mute',segments:[{shot:'S04',inFrame:0,outFrame:24,source:{shotId:'S04'}}]}));
    const file=join(workspace,dir,'storyboard.json');
    writeFileSync(file,JSON.stringify({kind:'recast_storyboard_v1',version,target:{duration:1,width:90,height:160,fps:24},
      timelinePath,exportPath:'exports/'+version+'/final.mp4',shots:[shot],previews:[{id:'S04',path:firstFrame.path}]}));
    return file;
  }
  const before=await prepareRecastStoryboard(tasks,projects,{expectedProject},recastStoryboard,async()=>{
    copyFileSync(stage(old),canonical);return {stage:'ready',version:old};
  });
  const click={expectedProject,manifestSha256:before.manifestSha256};
  const input={...click,shotId:'S04',feedback:'改用薄而贴合的包带'};
  const controls=createControls({ops,tasks,projects});
  const read=()=>controls('/recast-storyboard',{expectedProject});
  const wait=async()=>{
    for(let n=0;n<200&&revisionFlights(projects).size;n++)await delay(5);
    assert.equal(revisionFlights(projects).size,0);
    return read();
  };
  return {workspace,ops,tasks,projects,stage,before,controls,input,click,read,wait,upload,canonical};
}

test('one pending revision protects the board, follows its own receipt, and invalidates the old confirmation',async t=>{
  const {ops,tasks,projects,stage,before,controls,input,click,read,wait,canonical}=await fixture(t);
  assert.equal(before.previews[0].canRevise,true);
  const bytes=readFileSync(canonical),gate=Promise.withResolvers();
  const call=(overrides={})=>reviseRecastStoryboard(tasks,projects,{...input,...overrides},async (_,args,script)=>{
    assert.equal(script,'revise_storyboard.py');
    assert.deepEqual(args.slice(0,5),['--base-version',old,'--base-sha256',sha(bytes),'--image-json']);
    assert.equal(JSON.parse(args[5]).shotId,'S04');
    stage(next);
    return {stage:'review',version:next};
  });
  await assert.rejects(call({feedback:' '}),/invalid_recast_revision/);
  await assert.rejects(call({shotId:'S01'}),/recast_revision_unavailable/);
  await assert.rejects(call({model:'other'}),/invalid_recast_revision/);
  await assert.rejects(call({manifestSha256:'0'.repeat(64)}),/recast_storyboard_changed/);
  await assert.rejects(call({expectedProject:{...click.expectedProject,revision:0}}),/project_state_changed/);
  const referenceId='img-'+'f'.repeat(64);
  ops.db.prepare('INSERT INTO project_chat_image VALUES(?,?,?,?,?,?,?,?)').run(referenceId,'another-project','ref.png','image/png',png.length,sha(png),png,null);
  await assert.rejects(call({referenceId}),/chat_image_not_found/);
  ops.db.prepare('UPDATE project_chat_image SET project_id=?').run(input.expectedProject.projectId);
  let count=0, revisionKey;
  tasks.recastFrame=async (_,shot,{revision,check})=>{
    count++;check();
    assert.equal(revision.previousKey,undefined);
    revisionKey=revision.key;
    assert.deepEqual(shot,{shotId:'S04',frameIndex:195,portrait:'before',purpose:'state'});
    assert.equal(revision.feedback,input.feedback);
    assert.deepEqual(revision.reference.bytes,png);
    await gate.promise;
    return {stage:'ready',...shot};
  };
  const change=await call({referenceId});
  assert.equal(change.stage,'revising');
  assert.deepEqual(await call({referenceId}),change);
  assert.equal(count,1);
  assert.equal((await read()).revisionRequest.stage,'revising');
  await assert.rejects(call({feedback:'调整包带宽度'}),/recast_revision_busy/);
  await assert.rejects(controls('/recast-storyboard-confirm',click),/recast_revision_busy/);
  await assert.rejects(controls('/recast-storyboard-prepare',{expectedProject:input.expectedProject}),/recast_revision_busy/);
  assert.deepEqual(readFileSync(canonical),bytes);
  gate.resolve();
  const board=await wait();
  assert.deepEqual(board.revisionRequest,{stage:'updated',shotId:'S04'});
  assert.equal(board.version,next);
  assert.notEqual(board.manifestSha256,before.manifestSha256);
  assert.deepEqual(readFileSync(join(canonical,'../.recast-history',sha(bytes)+'.json')),bytes);
  await assert.rejects(controls('/recast-storyboard-confirm',click),/recast_storyboard_changed/);
  await assert.rejects(call(),/recast_storyboard_changed/);
  const third='fixed06-2222222222222222';
  tasks.recastFrame=async (_,shot,{revision})=>{
    assert.equal(revision.previousKey,revisionKey);
    assert.notEqual(revision.key,revisionKey);
    revisionKey=revision.key;
    return {stage:'ready',...shot};
  };
  await reviseRecastStoryboard(tasks,projects,{...input,manifestSha256:board.manifestSha256,feedback:'换成冷色衣领'},
    async()=>{stage(third);return {stage:'review',version:third};});
  assert.equal((await wait()).version,third);
  const receipt=projects.store.active(input.expectedProject.projectId).recastPreparation;
  assert.deepEqual(receipt.framePromptKeys,[{shotId:'S04',key:revisionKey}]);
  assert.doesNotMatch(JSON.stringify(receipt),/薄而贴合|冷色衣领/);
  assert.equal(ops.db.prepare('SELECT COUNT(*) AS n FROM background_task').get().n,0);
});

test('a delayed Spark revision unlocks the original board and can resume the same operation',async t=>{
  const {tasks,projects,input,wait,stage}=await fixture(t);
  const keys=[];
  tasks.recastFrame=async (_,shot,{revision,waitMs,recoverOnly})=>{
    assert.equal(recoverOnly,keys.length===1);
    keys.push(revision.key);
    assert.ok(Number.isFinite(waitMs)&&waitMs>0);
    return {stage:keys.length===1?'pending':'ready',...shot};
  };
  const submit=(extra={})=>reviseRecastStoryboard(tasks,projects,{...input,...extra},async()=>{stage(next);return {stage:'review',version:next};});
  await assert.rejects(submit({recoverOnly:true}),/recast_image_status_unknown/);
  await assert.rejects(submit({recoverOnly:'true'}),/invalid_recast_revision/);
  await submit();
  const pending=await wait();
  assert.equal(pending.manifestSha256,input.manifestSha256);
  assert.equal(pending.revisionRequest.reason,'recast_image_pending');
  assert.equal(pending.revisionRequest.feedback,input.feedback);
  for (const extra of [{shotId:'S05'},{feedback:'改用其他样式'},{referenceId:'img-'+'a'.repeat(64)}])
    await assert.rejects(submit({...extra,recoverOnly:true}),/recast_image_status_unknown/);
  assert.equal(keys.length,1);
  await submit({recoverOnly:true});
  assert.equal((await wait()).version,next);
  assert.equal(keys[0],keys[1]);
});

test('recovery keeps the exact retry note through the control route and reports a missing journal on the board',async t=>{
  const {tasks,ops,input,controls,wait}=await fixture(t);
  const projectId=input.expectedProject.projectId;
  const referenceId='img-'+'f'.repeat(64);
  ops.db.prepare('INSERT INTO project_chat_image VALUES(?,?,?,?,?,?,?,?)')
    .run(referenceId,projectId,'ref.png','image/png',png.length,sha(png),png,null);
  const retry=extra=>controls('/recast-storyboard-revise',{...input,referenceId,recoverOnly:true,...extra});
  for (const code of ['recast_image_delivery_failed','recast_image_download_failed','recast_image_disconnected',
      'recast_image_pending','recast_image_status_unknown']) {
    tasks.recastFrame=async()=>{throw Error(code);};
    await retry({recoverOnly:false});
    assert.equal((await wait()).revisionRequest.reason,code);
    await assert.rejects(retry({referenceId:undefined}),/recast_image_status_unknown/);
    tasks.recastFrame=createRecastFrames({home:tasks.home});
    await retry();
    const board=await wait();
    assert.equal(board.revisionRequest.reason,'recast_image_status_unknown');
    assert.equal(board.revisionRequest.feedback,input.feedback);
    assert.equal(board.revisionRequest.referenceId,referenceId);
  }
});

test('failed image, invalid preview, or changed uploads never replace the displayed edition',async t=>{
  const {tasks,ops,projects,input,controls,wait,canonical,stage,upload}=await fixture(t);
  const bytes=readFileSync(canonical),keys=[];
  tasks.recastFrame=async (_,shot,{revision})=>{
    keys.push(revision.key);
    if(keys.length===1)throw Error('model_provider_failed');
    if(keys.length===3)await upload('after','replacement.png',png);
    return {stage:'ready',...shot};
  };
  await controls('/recast-storyboard-revise',input);
  const failed=await wait();
  assert.equal(failed.stage,'ready');
  assert.equal(failed.manifestSha256,input.manifestSha256);
  assert.equal(failed.revisionRequest.reason,'model_provider_failed');
  assert.equal(failed.revisionRequest.feedback,input.feedback);
  await assert.rejects(controls('/recast-storyboard-revise',{...input,recoverOnly:true}),/recast_image_status_unknown/);
  await reviseRecastStoryboard(tasks,projects,input,async()=>{stage(next,true);return {stage:'review',version:next};});
  assert.equal((await wait()).revisionRequest.stage,'failed');
  assert.equal(keys[0],keys[1]);
  await controls('/recast-storyboard-revise',{...input,feedback:'改成更薄的材质'});
  assert.equal((await wait()).stage,'unprepared');
  assert.notEqual(keys[2],keys[1]);
  assert.deepEqual(readFileSync(canonical),bytes);
  assert.equal(ops.db.prepare('SELECT COUNT(*) AS n FROM background_task').get().n,0);
});

test('pause, resume and cancel fixed shots preserve the checkpoint and never revive an old flight',async t=>{
  const {tasks,ops,projects,upload,input:{expectedProject},read,controls,canonical}=await fixture(t);
  const bytes=readFileSync(canonical);
  await upload('template','new.mp4',Buffer.from('000000186674797069736f6d00000000','hex'));
  const shots=['S02','S04','S06'].map((shotId,i)=>({shotId,frameIndex:i,portrait:'before',purpose:'wardrobe'}));
  const submitted=[],recoveries=[],waiting=[],compose=Promise.withResolvers();
  const prepare=async (_,extra)=>{
    if (!extra) return {stage:'needs_images',shots};
    await compose.promise;
    return {stage:'ready',version:old};
  };
  tasks.recastFrame=async ({followSignal},shot,{signal,onProgress,recoverOnly})=>{
    (recoverOnly?recoveries:submitted).push(shot.shotId);
    if (shot.shotId==='S04' && waiting.length<2) {
      const gate=Promise.withResolvers();
      waiting.push({gate,signal,followSignal});
      onProgress(waiting.length===1?'queued':'running');
      await gate.promise;
    }
    return {stage:'ready',...shot};
  };
  const begin=service=>prepareRecastStoryboard(tasks,service,{expectedProject},recastStoryboard,prepare);
  const action=(service,action,controlId)=>controlRecastPreparation(tasks,service,{action,expectedProject,controlId},recastStoryboard,prepare);
  await begin(projects);
  const current=await read();
  assert.equal(current.imagePhase,'queued');
  assert.deepEqual(current.shotIds,['S02','S04','S06']);
  assert.equal(current.completed,1);
  const paused=await controls('/recast-preparation-control',{action:'pause',expectedProject,controlId:current.controlId});
  assert.equal(paused.stage,'paused');
  assert.equal(paused.completed,1);
  assert.ok(waiting[0].followSignal.aborted);
  assert.ok(!waiting[0].signal?.aborted);
  await assert.rejects(action(projects,'cancel',current.controlId),/recast_control_stale/);
  const restarted=new ProjectService({store:projects.store,ops});
  assert.equal((await begin(restarted)).stage,'paused');
  const continued=await action(restarted,'resume',paused.controlId);
  assert.equal(continued.stage,'preparing');
  assert.equal(continued.completed,1);
  assert.notEqual(continued.controlId,current.controlId);
  await delay(0);
  waiting[0].gate.reject(Error('late_failure'));
  await delay(0);
  const status=()=>recastStoryboard(tasks,restarted,{expectedProject});
  assert.equal((await status()).imagePhase,'running');
  const cancelled=await action(restarted,'cancel',continued.controlId);
  assert.equal(cancelled.stage,'cancelled');
  assert.ok(!waiting[1].signal?.aborted);
  waiting[1].gate.resolve();
  await delay(0);
  assert.deepEqual(readFileSync(canonical),bytes);
  assert.equal((await begin(restarted)).stage,'cancelled');
  assert.deepEqual(submitted,['S02','S04']);
  await action(restarted,'resume',cancelled.controlId);
  await delay(0);
  const building=await status();
  assert.equal(building.imagePhase,'composing');
  assert.equal(building.completed,3);
  assert.equal(building.controlId,undefined);
  await assert.rejects(action(restarted,'pause',cancelled.controlId),/recast_control_stale/);
  compose.resolve();
  await delay(0);
  assert.equal((await status()).stage,'ready');
  assert.deepEqual(submitted,['S02','S04','S06']);
  assert.deepEqual(recoveries,['S02','S04','S02','S04']);
});

test('a paused revision blocks confirmation, resumes the private request and ignores stale completions',async t=>{
  const {tasks,projects,input,click,read,controls,stage,wait}=await fixture(t);
  const gates=[Promise.withResolvers(),Promise.withResolvers()],jobs=[];
  tasks.recastFrame=async (selection,shot,{revision,recoverOnly,onProgress})=>{
    const n=jobs.length;
    jobs.push({key:revision.key,recoverOnly,feedback:revision.feedback,signal:selection.signal});
    onProgress('running');
    await gates[n].promise;
    return {stage:'ready',...shot};
  };
  const publish=async()=>{stage(next);return {stage:'review',version:next};};
  const control=(action,controlId)=>controlRecastPreparation(tasks,projects,
    {expectedProject:input.expectedProject,action,controlId},recastStoryboard,publish);
  await reviseRecastStoryboard(tasks,projects,input,publish);
  const running=(await read()).revisionRequest;
  assert.equal(running.imagePhase,'running');
  const paused=(await control('pause',running.controlId)).revisionRequest;
  assert.equal(paused.stage,'paused');
  assert.ok(!jobs[0].signal?.aborted);
  await assert.rejects(controls('/recast-storyboard-confirm',click),/recast_revision_busy/);
  await assert.rejects(reviseRecastStoryboard(tasks,projects,input,publish),/recast_revision_busy/);
  await assert.rejects(control('cancel',running.controlId),/recast_control_stale/);
  const resumed=(await control('resume',paused.controlId)).revisionRequest;
  assert.equal(resumed.stage,'revising');
  assert.deepEqual(jobs.map(j=>j.recoverOnly),[false,true]);
  assert.equal(jobs[0].key,jobs[1].key);
  assert.equal(jobs[1].feedback,input.feedback);
  gates[0].resolve();
  await delay(0);
  assert.equal((await read()).revisionRequest.controlId,resumed.controlId);
  gates[1].resolve();
  assert.equal((await wait()).version,next);
});

test('cancelling a staged revision preserves the original board even when the script finishes later',async t=>{
  const {tasks,projects,input,read,canonical,stage,controls}=await fixture(t);
  const bytes=readFileSync(canonical),gate=Promise.withResolvers();
  tasks.recastFrame=async (_,shot)=>({stage:'ready',...shot});
  await reviseRecastStoryboard(tasks,projects,input,async()=>{
    await gate.promise;
    stage(next);
    return {stage:'review',version:next};
  });
  const current=(await read()).revisionRequest;
  assert.equal(current.imagePhase,'composing');
  const cancelled=await controls('/recast-preparation-control',
    {expectedProject:input.expectedProject,action:'cancel',controlId:current.controlId});
  assert.equal(cancelled.revisionRequest.stage,'cancelled');
  assert.equal(cancelled.revisionRequest.controlId,undefined);
  gate.resolve();
  await delay(0);
  assert.equal((await read()).revisionRequest.stage,'cancelled');
  assert.deepEqual(readFileSync(canonical),bytes);
});

test('after a host interruption the durable revision is paused until explicitly resumed by its owner',async t=>{
  const {workspace,tasks,projects,input,stage,read}=await fixture(t);
  const pending=Promise.withResolvers(),resumed=Promise.withResolvers();
  tasks.recastFrame=async (_,shot,{onProgress})=>{
    onProgress('queued');
    await pending.promise;
    return {stage:'ready',...shot};
  };
  await reviseRecastStoryboard(tasks,projects,input,async()=>{throw Error('stale completion');});
  const original=(await read()).revisionRequest;
  const home=projects.store.home;
  const ops=new Operations({home,workspace});
  const other=new TaskManager({ops,home,workspace});
  try {
    const restarted=new ProjectService({store:new ProjectStore({ops,home,workspace}),ops});
    const status=()=>recastStoryboard(other,restarted,{expectedProject:input.expectedProject});
    const dormant=(await status()).revisionRequest;
    assert.equal(dormant.stage,'paused');
    assert.equal(dormant.controlId,original.controlId);
    assert.equal(dormant.imagePhase,'queued');
    const calls=[];
    other.recastFrame=async (_,shot,{recoverOnly,revision})=>{
      calls.push({recoverOnly,feedback:revision.feedback});
      await resumed.promise;
      return {stage:'ready',...shot};
    };
    const change=()=>controlRecastPreparation(other,restarted,
      {action:'resume',controlId:dormant.controlId,expectedProject:input.expectedProject},recastStoryboard,
      async()=>{stage(next);return {stage:'review',version:next};});
    const continued=await change();
    assert.equal(continued.revisionRequest.stage,'revising');
    assert.deepEqual(calls,[{recoverOnly:true,feedback:input.feedback}]);
    await assert.rejects(change(),/recast_control_stale/);
    pending.resolve();
    await delay(0);
    assert.equal((await status()).revisionRequest.controlId,continued.revisionRequest.controlId);
    resumed.resolve();
    for(let n=0;n<100&&revisionFlights(restarted).size;n++) await delay(5);
    assert.equal((await status()).version,next);
  } finally {
    pending.resolve();
    resumed.resolve();
    await other.close();
    ops.close();
  }
});

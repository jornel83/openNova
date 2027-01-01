import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createBridge} from '../http.mjs';
import {Operations} from '../operations.mjs';
import {VideoService} from '../skills/video.mjs';
import {createTaskRuntimeBridge} from '../tasks/bridge.mjs';
import {TaskManager} from '../tasks/manager.mjs';
import {noteRecastFailure} from '../tasks/recast-recovery.mjs';
import {recastStoryboard} from '../tasks/recast-storyboard.mjs';
import {mockVideoOwner,offlineSparkVideo} from './fixtures/spark-video-api.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
test('a first upload conflict stays blocked even before a retry has run',()=>{
  for(const code of ['spark_upload_conflict','spark_upload_memory_changed','spark_upload_interrupted']){
    assert.equal(noteRecastFailure({},code,'uploading').resumeCode,code);
    assert.equal(noteRecastFailure({},{resumeCode:code},'uploading').resumeCode,code);
  }
  assert.equal(noteRecastFailure({},'spark_network_lost','uploading').resumeCode,'spark_upload_interrupted');
});
const motions={
  S01:['自然眨眼','blinks gently'],
  S02:['轻轻呼吸','breathes softly'],
  S04:['平视镜头','looks steadily at the camera'],
};
const rewritten=id=>'Live-action close-up of the person from <Picture 1>. The camera holds a static shot as the person '+motions[id][1]+'.';

function storyboard(workspace){
  const version='retry-v1',timelinePath='timeline.json',exportPath='final.mp4';
  const ids=['S01','S02','S03','S04'],colors=['red','green','yellow','blue'];
  const previews=ids.map(id=>({id,path:id+'.png'})),firstFrames={};
  const shots=previews.map(({id,path},index)=>{
    execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c='+colors[index]+':s=96x64:r=24',
      '-frames:v','1',join(workspace,path),'-t','0.5','-c:v','libx264','-pix_fmt','yuv420p',join(workspace,id+'.mp4')]);
    if(id==='S03')return {id,kind:'local'};
    firstFrames[id]={path,sha256:sha(readFileSync(join(workspace,path)))};
    return {id,kind:'generate',model:'minimax-h3-veda',firstFrame:firstFrames[id],outputDir:id,prompt:motions[id][0],duration:4};
  });
  const segments=ids.map((shot,i)=>({shot,inFrame:i*12,outFrame:(i+1)*12,source:shot==='S03'?{path:'S03.mp4'}:{shotId:shot}}));
  writeFileSync(join(workspace,timelinePath),JSON.stringify({kind:'film_edit_v1',version,audio:'mute',firstFrames,segments}));
  mkdirSync(join(workspace,'analysis'));
  writeFileSync(join(workspace,'analysis/recast-storyboard.json'),JSON.stringify({kind:'recast_storyboard_v1',version,
    timelinePath,exportPath,target:{duration:2,width:96,height:64,fps:24},shots,previews}));
  return firstFrames;
}

async function terminal(tasks,taskId){
  const deadline=Date.now()+20000;
  let status;
  do{
    await delay(50);
    status=tasks.filmStatus(taskId);
    if(['failed','completed'].includes(status.taskStatus))return status;
  }while(Date.now()<deadline);
  assert.fail(JSON.stringify(status));
}

async function fixture(t,api){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-recast-retry-'))),workspace=join(home,'work');
  mkdirSync(workspace);
  const ops=new Operations({home,workspace}),tasks=new TaskManager({ops,home,workspace});
  const project={id:'test-film',workspace,status:'active',sceneId:'film'},expectedProject={projectId:project.id,revision:1};
  const projects=tasks.projects={taskBinding:()=>({...expectedProject,cwd:workspace,projectRevision:1}),
    store:{get:()=>project},validateExpected:()=>({...expectedProject,focus:'work'})};
  let version='original';
  if(!api)mockVideoOwner(home);
  const archive=api?.setup({home,workspace});
  tasks.skills={snapshot:()=>[{name:'aesthetic-video-workflow',version},archive??{name:'video-production',version}],recordUsage(){},candidates:()=>[]};
  const video=tasks.video=new VideoService({db:ops.db,home,tasks,spawn:api?.spawn,credential:()=>assert.fail('unexpected remote credential'),
    onReady:record=>tasks.resumeVideo(record),pollMs:5});
  const server=createBridge({token:'fixture',taskRuntime:createTaskRuntimeBridge({tasks}),handle:()=>assert.fail('unexpected control')});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  tasks.bridge={url:'http://127.0.0.1:'+server.address().port};
  t.after(async()=>{
    await tasks.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    ops.close();rmSync(home,{recursive:true,force:true});
  });
  const frames=storyboard(workspace),planned=[];
  const frameIds=new Map(Object.entries(frames).map(([id,frame])=>[frame.sha256,id]));
  tasks.modelProviderRef=()=>({id:'chatgpt',model:'mock'});
  tasks.recastVision=async ({question,bytes,filename})=>{
    if(filename==='samples.png')return {status:'read',content:JSON.stringify({issue:'clear',detail:''})};
    const id=frameIds.get(sha(bytes));
    planned.push({id,...JSON.parse(question.split('\n').at(-1))});
    return {status:'read',content:JSON.stringify({prompt:rewritten(id),exclude:[],route:'veda'})};
  };
  return {tasks,ops,home,workspace,video,projects,expectedProject,frameIds,planned,update:()=>version='updated'};
}

test('recast retry keeps completed shots, archives a failed attempt and finishes the confirmed film once',async t=>{
  const {tasks,workspace,video,projects,expectedProject,frameIds,planned,update}=await fixture(t);
  // Exercise submission and the durable follower separately, including a failure in the latter.
  const edit=video.transport,sent=[],polled=[],edits=[];
  video.transport=async request=>{
    if(request.name==='video_edit'){edits.push(request.args.dry_run?'check':'export');return edit(request);}
    assert.equal(request.name,'video_generate');
    const {config,output_dir,task_id,filename}=request.args;
    if(config){
      const id=frameIds.get(sha(readFileSync(config.first_frame_path)));
      assert.equal(config.model,'minimax-h3-veda');
      assert.ok(config.prompt.includes(rewritten(id)));
      sent.push({id,output_dir,prompt:config.prompt,seed:config.seed});
      return {status:'running',task_id:'remote-'+sent.length};
    }
    const {id,output_dir:dir}=sent[Number(task_id.slice(7))-1];
    assert.equal(dir,output_dir);
    polled.push(task_id);
    mkdirSync(dir,{recursive:true});
    if(task_id==='remote-2'){
      writeFileSync(join(dir,'task.json'),JSON.stringify({task_id}));
      return {status:'failed',task_id,error:'Spark Veda exited 137',error_code:'spark_veda_oom',
        oom_killed:true,memory_limit_gib:64,memory_peak_bytes:64*1024**3,exit_code:137};
    }
    const path=join(dir,filename),bytes=readFileSync(join(workspace,id+'.mp4'));
    writeFileSync(path,bytes);
    return {status:'succeeded',task_id,path,size_bytes:bytes.length,sha256:sha(bytes)};
  };
  const read=()=>recastStoryboard(tasks,projects,{expectedProject});
  const retry=input=>recastStoryboard(tasks,projects,input,{retry:true});
  const {manifestSha256}=await read();
  assert.deepEqual(planned,[]);
  const {taskId}=await recastStoryboard(tasks,projects,{expectedProject,manifestSha256},{confirm:true});
  // All generated shots, including the one after the failure, are planned
  // against their own first frames at confirmation. Local S03 stays local.
  const expected=Object.entries(motions).map(([id,[motion]])=>({id,motion,duration:4,visibleSeconds:0.5}));
  assert.deepEqual(planned,expected);
  tasks.runtimeBridge={hostTools:[]};tasks.tick();
  const failed=await terminal(tasks,taskId);
  assert.equal(failed.taskStatus,'failed');
  assert.deepEqual(failed.shots.map(s=>s.status),['succeeded','failed','planned','planned']);
  const [success,failure]=failed.shots,record=video.get('remote',failure.recordId);
  assert.equal(record.remoteStatus,'failed');
  assert.equal(record.following,false);
  assert.notEqual(record.runId,failed.runId);
  // The worker may have published its terminal cleanup receipt while the
  // supervisor is still exiting. The scheduler still owns that slot.
  const jobId=tasks.row('run',failed.runId).jobId;
  const worker=tasks.workers.get(jobId);
  if(!worker)tasks.workers.set(jobId,{});
  const board=await read();
  if(!worker)tasks.workers.delete(jobId);
  assert.equal(board.taskId,taskId);
  assert.deepEqual(board.retry?.remainingShots,['S02','S04']);
  assert.equal(failure.failureCode,'spark_veda_oom');
  assert.equal(failure.memoryPeakBytes,64*1024**3);
  assert.equal(failure.exitCode,137);
  assert.match(board.retry.message,/内存不足/);
  assert.match(board.retry.message,/64 GiB/);
  assert.match(board.retry.message,/S02/);
  assert.equal(tasks.reports.current(tasks.row('task',taskId)).summary,board.retry.message);
  const {runId,filmRevision,shotId}=board.retry;
  assert.equal(runId,failed.runId);assert.equal(filmRevision,failed.revision);assert.equal(shotId,'S02');
  const click={expectedProject,manifestSha256,taskId,runId,filmRevision,shotId};
  for(const stale of [{runId:record.runId},{filmRevision:filmRevision+1},{taskId:'another-task'}]){
    await assert.rejects(retry({...click,...stale}),/recast_retry_stale/);
  }
  await assert.rejects(retry({...click,manifestSha256:'0'.repeat(64)}),/recast_storyboard_changed/);
  for(const target of ['S01','S03','S04'])await assert.rejects(retry({...click,shotId:target}),/recast_retry_unavailable/);
  video.put('remote',{...record,remoteStatus:'submission_not_confirmed'});
  assert.equal((await read()).retry,undefined);
  await assert.rejects(retry(click),/recast_retry_unavailable/);
  video.put('remote',record);
  const occupied=join(workspace,'S04');
  mkdirSync(occupied);
  writeFileSync(join(occupied,'generate.json'),'{}');
  assert.match((await read()).failureMessage,/S04.*记录/);
  await assert.rejects(retry(click),/recast_retry_unavailable/);
  rmSync(occupied,{recursive:true});
  // A retry cannot silently replace an accepted clip or incorporate changed local material.
  for(const [path,error] of [[success.artifact.path,/recast_retry_output_missing/],[join(workspace,'S03.mp4'),/recast_storyboard_changed/]]){
    const original=readFileSync(path);
    writeFileSync(path,'replacement');
    await assert.rejects(retry(click),error);
    writeFileSync(path,original);
  }
  assert.equal(tasks.filmStatus(taskId).revision,filmRevision);
  assert.deepEqual(sent.map(s=>s.id),['S01','S02']);

  update();
  const [started,replay]=await Promise.all([retry(click),retry(click)]);
  assert.equal(started.taskId,taskId);assert.equal(replay.taskId,taskId);
  assert.equal(tasks.resumeVideo(record),false);
  const finished=await terminal(tasks,taskId);
  assert.equal(finished.taskStatus,'completed',JSON.stringify(finished));
  assert.equal(finished.progress.phase,'review_export');
  assert.equal(finished.revision,filmRevision+1);
  assert.equal(finished.output.withinTarget,true);
  assert.equal(finished.output.metadata.duration,2);
  const versions=id=>Object.fromEntries(tasks.row('run',id).skills.map(skill=>[skill.name,skill.version]));
  assert.deepEqual(versions(runId),{'aesthetic-video-workflow':'original','video-production':'original'});
  assert.deepEqual(versions(finished.runId),{'aesthetic-video-workflow':'original','video-production':'updated'});
  assert.equal(finished.shots[0].recordId,success.recordId);
  assert.deepEqual(finished.shots[0].artifact,success.artifact);
  assert.notEqual(finished.shots[1].recordId,failure.recordId);
  assert.deepEqual(finished.shots[1].previousAttempts.map(a=>a.recordId),[failure.recordId]);
  assert.notEqual(sent[1].output_dir,sent[2].output_dir);
  assert.deepEqual(video.get('remote',failure.recordId),record);
  assert.equal(readFileSync(join(record.outputDir,'task.json'),'utf8'),JSON.stringify({task_id:record.remoteTaskId}));
  assert.equal((await read()).retry,undefined);
  const runs=tasks.detail(taskId).runs.length;
  assert.equal((await retry(click)).taskId,taskId);
  assert.equal(tasks.detail(taskId).runs.length,runs);
  assert.deepEqual(sent.map(s=>s.id),['S01','S02','S02','S04']);
  assert.equal(sent[2].prompt,sent[1].prompt);
  assert.equal(sent[2].seed,sent[1].seed);
  assert.deepEqual(planned,expected);
  assert.deepEqual(polled,['remote-1','remote-2','remote-3','remote-4']);
  assert.deepEqual(edits,['check','export']);
});

async function confirmed(t,api){
  const f=await fixture(t,api);
  const {tasks,projects,expectedProject}=f;
  const read=()=>recastStoryboard(tasks,projects,{expectedProject});
  const {manifestSha256}=await read();
  const {taskId}=await recastStoryboard(tasks,projects,{expectedProject,manifestSha256},{confirm:true});
  function retry({runId,filmRevision,shotId,uploadResume}){
    return recastStoryboard(tasks,projects,{taskId,manifestSha256,expectedProject,runId,filmRevision,shotId,
      ...(uploadResume!==undefined?{uploadResume}:{})},{retry:true});
  }
  return {...f,read,retry,taskId};
}

for(const mode of ['interrupted','lost'])test('native Veda API retry keeps one job across '+mode+' handoff',async t=>{
  const api=offlineSparkVideo();
  api.setMode(mode);
  const {read,retry,tasks,taskId}=await confirmed(t,api);
  tasks.runtimeBridge={hostTools:[]};
  tasks.tick();
  const initial=await terminal(tasks,taskId);
  assert.equal(initial.taskStatus,'failed');
  const board=await read();
  const id=board.production.shots[0].remoteTaskId;
  assert.match(id,/^veda_[0-9a-f]{32}$/);
  assert.equal(board.retry.remoteTaskId,id);
  if(mode==='interrupted'){
    assert.equal(board.retry.uploadResume,true);
    assert.equal(api.calls().some(line=>line.startsWith('PUT jobs/')),false);
    await assert.rejects(retry({...board.retry,uploadResume:undefined}),/recast_retry_stale/);
  }else{
    assert.equal(board.retry.uploadResume,undefined);
    assert.ok(api.calls().includes('PUT jobs/'+id));
    await assert.rejects(retry({...board.retry,uploadResume:true}),/recast_retry_stale/);
  }
  api.setMode('failed');
  await retry(board.retry);
  const done=await terminal(tasks,taskId);
  assert.equal(done.shots[0].status,'failed');
  assert.equal(done.shots[0].remoteTaskId,id);
  assert.deepEqual(api.calls().filter(line=>line.startsWith('PUT jobs/')),['PUT jobs/'+id]);
  assert.equal(api.calls().at(-1),'GET jobs/'+id);
});

for(const legacy of [true,false])test('only an explicit same-ID repair may resume a Veda upload, legacy='+legacy,async t=>{
  const {read,retry,tasks,video,taskId,update}=await confirmed(t);
  const originalId='veda_'+'a'.repeat(32),calls=[];
  let staged,receipt;
  video.transport=async request=>{
    const {config,task_id,output_dir}=request.args;
    calls.push(request);
    if(config){
      assert.equal(calls.length,1);
      staged=config;
      mkdirSync(output_dir,{recursive:true});
      const code=legacy?'spark_submit_unconfirmed':'spark_upload_interrupted';
      receipt={id:originalId,status:'submission_not_confirmed',not_accepted:false,error_code:code,provider:config.model};
      writeFileSync(join(output_dir,'task.json'),JSON.stringify(receipt));
      writeFileSync(join(output_dir,'config.json'),JSON.stringify(config));
      return {status:'running',task_id:originalId,error:code,error_code:code,phase:legacy?'polling':'uploading'};
    }
    assert.equal(task_id,originalId);
    if(request.uploadResume)return {status:'submitted',task_id};
    if(calls.some(call=>call.uploadResume))return {status:'failed',task_id,error:'synthetic worker failure'};
    throw Error('spark_submit_unconfirmed');
  };
  tasks.runtimeBridge={hostTools:[]};
  tasks.tick();
  const failed=await terminal(tasks,taskId);
  assert.equal(failed.taskStatus,'failed');
  const board=await read();
  assert.equal(board.production.shots[0].recoveryCode,'spark_upload_interrupted');
  assert.equal(board.retry.uploadResume,true);
  assert.equal(board.retry.remoteTaskId,originalId);
  const previous=tasks.row('run',board.retry.runId);
  assert.equal(calls.length,legacy?5:1);
  assert.ok(!calls.some(call=>call.uploadResume));
  await assert.rejects(retry({...board.retry,uploadResume:undefined}),/recast_retry_stale/);
  await assert.rejects(retry({...board.retry,uploadResume:'true'}),/invalid_recast_storyboard/);
  update();
  await Promise.all([retry(board.retry),retry(board.retry)]);
  const done=await terminal(tasks,taskId);
  assert.equal(done.taskStatus,'failed');
  assert.equal(calls.filter(call=>call.args.config).length,1);
  const repairs=calls.filter(call=>call.uploadResume);
  assert.equal(repairs.length,1);
  assert.deepEqual(repairs[0].uploadResume,{taskId:originalId,frameSha256:sha(readFileSync(staged.first_frame_path)),
    configSha256:sha(JSON.stringify(staged))});
  assert.equal(calls.at(-1).uploadResume,undefined);
  assert.equal(calls.at(-1).args.task_id,originalId);
  assert.equal(previous.skills.find(s=>s.name==='video-production').version,'original');
  const latest=tasks.row('run',done.runId);
  assert.equal(latest.skills.find(s=>s.name==='video-production').version,'updated');
  assert.equal(latest.skills.find(s=>s.name==='aesthetic-video-workflow').version,'original');
});

test('a changed frozen upload configuration cannot be sent to Spark',async t=>{
  const {read,retry,tasks,video,taskId}=await confirmed(t);
  let calls=0;
  video.transport=async ({args:{config,output_dir}})=>{
    calls++;
    const task_id='veda_'+'b'.repeat(32);
    mkdirSync(output_dir,{recursive:true});
    writeFileSync(join(output_dir,'task.json'),JSON.stringify({id:task_id,status:'submission_not_confirmed',
      error_code:'spark_upload_interrupted',not_accepted:false,provider:config.model}));
    writeFileSync(join(output_dir,'config.json'),JSON.stringify({...config,prompt:'replaced'}));
    return {status:'running',task_id,error:'spark_upload_interrupted',phase:'uploading'};
  };
  tasks.runtimeBridge={hostTools:[]};
  tasks.tick();
  await terminal(tasks,taskId);
  await retry((await read()).retry);
  const done=await terminal(tasks,taskId);
  assert.equal(done.shots[0].recoveryCode,'spark_upload_conflict');
  assert.equal((await read()).retry,undefined);
  assert.equal(calls,1);
});

for(const fault of ['before','permanent','network','unknown'])test('native recovery retains dispatch evidence: '+fault,async t=>{
  const {read,retry,tasks,video,taskId,workspace,frameIds,planned}=await confirmed(t);
  const edit=video.transport,submitted=[],polls=[];
  let repaired=false;
  video.transport=async request=>{
    if(request.name==='video_edit')return edit(request);
    const {config,output_dir,task_id,filename}=request.args;
    if(config){
      const shot=frameIds.get(sha(readFileSync(config.first_frame_path)));
      if(shot==='S01'&&!repaired&&fault==='before')throw Object.assign(Error('invalid_veda_memory'),{beforeSubmit:true});
      submitted.push(shot);
      if(!repaired&&fault==='unknown')throw Error('lost acknowledgement');
      return {status:'running',task_id:'remote-'+shot};
    }
    polls.push(task_id);
    if(!repaired){
      if(fault==='permanent')throw Object.assign(Error('bad file'),{resumeCode:'video_clip_too_short'});
      return {status:'running',task_id,error:'connection closed',phase:'downloading'};
    }
    const shot=task_id.slice(7);
    assert.equal(join(workspace,shot),output_dir);
    const bytes=readFileSync(join(workspace,shot+'.mp4')),path=join(output_dir,filename);
    mkdirSync(output_dir,{recursive:true});
    writeFileSync(path,bytes);
    return {status:'succeeded',task_id,path,size_bytes:bytes.length,sha256:sha(bytes)};
  };
  tasks.runtimeBridge={hostTools:[]};
  tasks.tick();
  const failed=await terminal(tasks,taskId);
  assert.equal(failed.taskStatus,'failed');
  const board=await read();
  if(fault==='unknown'){
    assert.equal(board.retry,undefined);
    assert.equal(failed.shots[0].status,'unknown');
    assert.deepEqual(submitted,['S01']);
    return;
  }
  if(fault==='before'){
    assert.equal(board.retry.mode,'preflight');
    assert.equal(failed.shots[0].status,'planned');
    assert.match(failed.progress.summary,/尚未提交生成/);
    assert.equal(submitted.length,0);
    const folder=join(workspace,'S01');
    mkdirSync(folder,{recursive:true});
    writeFileSync(join(folder,'generate.json'),'{}');
    assert.equal((await read()).retry,undefined);
    await assert.rejects(retry(board.retry),/recast_retry_unavailable/);
    rmSync(join(folder,'generate.json'));
  }else{
    assert.equal(board.retry.mode,'resume');
    assert.equal(board.retry.remoteTaskId,'remote-S01');
    assert.equal(failed.shots[0].following,false);
    assert.equal(failed.shots[0].recoveryCode,fault==='permanent'?'video_clip_too_short':'video_download_stalled');
    assert.equal(polls.length,fault==='permanent'?1:5);
  }
  repaired=true;
  const [started,duplicate]=await Promise.all([retry(board.retry),retry(board.retry)]);
  assert.equal(started.taskId,duplicate.taskId);
  const result=await terminal(tasks,taskId);
  assert.equal(result.taskStatus,'completed',JSON.stringify(result.progress));
  assert.equal(result.output.withinTarget,true);
  assert.equal(result.revision,failed.revision);
  assert.equal(result.shots[0].remoteTaskId,'remote-S01');
  assert.equal(result.shots[0].recoveryCode,undefined);
  assert.deepEqual(submitted,['S01','S02','S04']);
  assert.equal(planned.length,3);
});

test('only a verified reboot on this machine releases a lost film worker, retaining any known Spark ID',async t=>{
  const {tasks,home,workspace,video,ops,taskId}=await confirmed(t);
  const {filmWorkerBoot,bootCleanupReceipt}=await import('../tasks/film-boot.mjs');
  const boot=filmWorkerBoot();
  if(!boot){t.skip('host does not provide boot identities');return;}
  clearInterval(tasks.timer);
  const previous={...boot,session:'0'.repeat(64)};
  assert.equal(bootCleanupReceipt({filmBoot:boot},boot),undefined);
  assert.equal(bootCleanupReceipt({filmBoot:previous},{...boot,host:'1'.repeat(64)}),undefined);
  assert.equal(bootCleanupReceipt({},boot),undefined);
  const task=tasks.row('task',taskId),run=tasks.row('run',task.runId),job=tasks.row('job',run.jobId);
  tasks.put('task',{...task,status:'running'});
  tasks.put('run',{...run,status:'running'});
  tasks.put('job',{...job,status:'running',cleanupConfirmed:false,filmBoot:boot});
  const restart=()=>{
    const next=new TaskManager({ops,home,workspace});
    clearInterval(next.timer);
    return next;
  };
  const same=restart();
  assert.equal(same.queries.holdsSlot(),true);
  assert.equal(same.row('task',taskId).status,'interrupted');
  same.put('job',{...same.row('job',job.id),filmBoot:previous});
  const outputDir=join(workspace,'S01'),recordId='video-'+sha(outputDir);
  video.put('remote',{id:recordId,taskId,runId:run.id,outputDir,assignmentVersion:run.assignmentVersion??1,remoteStatus:'submitting',
    provider:'minimax-h3-veda',remoteTaskId:'saved-id',autoGenerate:true,resumeIntent:true,following:false,nextPollAt:0});
  const recovered=restart();
  assert.equal(recovered.queries.holdsSlot(),false);
  assert.ok(recovered.row('job',job.id).cleanupAfterReboot);
  const calls=[];
  const service=new VideoService({db:ops.db,tasks:recovered,home,transport:async({args})=>{
    calls.push(args);
    return {status:'running',task_id:args.task_id};
  }});
  recovered.video=service;
  await service.tick();
  assert.equal(recovered.row('task',taskId).status,'waiting_event');
  assert.deepEqual(calls.map(r=>[r.task_id,r.config]),[['saved-id',undefined]]);
  await service.close();
});

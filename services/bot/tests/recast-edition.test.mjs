import assert from 'node:assert/strict';
import {mockVideoOwner} from './fixtures/spark-video-api.mjs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,relative} from 'node:path';
import {Readable} from 'node:stream';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {createControls} from '../controls.mjs';
import {Operations} from '../operations.mjs';
import {uploadProjectAsset} from '../projects/assets.mjs';
import {ProjectService} from '../projects/service.mjs';
import {ProjectStore} from '../projects/store.mjs';
import {createVideoTransport,VideoService} from '../skills/video.mjs';
import {recordFilmReview,verifyFilmExport} from '../tasks/film-production-evidence.mjs';
import {TaskManager} from '../tasks/manager.mjs';
import {prepareRecastStoryboard,revisionFlights} from '../tasks/recast-preparation.mjs';
import {representativeFrames} from '../tasks/recast-edition-media.mjs';
import {recastStoryboard} from '../tasks/recast-storyboard.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const oldIds=['S03','S04','S05','S15','S16','S18','S19'];
const changes=['S02','S07','S08','S09','S10','S11','S12','S13','S14'];
const cuts=[0,1,88,116,146,232,317,374,433,490,606,635,691,721,749,781,840,896,934,974];
const canonical='analysis/recast-storyboard.json';

// Recreate the legacy, manually timed board with synthetic media. There is
// no version-local storyboard.json or plan.json on the first edition.
async function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-edition-'))),workspace=join(home,'project');
  mkdirSync(workspace);
  mockVideoOwner(home);
  const ops=new Operations({home,workspace}),tasks=new TaskManager({ops,home,workspace});
  t.after(async()=>{await tasks.close();ops.close();rmSync(home,{recursive:true,force:true});});
  const store=new ProjectStore({ops,home,workspace}),projects=tasks.projects=new ProjectService({store,ops});
  const film=store.mutate({action:'create',actionId:'create',name:'旧版换角',sceneId:'film',directory:workspace,recastMode:'fixed-template'}).result;
  store.select({actionId:'enter',projectId:film.id,focus:'work',revision:store.state().revision});
  const expectedProject={projectId:film.id,revision:store.state().revision};
  const control=createControls({ops,tasks,projects});
  const read=()=>control('/recast-storyboard',{expectedProject});
  const bound=({manifestSha256})=>({expectedProject,manifestSha256});
  const confirm=board=>control('/recast-storyboard-confirm',bound(board));
  const discard=board=>control('/recast-edition-discard',bound(board));
  const options=(board,taskId)=>control('/recast-edition-options',{...bound(board),...(taskId?{taskId}:{})});
  const history=board=>control('/recast-edition-options',{...bound(board),historyOnly:true});
  const submit=input=>control('/recast-edition-create',input);
  const path=name=>join(workspace,name);
  const json=name=>JSON.parse(readFileSync(path(name)));
  function save(name,bytes){
    mkdirSync(dirname(path(name)),{recursive:true});
    writeFileSync(path(name),bytes,{flag:'wx'});
    return {path:name,sha256:hash(bytes)};
  }

  const bin=process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,'ffmpeg'):'ffmpeg';
  execFileSync(bin,['-nostdin','-v','error','-f','lavfi','-i','color=red:s=90x160:r=30:d=32.4666',
    '-f','lavfi','-i','sine=f=440:d=32.482','-map','0:v','-map','1:a','-c:v','libx264','-threads','1','-c:a','aac',join(home,'sample.mp4'),
    '-map','0:v','-t','4','-c:v','libx264','-threads','1',join(home,'clip.mp4'),
    '-map','1:a',join(home,'sound.wav'),'-map','0:v','-pix_fmt','rgba','-threads','1','-frames:v','1',join(home,'preview.png'),
    '-map','0:v','-vf','scale=864:1536','-threads','1','-frames:v','1',join(home,'portrait.png')]);
  const sample=readFileSync(join(home,'sample.mp4')),png=readFileSync(join(home,'preview.png')),portrait=readFileSync(join(home,'portrait.png'));
  const clip=readFileSync(join(home,'clip.mp4'));
  const upload=(slot,filename,bytes)=>uploadProjectAsset({projects,requests:{exclusive:fn=>fn()}},
    {projectId:film.id,slot,filename,stream:Readable.from([bytes])});
  await upload('template','template04.mp4',sample);
  await upload('before','before.png',portrait);
  await upload('after','after.png',portrait);
  const initial=await prepareRecastStoryboard(tasks,projects,{expectedProject},recastStoryboard,async()=>({stage:'unsupported_template'}));
  assert.equal(initial.stage,'unsupported_template');
  const version='t04pts',dir='analysis/'+version,segmentList=[],firstFrames={},previews=[];
  const audio=save('analysis/audio.wav',readFileSync(join(home,'sound.wav')));
  const shots=cuts.slice(1).map((outFrame,i)=>{
    const id='S'+String(i+1).padStart(2,'0'),inFrame=cuts[i],generated=oldIds.includes(id);
    const preview=save(dir+'/previews/'+id+'.png',png);
    previews.push({id,...preview});
    const source=generated||id==='S17'?{shotId:id==='S17'?'S05':id}:i===0?preview:
      {path:initial.inputPaths.template,sha256:hash(sample),startFrame:inFrame};
    const segment={shot:id,inFrame,outFrame,source};
    if(id==='S05'||id==='S17')segment.overlay=save(dir+'/'+id+'-overlay.png',png);
    segmentList.push(segment);
    const base={id,label:'镜头 '+id,start:inFrame/30,end:outFrame/30};
    if(!generated)return {...base,kind:'local'};
    firstFrames[id]=segment.overlay?save(dir+'/frames/'+id+'.png',portrait):preview;
    return {...base,kind:'generate',firstFrame:firstFrames[id],prompt:'自然眨眼',duration:4,model:'minimax-h3-veda',outputDir:'production/'+version+'/'+id};
  });
  const timeline={kind:'film_edit_v1',version,firstFrames,segments:segmentList,audio};
  const timelinePath=dir+'/timeline.json',target={width:90,height:160,fps:30,duration:32.482};
  save(timelinePath,JSON.stringify(timeline));
  const manifest=save(canonical,JSON.stringify({kind:'recast_storyboard_v1',version,target,shots,previews,timelinePath,exportPath:'exports/t04pts.mp4'}));

  const planned=[],frames=[];
  tasks.skills={snapshot:()=>[{name:'aesthetic-video-workflow'},{name:'video-production'}],recordUsage(){},candidates:()=>[]};
  tasks.modelProviderRef=()=>({id:'chatgpt',model:'mock'});
  tasks.recastVision=async({bytes})=>{
    planned.push(hash(bytes));
    return {status:'read',content:JSON.stringify({route:'veda',exclude:[],prompt:'The person blinks gently while facing the camera in a steady shot.'})};
  };
  tasks.recastFrame=async(selection,shot,{revision,check})=>{
    check();
    assert.equal(selection.projectId,film.id);
    assert.match(revision.key,/^[0-9a-f]+$/);
    frames.push({...shot,feedback:revision.feedback});
    return {stage:'ready',...shot,label:shot.shotId,motionPrompt:'自然转头',
      ...save('analysis/recast-images/frame-'+revision.key+'/image.png',portrait)};
  };
  const video=tasks.video=new VideoService({db:ops.db,home,tasks,credential:()=>assert.fail('unexpected credential request'),
    transport:()=>assert.fail('unexpected video transport')});

  // Run the real confirmation and media preflight, but inject completed
  // host receipts instead of starting any workers or contacting a provider.
  async function finish({taskId}){
    const task=tasks.row('task',taskId),run=tasks.row('run',task.runId),job=tasks.row('job',run.jobId);
    const plan=task.filmProduction,status='completed';
    for(const shot of plan.shots.filter(s=>s.kind==='generate')){
      const outputDir=path(shot.outputDir),id='video-'+hash(outputDir);
      const file=save(shot.outputDir+'/video.mp4',clip);
      const artifact={path:path(file.path),size:clip.length,sha256:file.sha256};
      video.put('remote',{id,taskId,runId:run.id,remoteStatus:'succeeded',model:shot.model,outputDir,artifact});
      recordFilmReview(tasks.db,{taskId,shotId:shot.id,recordId:id,sha256:artifact.sha256,sourceId:'test',quote:'认可'});
    }
    save(plan.exportPath,sample);
    const result={status,path:path(plan.exportPath),size_bytes:sample.length,metadata:{...plan.target,duration:974/30,has_audio:true}};
    const receipt=await verifyFilmExport(task,plan,result);
    const timelineSha256=task.recastStoryboard.timelineSha256;
    video.put('action',{id:'edit-'+taskId,name:'video_edit',status:'settled',taskId,runId:run.id,
      result:{status,filmExport:{...receipt,timelineSha256}}});
    tasks.put('task',{...task,status,filmAutoCompose:{...task.filmAutoCompose,runId:run.id}});
    tasks.put('run',{...run,status,recastGeneration:false,filmEditPlan:{timelineSha256}});
    tasks.put('job',{...job,status,cleanupConfirmed:true});
    const done=await read();
    assert.equal(done.production.outputStatus,'available');
    return done;
  }
  const old=await finish(await confirm(await read()));
  assert.deepEqual(old.production.retakes.map(s=>s.shotId),oldIds);
  planned.length=0;
  async function wait(until){
    const deadline=Date.now()+90000;
    while(revisionFlights(projects).size&&Date.now()<deadline){
      if(until?.())return read();
      await delay(10);
    }
    assert.equal(revisionFlights(projects).size,0);
    return read();
  }
  const input=(board,{taskId,runId,filmRevision,outputSha256,shots})=>({...bound(board),taskId,runId,filmRevision,outputSha256,
    edits:{shots:shots.map(({id,frames})=>({id,from:id,mode:'keep',frames})),audio:'keep'}});
  return {tasks,path,json,old,manifest,timeline,planned,frames,options,history,input,submit,wait,confirm,finish,discard,read};
}

test('a completed legacy recast can branch nine template shots, review first frames and keep verified takes across further editions',async t=>{
  const f=await fixture(t),{old,tasks,frames,planned}=f;
  const base=await f.options(old);
  assert.deepEqual(base.shots.filter(s=>s.template).map(s=>s.id),['S02','S06',...changes.slice(1)]);
  const request=f.input(old,base);
  for(const shot of request.edits.shots)if(changes.includes(shot.id)){
    Object.assign(shot,{mode:'frame',portrait:'before',feedback:'保留原有衣着'});
  }
  Object.assign(request.edits.shots[1],{frameIndex:3,portrait:'after',caption:'新字幕'});
  assert.equal((await f.submit(request)).stage,'revising');
  const ready=await f.wait();
  assert.equal(ready.stage,'ready',JSON.stringify(ready.editionRequest));
  assert.deepEqual(ready.edition,{parentVersion:'t04pts',parentTaskId:old.taskId});
  assert.notEqual(ready.version,old.version);
  assert.deepEqual(ready.generateShots,changes);
  assert.deepEqual(frames.map(s=>s.shotId),changes);
  assert.equal(frames[0].frameIndex,3);
  assert.equal(frames[0].portrait,'after');
  assert.equal(frames[0].feedback,'保留原有衣着');
  assert.deepEqual(planned,[]);
  assert.equal(tasks.all().length,1);
  const draft=f.json(canonical),timeline=f.json(draft.timelinePath);
  assert.notEqual(draft.exportPath,old.production.exportPath);
  assert.deepEqual(timeline.audio,f.timeline.audio);
  assert.deepEqual(timeline.segments.map(s=>s.outFrame),cuts.slice(1));
  assert.deepEqual(timeline.segments[1].source,{shotId:'S02'});
  assert.equal(timeline.segments[1].caption,'新字幕');
  assert.deepEqual(timeline.segments[5],f.timeline.segments[5]);
  for(const shot of old.production.shots.filter(s=>s.kind==='generate')){
    const segment=timeline.segments.find(s=>s.shot===shot.id);
    assert.equal(segment.source.path,relative(tasks.workspace,shot.artifact.path));
    assert.equal(segment.source.sha256,shot.review.sha256);
  }
  assert.deepEqual(timeline.segments[16].source,timeline.segments[4].source);
  assert.deepEqual(timeline.segments[16].overlay,f.timeline.segments[16].overlay);
  assert.notDeepEqual(timeline.segments[16].overlay,timeline.segments[4].overlay);
  assert.deepEqual((await f.options(ready)).initialEdits,request.edits);
  await assert.rejects(f.confirm(old),/recast_storyboard_changed/);
  const clip=f.path(timeline.segments[4].source.path),backup=readFileSync(clip);
  writeFileSync(clip,'changed');
  await assert.rejects(f.confirm(ready),/film_edit_input_changed:S05/);
  assert.deepEqual(planned,[]);
  writeFileSync(clip,backup);
  const started=await f.confirm(ready);
  const past=await f.history(started);
  assert.deepEqual(Object.keys(past),['history']);
  assert.deepEqual(past.history.map(entry=>entry.taskId),[old.taskId]);
  const next=await f.finish(started);
  assert.deepEqual(next.production.scope.generateShots,changes);
  assert.equal(planned.length,9);
  assert.notEqual(next.taskId,old.taskId);
  const second=await f.options(next);
  assert.deepEqual(second.history.map(s=>s.taskId),[next.taskId,old.taskId]);
  assert(second.shots.find(s=>s.id==='S05').canMotion);
  const motion=f.input(next,second);
  Object.assign(motion.edits.shots[4],{mode:'motion',feedback:'头部保持稳定'});
  await f.submit(motion);
  const third=await f.wait();
  assert.deepEqual(third.generateShots,['S05']);
  assert.equal(third.edition.parentTaskId,next.taskId);
  assert.equal(frames.length,9);
  assert.equal(planned.length,9);
  const changed=f.json(f.json(canonical).timelinePath);
  assert.equal(changed.firstFrames.S05.sha256,f.timeline.firstFrames.S05.sha256);
  assert.deepEqual(changed.segments[16].source,timeline.segments[16].source);
  assert.equal((await f.discard(third)).taskId,next.taskId);
  assert.deepEqual(f.json(canonical),draft);
  const history=await f.options(next,old.taskId);
  assert.equal(history.version,old.version);
  const branch=f.input(next,history),rows=branch.edits.shots;
  branch.edits.shots=[{...rows[4],frames:24,removeOverlay:true,caption:'修改字幕'},
    {...rows[1],id:'R1',mode:'template',frames:15}];
  writeFileSync(f.path('inputs/track.wav'),readFileSync(f.path(f.timeline.audio.path)));
  Object.assign(branch.edits,{audio:'replace',audioPath:'inputs/track.wav'});
  await f.submit(branch);
  const fork=await f.wait();
  assert.equal(fork.stage,'ready',JSON.stringify(fork.editionRequest));
  assert.equal(fork.edition.parentTaskId,old.taskId);
  assert.deepEqual(fork.generateShots,[]);
  assert.equal(fork.target.duration,39/30);
  const recut=f.json(f.json(canonical).timelinePath);
  assert.deepEqual(recut.segments.map(s=>s.shot),['S05','R1']);
  assert.equal(recut.segments[0].overlay,undefined);
  assert.equal(recut.segments[0].caption,'修改字幕');
  assert.equal(recut.segments[1].source.startFrame,1);
  assert.equal(recut.segments[1].inFrame,24);
  assert.equal(recut.audio.path,'inputs/track.wav');
  // The all-local branch can go from review to a real FFmpeg export
  // without invoking either the image or motion provider.
  const {taskId}=await f.confirm(fork);
  const task=tasks.put('task',{...tasks.row('task',taskId),status:'running'});
  const run=tasks.put('run',{...tasks.row('run',task.runId),status:'running'});
  assert(run.filmEditPlan?.pendingInputs);
  assert(!run.recastGeneration);
  mkdirSync(tasks.directory(tasks.row('job',run.jobId)),{recursive:true});
  const local=createVideoTransport();
  tasks.video.transport=request=>{
    assert.equal(request.name,'video_edit');
    return local(request);
  };
  const result=await tasks.video.executeFilmEdit(task,run);
  assert(result.filmExport.withinTarget);
  assert(result.filmExport.metadata.has_audio);
  assert.equal(result.filmExport.path,f.path(task.filmProduction.exportPath));
  assert.notEqual(result.filmExport.path,old.production.output.path);
  assert.equal(frames.length,9);
  assert.equal(planned.length,9);
  assert.equal(tasks.filmStatus(next.taskId).outputStatus,'available');
  assert.equal(tasks.filmStatus(old.taskId).outputStatus,'available');
  assert.equal(hash(readFileSync(old.production.output.path)),old.production.output.sha256);
  assert.deepEqual(f.json(old.production.timelinePath),f.timeline);
  assert.equal(tasks.all().length,3);
});

test('stale and conflicting edits cannot duplicate image requests or replace the current cut',async t=>{
  const f=await fixture(t),{old,tasks}=f;
  const request=f.input(old,await f.options(old));
  const shot={...request.edits.shots[1],mode:'frame',portrait:'before',feedback:'调整服装颜色'};
  request.edits.shots=[shot];
  request.edits.audio='mute';
  for(const override of [{manifestSha256:'a'.repeat(64)},{outputSha256:'b'.repeat(64)},
      {runId:'stale'},{filmRevision:request.filmRevision+1}]){
    await assert.rejects(f.submit({...request,...override}),/recast_storyboard_changed/);
  }
  await assert.rejects(f.submit({...request,taskId:'elsewhere'}),/project_task_mismatch/);
  await assert.rejects(f.submit({...request,expectedProject:{...request.expectedProject,revision:0}}),/project_state_changed/);
  await assert.rejects(f.submit({...request,edits:{...request.edits,shots:[{...shot,outputDir:'override'}]}}),/invalid_recast_edition/);
  await assert.rejects(f.submit({...request,edits:{...request.edits,audio:'replace',audioPath:'../sound.wav'}}),/recast_edition_audio_invalid/);
  // S02 ends just before frame 88. The start of S03 must be rejected
  // before we can submit a paid first-frame job with the wrong source.
  await f.submit({...request,edits:{...request.edits,shots:[{...shot,frameIndex:88}]}});
  assert.equal((await f.wait()).editionRequest.reason,'recast_edition_frame_invalid');
  assert.deepEqual(f.frames,[]);

  const blocked=Promise.withResolvers();
  const retryAt=Date.now()+60_000;
  let calls=0;
  const render=tasks.recastFrame;
  tasks.recastFrame=async(...args)=>{
    calls++;
    assert.equal(args[2].edition,true);
    args[2].onProgress('retry_wait',{retryAttempt:1,retryLimit:1,retryAt,retryReason:'spark_image_memory_pressure'});
    await blocked.promise;
    return render(...args);
  };
  const results=await Promise.all([f.submit(request),f.submit(request)]);
  assert.deepEqual(results.map(v=>v.stage),['revising','revising']);
  try{
    const board=await f.wait(()=>calls>0);
    assert.equal(calls,1,JSON.stringify(board.editionRequest));
    assert.equal(board.editionRequest.total,1);
    assert.equal(board.editionRequest.shotId,'S02');
    assert.deepEqual(board.editionRequest,{stage:'revising',shotId:'S02',completed:0,total:1,imagePhase:'retry_wait',
      retryAttempt:1,retryLimit:1,retryAt,retryReason:'spark_image_memory_pressure',reason:undefined});
    assert.doesNotMatch(JSON.stringify(board),/调整服装颜色/);
    await assert.rejects(f.confirm(old),/recast_revision_busy/);
    await assert.rejects(f.submit({...request,edits:{...request.edits,audio:'keep'}}),/recast_revision_busy/);
    const original=tasks.row('task',old.taskId);
    tasks.put('task',{...original,filmRevision:original.filmRevision+1});
  }finally{blocked.resolve();}
  const after=await f.wait();
  assert.equal(after.editionRequest.stage,'failed');
  assert.equal(after.editionRequest.reason,'recast_storyboard_changed');
  assert.equal(after.editionRequest.retryAt,undefined);
  assert.equal(after.taskId,old.taskId);
  assert.equal(hash(readFileSync(f.path(canonical))),f.manifest.sha256);
  assert.equal(tasks.all().length,1);
  assert.deepEqual(f.planned,[]);
});

test('an interrupted edition keeps completed first frames across soundtrack and caption edits',async t=>{
  const f=await fixture(t),{old,tasks}=f;
  const request=f.input(old,await f.options(old));
  const [second,third,seventh]=[1,2,6].map(i=>request.edits.shots[i]);
  request.edits.shots=[{...second,mode:'frame',portrait:'before'},{...seventh,mode:'frame',portrait:'before'}];
  const submit=async input=>{
    assert.equal((await f.submit(input)).stage,'revising');
    return f.wait();
  };
  // The reused take only lasts four seconds. Even though it appears after
  // two requested images, reject this edit before any provider call.
  const short=await submit({...request,edits:{...request.edits,shots:[...request.edits.shots,{...third,frames:150}]}});
  assert.equal(short.editionRequest.reason,'recast_media_short:S03');
  assert.deepEqual(f.frames,[]);
  assert.equal(hash(readFileSync(f.path(canonical))),f.manifest.sha256);

  const render=tasks.recastFrame,calls=[];
  tasks.recastFrame=async(selection,shot,opts)=>{
    calls.push(shot.shotId);
    if(calls.length===1)opts.onProgress('retry_wait',{retryAttempt:1,retryLimit:1,retryReason:'recast_revision_vision_timeout'});
    if(calls.length===2)throw Error('recast_frame_unreadable');
    return render(selection,shot,opts);
  };
  const failed=await submit(request);
  assert.equal(failed.editionRequest.reason,'recast_frame_unreadable');
  assert.equal(failed.editionRequest.completed,1);
  assert.equal(failed.editionRequest.retryAttempt,undefined);
  assert.deepEqual(calls,['S02','S07']);
  assert.equal(failed.taskId,old.taskId);
  assert.deepEqual((await f.options(failed)).initialEdits,request.edits);
  assert.equal(hash(readFileSync(f.path(canonical))),f.manifest.sha256);

  const retry=structuredClone(request);
  retry.edits.shots[0].caption='新的剪辑字幕';
  retry.edits.audio='mute';
  const ready=await submit(retry);
  assert.equal(ready.stage,'ready',JSON.stringify(ready.editionRequest));
  assert.deepEqual(ready.generateShots,['S02','S07']);
  assert.deepEqual(calls,['S02','S07','S07']);
  const timeline=f.json(f.json(canonical).timelinePath);
  assert.equal(timeline.segments[0].caption,'新的剪辑字幕');
  assert.equal(timeline.audio,'mute');
  assert.equal((await f.discard(ready)).taskId,old.taskId);
  assert.equal(hash(readFileSync(f.path(canonical))),f.manifest.sha256);
  assert.equal(tasks.all().length,1);
  assert.deepEqual(f.planned,[]);
});

test('a restored verified export remains editable without treating a failed retake as a successful task',async t=>{
  const f=await fixture(t),{old,tasks}=f;
  const task=tasks.row('task',old.taskId),run=tasks.row('run',task.runId),job=tasks.row('job',run.jobId);
  const shot=old.production.shots.find(s=>s.id==='S03');
  const revision=old.production.revision+2;
  const restore={kind:'recastRestore',runId:task.runId,revision,shotId:shot.id,sha256:shot.artifact.sha256,recordId:shot.recordId};
  tasks.put('run',{...run,status:'failed'});
  tasks.put('job',{...job,status:'failed'});
  const restored={...task,status:'failed',filmRevision:revision,filmActions:[...(task.filmActions??[]),restore],
    filmProduction:{...task.filmProduction,exportPath:'exports/failed-take.mp4'}};
  tasks.put('task',{...restored,filmActions:[{...restore,recordId:'wrong-take'}]});
  assert.equal((await f.read()).canCreateEdition,false);
  tasks.put('task',restored);
  const current=await f.read();
  assert.equal(current.production.restoredShot,shot.id);
  assert.equal(current.canCreateEdition,true);
  const base=await f.options(current),request=f.input(current,base);
  assert.equal(base.history[0].taskId,old.taskId);
  request.edits.shots=[{...request.edits.shots[2],mode:'motion',feedback:'去掉眼镜，头部保持稳定'}];
  await f.submit(request);
  const ready=await f.wait();
  assert.equal(ready.stage,'ready',JSON.stringify(ready.editionRequest));
  assert.deepEqual(ready.generateShots,['S03']);
  assert.equal((await f.options(ready)).history[0].taskId,old.taskId);
  const result=await f.confirm(ready);
  const next=tasks.row('task',result.taskId);
  assert.deepEqual(next.recastStoryboard.motions[0].exclude,['eyeglasses']);
  assert.deepEqual(next.recastStoryboard.templateRanges,[{id:'S03',startFrame:88,frames:28}]);
  assert.equal(tasks.row('task',old.taskId).status,'failed');
});

test('presentation times map a variable-rate template to the original shot after a cut moves',async t=>{
  const sourceWorkspace=realpathSync(mkdtempSync(join(tmpdir(),'nova-edition-pts-')));
  t.after(()=>rmSync(sourceWorkspace,{recursive:true,force:true}));
  const bin=process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,'ffmpeg'):'ffmpeg';
  const template={path:'template.mp4'};
  execFileSync(bin,['-nostdin','-v','error','-f','lavfi','-i','color=red:s=90x160:r=30:d=0.5',
    '-vf','select=not(eq(n\\,2))','-fps_mode','vfr','-c:v','libx264','-threads','1',join(sourceWorkspace,template.path)]);
  const origins={cover:{startFrame:0,frames:1},moved:{startFrame:3,frames:1}};
  const choose=frameIndex=>representativeFrames({sourceWorkspace},template,{shots:[
    {id:'moved',mode:'frame',frames:1,frameIndex},{id:'cover',mode:'template',frames:1}]},origins,30);
  assert.deepEqual([...await choose()],[['moved',2],['cover',0]]);
  assert.equal((await choose(2)).get('moved'),2);
  await assert.rejects(choose(3),/recast_edition_frame_invalid/);
});

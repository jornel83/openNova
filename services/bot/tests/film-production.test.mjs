import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {createControls} from '../controls.mjs';
import {browserHandler} from '../web-http.mjs';
import {Requests} from '../requests.mjs';
import {ProjectService} from '../projects/service.mjs';
import {mkdtempSync,mkdirSync,readFileSync,realpathSync,rmSync,writeFileSync,unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {archiveBundle,skillDocument} from '../skills/bundle.mjs';
import {Operations} from '../operations.mjs';
import {TaskManager,taskTools} from '../tasks/manager.mjs';
import {VideoService} from '../skills/video.mjs';
import {TeamSupervisor} from '../team/supervisor.mjs';
import {filmNativeSpecAnswer} from '../film-spec-answer.mjs';
import {filmEditionConfirmation} from '../film-edition-confirmation.mjs';
import {recastMediaFor} from '../aesthetic-video-models.mjs';
import {authorizeFilmTool} from '../tasks/film-production.mjs';
import {correctFilmHistory} from '../../../scripts/correct-film-submission.mjs';

const scope={generateShots:['S01','S02'],allowEdit:false};
const plan={version:'v1',shots:['S01','S02'].map(id=>({id,model:'minimax-h3-veda',outputDir:'exports/'+id})),scope};
const input={kind:'agent',title:'Film',goal:'Produce two shots',permission:'full',skillNames:['video-production'],filmProduction:plan};

function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-film-'))),workspace=join(home,'project');mkdirSync(workspace);
  const ops=new Operations({home,workspace}),tasks=new TaskManager({ops,home,workspace});tasks.tick=()=>{};
  let projectId='project-a',requestId='request-1';
  tasks.projects={taskBinding:()=>({projectId,cwd:workspace,projectRevision:1})};
  tasks.skills={snapshot:()=>[{name:'video-production'}],candidates:()=>[],recordUsage:()=>{}};
  const calls=[];
  const video=tasks.video=new VideoService({db:ops.db,home,tasks,credential:()=> 'test-key',transport:async c=>{
    calls.push(c);return {status:'running',task_id:c.args.task_id??'remote-1'};
  }});
  const invoke=(name,args)=>taskTools(tasks,()=>({id:requestId})).find(([id])=>id===name)[3](args);
  function setStatus(id,status,awaiting){
    const task=tasks.row('task',id),run=tasks.row('run',task.runId),job=tasks.row('job',run.jobId);
    const dir=tasks.agentHome(task);mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'workspace.json'),JSON.stringify({path:workspace}));
    tasks.put('task',{...task,status});tasks.put('run',{...run,status});tasks.put('job',{...job,status,agentResult:{awaiting},cleanupConfirmed:true});
    return {task,run};
  }
  t.after(async()=>{await video.close();await tasks.close();ops.close();rmSync(home,{recursive:true,force:true});});
  return {home,workspace,tasks,video,ops,calls,invoke,setStatus,project:p=>projectId=p,request:r=>requestId=r};
}
test('new productions with the aesthetic skill pin Veda across creation, plan edits and retries',async t=>{
  const f=fixture(t);
  const skills=['aesthetic-video-workflow','video-production'];
  f.tasks.skills.snapshot=()=>skills.map(name=>({name}));
  const bytes=Buffer.from('89504e470d0a1a0a','hex');
  writeFileSync(join(f.workspace,'approved.png'),bytes);
  const firstFrame={path:'approved.png',sha256:createHash('sha256').update(bytes).digest('hex')};
  const request={...input,skillNames:skills,filmProduction:{...plan,shots:plan.shots.map(s=>({...s,firstFrame}))}};
  const foreign='doubao-seedance-2-0-fast-260128';
  const shots=plan.shots.map(s=>({...s,model:foreign}));
  assert.throws(()=>f.invoke('background_agent_start',{...request,filmProduction:{...plan,shots}}),/aesthetic_video_requires_minimax_h3_veda/);
  assert.throws(()=>f.invoke('background_agent_start',{...request,filmProduction:plan}),/film_first_frame_required/);
  const {taskId:id,runId}=f.invoke('background_agent_start',request);
  const status=f.tasks.filmStatus(id,{shotId:'S01'});
  assert.equal(status.aestheticVideoModel,'minimax-h3-veda');
  assert.deepEqual(status.modelSwitchOptions,[]);
  assert.throws(()=>f.tasks.setPlannedFilmModel({id,runId,projectId:'project-a',version:'v1',filmRevision:1,shotIds:['S01'],model:foreign}),/film_retry_model_unsupported/);
  assert.equal(f.tasks.filmStatus(id).revision,1);
  f.setStatus(id,'running');
  writeFileSync(join(f.workspace,'source.png'),bytes);
  const generate=(first_frame_path,stepId)=>f.video.execute({taskId:id,runId,stepId,name:'video_generate',args:{
    config:{prompt:'Blink.',first_frame_path},output_dir:'exports/S01'}});
  await assert.rejects(generate('source.png','source'),/film_first_frame_mismatch/);
  writeFileSync(join(f.workspace,'approved.png'),Buffer.concat([bytes,bytes]));
  await assert.rejects(generate('approved.png','replaced'),/film_first_frame_changed/);
  assert.deepEqual(f.calls,[]);
  writeFileSync(join(f.workspace,'approved.png'),bytes);
  await generate('approved.png','approved');
  const snapshot=f.calls[0].args.config.first_frame_path;
  assert.notEqual(snapshot,join(f.workspace,'approved.png'));
  assert.deepEqual(readFileSync(snapshot),bytes);
});

test('native HappyWan allows only the approved motion and first frame, then only the original job ID on retrieval',async t=>{
  const f=fixture(t),model='happywan',skillNames=['aesthetic-video-workflow','video-production'];
  f.tasks.skills.snapshot=()=>skillNames.map(name=>({name}));
  f.video.bailianCredential=()=>'bailian-test';
  const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
  const bytes=Buffer.from('89504e470d0a1a0a','hex'),firstFrame={path:'approved.png',sha256:sha(bytes)};
  const first_frame_path=join(f.workspace,firstFrame.path);
  writeFileSync(first_frame_path,bytes);
  const version='cloud-v1',shot={kind:'generate',id:'S01',model,outputDir:'shots/one',firstFrame};
  const timeline=JSON.stringify({kind:'film_edit_v1',version,firstFrames:{S01:firstFrame},
    segments:[{shot:shot.id,inFrame:0,outFrame:24,source:{shotId:shot.id}}]});
  writeFileSync(join(f.workspace,'timeline.json'),timeline);
  const filmProduction={version,shots:[shot],scope:{generateShots:[shot.id],allowEdit:true},timelinePath:'timeline.json',
    target:{duration:1,width:576,height:1024,fps:24},exportPath:'cut.mp4'};
  const spec={...input,id:'cloud-film',skillNames,filmProduction},prompt='The camera moves slowly.';
  const approved={timelineSha256:sha(timeline),mediaProfile:recastMediaFor(model),recipes:[{id:shot.id,prompt:'缓慢运镜',duration:4}],
    motions:[{id:shot.id,sha256:firstFrame.sha256,prompt,route:'veda'}]};
  const edition={version,timelineSha256:sha(timeline),generateShots:[shot.id]};
  const filmConfirmation=filmEditionConfirmation({...edition,videoModel:model});
  assert.throws(()=>f.tasks.create(spec,{filmConfirmation}),/film_edition_confirmation_mismatch/);
  assert.throws(()=>f.tasks.create(spec,{filmConfirmation:filmEditionConfirmation(edition),recastStoryboard:approved}),/film_edition_confirmation_mismatch/);
  f.tasks.create(spec,{filmConfirmation,recastStoryboard:approved});
  const {task,run}=f.setStatus(spec.id,'running');
  const output_dir=join(f.workspace,shot.outputDir);
  const config={model,prompt,first_frame_path,duration:4,ratio:'9:16',resolution:'720p',generate_audio:false,watermark:false};
  const authorize=(args,live=task,execution=run)=>authorizeFilmTool(f.ops.db,live,execution,'video_generate',{output_dir,...args});
  assert.deepEqual(f.tasks.filmStatus(task.id,{shotId:shot.id}).modelSwitchOptions,[]);
  for(const override of [{model:'happywan-prime'},{prompt:'Other'},{duration:5},{ratio:'1:1'},{resolution:'1080p'},
    {watermark:true},{generate_audio:true},{seed:1101},{reference_images:[]},{reference_task_type:'auto'},
    {reference_audios:['sound.wav']},{reference_videos:['template.mp4']},{last_frame_path:first_frame_path}]){
    assert.throws(()=>authorize({config:{...config,...override}}),/film_shot_not_authorized/);
  }
  assert.throws(()=>authorize({config,filename:'other.mp4'}),/film_shot_not_authorized/);
  assert.throws(()=>authorize({config},{...task,aestheticVideoModel:'happywan-prime'}),/recast_video_model_conflict/);
  assert.throws(()=>authorize({config},task,{...run,recastGeneration:false}),/film_shot_not_authorized/);
  assert.throws(()=>authorize({config},{...task,recastStoryboard:{...approved,motions:[]}}),/recast_storyboard_changed/);
  assert.throws(()=>authorize({config:{...config,first_frame_path:'other.png'}}),/film_first_frame_mismatch/);
  assert.throws(()=>authorizeFilmTool(f.ops.db,task,run,'video_submit',{output_dir,config}),/film_use_video_generate/);
  const call=(stepId,args)=>f.video.execute({taskId:task.id,runId:run.id,stepId,name:'video_generate',args:{output_dir,...args}});
  const result=await call('submit',{config});
  const record=f.video.get('remote',result.videoRecordId);
  assert.equal(record.provider,'bailian');
  assert.equal(record.model,model);
  f.video.put('remote',{...record,following:false,resumeCode:'video_poll_stalled'});
  const resume={shotId:shot.id,recordId:record.id,remoteTaskId:record.remoteTaskId};
  const next={...run,status:'running',recastResume:resume};
  const get={task_id:record.remoteTaskId};
  assert.throws(()=>authorize(get),/recast_retry_stale/);
  assert.throws(()=>authorize({task_id:'different'},task,next),/recast_retry_stale/);
  assert.throws(()=>authorize(get,task,{...next,recastResume:{...resume,uploadResume:true}}),/recast_retry_stale/);
  assert.throws(()=>authorize({config},task,next),/film_shot_not_authorized/);
  f.tasks.put('run',next);
  await call('retrieve',get);
  assert.equal(f.calls.length,2);
  assert.equal(f.calls[1].args.config,undefined);
  assert.equal(f.calls[1].args.task_id,record.remoteTaskId);
  assert.equal(f.ops.db.prepare('SELECT COUNT(*) AS n FROM task_video_remote').get().n,1);
});

test('the medical film scene pins single shots while generally available employee skills leave other projects unrestricted',t=>{
  const f=fixture(t),skills=['aesthetic-video-workflow','video-production'];
  f.tasks.skills.snapshot=()=>skills.map(name=>({name}));
  const single={...input,skillNames:undefined,filmProduction:undefined};
  function create(sceneId) {
    f.tasks.projects.taskBinding=()=>({projectId:sceneId,cwd:f.workspace,projectRevision:1,projectContext:{project:{sceneId}}});
    f.tasks.create({...single,id:'shot-'+sceneId});
    return f.tasks.row('task','shot-'+sceneId);
  }
  assert.equal(create('film').aestheticVideoModel,'minimax-h3-veda');
  assert.equal(create('general').aestheticVideoModel,null);
});

test('a production edition keeps one task across foreground requests and pins project and scope',t=>{
  const f=fixture(t),first=f.invoke('background_agent_start',input);
  f.request('request-2');
  assert.equal(f.invoke('background_agent_start',{...input,title:'Updated request wording'}).taskId,first.taskId);
  assert.equal(f.tasks.detail(first.taskId).runs.length,1);
  assert.equal(f.invoke('film_production_status',{}).productions[0].version,'v1');
  assert.equal(f.invoke('film_production_status',{}).production.taskId,first.taskId);
  assert.equal(f.invoke('film_production_status',{version:'v1'}).taskId,first.taskId);
  assert.throws(()=>f.invoke('background_agent_start',{...input,filmProduction:{...plan,shots:plan.shots.slice().reverse()}}),/film_version_conflict/);
  f.project('project-b');assert.throws(()=>f.invoke('film_production_status',{id:first.taskId}),/not_found/);
  assert.throws(()=>f.invoke('background_agent_continue',{id:first.taskId,runId:first.runId,filmRevision:1,filmScope:scope}),/film_project_mismatch/);
  assert.notEqual(f.invoke('background_agent_start',input).taskId,first.taskId);
});
test('only the matching legacy compose decision offers to resume the current unchanged edition',t=>{
  const f=fixture(t),plan={version:'v1',target:{duration:2,width:720,height:1280,fps:30},shots:[{id:'A',kind:'local'}],
    timelinePath:'timeline.json',exportPath:'cut.mp4',scope:{allowEdit:false,generateShots:[]}};
  writeFileSync(join(f.workspace,plan.timelinePath),'{}');
  const {task}=f.tasks.create({...input,id:'master',filmProduction:plan});
  f.setStatus(task.id,'completed');
  const db=f.ops.db,clicked=Date.now()+5,text=`我授权继续制作主任务 ${task.id}（制作版本 v1）。按这个版本已确认的分镜，仅用现有素材在本地剪辑、合成并导出成片。不要重新生成镜头或发布。`;
  db.exec('CREATE TABLE IF NOT EXISTS opennova_project_record(id TEXT PRIMARY KEY,project_id TEXT,status TEXT,body TEXT)');
  const save=(table,values)=>db.prepare('INSERT OR REPLACE INTO '+table+' VALUES('+values.map(()=>'?').join(',')+')').run(...values);
  save('records',['req','request',JSON.stringify({source:'web',input:text,projectId:task.projectId,createdAt:clicked,status:'failed'})]);
  const decision={type:'decision',source:{kind:'user',quote:text},sourceRequestId:'req'};
  const status=()=>f.tasks.filmStatus(task.id);
  const record=(state,extra)=>save('opennova_project_record',['d',task.projectId,state,JSON.stringify({...decision,...extra})]);
  assert.equal(status().progress.phase,'awaiting_edit');
  record('active',{sourceRequestId:'other'});assert.equal(status().progress.phase,'awaiting_edit');
  record('superseded');assert.equal(status().progress.phase,'awaiting_edit');
  record('active');assert.equal(status().progress.phase,'edit_pending_dispatch');assert.equal(status().previousComposeRequestId,'req');
  const live=f.tasks.row('task',task.id);assert.equal(live.filmProduction.scope.allowEdit,false);
  f.tasks.put('task',{...live,filmActions:[{at:clicked+1,scope:live.filmProduction.scope}]});
  assert.equal(status().progress.phase,'awaiting_edit');
});
test('narrowing active scope is idempotent, keeps the live follower, and prevents the next unauthorized submit',async t=>{
  const f=fixture(t),start=f.invoke('background_agent_start',input),id=start.taskId,runId=start.runId;
  f.setStatus(id,'running');
  const generate=(shot,step)=>f.video.execute({taskId:id,runId,stepId:step,name:'video_generate',args:{
    config:{model:'minimax-h3-veda',prompt:'gentle motion',duration:4},output_dir:join(f.workspace,'exports',shot),timeout_seconds:0,
  }});
  const pending=await generate('S01','1');
  assert.equal(pending.waitingForVideo,true);
  await assert.rejects(generate('S02','2'),/film_shot_in_progress/);
  f.setStatus(id,'waiting_event',{kind:'video',videoRecordId:pending.videoRecordId});
  assert.equal(f.tasks.detail(id).task.canContinue,false);
  assert.throws(()=>f.invoke('background_agent_continue',{id,runId,text:'Continue now'}),/task_retry_unavailable/);
  const narrow={id,runId,filmRevision:1,filmScope:{generateShots:[],allowEdit:false}};
  assert.equal(f.invoke('background_agent_continue',narrow).runId,runId);
  assert.equal(f.invoke('background_agent_continue',narrow).revision,2);
  f.request('new-message');
  assert.throws(()=>f.invoke('background_agent_continue',narrow),/film_revision_changed/);
  f.setStatus(id,'running');await assert.rejects(generate('S02','3'),/film_shot_not_authorized/);
  assert.equal(f.calls.length,1);
  const media=f.tasks.filmStatus(id).shots[0];assert.equal(media.remoteTaskId,'remote-1');assert.equal(media.following,true);
});
test('read-only receipt association verifies same project and file bytes without changing run history',async t=>{
  const f=fixture(t);const main=f.tasks.create({...input,filmProduction:undefined,id:'main'}).task;
  const legacy=f.tasks.create({...input,filmProduction:undefined,id:'legacy'}).task;
  f.setStatus(main.id,'failed');f.setStatus(legacy.id,'failed');
  const output=join(f.workspace,'exports/S01');mkdirSync(output,{recursive:true});const path=join(output,'video.mp4');writeFileSync(path,'abc');
  const sha=s=>createHash('sha256').update(s).digest('hex'),recordId='video-'+sha(output);
  f.video.put('remote',{id:recordId,taskId:legacy.id,runId:legacy.runId,model:'minimax-h3-veda',outputDir:output,autoGenerate:true,filename:'video.mp4',remoteStatus:'succeeded',remoteTaskId:'existing',artifact:{path,size:3,sha256:sha('abc')}});
  const payload={id:main.id,projectId:'project-a',filmProduction:plan,history:[{taskId:legacy.id,recordId,shotId:'S01'}]};
  const task=f.tasks.row('task',legacy.id);f.tasks.put('task',{...task,projectId:'other'});
  assert.throws(()=>f.tasks.importFilm(payload),/invalid_film_history/);
  f.tasks.put('task',task);
  assert.equal(f.tasks.importFilm(payload).shots[0].fileStatus,'available');assert.equal(f.tasks.importFilm(payload).runId,main.runId);
  assert.deepEqual(f.tasks.detail(legacy.id).filmMasters,[{taskId:main.id,version:'v1',shotIds:['S01']}]);
  assert.deepEqual(f.tasks.filmStatus(main.id).scope,{generateShots:[],allowEdit:false});
  const projects={validateExpected:expected=>({...expected,focus:'work'})};
  const handle=createControls({tasks:f.tasks,projects});
  const preview=(overrides={})=>handle('/background-film-production-preview',{
    id:main.id,shotId:'S01',sha256:sha('abc'),expectedProject:{projectId:'project-a',revision:1},...overrides
  });
  const result=await preview();
  assert.equal(result.contentType,'video/mp4');
  assert.deepEqual(result.bytes,Buffer.from('abc'));
  await assert.rejects(preview({shotId:'S02'}),/film_artifact_changed/);
  await assert.rejects(preview({sha256:sha('older take')}),/film_artifact_changed/);
  await assert.rejects(preview({expectedProject:{projectId:'other',revision:1}}),/project_task_mismatch/);
  assert.equal(f.tasks.filmStatus(main.id).shots[0].review,undefined);
  const approved=await handle('/background-film-production-review',{
    id:main.id,shotId:'S01',sha256:sha('abc'),expectedProject:{projectId:'project-a',revision:1}
  });
  assert.equal(approved.shots[0].review.recordId,recordId);
  writeFileSync(path,'def');assert.equal(f.tasks.filmStatus(main.id).shots[0].fileStatus,'changed');
  await assert.rejects(preview(),/film_artifact_changed/);
  unlinkSync(path);assert.equal(f.tasks.filmStatus(main.id).shots[0].fileStatus,'missing');
  assert.equal(f.tasks.detail(main.id).runs.length,1);
});

test('source detail links only explicit shot history from other open production masters in its project',t=>{
  const f=fixture(t),make=id=>f.tasks.create({...input,id,filmProduction:undefined}).task;
  const source=make('source'),other=make('other-source'),unrelated=make('ordinary');
  const link=(taskId,shotId)=>({taskId,shotId,recordId:'receipt-'+shotId});
  function seedMaster(id,version,history,closure){
    const task=f.tasks.row('task',id);
    f.tasks.put('task',{...task,filmProduction:{...plan,version},filmHistory:history,...closure?{closure:{status:closure}}:{}});
  }
  seedMaster(make('master-1').id,'edition-1',[link(source.id,'S02'),link(source.id,'S01')]);
  seedMaster(make('master-2').id,'edition-2',[link(other.id,'S01'),link(source.id,'S02')]);
  for(const state of ['closing','closed'])seedMaster(make('master-'+state).id,state,[link(source.id,'S01')],state);
  seedMaster(source.id,'own-edition',[link(source.id,'S01')]);
  f.project('other-project');
  seedMaster(make('foreign-master').id,'foreign',[link(source.id,'S01')]);
  f.ops.db.exec('PRAGMA query_only=ON');
  try{
    assert.deepEqual(f.tasks.detail(source.id).filmMasters,[
      {taskId:'master-2',version:'edition-2',shotIds:['S02']},
      {taskId:'master-1',version:'edition-1',shotIds:['S02','S01']},
    ]);
    assert.deepEqual(f.tasks.detail(other.id).filmMasters,[{taskId:'master-2',version:'edition-2',shotIds:['S01']}]);
    assert.equal(Object.hasOwn(f.tasks.detail(unrelated.id),'filmMasters'),false);
  }finally{f.ops.db.exec('PRAGMA query_only=OFF');}
});

test('a scoped revision delivers the shot feedback once to the current or next worker',t=>{
  const f=fixture(t),{taskId:id,runId}=f.invoke('background_agent_start',input);
  const {task}=f.setStatus(id,'waiting_event');
  const text='只重做 S01，转头更慢并保留首帧。';
  const args={id,runId,text,filmRevision:1,filmScope:{generateShots:['S01'],allowEdit:false}};
  const inbox=join(f.tasks.agentHome(task),'inbox.json');
  const messages=()=>JSON.parse(readFileSync(inbox,'utf8'));
  assert.equal(f.invoke('background_agent_continue',args).revision,2);
  assert.deepEqual(messages().map(m=>m.text),[text]);
  const [saved]=messages();
  assert.equal(saved.taskId,id);
  assert.deepEqual(saved.filmScopeUpdate,{revision:2,generateShots:['S01'],allowEdit:false,shots:[{id:'S01',model:'minimax-h3-veda',outputDir:'exports/S01'}]});
  // DB commit and inbox delivery survive a retry after an interrupted filesystem sync.
  unlinkSync(inbox);
  assert.equal(f.invoke('background_agent_continue',args).runId,runId);
  assert.deepEqual(messages(),[saved]);
  assert.equal(f.tasks.detail(id).runs.length,1);
  assert.equal(f.tasks.messages(task).length,1);
  f.setStatus(id,'failed');
  f.request('second-request');
  const stopped={...args,text:'继续时保留原先的构图。',filmRevision:2};
  const resumed=f.invoke('background_agent_continue',stopped);
  assert.notEqual(resumed.runId,runId);
  assert.equal(f.invoke('background_agent_continue',stopped).runId,resumed.runId);
  assert.equal(f.tasks.row('run',resumed.runId).instruction,stopped.text);
  assert.deepEqual(messages(),[saved]);
  assert.deepEqual(f.calls,[]);
});

test('an explicit film dispatch leaves the settled sample wait and follows each new Spark ID through download',async t=>{
  const f=fixture(t),ids=['S01','S04','S05'],model='minimax-h3-veda';
  const shots=['S02',...ids].map(id=>({id,model,outputDir:'exports/'+id}));
  const emptyScope={generateShots:[],allowEdit:false};
  const {task}=f.tasks.create({...input,id:'follow-film',filmProduction:{version:'v1',shots,scope:emptyScope}});
  const sampleDir=join(f.workspace,'exports/S02'),sampleId='video-'+createHash('sha256').update(sampleDir).digest('hex');
  const sample={id:sampleId,taskId:task.id,runId:task.runId,outputDir:sampleDir,model,remoteTaskId:'sample-remote',
    remoteStatus:'succeeded',following:false};
  f.video.put('remote',sample);
  f.setStatus(task.id,'waiting_event',{kind:'video',videoRecordId:sample.id,task_id:sample.remoteTaskId,output_dir:sampleDir});
  const waiting=f.tasks.row('task',task.id);
  f.tasks.put('task',{...waiting,automationPaused:true,management:{...waiting.management,enabled:true,paused:true}});
  const dispatch={id:task.id,runId:task.runId,filmRevision:1,filmScope:{generateShots:ids,allowEdit:false},text:'依次提交 S01、S04、S05，按原编号取回。'};
  const next=f.invoke('background_agent_continue',dispatch);
  assert.notEqual(next.runId,task.runId);
  assert.equal(f.invoke('background_agent_continue',dispatch).runId,next.runId);
  assert.equal(f.tasks.row('task',task.id).automationPaused,true);
  assert.equal(f.tasks.row('task',task.id).management.paused,true);

  const submitted=[],retrieved=[];
  let clock=Date.now();
  f.video.now=()=>clock;
  f.video.onReady=receipt=>f.tasks.resumeVideo(receipt);
  f.video.transport=async ({name,args})=>{
    assert.equal(name,'video_generate');
    if(args.config){
      assert.equal(args.config.model,model);
      const id='spark-'+args.output_dir.split('/').at(-1);
      submitted.push(id);
      return {task_id:id,status:'running'};
    }
    retrieved.push(args.task_id);
    const bytes=Buffer.from('fixture-'+args.task_id),path=join(args.output_dir,args.filename);
    mkdirSync(args.output_dir,{recursive:true});writeFileSync(path,bytes);
    return {task_id:args.task_id,status:'succeeded',path,size_bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  };
  for(const id of ids){
    f.setStatus(task.id,'running');
    const active=f.tasks.row('task',task.id),run=f.tasks.row('run',active.runId),job=f.tasks.row('job',run.jobId);
    const result=await f.video.execute({taskId:task.id,runId:run.id,stepId:'submit-'+id,name:'video_generate',args:{
      config:{model,prompt:'test motion',duration:4},output_dir:join(f.workspace,'exports',id)
    }});
    assert.equal(result.waitingForVideo,true);
    f.tasks.finish(active,run,job,{status:'completed',cleanupConfirmed:true});
    assert.equal(f.tasks.row('task',task.id).status,'waiting_event');
    clock+=f.video.pollMs+1;await f.video.tick();
    const delivered=f.video.get('remote',result.videoRecordId);
    assert.equal(delivered.following,false);assert.ok(delivered.deliveredAt);
    const current=f.tasks.row('task',task.id);
    assert.notEqual(current.runId,run.id);
    const resumed=f.tasks.row('run',current.runId);
    assert.deepEqual(resumed.eventContext.artifact,delivered.artifact);
    assert.match(resumed.instruction,/本轮还有已授权且待生成的镜头/);
  }
  assert.deepEqual(retrieved,ids.map(id=>'spark-'+id));assert.deepEqual(submitted,retrieved);
  assert.deepEqual(f.video.get('remote',sample.id),sample);
});

for(const timing of ['before','after'])test('pausing film automation '+timing+' the submission receipt stops the new follower',async t=>{
  const f=fixture(t),{taskId:id,runId}=f.invoke('background_agent_start',input);
  f.setStatus(id,'running');
  const paused=f.tasks.row('task',id);paused.automationPaused=true;f.tasks.put('task',paused);
  f.invoke('background_agent_continue',{id,runId,filmRevision:1,filmScope:{generateShots:['S01'],allowEdit:false}});
  const pause=()=>f.tasks.automationPause({id,paused:true});
  const transport=f.video.transport;
  f.video.transport=async request=>{
    if(timing==='before')pause();
    return transport(request);
  };
  const receipt=await f.video.execute({taskId:id,runId,stepId:'submit',name:'video_generate',args:{
    config:{model:'minimax-h3-veda',prompt:'test motion',duration:4},output_dir:join(f.workspace,'exports/S01')
  }});
  assert.equal(!!receipt.waitingForVideo,timing==='after');
  f.setStatus(id,'waiting_event',{kind:'video',videoRecordId:receipt.videoRecordId});
  if(timing==='after')pause();
  await f.video.tick();
  const record=f.video.get('remote',receipt.videoRecordId);
  assert.equal(record.following,false);assert.equal(f.tasks.resumeVideo(record),false);
  assert.equal(f.calls.length,1);assert.equal(f.tasks.row('task',id).runId,runId);
});

test('ordinary acceptance of a film report with H3 planned shots dispatches no generation',async t=>{
  const f=fixture(t),{taskId:id,runId}=f.invoke('background_agent_start',input);
  f.setStatus(id,'completed');
  const task=f.tasks.row('task',id),run=f.tasks.row('run',runId),job=f.tasks.row('job',run.jobId);
  task.assignmentVersion=1;run.assignmentVersion=1;
  f.tasks.put('task',task);f.tasks.put('run',run);
  f.tasks.supervisor=new TeamSupervisor({tasks:f.tasks,reports:f.tasks.reports,createManagementTask(){assert.fail('unexpected dispatch');}});
  const report=f.tasks.reports.capture(task,run,job);
  const review={id,runId,reportId:report.id,action:'accept',text:'验收本轮',actionId:'accept-report'};
  assert.equal(f.tasks.review(review).decision.status,'accepted');
  assert.equal(f.tasks.review(review).decision.status,'accepted');
  f.tasks.supervisor.tick();await f.video.tick();
  assert.equal(f.tasks.detail(id).runs.length,1);
  assert.deepEqual(f.video.view(id).records,[]);assert.deepEqual(f.calls,[]);
});

test('delivering a film receipt to a review run keeps its follow-up read-only',async t=>{
  const f=fixture(t),{taskId:id,runId}=f.invoke('background_agent_start',input);
  f.setStatus(id,'running');
  const shotDir=join(f.workspace,'exports/S01');
  const result=await f.video.execute({taskId:id,runId,stepId:'submit',name:'video_generate',
    args:{config:{model:'minimax-h3-veda',prompt:'test',duration:4},output_dir:shotDir}});
  const record=f.video.get('remote',result.videoRecordId);
  f.setStatus(id,'waiting_event',{kind:'video',videoRecordId:record.id});
  f.tasks.put('run',{...f.tasks.row('run',runId),managementTrigger:{reportId:'report'}});
  assert.equal(f.tasks.resumeVideo({...record,remoteStatus:'failed'}),true);
  f.setStatus(id,'running');
  const task=f.tasks.row('task',id),run=f.tasks.row('run',task.runId);
  assert.equal(run.filmReceiptOnly,true);
  await assert.rejects(f.video.execute({taskId:id,runId:run.id,stepId:'review',name:'video_generate',
    args:{config:{model:'minimax-h3-veda',prompt:'test',duration:4},output_dir:join(f.workspace,'exports/S02')}}),/film_shot_not_authorized/);
  assert.equal(f.calls.length,1);
});

test('durable video receipt wins over a lost worker response and an obsolete worker scope',async t=>{
  const f=fixture(t),start=f.invoke('background_agent_start',input),id=start.taskId,runId=start.runId;
  const {task,run}=f.setStatus(id,'running'),job=f.tasks.row('job',run.jobId);
  const result=await f.video.execute({taskId:id,runId,stepId:'submit',name:'video_generate',args:{
    config:{model:'minimax-h3-veda',prompt:'test motion',duration:4},output_dir:join(f.workspace,'exports/S01')
  }});
  f.invoke('background_agent_continue',{id,runId,filmRevision:1,filmScope:{generateShots:[],allowEdit:false}});
  f.tasks.finish(task,run,job,{status:'failed',cleanupConfirmed:true,error:'lost_worker'});
  const after=f.tasks.detail(id);
  assert.equal(after.task.status,'waiting_event');
  assert.equal(after.task.awaiting.videoRecordId,result.videoRecordId);
  assert.equal(after.filmProduction.revision,2);assert.deepEqual(after.filmProduction.scope.generateShots,[]);
  const r=f.video.get('remote',result.videoRecordId);
  assert.equal(f.tasks.resumeVideo({...r,remoteStatus:'failed'}),true);
  assert.equal(f.tasks.resumeVideo({...r,remoteStatus:'failed'}),true);
  assert.equal(f.tasks.detail(id).runs.length,2);assert.equal(f.calls.length,1);
});
for(const previousStatus of ['failed','succeeded'])test('a '+previousStatus+' shot can be explicitly redone in a new directory without overwriting its record',async t=>{
  const f=fixture(t),start=f.invoke('background_agent_start',input),id=start.taskId,runId=start.runId;
  f.setStatus(id,'running');
  const result=await f.video.execute({taskId:id,runId,stepId:'submit',name:'video_generate',args:{
    config:{model:'minimax-h3-veda',prompt:'test motion',duration:4},output_dir:join(f.workspace,'exports/S01')
  }});
  const args={id,runId,text:'重做 S01，放慢动作。',filmRevision:1,filmScope:{generateShots:['S01'],allowEdit:false,retries:[{shotId:'S01',outputDir:'exports/new-try'}]}};
  assert.throws(()=>f.invoke('background_agent_continue',args),/invalid_film_retry/);
  const previous=f.video.get('remote',result.videoRecordId);
  f.video.put('remote',{...previous,following:false,remoteStatus:previousStatus});
  assert.equal(f.invoke('background_agent_continue',args).shots[0].outputDir,'exports/new-try');
  const [message]=f.tasks.messages(f.tasks.row('task',id));
  assert.equal(message.text,args.text);assert.equal(message.filmScopeUpdate.shots[0].outputDir,'exports/new-try');
  const invokeGenerate=(outputDir,stepId)=>f.video.execute({taskId:id,runId,stepId,name:'video_generate',args:{
    config:{model:'minimax-h3-veda',prompt:'test motion',duration:4},output_dir:join(f.workspace,outputDir),
  }});
  await assert.rejects(invokeGenerate('exports/S01','stale'),/film_shot_not_authorized/);
  await invokeGenerate('exports/new-try','new-submit');
  const latest=f.tasks.filmStatus(id).shots[0];
  assert.equal(latest.previousAttempts[0].recordId,previous.id);
  assert.equal(f.video.get('remote',previous.id).remoteStatus,previousStatus);
  assert.equal(f.calls.length,2);
});
const legacyModel='doubao-seedance-2-0-fast-260128',newModel='minimax-h3-veda';
const legacyError=`HTTP 400: {'code': 'InputImageSensitiveContentDetected.PrivacyInformation', 'message': "The request failed because the input image 'content[1]' may contain real person. Request id: 0123456789abcdef1234567890abcdef", 'param': 'content[1]', 'type': 'BadRequest'}`;
const sha256=b=>createHash('sha256').update(b).digest('hex');
async function legacyShot(t,error=legacyError,firstModel=plan.shots[0].model){
  const f=fixture(t),filmProduction={...plan,shots:[{...plan.shots[0],model:firstModel},{...plan.shots[1],model:legacyModel}],scope:{generateShots:['S02'],allowEdit:false}};
  const {taskId:id,runId}=f.invoke('background_agent_start',{...input,filmProduction});
  const generate=(model,output_dir,stepId,run=runId)=>f.video.execute({taskId:id,runId:run,stepId,name:'video_generate',args:{config:{model,prompt:'test motion',duration:4},output_dir}});
  const dir=join(f.workspace,'exports/S02'),receipt=join(dir,'task.json');
  const bytes=Buffer.from(JSON.stringify({status:'submission_not_confirmed',error},null,2));
  const original=f.video.transport;
  f.video.transport=async call=>{f.calls.push(call);mkdirSync(dir,{recursive:true});writeFileSync(receipt,bytes);throw Error(error);};
  f.setStatus(id,'running');
  const result=await generate(legacyModel,'exports/S02','legacy');
  f.video.transport=original;
  f.setStatus(id,'completed');
  assert.equal(result.status,'unknown');
  const manifest={id,runId,projectId:'project-a',version:'v1',filmRevision:1,shotId:'S02',recordId:result.videoRecordId,
    receiptSha256:sha256(bytes),reason:'Independently matched the old provider rejection and original host action.'};
  const current=()=>f.tasks.filmStatus(id),remote=()=>f.video.get('remote',manifest.recordId),action=()=>f.video.get('action',remote().generationActionId);
  const correct=(override={},apply=true)=>correctFilmHistory(f.ops.db,{...manifest,...override},{apply});
  return {...f,id,runId,receipt,bytes,manifest,generate,current,remote,action,correct};
}

test('operator CLI corrects only the bound historical attempt once and normal film status reads the audit',async t=>{
  const f=await legacyShot(t),manifestPath=join(f.home,'correction.json'),dbPath=join(f.home,'bridge.sqlite');
  writeFileSync(manifestPath,JSON.stringify(f.manifest));
  const cmd=(...rest)=>JSON.parse(execFileSync(process.execPath,['scripts/correct-film-submission.mjs','--db',dbPath,'--manifest',manifestPath,...rest],{encoding:'utf8'}));
  const oldAction=f.action(),oldRemote=f.remote(),oldTask=f.tasks.row('task',f.id);
  assert.equal(f.current().shots[1].status,'unknown');
  assert.equal(cmd().changed,false);
  assert.deepEqual(f.remote(),oldRemote);assert.deepEqual(f.tasks.row('task',f.id),oldTask);
  const applied=cmd('--apply');assert.equal(applied.changed,true);
  assert.equal(f.current().revision,2);assert.equal(f.current().runId,f.runId);assert.deepEqual(f.current().scope,oldTask.filmProduction.scope);
  const shot=f.invoke('film_production_status',{id:f.id,version:'v1'}).shots[1];
  assert.equal(shot.status,'failed');assert.equal(shot.remoteTaskId,undefined);assert.equal(shot.following,false);
  assert.deepEqual(shot.submissionCorrection,applied.correction);
  assert.equal(shot.submissionCorrection.reason,f.manifest.reason);
  assert.equal(shot.submissionCorrection.evidence.actionId,oldAction.id);
  assert.equal(shot.submissionCorrection.evidence.receiptSha256,sha256(f.bytes));
  assert.equal(f.remote().lastError,legacyError);assert.deepEqual(f.action(),oldAction);
  assert.deepEqual(readFileSync(f.receipt),f.bytes);assert.equal(f.tasks.detail(f.id).runs.length,1);assert.equal(f.calls.length,1);
  assert.deepEqual(cmd('--apply'),{changed:false,alreadyCorrected:true,correction:applied.correction});
});

test('historical correction refuses changed identity, evidence or tracking without writing',async t=>{
  const f=await legacyShot(t);
  const unchanged=(pattern,overrides)=>{
    const state=JSON.stringify([f.tasks.row('task',f.id),f.remote(),f.action()]);
    const disk=readFileSync(f.receipt);
    assert.throws(()=>f.correct(overrides),pattern);
    assert.equal(JSON.stringify([f.tasks.row('task',f.id),f.remote(),f.action()]),state);
    assert.deepEqual(readFileSync(f.receipt),disk);
  };
  unchanged(/binding_changed/,{projectId:'other'});unchanged(/binding_changed/,{version:'v2'});
  unchanged(/binding_changed/,{runId:'other'});unchanged(/attempt_changed/,{recordId:'video-'+'a'.repeat(64)});
  unchanged(/attempt_changed/,{filmRevision:2});unchanged(/evidence_mismatch/,{receiptSha256:'a'.repeat(64)});
  const oldRemote=f.remote(),oldAction=f.action(),oldTask=f.tasks.row('task',f.id);
  for(const conflict of [{following:true},{remoteTaskId:'real-remote'}]){
    f.video.put('remote',{...oldRemote,...conflict});unchanged(/correction_active/);f.video.put('remote',oldRemote);
  }
  const otherRecord={id:'video-'+sha256('second'),taskId:f.id,remoteStatus:'running',following:true};
  f.video.put('remote',otherRecord);unchanged(/correction_active/);
  f.ops.db.prepare('DELETE FROM task_video_remote WHERE id=?').run(otherRecord.id);
  f.video.put('action',{...oldAction,id:'other-dispatch'});unchanged(/evidence_mismatch/);
  f.ops.db.prepare('DELETE FROM task_video_action WHERE id=?').run('other-dispatch');
  f.video.put('action',{...oldAction,result:{...oldAction.result,error:'HTTP 400: generic BadRequest'}});
  unchanged(/evidence_mismatch/);f.video.put('action',oldAction);
  // Even an operator-provided hash over a hand-edited project receipt is not proof.
  writeFileSync(f.receipt,JSON.stringify({status:'submission_not_confirmed',error:legacyError+' modified'}));
  unchanged(/evidence_mismatch/,{receiptSha256:sha256(readFileSync(f.receipt))});writeFileSync(f.receipt,f.bytes);
  const replacement=structuredClone(oldTask);replacement.filmProduction.shots[1].outputDir='exports/replaced';
  f.tasks.put('task',replacement);unchanged(/attempt_changed/);f.tasks.put('task',oldTask);
  assert.equal(f.current().shots[1].status,'unknown');
  f.ops.db.exec(`CREATE TRIGGER reject_correction BEFORE UPDATE ON background_task BEGIN SELECT RAISE(ABORT,'rollback check'); END`);
  unchanged(/rollback check/);
});

// Exercise browser routing, admission, journal and project binding in memory.
// Only the actual model turn and provider transport are replaced by fixtures.
async function filmBrowser(f,modelTurn){
  const project={id:'project-a',status:'active',workspace:f.workspace,revision:1};
  const state={focus:'work',projectId:project.id,revision:1},context={capture:()=>({kind:'none'})};
  const projects=f.tasks.projects=new ProjectService({ops:f.ops,context,
    store:{state:()=>state,get:()=>project,context:()=>({project}),taskContext:()=>({project})},
    sessions:{capture:()=>({cwd:f.workspace,sessionId:'test-session'})}});
  let turn,toolError;
  const requests=new Requests(f.ops,async(record,active)=>{
    await projects.bind(record,active);
    const tools=taskTools(f.tasks,()=>active);
    toolError=undefined;
    try{turn=await modelTurn((name,args)=>tools.find(tool=>tool[0]===name)[3](args));}
    catch(error){toolError=error;}
    return {text:'fixture complete'};
  },{admit:entry=>projects.admit(entry)});
  const route=browserHandler({assets:f.home},createControls({ops:f.ops,tasks:f.tasks,requests,projects}));
  const headers={host:'127.0.0.1:44333',origin:'http://127.0.0.1:44333','x-opennova-web':'1','content-type':'application/json'};
  async function send(path,body){
    let code,reply,cookie;
    const req={url:path,method:'POST',headers,socket:{localPort:44333},
      async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify(body));}};
    const res={writeHead:n=>code=n,setHeader:(name,v)=>{if(name==='Set-Cookie')cookie=v.split(';')[0];},
      end:data=>{reply=JSON.parse(data);}};
    assert.equal(await route(req,res),true);
    if(code!==200)throw Error(reply.error);
    if(cookie){headers.cookie=cookie;headers['x-opennova-csrf']=reply.csrf;}
    return reply;
  }
  await send('/web/session',{});
  const call=(name,body)=>send('/web/api/'+name,body);
  let serial=0;
  async function ask(text){
    const id='user-switch-'+(++serial);
    await call('ask',{id,text,projectScoped:true,expectedProject:state});
    await requests.active?.work;
    const record=f.ops.request(id);
    if(record.status!=='completed')throw Error(record.error);
    if(toolError)throw toolError;
    return turn;
  }
  return {call,ask,state};
}

test('the project report card carries a confirmed switch through native validation and submits once with preflight files intact',async t=>{
  const f=await legacyShot(t);f.correct();
  // The shared film fixture omits the team registry; bind its first assignment as the desktop host does.
  for(const [kind,id] of [['task',f.id],['run',f.runId]])f.tasks.put(kind,{...f.tasks.row(kind,id),assignmentVersion:1});
  const ui=await filmBrowser(f,()=>{}),expectedProject=ui.state;
  const status=await ui.call('background-film-production-status',{id:f.id,shotId:'S02',expectedProject});
  const option=status.modelSwitchOptions.find(s=>s.model===newModel);
  const {runId}=await ui.call('background-film-model-switch',{id:f.id,version:status.version,runId:f.runId,
    filmRevision:status.revision,shotId:'S02',expectedProject,model:option.model,outputDir:option.outputDir,confirmation:option.confirmation});
  f.setStatus(f.id,'running');
  const dir=join(f.workspace,option.outputDir),config={model:newModel,prompt:'test motion',duration:4,ratio:'9:16'};
  mkdirSync(dir,{recursive:true});
  const files={'S02_native_generation_input.json':JSON.stringify(config),'S02_generation_input.json':'{}',
    'S02_native_preflight.md':'initial notes','S02_verification.md':'prior checks'};
  for(const [file,body] of Object.entries(files))writeFileSync(join(dir,file),body);
  const transport=f.video.transport;
  f.video.transport=async call=>call.name==='video_validate'
    ?{status:'validated',settings:{model:newModel,width:576,height:1024,seconds:4,fps:24}}:transport(call);
  await f.video.execute({taskId:f.id,runId,stepId:'native-validate',name:'video_validate',args:{config}});
  f.setStatus(f.id,'waiting_input');
  const task=f.tasks.row('task',f.id),run=f.tasks.row('run',runId),job=f.tasks.row('job',run.jobId);
  // No automatic review is enabled for this user-driven production.
  task.management={...task.management,enabled:false};f.tasks.put('task',task);
  job.agentResult={question:'S02-r3 是否接受原生规格作为审阅试样？',text:'等待确认原生规格。'};
  job.exitCode=0;f.tasks.put('job',job);
  f.tasks.supervisor=new TeamSupervisor({tasks:f.tasks,reports:f.tasks.reports,createManagementTask(){assert.fail('unexpected automatic review');}});
  const report=f.tasks.reports.capture(task,run,job);
  const list=()=>ui.call('project-deliveries',{projectId:task.projectId});
  const card=(await list()).items.find(r=>r.source.reportId===report.id&&!r.source.artifactId);
  assert.equal(card.nativeSpecShot,'S02');assert.equal(card.capabilities.answer,true);
  const answer={expectedProject,id:card.id,version:card.version,text:filmNativeSpecAnswer,actionId:'accept-native-settings'};
  await ui.call('delivery-answer',answer);
  const resumed=f.tasks.row('task',f.id),resumedRun=resumed.runId;
  assert.notEqual(resumedRun,runId);
  await ui.call('delivery-answer',answer);
  assert.equal(f.tasks.row('task',f.id).runId,resumedRun);
  assert.equal((await list()).items.find(r=>r.id===card.id)?.nativeSpecShot,undefined);
  f.setStatus(f.id,'running');
  const count=f.calls.length;
  await assert.rejects(f.generate(newModel,'exports/S01','unrelated',resumedRun),/film_shot_not_authorized/);
  const result=await f.generate(newModel,dir,'confirmed',resumedRun);
  assert.equal(result.waitingForVideo,true);
  assert.equal(f.calls.length,count+1);
  for(const [file,body] of Object.entries(files))assert.equal(readFileSync(join(dir,file),'utf8'),body);
  assert.deepEqual(readFileSync(f.receipt),f.bytes);
});

test('single-shot switch binds the actual foreground turn or dedicated workbench click to the edition and attempt',async t=>{
  for(const entry of ['foreground','workbench'])await t.test(entry,async t=>{
    const f=await legacyShot(t);
    let action;
    const ui=await filmBrowser(f,invoke=>action(invoke));
    const args={id:f.id,runId:f.runId,filmRevision:2,text:'延用已确认的单镜试样方案。'};
    const status=()=>ui.call('background-film-production-status',{id:f.id,shotId:'S02',expectedProject:ui.state});
    assert.deepEqual((await status()).modelSwitchOptions,[]);
    f.correct();
    const other=f.current().shots[0],oldRemote=f.remote(),oldAction=f.action(),snapshot=f.current();
    action=invoke=>invoke('film_production_status',{id:f.id,version:'v1',shotId:'S02'});
    const view=entry==='foreground'?await ui.ask('查看 S02 可用的换模选项'):await status();
    const option=view.modelSwitchOptions.find(item=>item.model===newModel);
    assert.ok(option);
    const {outputDir,confirmation}=option;
    const retry={shotId:'S02',model:newModel,outputDir};
    args.filmScope={generateShots:['S02'],allowEdit:false,retries:[retry]};
    const click={id:f.id,version:view.version,runId:view.runId,filmRevision:view.revision,expectedProject:ui.state,...retry,confirmation};
    const workbench=overrides=>ui.call('background-film-model-switch',{...click,...overrides});
    action=invoke=>invoke('background_agent_continue',args);
    const generic=overrides=>ui.call('background-task-continue',{...args,actionId:'generic',expectedProject:ui.state,...overrides});
    await assert.rejects(generic({text:confirmation}),/user_confirmation_required/);
    await assert.rejects(ui.ask('查看 S02 的生成进度'),/user_confirmation_required/);
    if(entry==='foreground'){
      const narrow=args.filmScope;
      args.filmScope={...narrow,generateShots:['S01','S02']};
      await assert.rejects(ui.ask(confirmation),/single_shot_required/);
      args.filmScope={...narrow,allowEdit:true};
      await assert.rejects(ui.ask(confirmation),/single_shot_required|invalid_film_scope/);
      args.filmScope={...narrow,retries:[{...retry,outputDir:'exports/unconfirmed'}]};
      await assert.rejects(ui.ask(confirmation),/single_shot_required/);
      args.filmScope=narrow;
    }else{
      await assert.rejects(workbench({version:'obsolete'}),/revision_changed/);
      await assert.rejects(workbench({runId:'obsolete'}),/task_run_changed/);
      await assert.rejects(workbench({filmRevision:1}),/revision_changed/);
      await assert.rejects(workbench({model:'unsupported-model'}),/model_unsupported/);
      await assert.rejects(workbench({expectedProject:{...ui.state,revision:0}}),/project_state_changed/);
      await assert.rejects(workbench({expectedProject:{...ui.state,projectId:'other'}}),/project_state_changed/);
    }
    assert.deepEqual(f.current(),snapshot);
    const occupied=join(f.workspace,outputDir);mkdirSync(occupied);
    await assert.rejects(entry==='foreground'?ui.ask(confirmation):workbench(),/invalid_film_retry/);
    rmSync(occupied,{recursive:true});
    const next=entry==='foreground'?await ui.ask(confirmation):await workbench();
    if(entry==='workbench')assert.equal((await workbench()).runId,next.runId);
    assert.equal(next.revision,3);assert.equal(next.version,'v1');
    assert.equal(next.shots[1].model,newModel);assert.equal(next.shots[1].outputDir,outputDir);
    assert.deepEqual(next.shots[0],other);assert.deepEqual(next.scope,{generateShots:['S02'],allowEdit:false});
    const {task,run}=f.setStatus(f.id,'running');
    assert.equal(task.filmActions.at(-1).modelSwitch.source,entry);
    assert.throws(()=>authorizeFilmTool(f.ops.db,task,run,'video_edit',{config:{output:'x.mp4'}}),/film_edit_not_authorized/);
    await assert.rejects(f.generate(legacyModel,outputDir,'wrong-model',next.runId),/film_shot_not_authorized/);
    await assert.rejects(f.generate(newModel,'exports/S01','wrong-shot',next.runId),/film_shot_not_authorized/);
    await assert.rejects(f.generate(legacyModel,'exports/S02','old-directory',next.runId),/film_shot_not_authorized/);
    mkdirSync(occupied);await assert.rejects(f.generate(newModel,outputDir,'occupied-at-dispatch',next.runId),/invalid_film_retry/);
    rmSync(occupied,{recursive:true});
    assert.equal((await f.generate(newModel,outputDir,'next',next.runId)).status,'running');
    assert.equal(f.calls.length,2);assert.equal(f.calls[1].args.config.model,newModel);
    assert.deepEqual(f.remote(),oldRemote);assert.deepEqual(f.action(),oldAction);assert.deepEqual(readFileSync(f.receipt),f.bytes);
    assert.equal(f.current().shots[1].previousAttempts[0].model,legacyModel);
    assert.deepEqual(f.current().shots[1].previousAttempts[0].submissionCorrection,oldRemote.submissionCorrection);
  });
});

test('a confirmation turn permits only its bound continuation, before and after dispatch, and replays exactly once',async t=>{
  const f=await legacyShot(t);f.correct();
  let action;
  const ui=await filmBrowser(f,invoke=>action(invoke));
  const option=(await ui.call('background-film-production-status',{id:f.id,shotId:'S02',expectedProject:ui.state}))
    .modelSwitchOptions.find(item=>item.model===newModel);
  const args={id:f.id,runId:f.runId,filmRevision:2,text:'重做已确认的镜头',
    filmScope:{generateShots:['S02'],allowEdit:false,retries:[{shotId:'S02',model:option.model,outputDir:option.outputDir}]}};
  action=invoke=>{
    const continueWith=values=>invoke('background_agent_continue',{...args,...values});
    const broaden={generateShots:['S01','S02'],allowEdit:false};
    assert.throws(()=>continueWith({filmScope:broaden}),/single_shot_required/);
    assert.throws(()=>invoke('background_agent_start',{...input,title:'New film'}),/single_shot_required/);
    const switched=continueWith({});
    assert.throws(()=>continueWith({runId:switched.runId,filmRevision:3,filmScope:broaden}),/single_shot_required/);
    assert.throws(()=>continueWith({runId:switched.runId,filmRevision:3,filmScope:undefined}),/single_shot_required/);
    assert.equal(continueWith({}).runId,switched.runId);
    return switched;
  };
  const switched=await ui.ask(option.confirmation);
  assert.deepEqual(f.current().scope,{generateShots:['S02'],allowEdit:false});
  action=invoke=>invoke('background_agent_continue',{id:f.id,runId:switched.runId,filmRevision:3,
    filmScope:{generateShots:[],allowEdit:false}});
  assert.deepEqual((await ui.ask('现在收窄本轮范围，暂停所有镜头生成')).scope,{generateShots:[],allowEdit:false});
});

test('replacing the terminal take that a cleaned-up run awaited queues one runnable continuation across a restart',async t=>{
  const f=await legacyShot(t);f.correct();
  const {id,runId}=f;
  const awaiting={kind:'video',videoRecordId:f.manifest.recordId};
  const {run}=f.setStatus(id,'waiting_event',awaiting);
  const ui=await filmBrowser(f,()=>{});
  const option=(await ui.call('background-film-production-status',{id,shotId:'S02',expectedProject:ui.state}))
    .modelSwitchOptions.find(item=>item.model===newModel);
  const args={id,version:'v1',runId,filmRevision:2,shotId:'S02',model:newModel,
    outputDir:option.outputDir,confirmation:option.confirmation,expectedProject:ui.state};
  const job=f.tasks.row('job',run.jobId);
  f.tasks.put('job',{...job,cleanupConfirmed:false});
  await assert.rejects(ui.call('background-film-model-switch',args),/shot_in_progress/);
  assert.equal(f.current().revision,2);
  f.tasks.put('job',job);
  const receipt=await ui.call('background-film-model-switch',args);
  assert.notEqual(receipt.runId,runId);assert.equal(receipt.taskStatus,'queued');
  const reopened=new TaskManager({ops:f.ops,home:f.home,workspace:f.workspace});reopened.tick=()=>{};
  try{
    const route=createControls({tasks:reopened,projects:f.tasks.projects});
    assert.equal((await route('/background-film-model-switch',args)).runId,receipt.runId);
    assert.equal(reopened.detail(id).runs.length,2);
  }finally{await reopened.close();}
});

test('the rendered workbench selects a model, then the click changes just that shot through the authenticated route',async t=>{
  const f=await legacyShot(t,legacyError,legacyModel);f.correct();
  const ui=await filmBrowser(f,()=>assert.fail('the workbench click needs no model turn'));
  const root=resolve(import.meta.dirname,'../../..');
  const installed=createRequire(join(root,'engine/harness/package.json'));
  const {JSDOM}=installed('jsdom');
  const dom=new JSDOM('<!doctype html><html><body></body></html>',{url:'http://localhost'});
  const globals=['window','document','HTMLElement','IS_REACT_ACT_ENVIRONMENT'];
  const previous=globals.map(key=>Object.getOwnPropertyDescriptor(globalThis,key));
  Object.assign(globalThis,{window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true});
  const testing=installed('@testing-library/react'),reactRequire=createRequire(installed.resolve('@testing-library/react'));
  const React=reactRequire('react');
  t.after(()=>{
    testing.cleanup();dom.window.close();
    globals.forEach((key,i)=>previous[i]?Object.defineProperty(globalThis,key,previous[i]):delete globalThis[key]);
  });
  const {build}=await import('esbuild');
  const bundle=await build({entryPoints:[join(root,'services/bot/web/film-production.jsx')],bundle:true,write:false,platform:'node',format:'cjs',
    plugins:[{name:'shared-react',setup(builder){builder.onResolve({filter:/^react(?:\/.*)?$/},args=>({path:reactRequire.resolve(args.path),external:true}));}}]});
  const bundled=join(f.home,'film-view.cjs');writeFileSync(bundled,bundle.outputFiles[0].text);
  const {FilmProduction}=installed(bundled),api={call:ui.call};
  function Mounted(){
    const [production,onUpdate]=React.useState(()=>f.current());
    return React.createElement(FilmProduction,{api,task:f.tasks.row('task',f.id),production,projects:{state:ui.state},onUpdate});
  }
  const view=testing.render(React.createElement(Mounted));
  const click=async label=>testing.act(async()=>testing.fireEvent.click(view.getByRole('button',{name:label})));
  await click('为 S02 选择其他模型');
  assert.equal(f.current().revision,2);
  await click('取消');
  assert.equal(f.current().revision,2);
  await click('为 S02 选择其他模型');
  await click('确认仅用 MiniMax H3 Veda（本地 Spark） 重做 S02');
  assert.equal(f.current().revision,3);assert.equal(f.current().shots[1].model,newModel);
  assert.deepEqual(f.current().scope,{generateShots:['S02'],allowEdit:false});
  assert.equal(f.calls.length,1);
  const runId=f.current().runId;
  await click('为 S01 选择其他模型');
  await click('保存 S01 的首次生成模型为 MiniMax H3 Veda（本地 Spark）');
  assert.equal(f.current().shots[0].model,newModel);
  assert.equal(f.current().shots[0].outputDir,'exports/S01');
  assert.equal(f.current().shots[0].status,'planned');
  assert.equal(f.current().runId,runId);
  assert.deepEqual(f.current().scope,{generateShots:['S02'],allowEdit:false});
  assert.equal(f.calls.length,1);
});

test('saving first-submission models is atomic, scoped to this edition and grants no generation',async t=>{
  const f=fixture(t),shotIds=['S01','S04','S05'];
  const shots=shotIds.map(id=>({id,model:legacyModel,outputDir:'exports/'+id}));
  const filmProduction={version:'v1',shots:[...shots,{id:'S03',kind:'local'}],scope:{generateShots:['S04'],allowEdit:false}};
  const start=f.invoke('background_agent_start',{...input,filmProduction});
  const id=start.taskId,runId=start.runId,filmRevision=start.revision,version=start.version;
  const config={id,runId,filmRevision,version,shotIds,model:newModel};
  const ui=await filmBrowser(f,invoke=>invoke('film_production_set_planned_model',config));
  const update=extra=>ui.call('background-film-planned-model',{...config,expectedProject:ui.state,...extra});
  await assert.rejects(update({expectedProject:{...ui.state,projectId:'other'}}),/project_state_changed/);
  await assert.rejects(update({version:'old'}),/film_revision_changed/);
  await assert.rejects(update({runId:'old'}),/task_run_changed/);
  await assert.rejects(update({shotIds:['S01','S03']}),/film_shot_not_found/);
  await assert.rejects(update({model:'unavailable'}),/model_unsupported/);
  const options=()=>f.tasks.filmStatus(id,{shotId:'S01'}).modelSwitchOptions.map(item=>item.model);
  // An unconfigured workspace has no implicit SSH transport.
  assert.ok(!options().includes('minimax-h3-spark'));
  mkdirSync(join(f.home,'credentials'),{recursive:true,mode:0o700});
  writeFileSync(join(f.home,'credentials','spark-api.json'),'{"disabled":true}',{mode:0o600});
  assert.ok(!options().includes('minimax-h3-spark'));
  assert.ok(options().includes(newModel));
  await assert.rejects(update({model:'minimax-h3-spark'}),/model_unsupported/);
  const journal=join(f.workspace,'exports/S04/task.json');
  mkdirSync(join(f.workspace,'exports/S04'),{recursive:true});writeFileSync(journal,'{}');
  await assert.rejects(update({}),/film_shot_already_attempted/);
  assert.deepEqual(f.tasks.filmStatus(id).shots.filter(s=>s.kind==='generate').map(s=>s.model),shotIds.map(()=>legacyModel));
  rmSync(journal);
  const configured=await ui.ask('把三个待生成镜头的首次生成模型保存为本地 Spark 的 MiniMax H3');
  assert.deepEqual(configured.shots.filter(s=>s.kind==='generate').map(s=>[s.model,s.outputDir,s.status]),
    shotIds.map(shot=>[newModel,'exports/'+shot,'planned']));
  assert.deepEqual(configured.scope,{generateShots:[],allowEdit:false});
  assert.equal(configured.runId,runId);
  assert.equal(configured.revision,filmRevision+1);
  assert.equal((await update({})).revision,configured.revision);
  assert.equal(f.tasks.detail(id).runs.length,1);
  assert.equal(f.ops.db.prepare('select count(*) n from task_video_remote').get().n,0);
  f.setStatus(id,'running');
  const submit=(model,stepId)=>f.video.execute({taskId:id,runId,stepId,name:'video_generate',
    args:{config:{model,prompt:'test motion',duration:4},output_dir:join(f.workspace,'exports/S04'),timeout_seconds:0}});
  await assert.rejects(submit(newModel,'unauthorized'),/film_shot_not_authorized/);
  assert.equal(f.calls.length,0);
  const next=f.tasks.continue({id,runId,filmRevision:configured.revision,actionId:'generate-after-save',
    text:'使用已保存的 H3 模型提交 S04',filmScope:{generateShots:['S04'],allowEdit:false}});
  assert.deepEqual(next.filmProduction.scope.generateShots,['S04']);
  await assert.rejects(submit(legacyModel,'old-model'),/film_shot_not_authorized/);
  assert.ok((await submit(newModel,'approved')).waitingForVideo);
  assert.equal(f.calls.length,1);
  await assert.rejects(update({filmRevision:next.filmProduction.revision,model:legacyModel}),/film_shot_already_attempted/);
});

test('edition-bound archived model support and terminal status determine which switches are offered and accepted',async t=>{
  const f=await legacyShot(t);f.correct();
  const ui=await filmBrowser(f,()=>{});
  const options=async()=>(await ui.call('background-film-production-status',{id:f.id,shotId:'S02',expectedProject:ui.state})).modelSwitchOptions;
  const option=(await options()).find(item=>item.model===newModel);
  const click=()=>ui.call('background-film-model-switch',{id:f.id,version:'v1',runId:f.runId,filmRevision:2,
    shotId:'S02',model:newModel,outputDir:option.outputDir,confirmation:option.confirmation,expectedProject:ui.state});
  const record=f.remote();
  for(const remoteStatus of ['pending','running','unknown']){
    f.video.put('remote',{...record,remoteStatus});
    assert.deepEqual(await options(),[]);await assert.rejects(click(),/invalid_film_retry/);
  }
  for(const remoteStatus of ['expired','cancelled','succeeded','failed']){
    f.video.put('remote',{...record,remoteStatus});
    assert.ok((await options()).some(item=>item.model===newModel));
  }
  const run=f.tasks.row('run',f.runId);
  const name='video-production',description='Fixture video skill',content='Offline test fixture.';
  const config={type:'object',properties:{model:{type:'string',enum:[legacyModel]}}};
  const schema=[{function:{name:'video_generate',parameters:{properties:{config}}}}];
  const archive=archiveBundle(f.home,{name,description,content,files:new Map([
    ['skills/video-production/SKILL.md',Buffer.from(skillDocument(name,description,content))],
    ['tools/video/tool-definitions.json',Buffer.from(JSON.stringify(schema))]])});
  f.tasks.put('run',{...run,skills:[archive]});
  assert.deepEqual(await options(),[]);await assert.rejects(click(),/film_retry_model_unsupported/);
  assert.equal(f.current().revision,2);
});

test('final edit requires real timeline and intact host receipts but does not require a user review',t=>{
  const f=fixture(t),filmProduction={...plan,shots:[plan.shots[0]],timelinePath:'timeline.json',exportPath:'final.mp4',
    target:{duration:4,width:720,height:1280,fps:30},scope:{generateShots:[],allowEdit:true}};
  const id=f.tasks.create({...input,id:'edit',filmProduction}).task.id;
  const {task,run}=f.setStatus(id,'running'),output=join(f.workspace,'final.mp4');
  const edit=(args={config:{output}})=>authorizeFilmTool(f.ops.db,task,run,'video_edit',args);
  edit({config:{output},dry_run:true});
  assert.throws(()=>edit(),/film_timeline_missing/);
  writeFileSync(join(f.workspace,'timeline.json'),'{}');
  assert.throws(()=>edit({config:{output:join(f.workspace,'elsewhere.mp4')}}),/film_edit_not_authorized/);
  assert.throws(()=>edit(),/film_source_unavailable/);
  const dir=join(f.workspace,plan.shots[0].outputDir),path=join(dir,'video.mp4');mkdirSync(dir,{recursive:true});
  const sha=value=>createHash('sha256').update(value).digest('hex');
  f.video.put('remote',{id:'video-'+sha(dir),taskId:id,runId:run.id,model:plan.shots[0].model,outputDir:dir,remoteStatus:'succeeded',
    remoteTaskId:'film-job',artifact:{path,size:4,sha256:sha('clip')}});
  assert.throws(()=>edit(),/film_source_unavailable/);
  writeFileSync(path,'clip');edit();
  writeFileSync(path,'swap');assert.throws(()=>edit(),/film_source_unavailable/);
  unlinkSync(path);assert.throws(()=>edit(),/film_source_unavailable/);
  // Purely local projects have no generated source receipt to collect.
  task.filmProduction={...filmProduction,shots:[{id:'L01',kind:'local'}]};edit();
});

test('workbench can observe a real local edit while it is running and after a recoverable failure',async t=>{
  const f=fixture(t),filmProduction={...plan,shots:[{id:'S01',kind:'local'}],timelinePath:'timeline.json',exportPath:'final.mp4',
    target:{duration:1,width:64,height:64,fps:24},scope:{generateShots:[],allowEdit:true}};
  const id=f.tasks.create({...input,id:'live-edit',filmProduction}).task.id;
  const {run}=f.setStatus(id,'running');
  writeFileSync(join(f.workspace,'timeline.json'),'{}');writeFileSync(join(f.workspace,'clip.mp4'),'clip');
  for(const taskStatus of ['queued','blocked','waiting_event','running']){
    f.setStatus(id,taskStatus);
    const progress=f.tasks.filmStatus(id).progress;
    assert.equal(progress.phase,'edit_authorized');assert.equal(progress.canRequestEdit,false);
  }
  const phase=()=>f.tasks.detail(id).filmProduction.progress.phase;
  const observed=[];f.video.events={publish:()=>observed.push(phase())};
  f.video.transport=async({args})=>{
    assert.equal(phase(),args.dry_run?'edit_authorized':'editing');
    return args.dry_run?{status:'validated'}:{status:'failed',error:'fixture_export_failed'};
  };
  const config={output:'final.mp4',clips:[{path:'clip.mp4'}],width:64,height:64,fps:24};
  const call=(stepId,args)=>f.video.execute({name:'video_edit',taskId:id,runId:run.id,stepId,args});
  await call('preflight',{config,dry_run:true});
  assert.ok(!observed.includes('editing'));
  await call('actual',{config});
  assert.deepEqual(observed.slice(-2),['editing','edit_attention']);
  f.setStatus(id,'failed');const progress=f.tasks.filmStatus(id).progress;
  assert.equal(progress.phase,'edit_attention');assert.equal(progress.canRequestEdit,true);
});

test('the compose control atomically queues one frozen edition and replays its original run',async t=>{
  const f=fixture(t),shots=[{id:'S01',kind:'local',start:0,end:0.5}];
  const filmProduction={version:'v1',shots,scope:{generateShots:[],allowEdit:false},
    timelinePath:'timeline.json',exportPath:'review.mp4',target:{width:96,height:64,fps:24,duration:.5}};
  const path=join(f.workspace,'timeline.json');
  const timeline={kind:'film_edit_v1',version:'v1',audio:'mute',segments:[{shot:'S01',inFrame:0,outFrame:12,source:{path:'a.mp4'}}]};
  writeFileSync(path,JSON.stringify(timeline));
  execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=red:s=96x64:r=24','-t','0.5','-an','-c:v','libx264',join(f.workspace,'a.mp4')]);
  const status=f.invoke('background_agent_start',{...input,filmProduction}),id=status.taskId;
  f.setStatus(id,'completed');
  const expectedProject={projectId:'project-a',revision:1};
  let activeProject='project-a';
  const handle=createControls({tasks:f.tasks,projects:{validateExpected:expected=>{
    if(expected.projectId!==activeProject||expected.revision!==1)throw Error('project_state_changed');
    return {...expected,focus:'work'};
  }}});
  const args={id,version:'v1',runId:status.runId,filmRevision:status.revision,
    timelineSha256:f.tasks.filmStatus(id).timelineSha256,expectedProject,actionId:'button-1'};
  const send=body=>handle('/background-film-production-compose',body);
  await assert.rejects(send({...args,filmScope:{generateShots:['S01']}}),/invalid_film_compose/);
  await assert.rejects(send({...args,version:'other'}),/film_revision_changed/);
  activeProject='project-b';
  await assert.rejects(send(args),/project_state_changed/);
  await assert.rejects(send({...args,expectedProject:{projectId:activeProject,revision:1}}),/project_task_mismatch/);
  activeProject='project-a';
  writeFileSync(path,JSON.stringify(timeline)+'\n');
  await assert.rejects(send(args),/film_edit_timeline_changed/);
  writeFileSync(path,JSON.stringify(timeline));
  const clipPath=join(f.workspace,'a.mp4'),clipBytes=readFileSync(clipPath);
  unlinkSync(clipPath);
  await assert.rejects(send(args),/film_edit_input_missing:S01/);
  assert.equal(f.tasks.filmStatus(id).progress.canRequestEdit,true);
  writeFileSync(clipPath,clipBytes);
  const prior=f.tasks.newRun.bind(f.tasks);
  f.tasks.newRun=(...params)=>{prior(...params);throw Error('injected queue failure');};
  await assert.rejects(send(args),/injected queue failure/);
  assert.equal(f.tasks.row('task',id).filmRevision,status.revision);
  assert.equal(f.tasks.detail(id).runs.length,1);
  f.tasks.newRun=prior;
  const before=f.tasks.row('task',id);
  before.management={...before.management,enabled:true,tokenBudget:1000,timeBudgetMs:60000};
  f.tasks.put('task',before);
  let usedDurationMs=60000;
  f.tasks.supervisor={usage:()=>({usedTokens:1000,usedDurationMs}),summary:()=>({}),view:()=>({})};
  await assert.rejects(send(args),/management_budget_exhausted/);
  usedDurationMs=1000;
  const [first,second]=await Promise.all([send(args),send({...args,actionId:'button-2'})]);
  assert.deepEqual(first.receipt,second.receipt);
  const {runId}=first.receipt;
  assert.notEqual(runId,status.runId);assert.equal(first.receipt.status,'queued');
  assert.deepEqual(first.production.scope,{generateShots:[],allowEdit:true});
  const queued=f.tasks.row('run',runId);
  assert.ok(queued.filmEditPlan.inputs.length);
  assert.equal(queued.executionBudget.timeoutMs,59000);
  assert.equal(f.tasks.detail(id).runs.length,2);
  assert.equal(f.ops.list('task_notification').filter(r=>r.runId===runId&&r.notificationStatus==='film_queued').length,1);
  assert.equal(f.ops.list('request').length,0);assert.deepEqual(f.calls,[]);
  await assert.rejects(send({...args,filmRevision:999,actionId:first.receipt.actionId}),/task_id_conflict/);
  assert.throws(()=>f.tasks.continue({id,runId,actionId:'mutate',filmRevision:first.receipt.revision,
    filmScope:{generateShots:[],allowEdit:false}}),/film_edit_in_progress/);
  f.setStatus(id,'interrupted');
  const next=await send({...args,actionId:'resume',runId,filmRevision:first.receipt.revision});
  assert.notEqual(next.receipt.runId,runId);
  const replay=await send(args);
  assert.equal(replay.receipt.runId,runId);
  assert.equal(replay.production.runId,next.receipt.runId);
  assert.equal(f.tasks.detail(id).runs.length,3);
});

test('film status projects only the completed overlay method and never private tracking data',t=>{
  const f=fixture(t),{taskId:id,runId}=f.invoke('background_agent_start',input);
  const outputDir=join(f.workspace,plan.shots[0].outputDir),path=join(outputDir,'video.mp4');
  mkdirSync(outputDir,{recursive:true});writeFileSync(path,'clip');
  const record={id:'video-'+sha256(outputDir),taskId:id,runId,outputDir,route:'hybrid',
    remoteStatus:'succeeded',artifact:{path,size:4,sha256:sha256('clip')}};
  function projected(overlayStats,patch={}){
    f.video.put('remote',{...record,overlayStats,...patch});
    return f.tasks.filmStatus(id).shots[0].overlayStats;
  }
  const mesh={trackingMode:'face_mesh',landmarkCount:478};
  assert.deepEqual(projected({...mesh,tracked:true,landmarks:[[1,2,3]],debug:'private'}),mesh);
  assert.deepEqual(projected({trackingMode:'optical_flow',landmarkCount:478,meshFallback:true}),
    {trackingMode:'optical_flow',meshFallback:true});
  assert.deepEqual(projected({trackingMode:'optical_flow',meshFallback:'false'}),
    {trackingMode:'optical_flow',meshFallback:false});
  assert.equal(projected({tracked:true,anchors:34}),undefined);
  assert.equal(projected({trackingMode:'none'}),undefined);
  assert.equal(projected({...mesh,tracked:false}),undefined);
  assert.equal(projected(mesh,{remoteStatus:'failed'}),undefined);
  assert.equal(projected(mesh,{artifact:undefined}),undefined);
  assert.deepEqual(f.calls,[]);
});

test('a replaced take cannot wake the scheduler or leave a worker waiting on its old receipt',t=>{
  const f=fixture(t),{taskId:id,runId}=f.invoke('background_agent_start',input);
  const {task,run}=f.setStatus(id,'running'),job=f.tasks.row('job',run.jobId);
  const outputDir=join(f.workspace,'exports/S02');
  const record={id:'video-'+sha256(outputDir),taskId:id,runId,outputDir,assignmentVersion:1,
    remoteTaskId:'fixture-old-take',remoteStatus:'succeeded',autoGenerate:true,following:false};
  f.video.put('remote',record);
  f.invoke('background_agent_continue',{id,runId,filmRevision:1,text:'仅重做 S02。',filmScope:{
    generateShots:['S02'],allowEdit:false,retries:[{shotId:'S02',outputDir:'exports/next-S02'}]}});
  mkdirSync(outputDir,{recursive:true});
  writeFileSync(join(outputDir,'video.mp4'),'archived clip');
  writeFileSync(join(outputDir,'notes.txt'),'historical notes');
  const files=f.tasks.artifacts(f.tasks.row('task',id),job);
  assert.ok(files.some(file=>file.name.endsWith('notes.txt')));
  assert.ok(!files.some(file=>file.name.endsWith('video.mp4')));
  const awaiting={kind:'video',videoRecordId:record.id,task_id:record.remoteTaskId,output_dir:outputDir};
  const dir=f.tasks.directory(job);mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'agent-result.json'),JSON.stringify({status:'waiting_event',runId,awaiting}));
  f.tasks.finish(task,run,job,{status:'completed',cleanupConfirmed:true});
  assert.equal(f.tasks.detail(id).task.status,'failed');
  assert.equal(f.tasks.row('job',job.id).error,'film_video_wait_outdated');
  assert.equal(f.tasks.detail(id).task.awaiting,undefined);
  f.setStatus(id,'waiting_event',awaiting);
  assert.equal(f.tasks.resumeVideo(record),false);
  assert.equal(f.tasks.detail(id).runs.length,1);
  assert.deepEqual(f.video.get('remote',record.id),record);
});

test('an interrupted film run recovers only the waiting receipt for its current shot',t=>{
  const f=fixture(t),{taskId:id,runId}=f.invoke('background_agent_start',input);
  const {run}=f.setStatus(id,'interrupted'),job=f.tasks.row('job',run.jobId);
  const outputDir=join(f.workspace,'exports/S02');
  const current={id:'video-'+sha256(outputDir),taskId:id,runId,outputDir,assignmentVersion:1,
    remoteTaskId:'fixture-current-take',remoteStatus:'running',autoGenerate:true,following:true};
  f.video.put('remote',current);
  f.tasks.receipt=()=>({status:'completed',cleanupConfirmed:true});
  f.tasks.recoverFilmWait({...current,id:'video-'+sha256('older')});
  assert.equal(f.tasks.row('task',id).status,'interrupted');
  f.tasks.recoverFilmWait(current);
  assert.equal(f.tasks.row('task',id).status,'waiting_event');
  assert.equal(f.tasks.row('job',job.id).agentResult.awaiting.videoRecordId,current.id);
});

test('manual task continuation recovers an already completed legacy answer without repeating the shot switch',async t=>{
  const f=await legacyShot(t);f.correct();
  for(const [table,id] of [['task',f.id],['run',f.runId]])f.tasks.put(table,{...f.tasks.row(table,id),assignmentVersion:1});
  const ui=await filmBrowser(f,()=>{}),expectedProject=ui.state;
  const capture=(status,result)=>{
    f.setStatus(f.id,status);
    const task=f.tasks.row('task',f.id),run=f.tasks.row('run',task.runId),job=f.tasks.row('job',run.jobId);
    job.agentResult=result;job.exitCode=0;f.tasks.put('job',job);
    return f.tasks.reports.capture(task,run,job);
  };
  assert.equal(capture('completed',{text:'Original attempt ended without a clip.'}).version,1);
  const status=await ui.call('background-film-production-status',{id:f.id,shotId:'S02',expectedProject});
  const option=status.modelSwitchOptions.find(item=>item.model===newModel);
  const switched=await ui.call('background-film-model-switch',{id:f.id,version:status.version,runId:f.runId,
    filmRevision:status.revision,shotId:'S02',expectedProject,model:option.model,outputDir:option.outputDir,confirmation:option.confirmation});
  const dir=join(f.workspace,option.outputDir);mkdirSync(dir,{recursive:true});
  const inputs={'S02_generation_input.json':'{}','S02_native_generation_input.json':JSON.stringify({model:newModel}),
    'S02_verification.md':'Validation notes','S02_native_preflight.md':'Native format notes'};
  for(const [name,body] of Object.entries(inputs))writeFileSync(join(dir,name),body);
  const second=capture('waiting_input',{question:'S02 是否接受原生规格作为审阅试样？',text:'等待确认'});
  assert.equal(second.version,2);
  f.tasks.supervisor=new TeamSupervisor({tasks:f.tasks,reports:f.tasks.reports,createManagementTask:()=>assert.fail('unexpected review')});
  // An answer persisted before native-spec confirmations existed has only a management trigger.
  const legacyReview=f.tasks.supervisor.userDecision({id:f.id,runId:switched.runId,reportId:second.id,
    action:'answer',actionId:'legacy-answer',text:'接受原生规格作为审阅式样'});
  const previous=f.tasks.row('run',legacyReview.nextRunId);
  assert.equal(previous.managementTrigger.reviewId,legacyReview.id);assert.equal(previous.filmSpecConfirmation,undefined);
  const before=f.tasks.row('task',f.id),oldRecord=f.remote(),oldAction=f.action(),count=f.calls.length;
  f.setStatus(f.id,'running');
  await assert.rejects(f.generate(newModel,dir,'legacy-generation',previous.id),/film_shot_not_authorized/);
  assert.equal(f.calls.length,count);
  const third=capture('completed',{text:'film_shot_not_authorized; no MP4 was produced.'});
  assert.equal(third.version,3);assert.equal(f.tasks.detail(f.id).task.canContinue,true);
  // Same route and payload as the task detail's manual "接续任务" control; there is no scope update.
  await ui.call('background-task-continue',{id:f.id,runId:previous.id,actionId:'manual-recovery',text:'按已确认的原生规格继续 S02。'});
  const current=f.tasks.row('task',f.id),run=f.tasks.row('run',current.runId);
  assert.equal(run.number,4);assert.equal(run.managementTrigger,undefined);
  assert.deepEqual(run.instructionSource,{kind:'user',actionId:'manual-recovery',previousRunId:previous.id});
  assert.deepEqual(current.filmActions,before.filmActions);assert.deepEqual(current.filmAttempts,before.filmAttempts);
  assert.deepEqual(current.filmProduction,before.filmProduction);assert.equal(current.filmRevision,before.filmRevision);
  f.setStatus(f.id,'running');
  await assert.rejects(f.generate(newModel,'exports/S01','unrelated',run.id),/film_shot_not_authorized/);
  const result=await f.generate(newModel,dir,'manual-generation',run.id);
  assert.equal(result.waitingForVideo,true);assert.equal(f.calls.length,count+1);
  assert.equal(f.calls.at(-1).args.config.model,newModel);assert.equal(f.calls.at(-1).args.output_dir,dir);
  for(const [name,body] of Object.entries(inputs))assert.equal(readFileSync(join(dir,name),'utf8'),body);
  assert.deepEqual(f.remote(),oldRecord);assert.deepEqual(f.action(),oldAction);assert.deepEqual(readFileSync(f.receipt),f.bytes);
  assert.deepEqual(f.tasks.reports.get(third.id),third);
});

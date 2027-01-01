import assert from 'node:assert/strict';
import {mockVideoOwner} from './fixtures/spark-video-api.mjs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {createControls} from '../controls.mjs';
import {createBridge} from '../http.mjs';
import {Operations} from '../operations.mjs';
import {VideoService} from '../skills/video.mjs';
import {createTaskRuntimeBridge} from '../tasks/bridge.mjs';
import {TaskManager,taskTools} from '../tasks/manager.mjs';
import {filmEditionConfirmation} from '../film-edition-confirmation.mjs';
import {isHappyWanModel} from '../aesthetic-video-models.mjs';

test('fixed recast rejects candidate generation and a chat-origin video plan before dispatch',async t=>{
  const home=mkdtempSync(join(tmpdir(),'nova-recast-guard-')),workspace=join(home,'work');
  mkdirSync(workspace);
  const ops=new Operations({home,workspace}),tasks=new TaskManager({ops,home,workspace});
  t.after(async()=>{await tasks.close();ops.close();rmSync(home,{recursive:true,force:true});});
  const project={id:'test-film',sceneId:'film',recastMode:'fixed-template'};
  tasks.projects={store:{get:()=>project},taskBinding:()=>({projectId:project.id,cwd:workspace})};
  assert.throws(()=>tasks.create({id:'image-staff',kind:'agent',title:'生成不同角度',media:{operation:'image_generate'}}),/recast_local_first_frames_required/);
  assert.throws(()=>tasks.create({id:'video-staff',kind:'agent',title:'沿用旧卡授权',skillNames:['video-production']},{source:'assistant'}),/recast_storyboard_confirmation_required/);
  assert.equal(ops.db.prepare('select count(*) as n from background_task').get().n,0);
});

for(const model of [null,'minimax-h3-veda','happywan','happywan-prime'])test((model?'host manifest '+model:'storyboard card')+' confirmation follows two shots and exports the MP4 once',async t=>{
  const cloud=isHappyWanModel(model);
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-one-click-film-'))),workspace=join(home,'work');
  mkdirSync(workspace);
  if(model==='minimax-h3-veda')mockVideoOwner(home);
  const ops=new Operations({home,workspace});
  const tasks=new TaskManager({ops,home,workspace,agentProviderModule:'/unavailable/project-model.mjs'});
  tasks.foregroundBusy=()=>true;
  tasks.skills={snapshot:()=>[{name:'aesthetic-video-workflow'},{name:'video-production'}],recordUsage(){},candidates:()=>[]};
  const project={id:'test-film',workspace,status:'active',sceneId:'film'},expectedProject={projectId:project.id,revision:1};
  tasks.projects={taskBinding:()=>({...expectedProject,cwd:workspace,projectRevision:1}),
    store:{get:()=>project},validateExpected:()=>({...expectedProject,focus:'work'})};
  const video=tasks.video=new VideoService({db:ops.db,home,tasks,credential:()=>assert.fail('unexpected provider request'),
    bailianCredential:()=>cloud?'test-bailian':assert.fail('unexpected cloud credential lookup'),
    onReady:record=>tasks.resumeVideo(record),pollMs:5});
  const server=createBridge({token:'fixture',taskRuntime:createTaskRuntimeBridge({tasks}),handle:()=>assert.fail('unexpected control')});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  tasks.bridge={url:'http://127.0.0.1:'+server.address().port};
  t.after(async()=>{await tasks.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));ops.close();rmSync(home,{recursive:true,force:true});});
  const sha=value=>createHash('sha256').update(value).digest('hex');
  const ids=['S01','S02'],version='test-v1',timelinePath='timeline.json',exportPath='final.mp4';
  const shotPlan=ids.map((id,index)=>{
    const path=id+'.png';
    execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c='+(index?'blue':'red')+':s='+(cloud?'864x1536':'96x64'),'-frames:v','1',join(workspace,path)]);
    return {id,kind:'generate',model:'minimax-h3-veda',outputDir:id,firstFrame:{path,sha256:sha(readFileSync(join(workspace,path)))}};
  });
  const timeline=JSON.stringify({kind:'film_edit_v1',version,audio:'mute',firstFrames:Object.fromEntries(shotPlan.map(s=>[s.id,s.firstFrame])),segments:ids.map((shot,i)=>({
    shot,inFrame:i*12,outFrame:(i+1)*12,source:{shotId:shot},
  }))});
  writeFileSync(join(workspace,timelinePath),timeline);
  const edition={version,generateShots:ids,timelineSha256:sha(timeline)};
  const actor={id:'request-full',inputText:filmEditionConfirmation(edition)};
  const start=taskTools(tasks,()=>actor).find(([name])=>name==='background_agent_start')[3];
  const spec={title:'医美换角色',goal:'按分镜制作整片',permission:'full',skillNames:['aesthetic-video-workflow','video-production'],
    filmProduction:{version,shots:shotPlan,scope:{generateShots:ids,allowEdit:true},target:{duration:1,width:cloud?576:96,height:cloud?1024:64,fps:24},timelinePath,exportPath}};
  if(model){
    const controls=createControls({tasks,projects:tasks.projects});
    const prompt=cloud?'Close-up of a person blinking gently. The camera holds steady.':
      'Live-action close-up of the person from <Picture 1>. The camera holds a static shot as the person blinks gently.';
    const planned=[];
    let offline=true;
    tasks.modelProviderRef=()=>({id:'chatgpt',model:'mock'});
    tasks.recastVision=async ({question,bytes,providerRef,requireVision,mime})=>{
      planned.push({frame:sha(bytes),providerRef,requireVision,mime,input:JSON.parse(question.split('\n').at(-1))});
      if(offline)throw Error('vision unavailable');
      return {status:'read',content:JSON.stringify({prompt,exclude:[],route:'veda'})};
    };
    assert.equal((await controls('/recast-storyboard',{expectedProject})).stage,'missing');
    const manifest={kind:'recast_storyboard_v1',version,timelinePath,exportPath,target:spec.filmProduction.target,
      shots:shotPlan.map(shot=>({...shot,prompt:'自然眨眼',duration:4})),previews:shotPlan.map(s=>({id:s.id,path:s.firstFrame.path}))};
    mkdirSync(join(workspace,'analysis'));
    const file=join(workspace,'analysis/recast-storyboard.json');
    writeFileSync(file,JSON.stringify(manifest));
    const card=await controls('/recast-storyboard',{expectedProject});
    assert.equal(card.stage,'ready');assert.deepEqual(card.generateShots,ids);
    assert.deepEqual(card.previews.map(s=>s.duration),[0.5,0.5]);
    const click={expectedProject,manifestSha256:card.manifestSha256,...cloud?{videoModel:model}:{}};
    writeFileSync(file,JSON.stringify(manifest)+'\n');
    await assert.rejects(controls('/recast-storyboard-confirm',click),/recast_storyboard_changed/);
    writeFileSync(file,JSON.stringify(manifest));
    const broken=JSON.parse(timeline);
    broken.segments[0].source={path:'another.mp4'};
    writeFileSync(join(workspace,timelinePath),JSON.stringify(broken));
    const invalidCard=await controls('/recast-storyboard',{expectedProject});
    await assert.rejects(controls('/recast-storyboard-confirm',{expectedProject,manifestSha256:invalidCard.manifestSha256}),/film_edit_unsupported:S01/);
    writeFileSync(join(workspace,timelinePath),timeline);
    const sent=[],fetched=[],edit=video.transport;
    video.transport=async request=>{
      if(request.name==='video_edit')return edit(request);
      assert.equal(request.name,'video_generate');
      const {config,output_dir,task_id,filename}=request.args,id=output_dir.split('/').at(-1);
      assert.equal(request.provider,cloud?'bailian':model);
      if(cloud)assert.equal(request.credential,'test-bailian');
      if(config){
        assert.equal(config.model,model);
        if(cloud)assert.deepEqual(config,{model,prompt,duration:4,ratio:'9:16',resolution:'720p',generate_audio:false,
          watermark:false,first_frame_path:config.first_frame_path});
        else assert.deepEqual(config.prompt.split('\n\n'),[
          'For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.',
          'integrated_multimodal_description: [Shot 1] '+prompt,'overall_soundscape: N/A','non_diegetic_music: N/A',
        ]);
        assert.notEqual(config.first_frame_path,join(workspace,id+'.png'));
        assert.equal(sha(readFileSync(config.first_frame_path)),sha(readFileSync(join(workspace,id+'.png'))));
        sent.push(id);return {status:'running',task_id:'remote-'+id};
      }
      assert.equal(task_id,'remote-'+id);fetched.push(id);mkdirSync(output_dir,{recursive:true});
      const path=join(output_dir,filename);
      const fps=id==='S01'?25:30;
      if(cloud)execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=blue:s=720x1280:r='+fps,'-t','4','-c:v','libx264','-preset','ultrafast',path]);
      else execFileSync('ffmpeg',['-nostdin','-v','error','-loop','1','-i',join(workspace,id+'.png'),'-t','0.5','-r','24','-c:v','libx264','-pix_fmt','yuv420p',path]);
      const bytes=readFileSync(path);return {status:'succeeded',task_id,path,size_bytes:bytes.length,sha256:sha(bytes),
        ...cloud?{metadata:{width:720,height:1280,fps,duration:4,has_audio:false}}:{}};
    };
    // Invalid editions never reach the planner. A failed rewrite leaves the
    // approved board available for another confirmation without submitting.
    assert.deepEqual(planned,[]);
    await assert.rejects(controls('/recast-storyboard-confirm',click),/recast_prompt_unavailable/);
    assert.ok(planned.length>0);
    assert.deepEqual(await controls('/recast-storyboard',{expectedProject}),card);
    assert.equal(ops.db.prepare('select count(*) as n from background_task').get().n,0);
    assert.deepEqual(sent,[]);
    offline=false;
    planned.length=0;
    const [created,replay]=await Promise.all([controls('/recast-storyboard-confirm',click),controls('/recast-storyboard-confirm',click)]);
    assert.equal(replay.taskId,created.taskId);
    assert.deepEqual(planned,manifest.shots.map(shot=>({frame:shot.firstFrame.sha256,
      providerRef:{id:'chatgpt',model:'mock'},requireVision:true,mime:'image/png',
      input:{motion:shot.prompt,duration:shot.duration,visibleSeconds:0.5}})));
    tasks.runtimeBridge={hostTools:[]};tasks.tick();
    const deadline=Date.now()+20000;
    let status;
    do{await delay(75);status=tasks.filmStatus(created.taskId);}while(Date.now()<deadline&&!['completed','failed'].includes(status.taskStatus));
    assert.equal(status.progress.phase,'review_export',JSON.stringify(status));
    assert.deepEqual(sent,ids);assert.deepEqual(fetched,ids);assert.equal(status.output.withinTarget,true);
    const completed=await controls('/recast-storyboard',{expectedProject});
    assert.equal(completed.stage,'started');
    assert.equal(status.aestheticVideoModel,model);
    if(cloud){
      assert.equal(completed.videoModel,model);
      assert.deepEqual(status.shots.map(shot=>[shot.model,shot.metadata.fps]),[[model,25],[model,30]]);
      assert.deepEqual(status.output.metadata,{...spec.filmProduction.target,has_audio:false});
    }
    assert.deepEqual(completed.previews,card.previews);
    assert.equal(planned.length,ids.length);
    assert.equal(tasks.detail(created.taskId).runs.length,3);
    return;
  }
  assert.throws(()=>start({...spec,filmProduction:{...spec.filmProduction,scope:{generateShots:[ids[0]],allowEdit:true}}}),/film_edition_confirmation_mismatch/);
  const swapped=shotPlan.map((shot,index)=>({...shot,firstFrame:shotPlan[1-index].firstFrame}));
  assert.throws(()=>start({...spec,filmProduction:{...spec.filmProduction,shots:swapped}}),/film_edition_confirmation_mismatch/);
  writeFileSync(join(workspace,timelinePath),timeline+'\n');
  assert.throws(()=>start(spec),/film_edition_confirmation_mismatch/);
  writeFileSync(join(workspace,timelinePath),timeline);
  const {taskId}=start(spec);
  assert.equal(start(spec).taskId,taskId);
  for(const id of ids){
    const task=tasks.row('task',taskId),run=tasks.row('run',task.runId),job=tasks.row('job',run.jobId);
    assert.equal(run.filmEditPlan,undefined);
    const dir=join(workspace,id),path=join(dir,'video.mp4');
    mkdirSync(dir);
    execFileSync('ffmpeg',['-nostdin','-v','error','-loop','1','-i',join(workspace,id+'.png'),'-t','0.5','-r','24','-c:v','libx264','-pix_fmt','yuv420p',path]);
    const bytes=readFileSync(path);
    const record={id:'video-'+sha(dir),taskId,runId:run.id,outputDir:dir,assignmentVersion:task.assignmentVersion,
      model:'minimax-h3-veda',remoteTaskId:'local-fixture-'+id,remoteStatus:'succeeded',following:false,autoGenerate:true,
      artifact:{path,sha256:sha(bytes),size:bytes.length}};
    video.put('remote',record);
    tasks.put('task',{...task,status:'waiting_event'});tasks.put('run',{...run,status:'waiting_event'});
    tasks.put('job',{...job,status:'waiting_event',cleanupConfirmed:true,agentResult:{awaiting:{kind:'video',videoRecordId:record.id}}});
    assert.equal(tasks.resumeVideo(record),true);
    assert.equal(tasks.resumeVideo(record),true);
  }
  const queued=tasks.filmStatus(taskId);
  assert.equal(queued.progress.phase,'edit_queued');
  assert.equal(tasks.detail(taskId).runs.length,3);
  tasks.runtimeBridge={hostTools:[]};tasks.tick();
  const deadline=Date.now()+20000;
  let result;
  do{await delay(50);result=tasks.filmStatus(taskId);}while(Date.now()<deadline&&['queued','running'].includes(result.taskStatus));
  assert.equal(result.taskStatus,'completed',JSON.stringify(result));
  assert.equal(result.progress.phase,'review_export');assert.equal(result.output.withinTarget,true);
  assert.equal(result.output.metadata.duration,1);assert.equal(result.output.path,join(workspace,exportPath));
  assert.equal(ops.db.prepare('SELECT count(*) n FROM task_video_action').get().n,2);
  assert.equal(tasks.detail(taskId).runs.length,3);
});

for(const change of ['timeline','input','transitions'])test('direct local edit executes its queued edition after changing '+change,async t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-compose-runtime-'))),workspace=join(home,'work');
  mkdirSync(workspace);
  const ops=new Operations({home,workspace});
  const tasks=new TaskManager({ops,home,workspace,agentProviderModule:'/unavailable/project-model.mjs'});
  const projectId='film-project',expectedProject={projectId,revision:1};
  tasks.foregroundBusy=()=>true;
  tasks.skills={snapshot:()=>[{name:'video-production',version:'historical-profile',archiveRoot:join(home,'historical-editor')}],
    recordUsage(){},candidates:()=>[]};
  tasks.projects={taskBinding:()=>({...expectedProject,cwd:workspace,projectRevision:1}),validateExpected:()=>({...expectedProject,focus:'work'})};
  tasks.video=new VideoService({db:ops.db,home,tasks,credential:()=>assert.fail('local edit contacted an API')});
  const server=createBridge({token:'fixture-control',taskRuntime:createTaskRuntimeBridge({tasks}),handle:()=>assert.fail('unexpected control call')});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  tasks.bridge={url:'http://127.0.0.1:'+server.address().port};
  // Configure the runtime bridge after simulating a change while the job is queued.
  t.after(async()=>{await tasks.close();server.closeAllConnections();await new Promise(r=>server.close(r));ops.close();rmSync(home,{recursive:true,force:true});});
  const fps=24,colors=['red','green','blue','white','black'];
  const segments=colors.map((color,i)=>{
    const path=color+'.mp4';
    execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c='+color+':s=96x64:r=24','-t','0.5','-c:v','libx264',join(workspace,path)]);
    return {shot:'S0'+(i+1),inFrame:i*12,outFrame:(i+1)*12,source:{path}};
  });
  if(change==='transitions'){
    segments[2].transitionFrames=4;
    segments[3].transitionFrames=5;
  }
  const timeline={kind:'film_edit_v1',version:'five',audio:'mute',segments};
  const shots=segments.map(s=>({id:s.shot,kind:'local',start:s.inFrame/fps,end:s.outFrame/fps}));
  const target={width:96,height:64,fps,duration:2.5};
  const plan={version:'five',scope:{generateShots:[],allowEdit:false},exportPath:'review.mp4',timelinePath:'timeline.json',target,shots};
  writeFileSync(join(workspace,plan.timelinePath),JSON.stringify(timeline));
  const {task}=tasks.create({id:'local-five',kind:'agent',title:'五镜样片',goal:'按已确认的时间线合成',permission:'full',
    skillNames:['video-production'],filmProduction:plan});
  const previous=tasks.row('run',task.runId),job=tasks.row('job',previous.jobId);
  tasks.finish(tasks.row('task',task.id),previous,job,{status:'completed',cleanupConfirmed:true});
  const initial=tasks.filmStatus(task.id),controls=createControls({tasks,projects:tasks.projects});
  const request={id:task.id,expectedProject,actionId:'user-click',version:plan.version,runId:task.runId,
    filmRevision:initial.revision,timelineSha256:initial.timelineSha256};
  const first=await controls('/background-film-production-compose',request);
  assert.equal(first.receipt.status,'queued');
  const replay=await controls('/background-film-production-compose',{...request,actionId:'click-from-another-tab'});
  assert.equal(replay.receipt.runId,first.receipt.runId);
  if(change!=='input')writeFileSync(join(workspace,plan.timelinePath),JSON.stringify({...timeline,segments:segments.slice(0,2)}));
  else writeFileSync(join(workspace,'blue.mp4'),'different input');
  tasks.runtimeBridge={hostTools:[]};
  tasks.tick();
  const deadline=Date.now()+20000;
  let run;
  do{
    await delay(50);run=tasks.row('run',first.receipt.runId);
  }while(Date.now()<deadline&&['queued','running'].includes(run.status));
  const finished=tasks.row('job',run.jobId);
  if(change==='input'){
    assert.equal(finished.agentResult?.error,'film_edit_input_changed:S03',JSON.stringify(finished));
    assert.equal(run.status,'failed');
    assert.equal(ops.db.prepare('SELECT count(*) AS n FROM task_video_action').get().n,0);
  }else{
    assert.equal(run.status,'completed',JSON.stringify(finished));
    assert.equal(ops.db.prepare('SELECT count(*) AS n FROM task_video_action').get().n,2);
    const status=tasks.filmStatus(task.id);
    assert.equal(status.output.metadata.duration,target.duration);assert.equal(status.output.withinTarget,true);
    assert.equal(status.output.timelineSha256,initial.timelineSha256);
    assert.equal(status.outputStatus,'outdated');
    await assert.rejects(controls('/background-film-production-review',{id:task.id,expectedProject,sha256:status.output.sha256}),/film_artifact_changed/);
    const frames=execFileSync('ffmpeg',['-v','error','-i',status.output.path,'-vf',"select='eq(mod(n,12),7)',scale=1:1",'-fps_mode','vfr','-f','rawvideo','-pix_fmt','rgb24','-']);
    assert.equal(frames.length,15);
    if(change==='transitions'){
      const pixels=execFileSync('ffmpeg',['-v','error','-i',status.output.path,'-vf','scale=1:1','-f','rawvideo','-pix_fmt','rgb24','-']);
      assert.equal(pixels.length,60*3);
      // Consecutive green/blue and blue/white dissolves, bounded by full
      // source colors immediately before and after the requested frames.
      for(const [start,length,channel] of [[24,4,2],[36,5,0]]){
        assert.ok(pixels[(start-1)*3+channel]<8);
        for(let k=0;k<length;k++){
          const expected=255*(k+1)/(length+1);
          assert.ok(Math.abs(pixels[(start+k)*3+channel]-expected)<8,
            'frame '+(start+k)+' channel '+channel+': '+pixels[(start+k)*3+channel]+' vs '+expected);
        }
        assert.ok(pixels[(start+length)*3+channel]>247);
      }
    }
    for(const [i,rgb] of [[0,[255,0,0]],[1,[0,128,0]],[2,[0,0,255]],[3,[255,255,255]],[4,[0,0,0]]]){
      rgb.forEach((v,c)=>assert.ok(Math.abs(frames[3*i+c]-v)<8));
    }
  }
  assert.equal(ops.db.prepare('SELECT count(*) AS n FROM task_video_remote').get().n,0);
});

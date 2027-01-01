import assert from 'node:assert/strict';
import {mockVideoOwner} from './spark-video-api.mjs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createControls} from '../../controls.mjs';
import {createBridge} from '../../http.mjs';
import {Operations} from '../../operations.mjs';
import {VideoService} from '../../skills/video.mjs';
import {createTaskRuntimeBridge} from '../../tasks/bridge.mjs';
import {TaskManager} from '../../tasks/manager.mjs';

const digest=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
const originalMotion='保持正面居中构图，自然眨眼一次，发型、配饰和衣领保持稳定。';
const opening='Frontal view of a person blinking naturally in a locked shot.';
const initialMotion='The person blinks once, facing the camera with a steady expression. The collar remains still.';
const revisedMotion='The eyes, eyebrows, and bridge of the nose remain clearly visible as the person blinks once.';
const subtleMotion=revisedMotion+' The shoulders rise very slightly with each breath.';
const steadyMotion='The person maintains steady eye contact with the camera and blinks once.';
const response=(prompt,exclude=[],plan={})=>({status:'read',content:JSON.stringify({prompt,exclude,route:'veda',...plan})});
function compiled(motion){
  return 'For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.\n\n'+
    'integrated_multimodal_description: [Shot 1] '+motion+'\n\noverall_soundscape: N/A\n\nnon_diegetic_music: N/A';
}
function createStoryboard(root){
  const version='retake-v1',timelinePath='timeline.json',firstFrames={},previews=[];
  const shots=['red','green','blue'].map((color,index)=>{
    const id='S0'+(index+1),path=id+'.png';
    execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c='+color+':s=96x64:r=24',
      '-frames:v','1',join(root,path),'-t','0.5','-c:v','libx264','-pix_fmt','yuv420p',join(root,id+'.mp4')]);
    previews.push({id,path});
    if(id==='S03')return {id,kind:'local'};
    firstFrames[id]={path,sha256:digest(join(root,path))};
    return {id,kind:'generate',model:'minimax-h3-veda',firstFrame:firstFrames[id],outputDir:id,
      prompt:id==='S02'?originalMotion:'正面自然眨眼',duration:4};
  });
  const segments=shots.map(({id,kind},i)=>({shot:id,inFrame:i*12,outFrame:(i+1)*12,
    source:kind==='generate'?{shotId:id}:{path:id+'.mp4'}}));
  writeFileSync(join(root,timelinePath),JSON.stringify({kind:'film_edit_v1',version,audio:'mute',firstFrames,segments}));
  mkdirSync(join(root,'analysis'));
  writeFileSync(join(root,'analysis/recast-storyboard.json'),JSON.stringify({kind:'recast_storyboard_v1',version,
    timelinePath,exportPath:'final.mp4',target:{duration:1.5,width:96,height:64,fps:24},shots,previews}));
}

export async function fixture(t,{failFirstRetake=false,initialRoutes={},videoModel,beforeConfirm}={}){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-recast-retake-'))),workspace=join(home,'work');
  mkdirSync(workspace);
  mockVideoOwner(home);
  const ops=new Operations({home,workspace}),tasks=new TaskManager({ops,home,workspace});
  const project={id:'film',workspace,status:'active',sceneId:'film'},expectedProject={projectId:project.id,revision:1};
  const projects=tasks.projects={taskBinding:()=>({...expectedProject,cwd:workspace,projectRevision:1}),
    store:{get:id=>id===project.id?project:undefined},validateExpected:expected=>{
      if(expected?.projectId!==project.id||expected.revision!==1)throw Error('project_state_changed');
      return {...expectedProject,focus:'work'};
    }};
  tasks.skills={snapshot:()=>[{name:'aesthetic-video-workflow'},{name:'video-production'}],recordUsage(){},candidates:()=>[]};
  const provider={id:'chatgpt',model:'mock'};
  tasks.modelProviderRef=()=>provider;
  const rewrites=[],planned=[];
  tasks.recastVision=async ({providerRef,bytes,mime,requireVision,question,signal,filename})=>{
    if(filename==='samples.png')return {status:'read',content:JSON.stringify({issue:'clear',detail:''})};
    assert.deepEqual(providerRef,provider);
    assert.equal(mime,'image/png');
    assert.ok(requireVision);
    const request=JSON.parse(question.split('\n').at(-1));
    const first=request.motion==='正面自然眨眼'||request.motion===compiled(opening)||request.motion===opening;
    assert.deepEqual(bytes,readFileSync(join(workspace,(first?'S01':'S02')+'.png')));
    await delay(20,undefined,{signal});
    if(!request.feedback){
      planned.push(request.motion);
      return response(first?opening:initialMotion,[],initialRoutes[first?'S01':'S02']);
    }
    rewrites.push(request);
    if(request.feedback==='再把呼吸幅度减小一点')return response(subtleMotion);
    if(request.feedback==='视线始终朝向镜头')return response(steadyMotion);
    return response(revisedMotion,['eyeglasses','accessories']);
  };
  const video=tasks.video=new VideoService({db:ops.db,home,tasks,credential:()=>assert.fail('unexpected remote credential'),
    bailianCredential:()=>videoModel?.startsWith('happywan')?'mock-bailian-key':assert.fail('unexpected Bailian credential'),
    onReady:record=>tasks.resumeVideo(record),pollMs:5});
  const server=createBridge({token:'fixture',taskRuntime:createTaskRuntimeBridge({tasks}),handle:()=>assert.fail('unexpected control')});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  tasks.bridge={url:'http://127.0.0.1:'+server.address().port};
  t.after(async()=>{
    await tasks.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    ops.close();rmSync(home,{recursive:true,force:true});
  });
  createStoryboard(workspace);
  const requests={submit(id,input,source,{projectScoped,filmShot}){
    ops.submit(id,input,source,undefined,{projectId:project.id,entryProject:{...expectedProject,focus:'work'},projectScoped,filmShot});
    return ops.finish(id,{status:'completed',text:'收到修改意见'});
  }};
  const control=createControls({ops,tasks,projects,requests});
  const read=()=>control('/recast-storyboard',{expectedProject});
  const regenerate=body=>control('/recast-storyboard-regenerate',body);
  const submitted=[],exports=[],edit=video.transport;
  video.transport=async request=>{
    if(request.name==='video_edit'){
      if(!request.args.dry_run)exports.push(request.args.config.output);
      return edit(request);
    }
    assert.equal(request.name,'video_generate');
    const {config,output_dir,task_id,filename}=request.args;
    if(config){
      const frame=digest(config.first_frame_path);
      submitted.push({frame,model:config.model,prompt:config.prompt,seed:config.seed,dir:output_dir});
      return {status:'running',task_id:'remote-'+submitted.length};
    }
    const index=Number(task_id.slice(7))-1;
    assert.equal(output_dir,submitted[index].dir);
    mkdirSync(output_dir,{recursive:true});
    if(failFirstRetake&&index===2)return {status:'failed',task_id,error:'Spark Veda exited 137',
      error_code:'spark_veda_oom',oom_killed:true,memory_limit_gib:64,exit_code:137};
    // The new S02 differs from the original, even though its starting image is the same.
    const path=join(output_dir,filename),bytes=readFileSync(join(workspace,(['S01','S02'][index]??'S03')+'.mp4'));
    writeFileSync(path,bytes);
    return {status:'succeeded',task_id,path,size_bytes:bytes.length,sha256:digest(path)};
  };
  const {manifestSha256}=await read();
  assert.deepEqual(planned,[]);
  const selection=videoModel?{videoModel}:{};
  if(beforeConfirm)await beforeConfirm({tasks,control,video,workspace,read,expectedProject,manifestSha256,selection});
  const confirm=()=>control('/recast-storyboard-confirm',{expectedProject,manifestSha256,...selection});
  const [{taskId},duplicate]=await Promise.all([confirm(),confirm()]);
  assert.equal(duplicate.taskId,taskId);
  assert.deepEqual(planned.sort(),['正面自然眨眼',originalMotion].sort());
  const saved=tasks.row('task',taskId).recastStoryboard;
  assert.equal(saved.recipes[1].prompt,originalMotion);
  assert.deepEqual(saved.motions.map(m=>m.prompt),videoModel?.startsWith('happywan')?
    [opening,initialMotion]:[compiled(opening),compiled(initialMotion)]);
  tasks.runtimeBridge={hostTools:[]};tasks.tick();
  async function settled(){
    const deadline=Date.now()+20000;
    let status;
    do{
      await delay(50);
      status=tasks.filmStatus(taskId);
      if(['completed','failed'].includes(status.taskStatus)&&!tasks.workers.has(tasks.row('run',status.runId).jobId))return status;
    }while(Date.now()<deadline);
    assert.fail(JSON.stringify(status));
  }
  return {ops,tasks,video,expectedProject,control,read,regenerate,submitted,rewrites,exports,taskId,manifestSha256,settled};
}

export {digest,opening,initialMotion,revisedMotion,subtleMotion,steadyMotion,response,compiled};

import {isDeepStrictEqual} from 'node:util';
import {createHash} from 'node:crypto';
import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync} from 'node:fs';
import {filmEditionConfirmation} from '../film-edition-confirmation.mjs';
import {recastMedia,sparkVeda,recastTaskModel,isHappyWanModel,isRecastVideoModel,recastMediaFor} from '../aesthetic-video-models.mjs';
import {checkVedaMemory} from '../skills/video-spark.mjs';
import {recastRetryInfo,retryRecastStoryboard} from './recast-retry.mjs';
import {validateRetake,regenerateRecastShot,restoreRecastShot} from './recast-retake.mjs';
import {pendingDispatch,pendingVideoModel} from './recast-session.mjs';
import {preflightRecast} from './recast-quality.mjs';
import {lastMotionModel,planInitialMotions,motionProgress} from './recast-motion.mjs';
import {editionAvailable,editionConstraints} from './recast-edition-records.mjs';
import {confirmedFilmTimelineSha,prepareFilmEdit} from './film-edit-plan.mjs';
import {confirmedLayout} from './recast-layouts.mjs';
import {frameConstraints,preparedInputStatus,retryDetails,revisionFlights,revisionShots} from './recast-preparation.mjs';
import {filmByVersion,filmProjectPath,normalizeFilmPlan,checkFilmFirstFrame} from './film-production.mjs';

const manifestPath='analysis/recast-storyboard.json';
const hash=value=>createHash('sha256').update(value).digest('hex');
const keys=(value,allowed)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(k=>allowed.includes(k));
const invalid=()=>{throw Error('invalid_recast_storyboard');};
function readFile(path,maxBytes){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=fstatSync(fd);
    if(!stat.isFile()||!stat.size||stat.size>maxBytes)invalid();
    return readFileSync(fd);
  }finally{closeSync(fd);}
}
export async function recastStoryboard(tasks,projects,input,{confirm=false,retry=false,regenerate=false,restore=false,draftVersion,revisionProjectId}={}){
  if(restore){
    if(confirm||retry||regenerate||draftVersion!==undefined||revisionProjectId||
        !keys(input,['expectedProject','manifestSha256','taskId','runId','shotId','recordId','sha256','filmRevision']))invalid();
    validateRetake({...input,text:'restore'});
    confirm=true;
  }
  if(regenerate){
    if(confirm||retry||draftVersion!==undefined||revisionProjectId)invalid();
    validateRetake(input);
    confirm=true;
  }
  if(retry){
    if(confirm||draftVersion!==undefined||revisionProjectId||
        !keys(input,['expectedProject','manifestSha256','taskId','runId','shotId','filmRevision','uploadResume'])||
        (Object.hasOwn(input,'uploadResume')&&input.uploadResume!==true)||
        !['taskId','runId','shotId'].every(k=>typeof input[k]==='string'&&input[k].length>0&&input[k].length<=100)||
        !Number.isSafeInteger(input.filmRevision)||input.filmRevision<1)invalid();
    confirm=true;
  }
  if((!retry&&!regenerate&&!restore&&!keys(input,confirm?['expectedProject','manifestSha256','reviewFrames','videoModel']:['expectedProject']))||!input.expectedProject||
      (confirm&&!/^[0-9a-f]{64}$/.test(input.manifestSha256??'')))invalid();
  // A submitted revision may finish after the user has switched tabs/projects.
  // This internal read is bound to the original project and can never confirm.
  if(revisionProjectId && (confirm||revisionProjectId!==input.expectedProject.projectId))invalid();
  if(Object.hasOwn(input,'videoModel')&&(!confirm||restore||regenerate||retry||!isRecastVideoModel(input.videoModel)))invalid();
  if(input.reviewFrames!==undefined&&typeof input.reviewFrames!=='boolean')invalid();
  const state=revisionProjectId?{focus:'work',projectId:revisionProjectId}:projects.validateExpected(input.expectedProject);
  const project=projects.store.get(state.projectId);
  if(state.focus!=='work'||project.sceneId!=='film'||project.status!=='active')throw Error('project_task_mismatch');
  const projectId=project.id,task={sourceWorkspace:project.workspace};
  const revising=()=>revisionFlights(projects).has(projectId);
  const suspended=p=>p.recastPreparation?.revisionRequest?.stage==='paused'||
    (p.recastPreparation?.revisionRequest?.stage==='revising'&&p.recastPreparation.revisionRequest.controlId&&!revising());
  if(confirm&&(revising()||suspended(project)))throw Error('recast_revision_busy');
  const fixed=project.recastMode==='fixed-template';
  const preparation=fixed?preparedInputStatus(projects,project):null;
  if(fixed&&!['unsupported_template','ready'].includes(preparation)){
    if(confirm)throw Error('recast_storyboard_changed');
    const {shotId,reason,controlId,shotIds,completed,imagePhase}=project.recastPreparation??{};
    return {stage:preparation,projectId,recastMode:project.recastMode,shotId,reason,
      ...(controlId?{controlId}:{}),...(Array.isArray(shotIds)?{shotIds,completed}:{}),...(imagePhase?{imagePhase}:{})};
  }
  // Internal preflight only. A confirmation always resolves the single published manifest.
  if(draftVersion!==undefined && (confirm||!(
      (revisionProjectId&&revisionFlights(projects).get(projectId)?.version===draftVersion&&/^edition-[0-9a-f]{16}$/.test(draftVersion))||
      (preparation==='unsupported_template'&&/^adaptive-[0-9a-f]{24}$/.test(draftVersion))||
      (revisionProjectId&&revising()&&preparation==='ready'&&/^fixed06-[0-9a-f]{16}$/.test(draftVersion)))))invalid();
  const file=filmProjectPath(task,draftVersion ? 'analysis/'+draftVersion+'/storyboard.json' : manifestPath);
  if(!lstatSync(file,{throwIfNoEntry:false})){
    if(confirm)throw Error('recast_storyboard_changed');
    return {stage:'missing',projectId,...(fixed?{recastMode:project.recastMode,needsAnalysis:true}:{})};
  }
  const bytes=readFile(file,256*1024);
  if(!draftVersion&&preparation==='unsupported_template'&&hash(bytes)===project.recastPreparation.previousManifestSha256){
    if(confirm)throw Error('recast_storyboard_changed');
    return {stage:'missing',projectId,recastMode:project.recastMode,needsAnalysis:true};
  }
  // If the process stopped between the atomic rename and the final receipt,
  // accept only the preflighted hashes of the fully staged edition.
  const saved=project.recastPreparation;
  const receipt=saved?.nextEdition?.manifestSha256===hash(bytes)?saved.nextEdition:saved;
  if(!draftVersion&&receipt?.stage==='ready'&&hash(bytes)!==receipt.manifestSha256)throw Error('recast_storyboard_changed');
  let manifest;
  try{manifest=JSON.parse(bytes);}catch{invalid();}
  if(!keys(manifest,['kind','version','timelinePath','exportPath','target','shots','previews'])||
      manifest.kind!=='recast_storyboard_v1'||!Array.isArray(manifest.shots)||!manifest.shots.length||manifest.shots.length>50||
      !Array.isArray(manifest.previews)||manifest.previews.length!==manifest.shots.length)invalid();
  const {version,timelinePath,exportPath,target}=manifest,recipes=[];
  if(draftVersion && (version!==draftVersion||timelinePath!=='analysis/'+version+'/timeline.json'||
      exportPath!=='exports/'+version+'/final.mp4'))invalid();
  // Keep the published template and digest unchanged. Only this confirmation may
  // opt into cloud motion. All later actions inherit the saved edition.
  const savedTask=!draftVersion&&filmByVersion(tasks.db,projectId,version);
  const videoModel=savedTask?.recastStoryboard?recastTaskModel(savedTask):input.videoModel??sparkVeda.id;
  const mediaProfile=recastMediaFor(videoModel);
  const shots=manifest.shots.map(shot=>{
    if(!shot||typeof shot!=='object')invalid();
    if(shot.kind==='local')return shot;
    const {prompt,duration,...planShot}=shot;
    if(shot.model!==recastMedia.motion.model||!shot.firstFrame||typeof prompt!=='string'||!prompt.trim()||prompt.length>4000||
        !Number.isInteger(duration)||duration<recastMedia.motion.minSeconds||duration>recastMedia.motion.maxSeconds)invalid();
    recipes.push({id:shot.id,prompt:prompt.trim(),duration});
    return {...planShot,model:videoModel};
  });
  const generateShots=recipes.map(recipe=>recipe.id);
  if(!generateShots.length&&isHappyWanModel(videoModel))invalid();
  const plan=normalizeFilmPlan({version,timelinePath,exportPath,target,shots,scope:{generateShots,allowEdit:true}});
  task.filmProduction=plan;
  const timelineSha256=confirmedFilmTimelineSha(task);
  if(!timelineSha256)invalid();
  if(!draftVersion&&receipt?.stage==='ready'&&timelineSha256!==receipt.timelineSha256)throw Error('recast_storyboard_changed');
  const timelineFile=filmProjectPath(task,timelinePath);
  // New manifests always point at a single executable timeline.
  const timelineBytes=readFile(timelineFile,256*1024);
  if(hash(timelineBytes)!==timelineSha256)throw Error('recast_storyboard_changed');
  const timeline=JSON.parse(timelineBytes);
  const hashes=[];
  const previewSources=new Map(manifest.previews.map(p=>[p?.path,p?.id]));
  const previews=plan.shots.map((shot,i)=>{
    const item=manifest.previews.find(p=>p?.id===shot.id),segment=timeline.segments[i];
    if(!keys(item,['id','path','sha256'])||typeof item.path!=='string'||!item.path.toLowerCase().endsWith('.png'))invalid();
    const path=filmProjectPath(task,item.path),image=readFile(path,30*1024*1024);
    if(!image.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))invalid();
    const sha=hash(image);
    if(item.sha256!==undefined&&item.sha256!==sha)throw Error('recast_storyboard_changed');
    if(shot.kind==='generate'){
      if(item.path===shot.firstFrame.path){
        if(sha!==shot.firstFrame.sha256)throw Error('film_first_frame_changed:'+shot.id);
      }else{
        // Only native layered editions can bind distinct production and review PNGs.
        const root='analysis/'+version+'/';
        if(!fixed||!item.sha256||!(segment.overlay||segment.bottom||segment.right)||
            item.path!==root+'previews/'+shot.id+'.png'||shot.firstFrame.path!==root+'frames/'+shot.id+'.png')invalid();
        checkFilmFirstFrame(task,shot);
      }
    }
    const frames=segment.outFrame-segment.inFrame;
    if(!Number.isSafeInteger(frames)||frames<=0)invalid();
    hashes.push(sha);
    const reused=[segment.source,segment.bottom,segment.right].map(s=>s?.shotId || (s?.path && previewSources.get(s.path)))
      .filter(id=>id&&id!==shot.id);
    return {id:shot.id,path:item.path,label:shot.label??shot.id,kind:shot.kind,duration:frames/plan.target.fps,
      ...(reused.length?{reused}:{}),...(segment.caption?{caption:segment.caption}:{}),
      action:shot.kind==='generate'?recipes.find(r=>r.id===shot.id).prompt:shot.label??'本地复用'};
  });
  const audio=timeline.audio;
  const audioLabel=audio==='mute'?'静音':audio?.path?'使用项目音轨 '+audio.path:'保留各段素材音轨';
  const manifestSha256=hash(JSON.stringify([hash(bytes),timelineSha256,...hashes]));
  if(confirm&&manifestSha256!==input.manifestSha256)throw Error('recast_storyboard_changed');
  const dispatching=!confirm&&pendingDispatch(tasks,projectId);
  const result={projectId,...(dispatching?{dispatching}:{}),...(fixed?{recastMode:project.recastMode}:{}),version,manifestSha256,timelineSha256,target:plan.target,generateShots,previews,audioLabel};
  const edition=!draftVersion&&receipt?.version===version&&receipt.edition;
  if(edition){
    result.edition={parentVersion:edition.parentVersion,parentTaskId:edition.parentTaskId};
    result.canCreateEdition=true;
  }
  if(!draftVersion&&receipt?.editionRequest){
    const {stage,total,completed,shotId,imagePhase,reason,retryAttempt,retryLimit,retryReason,retryAt}=receipt.editionRequest;
    const interrupted=stage==='revising'&&!revising();
    result.editionRequest={total,completed,shotId,imagePhase,stage:interrupted?'failed':stage,
      ...(retryAttempt===1&&retryLimit===1?{retryAttempt,retryLimit,retryReason}:{}),
      ...(!interrupted&&stage==='revising'&&Number.isSafeInteger(retryAt)?{retryAt}:{}),
      reason:interrupted?'recast_edition_interrupted':reason};
  }
  function existing(){
    const prior=filmByVersion(tasks.db,projectId,version);
    if(!prior)return;
    if(prior.recastStoryboard?.manifestSha256!==manifestSha256)throw Error('film_version_conflict');
    const approvedModel=recastTaskModel(prior);
    if(input.videoModel!==undefined&&input.videoModel!==approvedModel)throw Error('recast_video_model_conflict');
    const production=tasks.filmStatus(prior.id,{forReview:true});
    return {...result,stage:'started',taskId:prior.id,production,...(generateShots.length?{videoModel:approvedModel}:{}),
      ...(fixed?{canCreateEdition:editionAvailable(prior,production)}:{}),
      ...(production.restoredShot?{}:recastRetryInfo(tasks,prior,production,{plan,recipes,workspace:project.workspace,timelineSha256}))};
  }
  function checkedBoard(){
    projects.validateExpected(input.expectedProject);
    const live=projects.store.get(projectId);
    if(revising()||suspended(live)||live.status!=='active'||live.workspace!==project.workspace||live.recastMode!==project.recastMode||
        fixed&&(live.recastPreparation?.inputKey!==project.recastPreparation?.inputKey||preparedInputStatus(projects,live)!==preparation)||
        hash(readFile(file,256*1024))!==hash(bytes)||confirmedFilmTimelineSha(task)!==timelineSha256||
        previews.some((p,i)=>hash(readFile(filmProjectPath(task,p.path),30*1024*1024))!==hashes[i]))throw Error('recast_storyboard_changed');
    for(const shot of plan.shots)if(shot.firstFrame)checkFilmFirstFrame(task,shot);
    return existing();
  }
  if(restore)return restoreRecastShot(tasks,input,checkedBoard);
  if(regenerate)return regenerateRecastShot(tasks,input,checkedBoard,{plan,recipes,timeline,workspace:project.workspace});
  if(retry)return retryRecastStoryboard(tasks,input,checkedBoard);
  const prior=existing();
  if(prior)return prior;
  if(draftVersion) {
    await prepareFilmEdit(task,plan,{beforeGeneration:true});
    return {...result,stage:'review',draftDigest:hash(bytes)};
  }
  if(!confirm){
    if(fixed){
      const editable=revisionShots(project,version);
      for(const preview of previews)if(editable.has(preview.id))preview.canRevise=true;
      const request=receipt?.revisionRequest;
      if(request?.version===version){
        const {shotId,stage,reason,controlId,imagePhase}=request;
        const meta={shotId,...(controlId?{controlId}:{}),...(imagePhase?{imagePhase}:{})};
        result.revisionRequest=stage==='revising'&&!revising()
          ?controlId?{...meta,stage:'paused'}:{stage:'failed',shotId,reason:'recast_revision_failed'}
          :{...meta,stage,...(reason?{reason}:{})};
        if(result.revisionRequest.stage==='failed'){
          Object.assign(result.revisionRequest,retryDetails(projects,projectId,manifestSha256,shotId));
        }
      }
    }
    const pending=pendingVideoModel(tasks,projectId)??lastMotionModel(tasks,projectId,manifestSha256)??sparkVeda.id;
    const planning=generateShots.length?motionProgress(tasks,projectId,manifestSha256,pending):undefined;
    return {...result,stage:'ready',...(planning?{planning:{...planning,videoModel:pending}}:{})};
  }
  const local=await prepareFilmEdit(task,plan,{beforeGeneration:true});
  if(local.timelineSha256!==timelineSha256)throw Error('recast_storyboard_changed');
  function checkDestinations(){
    if(lstatSync(filmProjectPath(task,exportPath),{throwIfNoEntry:false}))throw Error('film_output_occupied');
    for(const shot of plan.shots.filter(s=>s.kind==='generate')){
      for(const name of ['task.json','generate.json','video.mp4','base.mp4']){
        if(lstatSync(filmProjectPath(task,shot.outputDir+'/'+name),{throwIfNoEntry:false}))throw Error('video_directory_has_existing_task');
      }
    }
  }
  await preflightRecast(task,timeline,recipes,tasks.recastSignal);
  const replay=checkedBoard();
  if(replay)return replay;
  checkDestinations();
  const id='recast-'+hash(JSON.stringify([projectId,version,manifestSha256]));
  const reviewProvider=input.reviewFrames&&generateShots.length?tasks.modelProviderRef():undefined;
  let motions=[];
  if(generateShots.length){
    const feedback=new Map();
    const constraints=fixed?frameConstraints(tasks,project,version,feedback):new Map();
    if(edition)editionConstraints(projects,projectId,manifestSha256,version,constraints,feedback);
    motions=await planInitialMotions(tasks,{task:{...task,projectId,recastStoryboard:{localInputs:local.inputs,templateRanges:edition?.ranges}},
      projectId,manifestSha256,plan,recipes,timeline,constraints,feedback,check(){
      projects.validateExpected(input.expectedProject);
      if(tasks.closed)throw Error('host_stopping');
      if(revising()||hash(readFile(file,256*1024))!==hash(bytes))throw Error('recast_storyboard_changed');
    }});
    if(motions.some(m=>m.route!=='local')){
      if(isHappyWanModel(videoModel))await tasks.video.key('video_generate','bailian');
      else checkVedaMemory(tasks.home);
    }
    // A frame edit, a local file replacement or a previous click may have
    // completed while the model was reading the first frames.
    const current=await prepareFilmEdit(task,plan,{beforeGeneration:true});
    if(!isDeepStrictEqual(local,current))throw Error('recast_storyboard_changed');
    const submitted=checkedBoard();
    if(submitted)return submitted;
    checkDestinations();
  }
  const confirmation=filmEditionConfirmation({version,generateShots,timelineSha256,videoModel},motions);
  tasks.create({id,kind:'agent',title:version+' · 医美换角色成片',goal:'依照已确认的分镜逐镜生成并在本地合成成片。',
    skillNames:['aesthetic-video-workflow','video-production'],permission:'full',managementEnabled:false,filmProduction:plan},
    {source:'web',filmConfirmation:confirmation,recastStoryboard:{manifestSha256,timelineSha256,recipes,motions,mediaProfile,...(reviewProvider?{reviewProvider}:{}),localInputs:local.inputs,
      ...(edition?{templateRanges:edition.ranges,parentTaskId:edition.parentTaskId}:{}),...confirmedLayout(tasks,projectId,manifestSha256)}});
  return {...result,stage:'started',taskId:id,production:tasks.filmStatus(id),...(generateShots.length?{videoModel}:{})};
}

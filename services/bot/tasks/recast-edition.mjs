// Fork a completed cut. This endpoint can prepare stills but cannot authorize
// video generation. The new board must go through the ordinary review click.
import {randomBytes} from 'node:crypto';
import {mkdirSync,writeFileSync} from 'node:fs';
import {readJson,saveJson} from './agent-files.mjs';
import {mergeConstraints} from './recast-exclusions.mjs';
import {checkFilmFirstFrame,filmProjectPath} from './film-production.mjs';
import {checkUploads,revisionFlights,savePreparation} from './recast-preparation.mjs';
import {publishRecastBytes,publishRecastDraft} from './recast-planner.mjs';
import {pendingDispatch} from './recast-session.mjs';
import {recastStoryboard} from './recast-storyboard.mjs';
import {preflightRecast} from './recast-quality.mjs';
import {buildEdition,validateEditionEdits} from './recast-edition-plan.mjs';
import {projectAudio,representativeFrames,templatePreview} from './recast-edition-media.mjs';
import {bytes,changed,checkInput,editionSource,hex,invalid} from './recast-edition-source.mjs';
import {digest,privateFile} from './recast-edition-records.mjs';
export {editionOptions} from './recast-edition-source.mjs';

function available(tasks,projects,id){
  if(tasks.closed)throw Error('host_stopping');
  if(tasks.applying)throw Error('task_workspace_busy');
  if(pendingDispatch(tasks,id)||revisionFlights(projects).has(id))throw Error('recast_revision_busy');
}

// Publishing uses an atomic rename. Keep both receipts until the active
// manifest is switched so a restart can always recognize the visible board.
function publish(projects,ctx,next,commit){
  const {project,base,rawSha}=ctx;
  const current=projects.store.active(project.id).recastPreparation;
  savePreparation(projects,project.id,{...base,manifestSha256:rawSha,nextEdition:next});
  try{commit();}
  catch(error){
    savePreparation(projects,project.id,current);
    throw error;
  }
  savePreparation(projects,project.id,next);
}

export async function discardEdition(tasks,projects,input){
  checkInput(input);
  const ctx=await editionSource(tasks,projects,input,{discard:true});
  const {project,source,parentBase,rawSha,selected}=ctx;
  available(tasks,projects,project.id);
  await ctx.verify();
  projects.validateExpected(input.expectedProject);
  available(tasks,projects,project.id);
  checkUploads(projects,selected);
  ctx.checkSource();
  publish(projects,ctx,{...parentBase,manifestSha256:digest(source)},()=>publishRecastBytes(selected.root,source,rawSha));
  return recastStoryboard(tasks,projects,{expectedProject:input.expectedProject});
}

function preparePlan(ctx,version,edits,audioPath){
  const {parent,task,template,origins}=ctx;
  const frames=new Map();
  // Only to validate the entire edit before requesting the first new image.
  // These placeholders never enter a saved document.
  for(const edit of edits.shots){
    if(!['template','frame'].includes(edit.mode))continue;
    const preview=parent.manifest.previews.find(p=>p.id===edit.from);
    if(!preview)invalid();
    frames.set(edit.id,{path:preview.path,sha256:preview.sha256??digest(bytes(task,preview.path,30*1024*1024)),motionPrompt:'待制作'});
  }
  const exclusions={};
  for(const shot of parent.production.shots.filter(s=>s.kind==='generate')){
    const retake=task.filmActions?.findLast(a=>a.retake?.shotId===shot.id&&a.retake.outputDir===shot.outputDir)?.retake;
    const motion=retake??task.recastStoryboard.motions?.find(m=>m.id===shot.id&&m.sha256===shot.firstFrame?.sha256);
    if(motion?.exclude)exclusions[shot.id]=motion.exclude;
  }
  const assets={origins,exclusions,localInputs:task.recastStoryboard.localInputs,
    template:{path:template,sha256:digest(bytes(task,template,200*1024*1024))}};
  if(edits.audio==='replace')assets.audio=projectAudio(task,audioPath);
  const build=()=>buildEdition({...parent,version,edits,frames,assets});
  return {frames,assets,build,plan:build()};
}

async function stage(tasks,projects,ctx,flight,prepared,edits,request){
  const {project,selected,task,base,parentKey,rawSha,binding}=ctx;
  const {key,version}=flight;
  const {frames,assets,build,plan}=prepared;
  const id=project.id;
  const check=()=>{
    checkUploads(projects,selected);
    const live=projects.store.active(id);
    if(tasks.closed||tasks.applying||live.recastMode!=='fixed-template'||
      live.recastPreparation?.editionRequest?.key!==key||revisionFlights(projects).get(id)!==flight)changed();
    ctx.checkSource();
  };
  function progress(patch){
    check();
    Object.assign(request,patch);
    savePreparation(projects,id,{...base,editionRequest:{...request}});
  }
  const signal=selected.signal;
  const location=name=>filmProjectPath(task,'analysis/'+version+(name?'/'+name:''));
  const {manifest,timeline}=plan;
  const recipes=manifest.shots.filter(s=>s.kind==='generate');
  await ctx.verify();
  check();
  const indices=await representativeFrames(task,assets.template,edits,plan.origins,manifest.target.fps,signal);
  await preflightRecast({sourceWorkspace:selected.root,filmProduction:manifest},timeline,recipes,signal);
  check();
  mkdirSync(location(),{mode:0o700});
  const framePromptKeys=[];
  const clearRetry={retryAttempt:undefined,retryLimit:undefined,retryAt:undefined,retryReason:undefined};
  for(const edit of edits.shots){
    check();
    const shotId=edit.id;
    if(edit.mode==='template'){
      frames.set(shotId,await templatePreview(task,assets.template,version,shotId,indices.get(shotId),signal));
      continue;
    }
    if(edit.mode!=='frame')continue;
    const shot={shotId,frameIndex:indices.get(shotId),portrait:edit.portrait,purpose:'state'};
    const feedback=edit.feedback?.trim()||'按模板构图重做本镜，保留其他人物、服装、造型、场景与遮挡。';
    // Unrelated changes to the edit list or soundtrack must not pay for
    // an identical frame again. A retried request follows its own receipt.
    const frameKey=digest(JSON.stringify([parentKey,binding.outputSha256,edit.from,shot,feedback]));
    progress({shotId,imagePhase:'planning',...clearRetry});
    const file=privateFile(projects,id,'frame-'+frameKey);
    let image=readJson(file);
    const cached=!!image;
    if(!cached){
      selected.providerRef??=tasks.modelProviderRef?.();
      // The bounded shot window includes vision, pressure checks and one retry.
      image=await tasks.recastFrame(selected,shot,{check,signal,geometry:'video',edition:true,waitMs:12*60*1000,
        revision:{key:frameKey,feedback},onProgress:(imagePhase,retry)=>{
          if(request.imagePhase!==imagePhase||retry)progress({imagePhase,retryAt:undefined,...retry});
        }});
    }
    check();
    if(image?.stage!=='ready')throw Error('recast_image_pending');
    if(image.shotId!==shotId||image.frameIndex!==shot.frameIndex||image.portrait!==shot.portrait||
      image.purpose!==shot.purpose||!image.path?.startsWith('analysis/recast-images/')||!hex(image.sha256))
      throw Error('invalid_image_executor_receipt');
    checkFilmFirstFrame(task,{id:shotId,firstFrame:image});
    if(!cached)saveJson(file,image);
    frames.set(shotId,image);
    framePromptKeys.push({shotId,key:frameKey,shot});
    progress({completed:request.completed+1,...clearRetry});
  }
  progress({shotId:undefined,imagePhase:'composing'});
  const result=build();
  const motionFeedback={};
  for(const edit of edits.shots.filter(edit=>edit.mode==='motion')){
    const origin=result.origins[edit.id];
    origin.exclude=mergeConstraints(origin.exclude,[],edit.feedback);
    if(edit.feedback?.trim())motionFeedback[edit.id]=edit.feedback.trim();
  }
  const write=(name,value)=>writeFileSync(location(name),JSON.stringify(value),{flag:'wx',mode:0o600});
  write('timeline.json',result.timeline);
  write('storyboard.json',result.manifest);
  const draft=await recastStoryboard(tasks,projects,{expectedProject:{projectId:id}},
    {revisionProjectId:id,draftVersion:version});
  if(draft.stage!=='review'||draft.version!==version)changed();
  await ctx.verify();
  check();
  const ranges=Object.entries(result.origins).map(([id,{startFrame,frames}])=>({id,startFrame,frames}));
  const next={stage:'ready',version,inputKey:selected.key,manifestSha256:draft.draftDigest,timelineSha256:draft.timelineSha256,
    framePromptKeys,edition:{key,ranges,parentVersion:task.filmProduction.version,parentTaskId:task.id}};
  ctx.saveBase();
  saveJson(privateFile(projects,id,draft.manifestSha256),{rawSha:draft.draftDigest,base:next,origins:result.origins,motionFeedback});
  publish(projects,ctx,next,()=>publishRecastDraft(selected.root,draft,rawSha));
}

export async function createEdition(tasks,projects,input){
  checkInput(input,['taskId','runId','filmRevision','outputSha256','edits']);
  if(!input.taskId||typeof input.runId!=='string'||!input.runId||!Number.isSafeInteger(input.filmRevision)||
    !hex(input.outputSha256)||!input.edits||Array.isArray(input.edits))invalid();
  const {audioPath,...edits}=input.edits;
  validateEditionEdits(edits);
  if((edits.audio==='replace')!==(audioPath!==undefined))invalid();
  const ctx=await editionSource(tasks,projects,input);
  const {binding,project,selected,base}=ctx;
  const id=project.id;
  if(Object.keys(binding).some(k=>binding[k]!==input[k]))changed();
  const key=digest(JSON.stringify([input.manifestSha256,binding,edits,audioPath]));
  const flights=revisionFlights(projects);
  const accepted={stage:'revising'};
  if(flights.get(id)?.key===key)return accepted;
  available(tasks,projects,id);
  const version='edition-'+randomBytes(8).toString('hex');
  const prepared=preparePlan(ctx,version,edits,audioPath);
  const flight={key,version,stop:new AbortController()};
  selected.signal=tasks.recastSignal;
  selected.followSignal=flight.stop.signal;
  const request={key,stage:'revising',taskId:binding.taskId,completed:0,total:edits.shots.filter(s=>s.mode==='frame').length};
  saveJson(privateFile(projects,id,'draft-'+key),{taskId:binding.taskId,edits:input.edits});
  flights.set(id,flight);
  try{savePreparation(projects,id,{...base,editionRequest:request});}
  catch(error){flights.delete(id);throw error;}
  void stage(tasks,projects,ctx,flight,prepared,edits,request).catch(error=>{
    if(tasks.closed||selected.signal?.aborted||flights.get(id)!==flight)return;
    const live=projects.store.get(id);
    if(live.status!=='active'||live.recastPreparation?.editionRequest?.key!==key)return;
    const code=error?.message;
    const reason=/^[a-z_]{2,100}(:[A-Za-z0-9_-]{1,64})?$/.test(code)?code:'recast_edition_failed';
    savePreparation(projects,id,{...base,editionRequest:{...request,stage:'failed',reason,retryAt:undefined}});
  }).finally(()=>{if(flights.get(id)===flight)flights.delete(id);});
  return accepted;
}

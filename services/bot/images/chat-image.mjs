/** Foreground project image proposals. Tool calls may only propose a job.
 * The separate trusted workbench action is the only dispatch authority.
 */
import {createHash,randomInt} from 'node:crypto';
import {lstatSync,realpathSync} from 'node:fs';
import {basename,dirname,extname,join,relative} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {isFixedRecast} from '../fixed-recast-policy.mjs';
import {referenceIdentity} from '../desktop/file-reader.mjs';
import {directoryProof,stageChatImages,verifyImageSources} from './chat-image-sources.mjs';
import {createImageContinuations} from './chat-image-continuation.mjs';
import {ordinaryImageTurn} from './chat-image-drafts.mjs';
import {verifyCardDirectory} from './chat-image-lineage.mjs';
import {imageReferenceNotice} from './chat-image-messages.mjs';
import {bindDownload,downloadQueryFault,downloadReceipt,observeDownload,retryableDownload,showDownload,verifyDownloadJournal} from './chat-image-download.mjs';
import {checkedMediaFile,complete,projectPath} from './generator.mjs';
import {hasSparkImageJob,sparkApiPaused} from './providers.mjs';
import {h3ReceiptMatches} from './h3-native.mjs';
import {repairText} from './static-image-spec.mjs';
import {uncertainReview} from './static-image-review.mjs';
import {validImageRoles} from '../projects/social-image-policy.mjs';

const hash=data=>createHash('sha256').update(JSON.stringify(data)).digest('hex');
const check=(ok,message='image_action_invalid')=>{if(!ok)throw Error(message);};
const changed='project_state_changed',invalid='invalid_image_executor_receipt';
const controls={configure:['method','size','text','referenceChoice','roles'],describe:['allowVision','modelRevision'],choose:['sourceId'],discard:[]};
const fields=['operationId','actionId','expectedProject','action','planRevision'];
const grants=['allowGeneration','allowReview','allowVision','modelRevision'];
const generationRefs=slot=>slot.method==='redraw'?[]:slot.refs;
const safeError=error=>/^(?:project_|image_|edit_reference_|invalid_image_|invalid_project_media_|unsupported_|spark_|social_image_)[a-z0-9_]{1,88}$/.test(error?.message)?
  error.message:'image_generation_failed';
const get=(ops,id)=>{try{return ops.get(id);}catch(error){if(error.message!=='unknown_id')throw error;}};
function publicPlan(slot){
  const {route,sourceId,text,refs,allowVision,allowReview,report}=slot;
  const {provider,model,modelRevision,frame,quality,size,width,height,analysisModel,imageMode}=route;
  const method=imageMode??slot.method;
  return {version:1,text,provider,model,modelRevision,frame,quality,size,width,height,analysisModel,
    method,planRevision:slot.planRevision,draft:slot.draft,sameImage:slot.sameImage,
    roles:slot.roles,poseChange:slot.poseChange,referenceChoice:slot.referenceChoice,
    referenceChoices:slot.referenceChoices?.map(({id,name})=>({id,name})),needsReferenceChoice:slot.needsReferenceChoice,
    referenceSizes:slot.referenceSizes,autoSizes:slot.autoSizes,
    sizes:slot.sizes,editSizes:slot.editSizes,redrawSizes:slot.redrawSizes,description:slot.description,
    choices:slot.choices?.map(({operationId,text,size})=>({operationId,text,size})),reason:slot.reason,
    allowVision:!!allowVision,allowReview:!!allowReview,canRepair:false,...(sourceId&&{sourceId}),
    refs:refs.map((f,i)=>({name:f.name,sha256:f.sha256,width:f.width,height:f.height,
      role:method==='redraw'?'角色参考':method==='auto'?'待分析':method==='reference'||i?'参考图':'修改目标',
      ...(f.attachment?{id:f.id,sourceRequestId:f.sourceRequestId??slot.requestId}:{path:relative(slot.workspace,f.path)})})),
    ...(report&&{prompts:report.prompts,reason:report.reason??slot.reason,summary:report.summary})};
}
function validateTarget(workspace,path){
  check(projectPath(workspace,path)===path&&realpathSync(dirname(path))===dirname(path)&&
    !relative(workspace,path).split('/').some(p=>p.startsWith('.')||p.includes('\\')),'invalid_project_media_path');
  check(['.png','.jpg','.jpeg','.webp'].includes(extname(path).toLowerCase()),'invalid_image_output_type');
  check(!lstatSync(path,{throwIfNoEntry:false}),'image_output_exists');
}
function proposal(record){
  // Never return the private route identity, filenames of unselected files,
  // staged chat attachments, or another model's analysis to the tool loop.
  const notice=imageReferenceNotice(record);
  return {id:record.id,operationId:record.id,requestId:record.requestId,projectId:record.projectId,
    status:record.status,phase:record.phase,error:record.error,
    ...(notice?{message:notice}:
      record.imagePlan?.draft?{message:record.imagePlan.reason,method:record.imagePlan.method,
      size:record.imagePlan.size,quality:record.imagePlan.quality,sameImage:record.imagePlan.sameImage}:
      record.status==='awaiting_confirmation'&&{message:'已创建待确认卡。尚未分析或生成，请用户在项目对话确认，不要重试工具。'})};
}

export function createChatImages({home,ops,context,projects,getRequest,getRuntime,runner,retryDelayMs,pipeline,
  signal,stateDir,journal,cleanGeneration,schema}){
  const active=new Map();
  const slotId=id=>'chat-image-plan-'+id;
  const load=id=>get(ops,slotId(id));
  function save(slot,row){
    ops.put(slot);
    return ops.put(row);
  }
  function commit(fn){
    if(projects.store?.transaction)return projects.store.transaction(fn);
    return fn();
  }
  function verifyOwner(slot,expected,lookup=false){
    signal.throwIfAborted();
    const state=projects.state(),project=projects.store.get(slot.projectId);
    check(state.focus==='work'&&state.projectId===slot.projectId&&state.revision===expected.revision&&
      expected.projectId===slot.projectId&&(!expected.focus||expected.focus==='work')&&
      project.status==='active'&&project.workspace===slot.workspace&&!isFixedRecast(projects,state),changed);
    const turn=ops.request(slot.requestId);
    if(!lookup&&turn.sessionId&&projects.sessions?.scopeOf)
      check(projects.sessions.scopeOf(slot.projectId)?.sessionId===turn.sessionId,changed);
    check(turn.projectId===slot.projectId&&turn.input===slot.original&&!turn.shortVideoRef&&!turn.computerOnly&&
      !['cancelled','failed','interrupted'].includes(turn.status),changed);
    if(lookup)check(hash(directoryProof(slot.workspace))===hash(slot.directoryProof),changed);
    else verifyCardDirectory(ops,projects,slot);
  }
  function verify(slot,expected,review=slot.allowReview){
    verifyOwner(slot,expected);
    pipeline.assert(slot.route,!!review||!!generationRefs(slot).length);
    verifyImageSources(ops,projects,slot);
  }
  function makeRow(slot){
    return {kind:'tool',tool:'image_generate',operation:'image_generate',imageEdit:true,
      id:slot.operationId,operationId:slot.operationId,projectId:slot.projectId,requestId:slot.requestId,workspace:slot.workspace,
      targetPath:slot.targetPath,description:slot.sourceId?'按审阅意见返工':'生成图片',createdAt:Date.now(),
      imagePlan:publicPlan(slot),generation:{provider:slot.route.provider,model:slot.route.model,size:slot.route.size}};
  }
  const continuation=createImageContinuations({ops,projects,pipeline,signal,load,save,slotId,makeRow,publicPlan,
    safeError,journal,verifyOwner,validateTarget,commit,active});
  async function prepare(input,{request,binding,live,callId,signal:turnSignal}){
    const turn=ops.request(request.id),projectId=binding.projectId;
    check(['web','voice','text'].includes(turn.source)&&turn.projectId===projectId&&turn.input===request.inputText&&
      !turn.shortVideoRef&&!turn.computerOnly&&!request.computerOnly&&!request.videoDiscussion&&
      !request.networkResume&&!request.detached,'project_work_request_required');
    const operationId='image-'+hash(['project-image',projectId,request.id]).slice(0,40);
    const existing=ops.list('tool').find(r=>r.operation==='image_generate'&&r.requestId===request.id&&r.projectId===projectId);
    if(existing)return proposal(existing);
    if(active.has(operationId))return active.get(operationId);
    const slot={id:slotId(operationId),kind:'chat_image_plan',operationId,projectId,requestId:request.id,
      workspace:binding.cwd,original:turn.input};
    const checkLive=()=>{check(live(),'project_request_mismatch');verifyOwner(slot,binding);};
    const job=Promise.resolve().then(async()=>{
      slot.directoryProof=directoryProof(slot.workspace);
      checkLive();
      check(input&&typeof input==='object'&&!Array.isArray(input)&&Object.keys(input).every(k=>Object.hasOwn(schema.properties,k)||k==='continuity'||k==='pictureRoles')&&
        (input.continuity===undefined||['pose','local','new','unclear'].includes(input.continuity))&&
        (input.pictureRoles===undefined||validImageRoles(input.pictureRoles,turn.images?.length??0))&&
        ['edit','create'].includes(input.mode)&&typeof input.prompt==='string'&&!!input.prompt.trim()&&
        (input.references===undefined||Array.isArray(input.references)&&input.references.length<=4),'invalid_image_arguments');
      slot.targetPath=projectPath(slot.workspace,input.outputPath);
      validateTarget(slot.workspace,slot.targetPath);
      return proposal(await continuation.prepare(slot,{turn,request,input,callId,signal:turnSignal,live:checkLive}));
    }).catch(error=>{
      if(!live())throw error;
      const row={kind:'tool',operation:'image_generate',tool:'image_generate',imageEdit:true,id:operationId,operationId,callId,
        projectId,requestId:request.id,workspace:slot.workspace,description:'生成图片',status:'failed',phase:'preparing',
        error:error?.message==='image_reference_changed'?'image_reference_history_unverified':safeError(error),
        createdAt:Date.now(),finishedAt:Date.now()};
      return proposal(ops.put(row));
    }).finally(()=>active.delete(operationId));
    active.set(operationId,job);
    return job;
  }

  function resultFile(row){
    check(row.status==='completed'&&row.artifact?.path===row.targetPath,'image_review_changed');
    const {version,sha256}=checkedMediaFile(row.targetPath,64*1024*1024);
    check(sha256===row.artifact.sha256&&Object.keys(version).every(k=>version[k]===row.artifact.version?.[k]),
      'image_review_changed');
    return {path:row.targetPath,sha256,width:row.artifact.width,height:row.artifact.height,version,bytes:version.size};
  }
  function finishReview(row,review){
    row.status='completed';row.phase='committed';
    row.visualReview=review;
    row.imagePlan.canRepair=['failed','uncertain'].includes(review.status)&&!row.imagePlan.repairId;
    row.finishedAt=Date.now();
    ops.put(row);
  }
  // Receipt lookup is allowed without vision. A manual lookup can finish
  // the original review only while the original grant is still verifiable.
  function reviewBinding(plan){
    return hash([plan.planRevision,plan.sourceId,plan.provider,plan.model,plan.modelRevision,plan.analysisModel,
      plan.text,plan.prompts,plan.method,plan.size,plan.refs,plan.roles,plan.referenceChoice,
      plan.poseChange,plan.allowReview,plan.allowVision]);
  }
  function verifyReview(slot,row,expected){
    verify(slot,expected);
    const turn=ops.request(row.requestId),live=ops.get(row.id);
    check(ordinaryImageTurn(turn)&&turn.binding.cwd===slot.workspace&&
      (!turn.binding.sessionId||turn.binding.sessionId===turn.sessionId)&&
      (slot.sessionId===undefined||slot.sessionId===turn.sessionId)&&
      (!projects.sessions?.scopeOf||!!turn.sessionId)&&!slot.revoked&&hash(load(row.id))===hash(slot)&&
      live.status==='completed'&&live.phase==='reviewing'&&live.visualReview?.status==='pending'&&
      live.artifact?.sha256===row.artifact.sha256&&hash(live.imagePlan)===hash(row.imagePlan),changed);
    resultFile(row);
  }
  async function publish(slot,row,result,recovery){
    const {route}=slot;
    const artifact=result.artifact;
    const sources=result.inputs;
    // Legacy adapters omitted the input echo. If present it must prove the
    // exact count, hashes and input order, not just a matching first image.
    const refs=generationRefs(slot);
    if(sources!==undefined||route.imageMode==='reference')check(Array.isArray(sources)&&sources.length===refs.length&&
      refs.every((ref,i)=>sources[i]?.originalPath===ref.path&&sources[i].sha256===ref.sha256),invalid);
    check(result.generation?.frameIntegrity!=='empty',invalid);
    check(artifact?.width===route.width&&artifact.height===route.height&&result.generation?.model===route.model&&
      result.generation?.provider===route.provider&&result.generation.size===route.size&&
      (route.provider==='spark'?hasSparkImageJob(result.generation)&&h3ReceiptMatches(result,route.size):
        result.generation.sourceArtifact?.width===route.width&&result.generation.sourceArtifact.height===route.height),invalid);
    const patch=complete(row,result);
    const before=ops.get(row.id);
    if(before.status==='completed'&&before.artifact)return;
    const original=before.phase==='generating'&&!before.artifact&&!before.visualReview&&
      before.imagePlan&&!before.imagePlan.revoked&&hash(before.imagePlan)===hash(row.imagePlan);
    // Publish the result and claim its review in a single transaction.
    // Reopening a claimed review never dispatches a second model call.
    Object.assign(row,patch,{phase:'reviewing',visualReview:{status:'pending'}});
    delete row.downloadRetry;delete row.imagePlan.download;
    delete row.error;delete row.imagePlan.canRecover;delete row.imagePlan.canRetry;
    commit(()=>{
      ops.put({...patch.file,kind:'file',requestId:row.requestId,createdAt:row.createdAt});
      ops.put(row);
    });
    if(recovery?.automatic)return finishReview(row,uncertainReview('已恢复成图，未自动发送审阅，请人工核对。'));
    try{
      const guard=()=>verifyReview(slot,row,recovery?.expected??slot.expected);
      guard();
      // A returned repair can become the next local edit target, but not
      // over a later proposal or a file selected while it was pending.
      const latest=!recovery||ops.db?.prepare(`SELECT id FROM records WHERE kind='tool'
        AND json_extract(body,'$.projectId')=? AND json_extract(body,'$.operation')='image_generate'
        ORDER BY rowid DESC LIMIT 1`).get(slot.projectId)?.id===row.id;
      if(original&&latest&&referenceIdentity(context.capture())===slot.contextId&&(!getRequest()||getRequest().id===row.requestId)){
        context.selectFile(row.file);projects.saveContext();row.contextSelected=true;
      }
      const plan=row.imagePlan;
      if(slot.allowReview!==true||plan.allowReview!==true||recovery?.allowReview===false||
         refs.length&&(slot.allowVision!==true||plan.allowVision!==true||recovery?.allowVision===false))
        return finishReview(row,uncertainReview('本轮未授权发送审阅预览，已保留成图，请人工核对。'));
      if(!original||slot.expected?.projectId!==slot.projectId||plan.prompts?.[0]!==slot.envelope.arguments.prompt||
         reviewBinding(plan)!==reviewBinding(publicPlan(slot)))
        return finishReview(row,uncertainReview('无法核对原审阅授权，已保留成图，请人工核对。'));
      const visual=await pipeline.review({text:slot.text,route,refs,result:resultFile(row),allowVision:slot.allowVision,
        roles:refs.length?slot.roles:undefined,poseChange:refs.length?slot.poseChange:undefined,repair:!!slot.sourceId,
        allowReview:slot.allowReview,copy:slot.report.copy,keep:slot.report.keep,verify:guard,signal});
      guard();
      check(['passed','failed','uncertain'].includes(visual?.status));
      finishReview(row,visual);
    }catch{finishReview(row,uncertainReview('项目、模型、素材或审阅授权已变化，已保留成图，请人工核对。'));}
  }
  function verifyLookup(slot,row){
    const {route,envelope,workspace,projectId,requestId}=slot,refs=generationRefs(slot);
    const project=projects.store.get(projectId);
    if(route.imageMode||envelope?.arguments?.mode==='reference'||envelope?.context?.sparkReference||envelope?.context?.sparkWhite){
      check(route.provider==='spark'&&['edit','reference'].includes(route.imageMode)&&refs.length>0&&
        envelope?.arguments?.mode===route.imageMode&&
        envelope.context?.sparkReference===(route.imageMode==='reference'?true:undefined)&&
        envelope.context?.sparkWhite===(route.imageMode==='edit'?true:undefined)&&
        envelope.context.sparkEditFrame===true&&envelope.arguments.width===route.width&&
        envelope.arguments.height===route.height&&envelope.arguments.prompt===slot.report?.prompts?.[0],invalid);
    }
    check(project.workspace===workspace&&project.status==='active'&&hash(directoryProof(workspace))===hash(slot.directoryProof)&&
      row.projectId===projectId&&row.requestId===requestId&&row.id===slot.operationId&&row.workspace===workspace&&
      envelope?.context?.operationId===row.id&&envelope.context.workspace===workspace&&envelope.context.stateDir===stateDir&&
      envelope.context.binding?.projectId===projectId&&envelope.context.binding.requestId===requestId&&
      envelope.arguments.outputPath===row.targetPath&&envelope.arguments.provider===route.provider&&
      envelope.arguments.model===route.model&&envelope.arguments.size===route.size&&envelope.arguments.references.length===refs.length&&
      refs.every((ref,i)=>envelope.arguments.references[i]===ref.path&&envelope.context.expectedReferenceHashes?.[ref.path]===ref.sha256),invalid);
    // A changed default must not redirect a receipt. Only its original
    // provider and account may poll it, even on automatic restart.
    if(pipeline.identity)check(pipeline.identity(route.provider)===route.identity,'image_model_changed');
    else pipeline.assert(route);
  }
  const fingerprint=slot=>hash([slot.envelope,slot.route,slot.skillVersion]);
  function currentOperation(row){
    const live=get(ops,row.id);
    return live?.phase==='generating'&&!live.artifact&&live.projectId===row.projectId&&
      live.requestId===row.requestId&&live.workspace===row.workspace&&live.targetPath===row.targetPath&&
      (!live.generation?.taskId||live.generation.taskId===row.generation?.taskId)?live:null;
  }
  function downloadLookup(slot,row,automatic=false){
    const retry=bindDownload(row,fingerprint(slot));
    const saved=journal(row);
    if(saved)verifyDownloadJournal(saved,slot.envelope,retry.taskId,automatic);
    else check(!lstatSync(join(stateDir,row.id,'operation.json'),{throwIfNoEntry:false}),'spark_image_receipt_mismatch');
    return retry;
  }
  async function execute(slot,row,recovery=false){
    const {route}=slot;
    const snapshot=slot.skillVersion?getRuntime(slot.skillVersion):undefined;
    const spark=route.provider==='spark';
    const expected=recovery?.automatic?projects.state():recovery?.expected??slot.expected;
    let lookup=!!recovery,automatic=!!(recovery?.automatic&&row.downloadRetry);
    for(;;){
      signal.throwIfAborted();
      if(automatic){
        const retry=bindDownload(row,fingerprint(slot));
        check(retryableDownload(retry),invalid);
        showDownload(row,'retrying',retry.reason);
        ops.put(row);
        await delay(Math.min(retryDelayMs,1000)*2**retry.attempt,undefined,{signal});
        verifyOwner(slot,expected);
        check(!slot.revoked&&!row.imagePlan.revoked&&hash(load(row.id))===hash(slot)&&hash(ops.get(row.id))===hash(row),changed);
      }
      if(lookup)verifyLookup(slot,row);
      else{
        verify(slot,slot.expected);
        validateTarget(slot.workspace,slot.targetPath);
      }
      if(row.downloadRetry){
        const retry=downloadLookup(slot,row,automatic);
        // Reserve before starting the process. A crash cannot reset the
        // budget. Manual lookups never open another automatic retry loop.
        if(automatic)retry.attempt++;
        showDownload(row,'downloading');
        ops.put(row);
      }
      const observer=spark&&observeDownload(row,transfer=>{
        if(signal.aborted||hash(currentOperation(row))!==hash(row))return;
        row.imagePlan.download=transfer;
        ops.put(row);
      });
      let result;
      try{
        result=await runner(structuredClone(slot.envelope),{home,snapshot,signal,recoverOnly:lookup,
          ...(spark&&{onSparkProgress:observer.progress}),
          ...(row.downloadRetry&&{downloadTaskId:row.downloadRetry.taskId,automaticDownload:automatic})});
      }finally{if(observer)observer.close();}
      const live=currentOperation(row);
      if(!live)return;
      // Do not restore consent or a revoked card from a pre-transfer copy.
      if(hash(live.imagePlan)!==hash(row.imagePlan))row.imagePlan=live.imagePlan;
      check(result?.tool==='image_generate'&&result.operationId===row.id&&result.binding?.requestId===row.requestId&&
        result.binding?.projectId===row.projectId,invalid);
      const g=result.generation,sent=slot.envelope;
      if(route.imageMode==='reference'&&['pending','completed'].includes(result.status))
        check(g?.mode==='reference'&&g.size===route.size&&g.seed===sent.context.sparkSeed,invalid);
      check(g&&g.provider===route.provider&&g.model===route.model&&
        (g.size===undefined||g.size===route.size)&&(g.mode===undefined||g.mode===sent.arguments.mode)&&
        (g.seed===undefined||g.seed===sent.context.sparkSeed)&&g.seriesIndex===undefined&&g.seriesCount===undefined,invalid);
      if(spark&&(row.generation?.taskId||g.taskId||['completed','pending'].includes(result.status))){
        check(hasSparkImageJob(g)&&(!row.generation?.taskId||g.taskId===row.generation.taskId)&&
          (g.samplingSize===undefined||g.samplingSize===route.size)&&
          (g.remoteCalls===undefined||g.remoteCalls===1||g.status==='not_submitted'&&g.remoteCalls===0),invalid);
        if(g.status==='downloading')check(result.status==='pending'&&
          (result.stage===undefined||result.stage==='awaiting_provider'),invalid);
        row.generation=cleanGeneration(g);
      }
      if(!spark)row.generation=cleanGeneration(g);
      if(['failed','cancelled'].includes(result.status)){
        const definitive=g.status==='not_submitted'&&g.remoteCalls===0||
          !spark&&g.remoteCalls===1&&(g.status==='rejected'||
            result.status==='failed'&&['responded','succeeded'].includes(g.status))||
          hasSparkImageJob(g)&&['failed','cancelled'].includes(g.status)&&g.remoteCalls===1;
        if(!definitive&&spark&&g.status==='succeeded'&&result.error?.code)
          throw Error(result.error.code);
        check(definitive,'image_completion_unknown');
        delete row.downloadRetry;delete row.imagePlan.download;
        delete row.imagePlan.canRecover;
        row.status=result.status;row.error=result.error?.code??'image_generation_failed';
        row.generation=cleanGeneration(g);
        row.finishedAt=Date.now();ops.put(row);return;
      }
      check(g.remoteCalls===undefined||g.remoteCalls===1,invalid);
      if(result.status==='completed')return publish(slot,row,result,recovery);
      if(result.status==='unknown'&&hasSparkImageJob(g)&&g.status==='unknown'&&result.error?.code)
        throw Error(result.error.code);
      check(result.status==='pending'&&route.provider==='spark'&&hasSparkImageJob(result.generation),invalid);
      row.generation=cleanGeneration(result.generation);
      row.status='pending';row.error=result.error?.code;
      if(downloadReceipt(row)||row.downloadRetry){
        const retry=bindDownload(row,fingerprint(slot),row.error??'image_completion_unknown');
        if((downloadReceipt(row)||downloadQueryFault(g.status,row.error))&&retryableDownload(retry)){
          automatic=true;
          lookup=true;
          continue;
        }
        showDownload(row,'manual',retry.reason);
        row.finishedAt=Date.now();
        ops.put(row);
        return;
      }
      delete row.imagePlan.download;
      row.imagePlan.canRecover=!!row.error;
      ops.put(row);
      if(row.error)return;
      lookup=true;
      await delay(retryDelayMs,undefined,{signal});
    }
  }
  async function run(slot,row,recovery=false){
    try{
      if(!recovery){
        const guard=()=>verify(slot,slot.expected);
        guard();validateTarget(slot.workspace,slot.targetPath);
        const refs=generationRefs(slot);
        const verified=await pipeline.verify(slot.route,refs,signal);
        guard();
        if(refs.length)stageChatImages(ops,slot);
        save(slot,row);
        guard();
        const report=slot.method==='redraw'?{...slot.report,state:'planned'}:await pipeline.plan({text:slot.text,refs,history:slot.history,allowVision:slot.allowVision,
          roles:slot.roles,poseChange:slot.poseChange,
          route:{...slot.route,allowedImageModes:verified?.allowedImageModes},signal,repair:!!slot.sourceId,verify:guard});
        guard();
        if(report?.state!=='planned'||!Array.isArray(report.prompts)||report.prompts.length!==1||typeof report.prompts[0]!=='string'||!report.prompts[0].trim()){
          row.imagePlan.reason=report?.reason;
          throw Error('image_analysis_failed');
        }
        const {prompts,summary,copy,keep}=report;
        slot.report={prompts,summary,copy:slot.originalCopy||copy,keep,roles:report.roles};
        const {provider,model,size,width,height}=slot.route;
        const references=refs.map(f=>f.path);
        const spark=provider==='spark',edit=references.length>0;
        let mode=edit?'edit':'create';
        if(slot.route.referenceMode){
          const requested=slot.route.referenceMode;
          mode=report.imageMode??requested;
          // Both an independent grant for this exact set of inputs and the
          // user's current plan are required. Redraw never enters this path.
          if(!(spark&&edit&&['edit','reference'].includes(mode)&&(requested==='auto'||requested===mode)&&
             (mode==='reference'?slot.referenceSizes:slot.editSizes)?.includes(size))){
            row.imagePlan.reason='分析结果与已选画幅或生成方式不匹配，请调整方案后重试。';
            throw Error('image_analysis_failed');
          }
          Object.assign(slot.route,{referenceMode:mode,imageMode:mode});
        }
        const args={provider,model,size,width,height,prompt:prompts[0],mode,references,outputPath:slot.targetPath};
        const expectedReferenceHashes=Object.fromEntries(refs.map(f=>[f.path,f.sha256]));
        slot.envelope={tool:'image_generate',arguments:args,context:{operationId:row.id,workspace:slot.workspace,stateDir,
          binding:{projectId:row.projectId,requestId:row.requestId},...(edit&&{expectedReferenceHashes}),
          ...(spark&&edit&&{sparkEditFrame:true,sparkSeed:randomInt(1,2147483645)}),
          ...(mode==='reference'&&{sparkReference:true}),...(slot.route.imageMode==='edit'&&{sparkWhite:true}),
          ...(!spark&&{staticImage:true})}};
        slot.skillVersion=getRuntime?.()?.version;
        await pipeline.verify(slot.route,refs,signal);
        guard();
        validateTarget(slot.workspace,slot.targetPath);
        Object.assign(row,{phase:'generating',imagePlan:publicPlan(slot),skillVersion:slot.skillVersion});
        commit(()=>save(slot,row));
      }
      await execute(slot,row,recovery);
    }catch(error){
      if(row.artifact){finishReview(row,uncertainReview());return;}
      if(row.phase==='generating'){
        const live=currentOperation(row);
        if(!live)return;
        row.imagePlan=live.imagePlan;
      }
      const saved=journal(row);
      if(saved?.generation&&hasSparkImageJob(saved.generation)&&
        (!row.generation?.taskId||saved.generation.taskId===row.generation.taskId))row.generation=cleanGeneration(saved.generation);
      const dispatched=row.phase==='generating';
      row.status=dispatched?'unknown':'failed';
      row.imagePlan.canRetry=!dispatched&&!saved;
      row.imagePlan.canRecover=dispatched&&!!slot.envelope&&!!(saved||hasSparkImageJob(row.generation));
      row.error=safeError(error);
      if(row.error==='spark_api_expired')row.imagePlan.canRecover=false;
      if(row.downloadRetry){
        if(signal.aborted&&retryableDownload(row.downloadRetry)){
          row.status='pending';
          showDownload(row,'retrying',row.downloadRetry.reason);
        }else showDownload(row,'manual',row.error);
      }else delete row.imagePlan.download;
      if(row.status!=='pending')row.finishedAt=Date.now();
      ops.put(row);
    }
  }
  function schedule(slot,row,recovery){
    const promise=Promise.resolve().then(()=>run(slot,row,recovery)).finally(()=>active.delete(row.id));
    active.set(row.id,promise);
  }
  function action(body){
    check(body&&typeof body==='object'&&!Array.isArray(body)&&typeof body.action==='string');
    const {action,actionId,operationId,expectedProject,allowGeneration,allowReview,allowVision,modelRevision}=body;
    const control=Object.hasOwn(controls,action);
    const extra=control?controls[action]:grants;
    check((control||['confirm','repair','recover'].includes(action))&&Object.keys(body).every(k=>fields.includes(k)||extra.includes(k))&&
      typeof operationId==='string'&&/^image-[a-f0-9]{40}$/.test(operationId)&&
      typeof actionId==='string'&&/^[\w-]{1,120}$/.test(actionId)&&expectedProject&&Number.isInteger(expectedProject.revision));
    const saved=load(operationId);
    check(saved?.kind==='chat_image_plan'&&saved.route&&saved.operationId===operationId);
    const repair=action==='repair',lookup=action==='recover';
    verifyOwner(saved,expectedProject,lookup);
    const actionKey='chat-image-action-'+hash(actionId);
    const signature=hash([action,operationId,expectedProject.projectId,allowReview,allowVision,modelRevision,
      ...(control||body.planRevision!==undefined?[body.planRevision,body.method,body.size,body.text,body.sourceId]:[]),
      ...(body.referenceChoice!==undefined||body.roles!==undefined?[body.referenceChoice,body.roles]:[])]);
    const prior=get(ops,actionKey);
    if(prior){
      check(prior.signature===signature,'command_id_conflict');
      return {ok:true,operationId:prior.operationId};
    }
    const source=ops.get(operationId);
    check(source.projectId===saved.projectId&&source.requestId===saved.requestId&&!saved.revoked,'image_plan_changed');
    if(control)return continuation.modify(saved,source,body,actionKey,signature);
    check(!active.has(operationId),'image_plan_changed');
    if(!lookup){
      check(modelRevision===saved.route.modelRevision,'image_model_changed');
      if(!repair)check(source.imagePlan&&reviewBinding(source.imagePlan)===reviewBinding(publicPlan(saved)),
        'image_plan_changed');
      if(!repair)check(!saved.draft&&!saved.needsReferenceChoice&&saved.method!=='choose'&&(body.planRevision===saved.planRevision||
        saved.initialPlan&&body.planRevision===undefined),'image_plan_changed');
      const redraw=!repair&&saved.method==='redraw';
      check(allowGeneration===true&&typeof allowReview==='boolean'&&(redraw?
        allowVision===false&&!!saved.description&&!!saved.report?.prompts?.[0]:
        allowVision===true||!repair&&!saved.refs.length),'image_authorization_required');
    }
    const expected={focus:'work',projectId:saved.projectId,revision:expectedProject.revision};
    let slot=saved,row=source;
    if(lookup){
      check(source.imagePlan.canRecover&&saved.envelope&&['unknown','pending','interrupted'].includes(source.status),
        'image_plan_changed');
      check([allowReview,allowVision].every(flag=>flag===undefined||typeof flag==='boolean'));
      verifyLookup(slot,row);
      if(row.downloadRetry||downloadReceipt(row)){
        downloadLookup(slot,row).manual=true;
        showDownload(row,'downloading');
      }
      row.imagePlan.canRecover=false;
      row.status='running';
      commit(()=>{
        ops.put({id:actionKey,kind:'chat_image_action',signature,operationId,projectId:slot.projectId});
        ops.put(row);
      });
      // Only this user action may resume a review. These switches can
      // narrow but never expand the grant saved at confirmation.
      schedule(slot,row,{expected,allowReview,allowVision});
      return {ok:true,operationId};
    }
    if(repair){
      check(source.status==='completed'&&source.imagePlan.canRepair&&!source.imagePlan.repairId&&
        ['failed','uncertain'].includes(source.visualReview?.status),'image_repair_unavailable');
      const result=resultFile(source);
      const id='image-'+hash(['repair',operationId]).slice(0,40);
      check(!get(ops,id),'image_repair_unavailable');
      slot={id:slotId(id),operationId:id,kind:'chat_image_plan',sourceId:operationId,projectId:saved.projectId,workspace:saved.workspace,
        directoryProof:directoryProof(saved.workspace),requestId:saved.requestId,original:saved.original,route:{...saved.route},method:'edit',
        roles:['修改目标'],poseChange:saved.poseChange,
        originalCopy:saved.originalCopy||saved.report?.copy,originalBrief:saved.originalBrief||saved.text,
        refs:[{...result,name:basename(result.path),operationId}],text:repairText(saved.originalBrief||saved.text,source.visualReview)+
          (saved.report?.copy?'\n原方案指定文案：'+saved.report.copy:''),
        targetPath:join(saved.workspace,'返工-'+id+'.png')};
      // A repair is always a same-ratio edit of the reviewed result. The
      // original reference grant is not transferable to this new operation.
      delete slot.route.referenceMode;
      delete slot.route.imageMode;
      delete slot.route.allowedImageModes;
      row=makeRow(slot);
      source.imagePlan.repairId=id;
      source.imagePlan.canRepair=false;
    }else{
      check(source.status==='awaiting_confirmation'&&source.phase==='confirmation'||
        source.status==='failed'&&source.phase==='planning'&&source.imagePlan.canRetry&&!slot.envelope&&!journal(source),
        'image_plan_changed');
      delete row.error;delete row.finishedAt;
      if(slot.method!=='redraw')delete slot.report;
    }
    verify(slot,expected,allowReview);
    validateTarget(slot.workspace,slot.targetPath);
    // An unsubmitted draft may predate the mount. Once its original chain
    // has passed verification, bind only this newly authorized operation
    // to the current directory. Frozen lookup and historical rows stay intact.
    if(slot.referenceChain&&!slot.envelope&&!journal(row))slot.directoryProof=directoryProof(slot.workspace);
    Object.assign(slot,{expected,sessionId:ops.request(slot.requestId).sessionId,
      allowVision:allowVision===true,allowReview,contextId:referenceIdentity(context.capture())});
    Object.assign(row,{imagePlan:publicPlan(slot),status:'running',phase:'planning'});
    commit(()=>{
      if(repair)ops.put(source);
      else continuation.syncChoices(slot,false);
      ops.put({id:actionKey,kind:'chat_image_action',signature,operationId:row.id,projectId:slot.projectId});
      save(slot,row);
    });
    schedule(slot,row,false);
    return {ok:true,operationId:row.id};
  }
  function restoreDownload(slot,row,saved){
    // A crash can leave the first download receipt in the executor journal
    // before the project has seen it, or a later failure after the last tick.
    if(saved&&downloadReceipt(saved)){
      verifyDownloadJournal(saved,slot.envelope,row.generation?.taskId??saved.generation.taskId);
      if(!row.downloadRetry&&!downloadReceipt(row)){
        row.generation=cleanGeneration(saved.generation);
        row.status=saved.status;
        row.error=saved.error?.code;
      }
    }
    // .107 stored the pending receipt and reason, but no budget.
    if(!row.downloadRetry)bindDownload(row,fingerprint(slot),row.status==='pending'?row.error:undefined);
    const retry=downloadLookup(slot,row);
    if(retry.manual&&row.imagePlan.download?.state==='manual')return false;
    if(saved){
      verifyDownloadJournal(saved,slot.envelope,retry.taskId,true);
      if(saved.error?.code)retry.reason=saved.error.code;
    }
    if(retryableDownload(retry))return true;
    row.status='pending';
    showDownload(row,'manual',retry.reason??row.error??'image_completion_unknown');
    ops.put(row);
    return false;
  }
  function recover(row){
    if(!row.imagePlan||active.has(row.id))return;
    if(row.phase==='preparing'&&row.status==='running'){
      ops.put({...row,status:'failed',finishedAt:Date.now(),error:'image_recovery_requires_review'});
      return;
    }
    if(row.status==='completed'&&row.phase==='reviewing')return finishReview(row,uncertainReview());
    if(!['running','unknown','interrupted','pending'].includes(row.status))return;
    const slot=load(row.id),saved=journal(row);
    if(!row.downloadRetry&&!downloadReceipt(row)&&row.imagePlan.download){
      // The process exited before emitting a receipt. Its last speed and
      // percentage cannot prove that a recoverable download exists.
      delete row.imagePlan.download;
      ops.put(row);
    }
    if(row.phase==='generating'&&slot?.envelope&&(saved||hasSparkImageJob(row.generation))){
      if(row.downloadRetry||downloadReceipt(row)||saved&&downloadReceipt(saved)){
        try{
          if(!restoreDownload(slot,row,saved))return;
        }catch(error){
          row.status='unknown';showDownload(row,'manual',safeError(error));ops.put(row);
          return;
        }
      }else if(hasSparkImageJob(saved?.generation)&&saved.generation.status==='succeeded'&&saved.status==='failed'){
        if(!row.generation?.taskId||row.generation.taskId===saved.generation.taskId){
          row.generation=cleanGeneration(saved.generation);
          row.error=safeError(Error(saved.error?.code));
        }else row.error='spark_image_receipt_mismatch';
        row.status='unknown';row.imagePlan.canRecover=true;ops.put(row);
        return;
      }else if(row.generation?.provider==='spark'&&
        (sparkApiPaused(row.error)||row.generation.status==='succeeded'&&row.error||['invalid_image_executor_receipt','spark_image_receipt_mismatch',
          'spark_image_output_mismatch','invalid_generated_image'].includes(row.error)))return;
      schedule(slot,row,{automatic:true});return;
    }
    row.imagePlan.canRetry=row.phase==='planning'&&!slot?.envelope&&!saved;
    ops.put({...row,status:row.phase==='planning'?'failed':'unknown',error:'image_recovery_requires_review',finishedAt:Date.now()});
  }
  async function idle(){await Promise.allSettled([...active.values()]);}
  return {prepare,action,recover,restore:continuation.restore,idle};
}

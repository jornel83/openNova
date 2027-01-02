/** Durable, project-owned short video production. No work is submitted by reads. */
import {digest as digestMusic} from './music-spark.mjs';
import {randomUUID} from 'node:crypto';
import {constants,copyFileSync,unlinkSync,writeFileSync} from 'node:fs';
import {checkedMediaFile} from '../images/generator.mjs';
import {canObserveVideo} from './short-video-browser.mjs';
import {setTimeout as delay} from 'node:timers/promises';
import {createVideoRemountCheck} from './short-video-remount.mjs';
import {materialLibrary,projectBinding} from './short-video-files.mjs';
import {applyImage,createBoard,creation,digest,direction,editProposal,ensure,frameFor,identifier,
  imagePrompt,lengthOf,requireLook,reviseBoard,seconds,selectedResearch,shotSpec,text} from './short-video-model.mjs';
import {chatFeedback,editFeedback,shotSeconds,unsavedCut as hasUnsavedCut} from './short-video-feedback.mjs';
import {planShortVideo} from './short-video-plan.mjs';
import {shortVideoWebAccess,materialBytes} from './short-video-plan-sources.mjs';
import {generateShortVideoMedia} from './short-video-media.mjs';
import {sparkErrors} from '../spark-messages.mjs';
import {selectedShot,changeFrame,preparePickups,normalizeInsert,durationOf,anchorFor,pickupSpec,timelineShot,timingRecord} from './short-video-assembly.mjs';
import {clearClip,frameSpec,isGeneratedShot,retakeMethod,supportsKeyframe} from './short-video-model.mjs';
import {auditShortVideoShot} from './short-video-audit.mjs';
import {mergeShotVisual} from './short-video-audit-vision.mjs';
import {composeShortVideo,subtitleDocument} from './short-video-cut.mjs';
import {carryWindowReviews,hasOverlays,sameReviewWindow,sourceWindow} from './short-video-overlays.mjs';
import {createVisualWorkflow} from './short-video-visual.mjs';
import {compareVideoFrames} from './short-video-proof.mjs';
import {checkOverlaySources,compositionCheck,confirmRepair,duplicateVersions,overlayChanges,repairProposal,textIssue,
  validateActions,verifyComposition} from './short-video-repair.mjs';

const rowId=projectId=>'short-video-'+digest(projectId);
const matchesRow=(w,id)=>w.id===id&&w.kind==='short_video';
const lookup=(ops,id)=>JSON.parse(ops.db.prepare('SELECT body FROM records WHERE id=?').get(id)?.body??'null');
const errorName=e=>/^(short_video|project|spark|music)_[a-z0-9_]{1,72}$/.test(e.message)?e.message:'short_video_error';
const branchData=w=>structuredClone({board:w.board,stage:w.stage,direction:w.direction,group:w.group,choice:w.choice});
const canReuseScore=(w,shots=w.board?.shots)=>!!(w.score&&shots&&w.score.branch===w.branch&&w.score.seconds>=lengthOf(shots));
const mediaWork=new Set(['looks','candidate','shots','compose','frames','pickups']);

const linkedVideo=brief=>canObserveVideo(brief?.url)&&!brief.files.some(f=>f.observation||f.type?.startsWith('video/'));
const researchImages=w=>w.job?.kind==='research'&&!w.job.refreshResearch&&
  (linkedVideo(w.brief)||w.brief.files.some(f=>/^(image|video)\//.test(f.type)));
const researchKinds=new Set(['search','article','video','material','synthesis']);
const researchStatuses=new Set(['pending','running','done','reused','skipped','failed']);
function researchLabel(value,limit){
  if(typeof value!=='string')return '';
  return value.slice(0,4096).replace(/[\p{Cc}\p{Cf}]/gu,' ')
    .replace(/(?:[a-z][\w+.-]{1,24}:\/\/|www\.)[^\s<>"'，。；！？）】]+/giu,'')
    .replace(/\b(?:xsec_token|access_token|api[_-]?key|token|signature|checkpoint|providerRef|modelRef)\s*[:=]\s*[^\s，。；！？）】]+/giu,'')
    .replace(/\s+/gu,' ').trim().slice(0,limit).toWellFormed();
}
// Never persist or publish the planner's private instructions, URLs, model
// configuration or checkpoints alongside the visible task list.
function displayResearchPlan(value){
  if(!Array.isArray(value?.tasks))return;
  const seen=new Set(),tasks=[];
  for(const row of value.tasks.slice(0,20)){
    const {id,kind,status}=row??{};
    if(typeof id!=='string'||!/^[-:\p{L}\p{N}_]{1,96}$/u.test(id)||seen.has(id)||
      !researchKinds.has(kind)||!researchStatuses.has(status))continue;
    const title=researchLabel(row.title,160),detail=researchLabel(row.detail,360);
    if(!title)continue;
    seen.add(id);
    tasks.push({id,kind,title,status,...(detail?{detail}:{})});
  }
  if(!tasks.length)return;
  const conclusion=researchLabel(value.conclusion,800);
  const gaps=Array.isArray(value.gaps)?value.gaps.slice(0,20).map(g=>researchLabel(g,240)).filter(Boolean):[];
  return {tasks,...(conclusion?{conclusion}:{}),...(gaps.length?{gaps}:{})};
}
function pendingModel(w,method){
  const {job,board}=w;
  return ['shots','compose'].includes(job.kind)&&!!job.queue?.slice(job.position).some(i=>
    Number.isInteger(i)&&board?.shots[i]?.method===method&&!board.shots[i].media);
}
function publicState(w,visual){
  if(!w)return null;
  const {projectId,revision,stage,status,brief,research,originalResearch,groups,group,choice,direction,board,candidate,proposal,
    captions,music,error,updatedAt,job,versions,history,final,currentVersion}=w;
  const active=versions.find(v=>v.number===currentVersion);
  const fps=w.fps??active?.fps??(active?30:24);
  const unsavedCut=hasUnsavedCut(w);
  // The browser can choose a registered asset, never a path, receipt or model endpoint.
  const assets=Object.fromEntries(Object.values(w.assets).map(({id,name,type,upload})=>[id,{id,name,type,upload}]));
  return {projectId,revision,stage,status,brief,visualAuto:visual.enabled(w),visualModel:visual.name(),visualModelKey:visual.modelKey(),
    canReviewRepair:!!active?.verification?.tasks?.some(t=>t.reviewScope),canObserveVideo:linkedVideo(brief),research,originalResearch,groups,group,choice,direction,board,candidate,proposal,
    captions,music,error,updatedAt,history,final,currentVersion,unsavedCut,assets,canReuseScore:canReuseScore(w,proposal?.shots),
    duplicates:duplicateVersions(w),lastCheck:w.lastCheck,pendingRepair:w.pendingRepair,timings:w.timings||[],fps,coverAt:w.coverAt,
    versions:versions.map(({number,video,clean,subtitles,width,height,seconds,request,saved,createdAt,fps,cover,coverAt,board,verification,attachments})=>
      ({number,video,clean,subtitles,width,height,seconds,request,saved,createdAt,fps:fps??30,cover,coverAt,
        shotSeconds:shotSeconds({board,seconds}),verification,attachments})),
    job:job&&{kind:job.kind,refreshResearch:!!job.refreshResearch,canSkipVideo:job.canSkipVideo===true,reason:job.reason,label:job.label,startedAt:job.startedAt,position:job.position,total:job.queue?.length,
      ...(researchImages(w)?{researchImages:true}:{}),
      ...(job.kind==='inspect'?{visual:job.visual===true,asr:job.asr===true}:{}),
      ...(job.kind==='research'&&job.researchPlan?{researchPlan:displayResearchPlan(job.researchPlan)}:{}),
      cloud:pendingModel(w,'happywan'),seedance:pendingModel(w,'seedance'),
      current:job.queue?.[job.position],phase:job.receipt?.phase,stop:job.stop,
      request:job.request,key:job.key,frameHold:job.frameHold,hasReceipt:!!job.receipt,canDismiss:!job.outputId&&!job.musicAction}};
}

export function createShortVideoService({home,ops,projects,events,music,arkCredential,modelContext={},
  plan=planShortVideo,generate=generateShortVideoMedia,compose=composeShortVideo,audit=auditShortVideoShot,anchor=anchorFor,inspectText,reviewMedia,compareFrames=compareVideoFrames}){
  const controller=new AbortController(),{signal}=controller;
  const workers=new Map(),browsers=new Map();
  const visual=createVisualWorkflow({projects,modelContext,persist,queue,signal,reviewMedia});
  const remount=createVideoRemountCheck({projects,workers,signal});
  function read(id){
    const key=rowId(identifier(id)),w=lookup(ops,key);
    ensure(!w||matchesRow(w,key)&&w.projectId===id,'short_video_changed');
    return w;
  }
  const state=({projectId,researchOnly,pairVideo})=>{
    if(pairVideo===true&&projectId===undefined){
      const bridge=modelContext.videoBridge?.();
      ensure(bridge,'short_video_unavailable');
      return bridge.pairing();
    }
    if(researchOnly===true&&projectId===undefined){
      const webAccess=shortVideoWebAccess(modelContext);
      if(modelContext.videoBridge){
        const status=modelContext.videoBridge()?.status();
        webAccess.browser={paired:!!status?.paired,connected:!!status?.connected,videoObserve:status?.videoObserve===1?1:0};
      }
      return {webAccess,...(modelContext.models?{visualModel:visual.name(),visualModelKey:visual.modelKey()}:{})};
    }
    ensure(projects.store.get(identifier(projectId)).sceneId==='social','invalid_project_scene');
    return {projectId,workflow:publicState(read(projectId),visual)};
  };
  function feedback({projectId,ref,images}){
    const w=read(projectId);
    ensure(w,'short_video_feedback_invalid');
    const pendingVerification=remount.restore(w);
    if(pendingVerification)return {pendingVerification};
    const message=chatFeedback(w,ref,images);
    if(message.context.frame)materialLibrary(projects,w).get(ref.video);
    return message;
  }
  function media({projectId,id}){
    const w=read(projectId);ensure(w);
    const pending=remount.restore(w);
    if(pending)return pending.then(()=>media({projectId,id}));
    return materialLibrary(projects,w).media(id);
  }
  function persist(w){
    signal.throwIfAborted();
    w.revision++;w.updatedAt=Date.now();ops.put(w);
  }
  function recover(){
    const rows=ops.db.prepare("SELECT id,body FROM records WHERE kind='short_video' AND json_extract(body,'$.status')='running'").all();
    for(const row of rows){
      const w=JSON.parse(row.body);
      if(!matchesRow(w,row.id)||rowId(w.projectId)!==row.id||workers.has(w.projectId))continue;
      // A reserved output with no durable first receipt may already have been dispatched.
      if(w.job.kind==='research')w.job.canSkipVideo=false;
      if(w.job.kind==='visualReview'){
        w.status='ready';delete w.job;w.error='short_video_interrupted';persist(w);continue;
      }
      w.status=w.job.outputId&&!w.job.receipt?'unconfirmed':'paused';
      w.error=w.status==='unconfirmed'?'short_video_media_unconfirmed':'short_video_interrupted';
      persist(w);
    }
  }
  function queue(w,kind,fields={}){
    w.status='running';delete w.error;
    w.job={kind,cleanPrompts:true,position:0,startedAt:Date.now(),...fields};
  }
  function shotsToRender(w){
    return w.board.shots.flatMap((s,i)=>s.media?[]:[i]);
  }
  function prepare(w,b,library){
    const {action}=b;
    if(w.status==='running')throw Error('short_video_busy');
    if(action==='releaseFrame'){
      const job=w.job,hold=job?.frameHold;
      ensure(w.status==='failed'&&hold&&hold.image===b.image&&job.queue[job.position]===hold.index&&!job.outputId&&!job.receipt, 'short_video_changed');
      ensure(b.confirmed===true,'short_video_confirmation');
      const asset=library.get(b.image);
      job.acceptedFrame=digest([hold.index,asset.id,asset.sha256]);
      delete job.frameHold;delete w.error;
      w.status='paused';return;
    }
    if(action==='resume'){
      if(b.expectedVisualModel!==undefined&&w.job?.visual)ensure(b.expectedVisualModel===visual.modelKey(),'short_video_analysis_permission');
      ensure(['paused','failed','unconfirmed'].includes(w.status)&&w.job);
      ensure(w.status!=='unconfirmed'||w.job.receipt,'short_video_media_unconfirmed');
      // A previous build could pause a reserved item on a later frame.
      // Resume only the journalled reservation, never retry a rejected frame.
      ensure(w.error!=='short_video_repair_receipt'&&
        (!['short_video_frame_unknown','short_video_frame_text'].includes(w.error)||w.job.receipt&&w.job.outputId),w.error);
      if(mediaWork.has(w.job.kind))ensure(b.allowGeneration===true,'short_video_confirmation');
      if(pendingModel(w,'happywan'))ensure(b.allowCloud===true,'short_video_cloud_confirmation');
      if(pendingModel(w,'seedance'))ensure(b.allowSeedance===true,'short_video_seedance_confirmation');
      ensure(w.job.kind!=='visualReview');
      if(w.job.kind==='inspect')ensure(b.allowAnalysis===true,'short_video_confirmation');
      if(w.job.musicAction)w.job.resumeMusic=true;
      w.status='running';w.job.stop=false;delete w.job.reason;delete w.error;return;
    }
    if(action==='dismiss'){
      ensure(w.status==='failed'||(w.status==='paused'&&!w.job?.outputId&&!w.job?.musicAction));
      if(w.error==='short_video_repair_receipt'&&w.job?.check?.focused){
        const saved=w.versions.find(v=>v.number===w.job.check.base);
        ensure(saved&&saved.number===w.currentVersion,'short_video_changed');
        for(const {index} of w.job.check.tasks)w.board.shots[index]=structuredClone(saved.board.shots[index]);
        w.stage='chat';
      }
      delete w.job;delete w.error;w.status='ready';return;
    }
    ensure(w.status==='ready','short_video_busy');
    if(visual.prepare(w,b,library))return;
    if(w.candidate)ensure(['discard','accept','regenerate'].includes(action));
    if(w.lastCheck?.status==='inspect'&&['compose','edit','planRepair','confirmPickups'].includes(action))
      ensure(!w.lastCheck.indices.some(i=>{
        const s=w.board.shots[i];
        return s&&s.useEmbedded===undefined&&!s.fixText;
      }),'short_video_inspection_required');
    if(w.pendingRepair)ensure(['compose','restore','cancelRepair'].includes(action),'short_video_repair_scope');
    if(w.proposal)ensure(['discard','compose','edit','confirmPickups','planRepair'].includes(action));
    if(['replace','regenerate','confirm'].includes(action)&&b.looks){
      for(const [key,v] of Object.entries(b.looks)){
        const look=requireLook(w,key);
        if(look.name!==v.name||look.description!==v.description)delete look.visualReview;
        look.name=text(v.name,64);look.description=text(v.description,2600);
      }
    }
    const authorize=()=>ensure(b.allowGeneration===true,'short_video_confirmation');
    const authorizeCloud=(shots=w.board.shots)=>{
      if(shots.some(s=>s.method==='happywan'&&!s.media))ensure(b.allowCloud===true,'short_video_cloud_confirmation');
      if(shots.some(s=>s.method==='seedance'&&!s.media))ensure(b.allowSeedance===true,'short_video_seedance_confirmation');
    };
    switch(action){
      case 'research':{
        ensure(!w.board&&!w.groups.length);
        w.brief=creation(b.brief,library.register);
        // An edited brief starts a new research context. Dismissing a failed
        // run must never let the old evidence be used with the new inputs.
        delete w.research;delete w.originalResearch;
        w.stage='brief';queue(w,'research');break;
      }
      case 'refreshResearch':{
        ensure(w.stage==='research'&&w.research&&!w.board&&!w.groups.length);
        const summary=text(b.summary,2400,true);
        const original=w.originalResearch?.summary??w.research.summary??'';
        const refreshResearch=structuredClone(w.research);
        refreshResearch.seconds=seconds(b.seconds);
        delete refreshResearch.userRequirement;
        if(b.subject!==undefined)refreshResearch.publicSubject=text(b.subject,180);
        if(summary&&summary.replace(/\r\n?/g,'\n')!==original.trim().replace(/\r\n?/g,'\n'))refreshResearch.userRequirement=summary;
        queue(w,'research',{refreshResearch});break;
      }
      case 'retryVideo':{
        ensure(!w.board&&!w.groups.length&&w.research&&linkedVideo(w.brief)&&modelContext.observeVideo&&
          w.research.observation?.status!=='observed');
        const retryResearch=selectedResearch(w.originalResearch,b);
        retryResearch.seconds=seconds(b.seconds);
        const {count,duration,sheets}=w.research.observation??{};
        queue(w,'research',{retryResearch,...(sheets?.length?{capture:{count,duration,sheets}}:{})});break;
      }
      case 'directions':{
        ensure(w.research&&!w.research.needsVideo);
        const research=selectedResearch(w.originalResearch,b);
        research.seconds=seconds(b.seconds);
        queue(w,'directions',{research});break;
      }
      case 'storyboard':{
        const group=w.groups[b.group];
        ensure(Number.isInteger(b.group)&&group&&Number.isInteger(b.choice)&&group.options[b.choice]);
        const selected={...group.options[b.choice],...direction(b.option)};
        const key=digest([b.group,b.choice,selected]);
        if(w.branch===key){w.stage='board';break;}
        if(w.board&&w.direction)w.savedBoards[w.branch]=branchData(w);
        if(w.savedBoards[key]){
          Object.assign(w,w.savedBoards[key]);w.branch=key;w.research=group.research;w.stage='board';break;
        }
        queue(w,'storyboard',{choice:b.choice,group:b.group,direction:selected,branch:key});break;
      }
      case 'saveBoard':
      case 'looks':{
        reviseBoard(w,b.shots);
        const keys=Object.keys(w.board.looks).filter(key=>!w.board.looks[key].image);
        if(action==='saveBoard'){w.stage='board';break;}
        w.stage='looks';
        if(keys.length){authorize();queue(w,'looks',{queue:keys});}
        break;
      }
      case 'replace':{
        const look=requireLook(w,b.key);
        const image=library.register(b.asset,true).id;
        if(look.image!==image)applyImage(w,b.key,{image});
        w.stage='looks';break;
      }
      case 'restoreImage':{
        const look=requireLook(w,b.key);
        ensure(Number.isInteger(b.index)&&look.history[b.index]);
        const item=look.history[b.index];library.get(item.image);
        if(look.image!==item.image)applyImage(w,b.key,item);
        w.stage='looks';break;
      }
      case 'regenerate':{
        authorize();const look=requireLook(w,b.key);
        const request=text(b.request??'',1500,true);
        if(w.candidate)ensure(w.candidate.key===b.key);
        queue(w,'candidate',{key:b.key,request,queue:[b.key]});break;
      }
      case 'accept':{
        const c=w.candidate;
        ensure(c&&c.image===b.image);
        applyImage(w,c.key,c);
        if(c.visualReview)requireLook(w,c.key).visualReview=c.visualReview;
        delete w.candidate;w.stage='looks';break;
      }
      case 'discard':delete w.candidate;delete w.proposal;break;
      case 'confirm':{
        ensure(w.board&&Object.values(w.board.looks).every(l=>l.image));
        w.stage='shots';break;
      }
      case 'saveForFrames':{
        ensure(['shots','chat'].includes(w.stage));reviseBoard(w,b.shots);w.stage='shots';break;
      }
      case 'frames':{
        authorize();ensure(w.stage==='shots'&&Array.isArray(b.indices)&&b.indices.length&&new Set(b.indices).size===b.indices.length);
        const request=text(b.request??'',900,true);
        for(const i of b.indices){
          const s=selectedShot(w,i);
          ensure(supportsKeyframe(s)&&!s.keyframe?.locked&&!s.media&&(!s.keyframe||b.redo===true));
        }
        queue(w,'frames',{queue:b.indices,request});break;
      }
      case 'frameLock':case 'frameUpload':case 'frameRestore':case 'frameDrop':{
        ensure(w.stage==='shots');
        const s=selectedShot(w,b.index);
        ensure(supportsKeyframe(s)&&!s.media);
        if(action==='frameLock'){ensure(s.keyframe);s.keyframe.locked=!s.keyframe.locked;}
        else if(action==='frameDrop'){
          ensure(s.keyframe&&!s.keyframe.locked);
          (s.priorFrames??=[]).push(s.keyframe);delete s.keyframe;
        }else if(action==='frameUpload')changeFrame(s,library.register(b.asset,true).id,'upload');
        else{
          ensure(Number.isInteger(b.item));
          const entry=s.keyframe?.history[b.item];ensure(entry);library.get(entry.image);
          changeFrame(s,entry.image,entry.source,entry.request);
        }
        break;
      }
      case 'inspect':{
        ensure(w.stage==='chat'&&b.allowAnalysis===true&&(b.asr===true||b.visual===true));
        const list=w.board.shots.flatMap((s,i)=>!s.locked&&s.media&&isGeneratedShot(s)?[i]:[]);
        ensure(list.length);queue(w,'inspect',{queue:list,visual:b.visual===true,asr:b.asr===true});break;
      }
      case 'voice':{
        const s=selectedShot(w,b.index);
        ensure(w.stage==='chat'&&!s.locked&&Number.isFinite(b.pitchRatio)&&b.pitchRatio>=.8&&b.pitchRatio<=1.25);
        s.pitchRatio=b.pitchRatio;break;
      }
      case 'textMode':{
        const s=selectedShot(w,b.index);
        const held=w.lastCheck?.status==='inspect'&&w.lastCheck.indices.includes(b.index);
        ensure(w.stage==='chat'&&!s.locked&&(held||s.audit?.burnIn||s.audit?.captionCandidates?.length||s.audit?.embeddedText==='unknown')&&['embedded','overlay','repair'].includes(b.mode));
        if(b.mode==='repair')ensure((s.audit.repairs?.length||s.audit.captionCandidates?.length)&&!s.insert&&!s.timingPlan&&!s.manualOffset);
        s.fixText=b.mode==='repair';s.useEmbedded=b.mode==='embedded';
        if(w.lastCheck?.status==='inspect'){
          w.lastCheck.indices=w.lastCheck.indices.filter(i=>i!==b.index);
          if(!w.lastCheck.indices.length)delete w.lastCheck;
        }
        break;
      }
      case 'pickups':case 'confirmPickups':{
        authorize();
        confirmRepair(w,b,action);
        let rows=action==='confirmPickups'?w.proposal?.pickups:b.items;
        if(action==='confirmPickups'&&b.indices!==undefined){
          ensure(Array.isArray(b.indices)&&rows?.length);
          rows=rows.filter(p=>b.indices.includes(p.index));
          ensure(rows.length===b.indices.length);
        }
        const items=preparePickups(w,rows);
        const repair=w.proposal?.repair;
        if(repair){
          ensure(items.length===repair.tasks.length,'short_video_repair_scope');
          for(const item of items){
            const anchor=w.proposal.pickups.find(p=>p.index===item.index)?.anchor;
            if(anchor)item.anchor=anchor;
          }
        }
        queue(w,'pickups',{queue:items.map(p=>p.index),items,repair,request:w.proposal?.request});
        delete w.proposal;break;
      }
      case 'insertFile':{
        ensure(w.stage==='chat');
        const s=selectedShot(w,b.index),item=normalizeInsert(s,b);
        const asset=library.register(b.asset,false);ensure(asset.type.startsWith('video/'));
        queue(w,'insertFile',{index:b.index,item,media:asset.id});break;
      }
      case 'adjustInsert':case 'removeInsert':{
        const s=selectedShot(w,b.index);ensure(w.stage==='chat'&&!s.locked&&s.insert);
        delete s.textRepair;
        if(action==='removeInsert'){delete s.insert;delete s.timingPlan;break;}
        const item=normalizeInsert(s,b);
        ensure(item.offset<s.insert.sourceDuration&&Number.isFinite(b.span)&&b.span>0&&b.span+item.offset<=s.insert.sourceDuration+.00001);
        delete s.timingPlan;
        Object.assign(s.insert,{at:item.at,duration:item.duration,offset:item.offset,span:b.span,ambience:b.ambience===true});break;
      }
      case 'render':{
        authorize();
        ensure(w.board&&Object.values(w.board.looks).every(l=>l.image));
        reviseBoard(w,b.shots);
        ensure(Object.values(w.board.looks).every(l=>l.image));
        authorizeCloud();
        queue(w,'shots',{queue:shotsToRender(w)});w.stage='shots';break;
      }
      case 'lock':{
        ensure(w.stage==='chat'&&Number.isInteger(b.index)&&w.board.shots[b.index]);
        if(b.others)w.board.shots.forEach((s,i)=>{if(i!==b.index)s.locked=true;});
        else w.board.shots[b.index].locked=!w.board.shots[b.index].locked;
        break;
      }
      case 'redo':{
        authorize();
        ensure(w.stage==='chat'&&Number.isInteger(b.index));
        const s=w.board.shots[b.index];
        ensure(s&&!s.locked);
        const request=text(b.request,900,true);
        if(request)s.prompt=text(s.prompt+'\n本镜头修改要求：'+request,1200);
        s.method=retakeMethod(s);s.offset=0;clearClip(s);
        authorizeCloud([s]);
        queue(w,'shots',{queue:[b.index]});w.stage='shots';break;
      }
      case 'cancelRepair':{
        ensure(w.pendingRepair&&w.currentVersion===w.pendingRepair.base);
        const old=w.versions.find(v=>v.number===w.currentVersion);
        for(const {index} of w.pendingRepair.tasks)w.board.shots[index]=structuredClone(old.board.shots[index]);
        delete w.pendingRepair;break;
      }
      case 'planRepair':{
        ensure(w.stage==='chat'&&w.board?.shots.every(s=>s.media)&&!w.pendingRepair);
        const request=text(b.request===undefined?w.proposal?.request:b.request,3000);
        const selection=b.index===undefined&&b.from===undefined&&b.to===undefined?undefined:{index:b.index,from:b.from,to:b.to};
        const feedback=request===w.proposal?.request?w.proposal?.repair?.feedback:undefined;
        const strategy=b.strategy??'auto';
        ensure(['auto','post','local','pickup','redo'].includes(strategy));
        queue(w,'edit',{request,selection,strategy,repairOnly:true,feedback});
        break;
      }
      case 'edit':{
        ensure(w.board?.shots.every(s=>s.media));
        ensure(b.quality===undefined||[720,1080].includes(b.quality));
        ensure(b.subtitles===undefined||Array.isArray(b.subtitles)&&b.subtitles.length===w.board.shots.length);
        ensure(b.feedbackId===undefined||b.request===undefined,'short_video_feedback_invalid');
        const message=b.feedbackId===undefined?{request:text(b.request,3000)}:
          editFeedback(ops,projects,w,identifier(b.feedbackId));
        if(message.feedback?.frame)library.get(w.versions.find(v=>v.number===w.currentVersion).video);
        queue(w,'edit',{...message,captions:b.captions===true,music:b.music===true,
          quality:b.quality,overlays:overlayChanges(b.overlays,w.board.shots),subtitles:b.subtitles?.map(s=>text(s,500,true))});break;
      }
      case 'compose':{
        ensure(w.stage==='chat'&&w.board?.shots.every(s=>s.media));
        const change=w.proposal;ensure(!change?.pickups?.length);
        confirmRepair(w,b,action);
        const repair=change?.repair??w.pendingRepair;
        if(repair){
          ensure(b.overlays===undefined&&b.subtitles===undefined&&b.quality===undefined&&b.fps===undefined&&
            b.coverAt===undefined&&(b.music??w.music)===w.music&&(b.captions??w.captions)===w.captions,'short_video_repair_scope');
          ensure(!w.music||canReuseScore(w),'short_video_repair_scope');
        }
        ensure(!w.pendingRepair||!change,'short_video_repair_scope');
        const fps=b.fps??w.fps??(w.currentVersion?30:24);
        ensure([24,30].includes(fps));
        w.fps=fps;
        const coverAt=b.coverAt===undefined?w.coverAt:b.coverAt;
        ensure(coverAt==null||Number.isFinite(coverAt)&&coverAt>=0);
        w.coverAt=coverAt<lengthOf(change?.shots||w.board.shots)?coverAt??undefined:undefined;
        if(change)w.board.shots=change.shots;
        if(shotsToRender(w).length)authorize();
        authorizeCloud();
        if(b.quality!==undefined){
          ensure([720,1080].includes(b.quality));
          w.brief={...w.brief,quality:b.quality};
        }
        const overlays=overlayChanges(b.overlays??change?.overlays,w.board.shots);
        if(overlays)overlays.forEach((rows,i)=>{if(rows)w.board.shots[i].overlays=rows;});
        if(b.subtitles!==undefined){
          ensure(Array.isArray(b.subtitles)&&b.subtitles.length===w.board.shots.length);
          w.board.shots.forEach((s,i)=>{
            const line=text(b.subtitles[i],500,true);
            if(line!==s.dialogue)s.subtitle=line;else delete s.subtitle;
          });
        }
        // Failed renders must return to a usable board rather than a chat with incomplete media.
        if(shotsToRender(w).length)w.stage='shots';
        w.captions=b.captions??change?.captions??w.captions;w.music=b.music??change?.music??w.music;
        ensure(typeof w.captions==='boolean'&&typeof w.music==='boolean');
        const check=compositionCheck(w,repair);
        if(!check?.filesOnly&&w.music&&!canReuseScore(w))authorize();
        queue(w,'compose',{queue:shotsToRender(w),request:change?.request||w.pendingRepair?.request||'',expectedProject:b.expectedProject,check});
        delete w.pendingRepair;delete w.lastCheck;
        delete w.proposal;break;
      }
      case 'restore':{
        const v=w.versions.find(x=>x.number===b.number);ensure(v);
        if(w.board)w.savedBoards[w.branch]=branchData(w);
        delete w.pendingRepair;delete w.lastCheck;
        w.board=structuredClone(v.board);w.direction=v.direction;w.branch=v.branch;w.group=v.group;w.choice=v.choice;
        w.brief=v.brief;w.currentVersion=v.number;w.research=v.research;w.score=v.score;w.music=v.music;w.captions=v.captions;w.fps=v.fps??30;w.coverAt=v.coverAt;w.stage='chat';break;
      }
      case 'export':{
        const v=w.versions.find(x=>x.number===b.number);ensure(v);
        library.publish(v);w.final=v.number;break;
      }
      default:throw Error('short_video_invalid');
    }
  }


  function videoTools(w,lib,active){
    const j=w.job;
    if(j.kind!=='research'||!modelContext.observeVideo||!linkedVideo(w.brief))return {};
    function onVideoProgress(label){
      if(!active()||j.skipVideo||j.label===label)return;
      j.label=label;persist(w);
    }
    async function observeVideo({url,signal:parent}){
      const skipped={status:'skipped',message:'已按你的要求跳过视频观察。'};
      if(!active()||j.skipVideo)return skipped;
      if(j.capture){
        const images=[];
        for(const id of j.capture.sheets){
          const asset=lib.get(id);ensure(asset.type==='image/jpeg');
          images.push({bytes:await materialBytes(asset,parent),mime:asset.type});
        }
        return {...j.capture,status:'captured',images};
      }
      const ctl=new AbortController();
      const watching=AbortSignal.any([parent,ctl.signal]);
      browsers.set(w.projectId,ctl);j.canSkipVideo=true;j.browserRevision=w.revision+1;
      try{
        j.label='正在打开参考视频';persist(w);
        const data=await modelContext.observeVideo({url,signal:watching,onProgress:label=>{
          if(!watching.aborted&&browsers.get(w.projectId)===ctl)onVideoProgress(label);
        }});
        watching.throwIfAborted();
        if(!active()||browsers.get(w.projectId)!==ctl)return skipped;
        if(data.status!=='captured')return data;
        ensure(data.images?.length>0&&data.images.length<=3);
        const sheets=data.images.map(({mime,bytes})=>{
          ensure(mime==='image/jpeg'&&Buffer.isBuffer(bytes)&&bytes.length>0&&bytes.length<=2*1024*1024);
          const id=randomUUID(),path=lib.newFile(id,'.jpg');
          writeFileSync(path,bytes,{flag:'wx',mode:0o600});
          return lib.record(path,mime,id);
        });
        j.capture={count:data.count,duration:data.duration,sheets};
        return {...data,sheets};
      }catch(e){
        if(j.skipVideo)return skipped;
        throw e;
      }finally{
        if(browsers.get(w.projectId)===ctl){
          browsers.delete(w.projectId);
          if(active()){j.canSkipVideo=false;j.label='正在整理调研资料';persist(w);}
        }
      }
    }
    return {observeVideo,onVideoProgress,retryResearch:j.retryResearch,videoCheckpoint:j.videoCheckpoint,
      saveVideo:result=>{if(active()&&!j.skipVideo){j.videoCheckpoint=result;persist(w);}}};
  }
  function planningTools(w,lib){
    const j=w.job,tools={...modelContext};
    const active=()=>!signal.aborted&&w.job===j&&w.status==='running';
    tools.checkCorrection=()=>{
      ensure(active()&&!j.stop,'short_video_changed');
      visual.validate(w,lib);
    };
    if(j.kind!=='research')return tools;
    if(j.refreshResearch){
      // A refresh reuses previous video evidence and file metadata only.
      delete tools.observeVideo;delete tools.videoBridge;delete tools.readNative;
      tools.refreshResearch=structuredClone(j.refreshResearch);
    }else{
      Object.assign(tools,videoTools(w,lib,active));
      // A page load, a local decode or a prior reference can outlive the
      // selected model. Check each image just before and after the reader.
      if(tools.readNative&&tools.models)tools.readNative=async input=>{
        const verify=()=>{
          input.signal.throwIfAborted();
          ensure(active()&&j.authorizedImages&&input.providerRef,'short_video_analysis_permission');
          visual.validate(w,lib,input.providerRef);
        };
        verify();
        const result=await modelContext.readNative(input);
        verify();
        return result;
      };
    }
    return {...tools,researchCheckpoint:structuredClone(j.researchCheckpoint),
      saveResearchCheckpoint(value){
        if(!active())return;
        j.researchCheckpoint=structuredClone(value);persist(w);
      },
      onResearchPlan(plan){
        if(!active())return;
        const next=displayResearchPlan(plan);
        if(!next||JSON.stringify(next)===JSON.stringify(j.researchPlan))return;
        j.researchPlan=next;persist(w);
      },
      onResearchProgress(label){
        if(!active()||j.label===label)return;
        j.label=label;persist(w);
      }};
  }
  async function planning(w,lib){
    const j=w.job,stage=j.kind,group=w.groups[j.group];
    if(stage==='edit'&&(j.repairOnly||textIssue(j.request))){
      const proposal=await repairProposal(w,lib,j,inspectText??visual.inspect(w,lib),signal);
      lib.check();
      if(j.feedback?.frame)proposal.repair.feedback={frame:j.feedback.frame};
      w.proposal=proposal;
      w.history.push({request:j.request,summary:proposal.summary});
      return;
    }
    const files=w.brief.files.map(f=>{
      if(stage!=='research'||j.refreshResearch)return f;
      const {path,sha256}=lib.get(f.id);
      return {...f,path,sha256};
    });
    const research=stage==='research'?null:j.research??group?.research??w.research;
    const prior=stage==='edit'?{shots:w.board.shots,request:j.request,captions:j.captions,music:j.music,feedback:j.feedback}:
      w.groups.slice(-4).flatMap(g=>g.options);
    const result=await plan({...planningTools(w,lib),home,stage,files,signal,research,prior,
      brief:{...w.brief,seconds:j.refreshResearch?.seconds??j.retryResearch?.seconds??research?.seconds??w.brief.seconds},choice:j.choice,
      directions:group&&{recommended:group.recommended,options:group.options.map((o,i)=>i===j.choice?j.direction:o)}});
    lib.check();
    if(stage==='research'){
      // retryVideo may carry a manually edited summary. Keep the original AI
      // baseline until a new summary is actually produced.
      w.originalResearch=j.retryResearch?{...result,sources:w.originalResearch.sources,
        summary:j.retryResearch.needsVideo&&!result.needsVideo?result.summary:w.originalResearch.summary}:result;
      w.research=result;w.stage='research';
    }else if(stage==='directions'){
      if(w.board&&w.direction){
        w.savedBoards[w.branch]=branchData(w);
        delete w.board;delete w.direction;delete w.branch;
      }
      w.research=j.research;w.groups.push({...result,research:j.research});
      w.group=w.groups.length-1;w.choice=result.recommended;w.stage='directions';
    }else if(stage==='storyboard'){
      w.board=createBoard(result,w.brief);w.direction=j.direction;w.research=group.research;
      w.branch=j.branch;w.group=j.group;w.choice=j.choice;group.options[j.choice]=j.direction;w.stage='board';
    }else{
      const proposal=editProposal(w,{...result,captions:result.captions??j.captions,music:result.music??j.music},j.request);
      if(result.pickups?.length){
        ensure(!proposal.changed.length);
        proposal.pickups=preparePickups(w,result.pickups);
      }
      w.proposal=proposal;
      w.proposal.quality=j.quality;w.proposal.subtitles=j.subtitles;w.proposal.overlays=overlayChanges(j.overlays,proposal.shots);
      w.history.push({request:j.request,summary:w.proposal.summary});
    }
  }

  // A single journal entry owns the active reservation. Reconnection uses its
  // exact output, inputs, and receipts. Already published shots are skipped.
  function requireClean(status){
    ensure(status==='clear',status==='unknown'?'short_video_frame_unknown':'short_video_frame_text');
  }
  async function examine(w,lib,index){
    const f=selectedShot(w,index).keyframe;
    if(inspectText){
      const {status}=await inspectText({asset:lib.get(f.image),signal});
      lib.get(f.image);f.textStatus=status;return;
    }
    await visual.one(w,lib,{kind:'frame',index,image:f.image});
  }
  async function checkFrame(w,lib,spec,path){
    // A private still is frozen before the first video reservation. Preserve
    // the still on a blocked submission so the user can check it without
    // requesting the same image again.
    const {sha256}=checkedMediaFile(path,32*1024*1024);
    if(inspectText){
      const {status}=await inspectText({asset:{path,sha256,type:'image/png'},signal});
      return requireClean(status);
    }
    const j=w.job,index=j.queue[j.position],s=selectedShot(w,index);
    if(j.kind==='pickups'||!supportsKeyframe(s)){
      const source=lib.get(spec.references[0]);
      if(j.acceptedFrame===digest([index,source.id,source.sha256]))return;
      const result=await visual.request(w,lib,{kind:'frame',asset:source,brief:'核对补拍或视频参考画面的叠加文字。'});
      if(result.status==='passed'&&result.checked&&result.embeddedText==='clear')return;
      j.frameHold={index,image:source.id,visualReview:result};
      return requireClean(result.embeddedText==='present'?'present':'unknown');
    }
    if(s.keyframe){
      await examine(w,lib,index);
      return requireClean(s.keyframe.textStatus);
    }
    if(!j.implicit){
      // The adapter revalidates the frozen reference and any lossless conversion.
      let id;
      if(spec.references.length===1&&!spec.composeFrame)id=lib.get(spec.references[0]).id;
      else{
        id=randomUUID();
        const dest=lib.newFile(id,'.png');
        copyFileSync(path,dest,constants.COPYFILE_EXCL);
        lib.record(dest,'image/png',id);
        ensure(lib.get(id).sha256===sha256,'project_asset_changed');
      }
      j.implicit={image:id,source:lib.get(id).upload?'upload':'generated',locked:false,request:'',history:[]};
    }
    // Pending generator signatures include the old prompt and reference list.
    // Do not publish this implicit frame on the board while polling them.
    const copy={...s,keyframe:j.implicit};
    const shots=w.board.shots.slice();shots[index]=copy;
    const temporary={...w,board:{...w.board,shots}};
    await examine(temporary,lib,index);
    w.visualCache=temporary.visualCache;
    if(j.implicit.textStatus!=='clear'){
      s.keyframe=j.implicit;delete j.implicit;
      requireClean(s.keyframe.textStatus);
    }
  }
  async function renderItem(w,lib,spec,kind){
    const job=w.job;
    if(!job.receipt)job.cleanPrompts=true;
    job.itemStartedAt??=Date.now();
    // A resumed job uses the adapter's verified, frozen inputs. The original paths are part of its signature only.
    if(!job.receipt&&kind==='video'&&spec.references.length===1&&inspectText)
      requireClean((await inspectText({asset:lib.get(spec.references[0]),signal})).status);
    const references=spec.references.map(id=>(job.receipt?w.assets[id]:lib.get(id)).path);
    job.outputId??=randomUUID();
    const output=lib.newFile(job.outputId,kind==='image'?'.png':'.mp4');
    const rawOutput=kind==='video'&&spec.method==='h3'?lib.newFile(job.outputId+'-raw','.mp4'):undefined;
    persist(w);
    const result=await generate({home,workspace:w.workspace,projectId:w.projectId,requestId:job.outputId,kind,
      ratio:w.brief.ratio,output,rawOutput,...spec,references,signal,receipt:job.receipt,
      cleanPrompts:!!job.cleanPrompts,checkFrame:path=>checkFrame(w,lib,spec,path),
      ...(kind==='video'&&spec.method==='seedance'?{arkCredential}:{}),
      onReceipt(receipt){job.receipt=structuredClone(receipt);persist(w);}});
    lib.check();ensure(result.path===output,'short_video_media_changed');
    const id=lib.record(output,kind==='image'?'image/png':'video/mp4',job.outputId);
    if(job.receipt)w.receipts[id]=job.receipt;
    if(result.rawPath){
      ensure(rawOutput&&rawOutput===result.rawPath);
      w.assets[id].raw=lib.record(rawOutput,'video/mp4',id+'-raw');
    }
    delete job.acceptedFrame;
    if(job.implicit){
      selectedShot(w,job.queue[job.position]).keyframe=job.implicit;
      delete job.implicit;
    }
    const timing=timingRecord(job,job.kind,spec.method??'image',spec.seconds,Date.now(),job.receipt);
    (w.timings??=[]).push({...timing,media:id});
    delete job.receipt;delete job.outputId;delete job.itemStartedAt;return id;
  }
  async function produce(w,lib){
    const job=w.job;
    if(job.kind==='insertFile'){
      const s=selectedShot(w,job.index),sourceDuration=await durationOf(lib.get(job.media),signal);
      ensure(job.item.offset<sourceDuration,'short_video_cut_offset');
      s.insert={...job.item,media:job.media,sourceDuration};delete s.timingPlan;delete s.textRepair;if(s.fixText){delete s.fixText;delete s.useEmbedded;}
      w.stage='chat';return;
    }
    // An outstanding image or video belongs to the current item. Settle that
    // reservation first. No later frame may retire it or block its recovery.
    async function preflightRemaining(){
      for(const i of job.queue.slice(job.position)){
        const s=selectedShot(w,i);
        if(!s.keyframe?.image||s.media)continue;
        job.label='检查首帧 · 镜头 '+(i+1);
        await examine(w,lib,i);
        if(job.stop)return;
        requireClean(s.keyframe.textStatus);
      }
    }
    let needsPreflight=['shots','compose'].includes(job.kind);
    while(job.position<job.queue.length){
      signal.throwIfAborted();lib.check();
      if(job.stop){w.status='paused';return;}
      if(needsPreflight&&!job.receipt){
        await preflightRemaining();
        needsPreflight=false;
        signal.throwIfAborted();lib.check();
        if(job.stop){w.status='paused';return;}
      }
      const i=job.queue[job.position];
      if(job.kind==='frames'){
        const shot=selectedShot(w,i);
        job.label='首帧 '+(i+1)+' · '+shot.title;
        // A model change or shutdown during the review must never cause a
        // completed image to be generated a second time on resume.
        if(!job.reviewImage){
          const id=await renderItem(w,lib,frameSpec(w,i,job.request),'image');
          changeFrame(shot,id,'generated',job.request);
          job.reviewImage=id;persist(w);
        }
        ensure(shot.keyframe?.image===job.reviewImage,'short_video_changed');
        await examine(w,lib,i);
      }else if(job.kind==='pickups'){
        const shot=selectedShot(w,i),item=job.items[job.position];
        job.label='补拍 '+(i+1)+' · '+shot.title;
        if(!item.anchor){item.anchor=await anchor(w,lib,item,signal);persist(w);}
        if(!item.media){
          item.media=await renderItem(w,lib,pickupSpec(item,!!job.receipt&&!job.cleanPrompts),'video');persist(w);
        }
        const raw=w.assets[item.media].raw,sourceDuration=await durationOf(lib.get(raw||item.media),signal);
        shot.insert={...item,raw,sourceDuration,span:Math.min(sourceDuration,item.duration*2.4)};
        delete shot.timingPlan;delete shot.textRepair;if(shot.fixText){delete shot.fixText;delete shot.useEmbedded;}
      }else if(job.kind==='inspect'){
        const shot=selectedShot(w,i);
        job.label='复核镜头 '+(i+1)+' · '+shot.title;persist(w);
        await inspectShot(w,lib,shot,job);
      }else if(job.kind==='candidate'||job.kind==='looks'){
        const look=requireLook(w,i);
        job.label=look.name;
        const request=job.request||'';
        if(!job.reviewImage){
          const image=await renderItem(w,lib,{prompt:imagePrompt(w,i,request),references:look.image?[look.image]:[]},'image');
          if(job.kind==='candidate')w.candidate={key:i,image,request};
          else applyImage(w,i,{image});
          job.reviewImage=image;persist(w);
        }
        if(visual.enabled(w))await visual.one(w,lib,{kind:'look',key:i,image:job.reviewImage});
      }else{
        const shot=w.board.shots[i];
        job.label='镜头 '+(i+1)+' · '+shot.title;
        if(shot.method==='source'){
          shot.media=w.brief.files.find(f=>f.number===null).id;
          lib.get(shot.media);
        }else if(['still','motion'].includes(shot.method)){
          const frame=frameFor(w.board,i)??w.board.looks.scene;
          shot.media=frame.image;lib.get(shot.media);
        }else{
          if(!shot.media){
            shot.media=await renderItem(w,lib,shotSpec(w,i),'video');
            shot.raw=w.assets[shot.media].raw;
            persist(w);
          }
          job.label='本地审片 · 镜头 '+(i+1);persist(w);
          await inspectShot(w,lib,shot,{});
        }
      }
      delete job.reviewImage;
      job.position++;persist(w);
    }
    if(job.kind==='pickups'&&job.repair)w.pendingRepair={...job.repair,request:job.request};
    if(job.kind==='compose')await review(w,lib);
    else w.stage=job.kind==='frames'?'shots':['shots','pickups','inspect'].includes(job.kind)?'chat':'looks';
  }
  async function inspectShot(w,lib,s,job){
    const source=lib.get(s.raw||s.media);
    const withVisual=job.kind==='inspect'?job.visual===true:visual.enabled(w);
    try{
      // A prior automatic trim must not become a manual trim on the next inspection.
      const shot=s.manualOffset?s:{...s,offset:0};
      const retainAsr=audioSource=>job.kind==='inspect'&&s.audit?.audioSource==='asr'&&audioSource!=='asr';
      let sampled;
      let report=await audit({path:source.path,sha256:source.sha256,signature:source.signature,shot,signal,
        reviewVisual:withVisual?((range,audioSource)=>{
          // Reinspect what will actually be cut. A fallback VAD estimate
          // must not move the samples while preserving the previous ASR clock.
          sampled=retainAsr(audioSource??(job.asr?'asr':undefined))?sourceWindow(s):range;
          return visual.request(w,lib,{kind:'shot',asset:source,start:sampled.start,end:sampled.end,
            brief:[s.visual||s.prompt,s.actions?.join('，')].filter(Boolean).join('。').slice(0,3900)},!!job.visual);
        }):undefined,
        asr:job.asr===true});
      if(job.visual&&!report.visualChecked)report.warnings.push('未能完成画面检查，请手动核对。');
      if(s.audit&&job.kind==='inspect'){
        const prev=s.audit;
        if(!report.sourceDuration&&prev.sourceDuration){
          prev.warnings=[...new Set([...prev.warnings,...report.warnings])];
          return;
        }
        const retained=retainAsr(report.audioSource);
        if(retained)
          for(const k of ['audioSource','timingSource','transcriptMatched','cues','offset','audioStart','audioEnd'])report[k]=prev[k];
        if(sampled){
          const {start,end}=sourceWindow(s,report);
          const matches=Math.abs(start-sampled.start)<1e-6&&Math.abs(end-sampled.end)<1e-6;
          if(!matches||retained)
            report=mergeShotVisual({...s,audit:report},matches?report.visualReview:undefined);
        }
        carryWindowReviews(s,report);
        if(!withVisual&&!report.visualChecked&&prev.visualReview&&sameReviewWindow(s,report)){
          report.warnings=[...new Set([...report.warnings.filter(v=>!report.visualWarnings?.includes(v)),...prev.visualWarnings??[]])];
          report.visualWarnings=prev.visualWarnings;
          for(const k of ['visualChecked','visualReview','duplicates','burnIn','missing','repairs','embeddedText','embeddedKinds','physicalText','captionCandidates'])
            report[k]=prev[k]??report[k];
        }
        const regions=r=>[r.offset,r.audioStart,r.audioEnd,r.repairs?.length?r.repairs:r.captionCandidates];
        if(s.textRepair&&digest(regions(report))!==digest(regions(prev)))delete s.textRepair;
        if(s.fixText&&digest(regions(report))!==digest(regions(prev))){
          delete s.fixText;delete s.useEmbedded;
          report.warnings.push('本次检测的修复区域或时码有变化，请重新确认片内文字。');
        }
      }
      s.audit=report;
    }catch(e){
      signal.throwIfAborted();if(['project_asset_changed','project_state_changed','short_video_changed'].includes(e.message))throw e;
      s.audit??={warnings:[],missing:[],cues:[],offset:s.offset||0};
      s.audit.warnings=[...new Set([...s.audit.warnings,'自动审片未完成，请复核原片后再合成。'])];
    }
    lib.get(source.id);
    if(!s.manualOffset&&Number.isFinite(s.audit.offset))s.offset=s.audit.offset;
  }
  async function soundtrack(w){
    const j=w.job,projectId=w.projectId;
    const total=lengthOf(w.board.shots);
    if(!w.score||w.score.seconds<total||w.score.branch!==w.branch){
      j.label='自动配乐';
      if(!j.musicAction){
        const info=music.state({projectId});
        j.musicAction={action:'generate',actionId:randomUUID(),revision:info.revision,expectedProject:j.expectedProject,
          prompt:'为以下短片创作原创纯器乐背景音乐，避免人声，给对白留出空间。'+w.direction.synopsis,
          lyrics:'[Instrumental]',seconds:Math.max(total,10),seed:Math.floor(Math.random()*2147483647)};
        persist(w);
      }
      const request=j.musicAction;
      let receipt=lookup(ops,'music-action-'+digestMusic(request.actionId));
      if(!receipt){
        request.expectedProject=j.expectedProject;
        await music.action(request);
        receipt=lookup(ops,'music-action-'+digestMusic(request.actionId));
      }
      for(;;){
        signal.throwIfAborted();
        const state=music.state({projectId});
        const track=state.versions.find(v=>v.id===receipt?.jobId);
        ensure(track,'music_unavailable');
        if(track.status==='succeeded'){
          w.score={projectId,branch:w.branch,id:track.id,sha256:track.sha256,seconds:track.seconds};
          delete j.musicAction;persist(w);break;
        }
        if(j.resumeMusic){
          delete j.resumeMusic;persist(w);
          if(track.status==='paused'){
            await music.action({action:'resume',id:track.id,actionId:randomUUID(),revision:state.revision,expectedProject:j.expectedProject});
            continue;
          }
        }
        if(track.status==='paused')throw Object.assign(Error('short_video_music_paused'),{reason:track.error});
        if(track.status==='failed'){delete j.musicAction;throw Object.assign(Error('short_video_music_failed'),{reason:track.error});}
        await delay(1500,undefined,{signal});
      }
    }
    return music.media(w.score&&{projectId,id:w.score.id,sha256:w.score.sha256}).path;
  }
  // Files belong to this attempt's UUID. Reuse earlier video assets, but
  // save genuine SRT / cover changes independently of the video digest.
  function finishFiles(w,lib,previous,output,result,started){
    const j=w.job,stem=output.slice(0,-4);
    const change=j.check&&!j.check.focused?j.check:{};
    const prior=lib.get(previous.video);
    if(previous.clean)lib.get(previous.clean);
    function retain(path,suffix,type,existing,requested){
      const old=existing&&lib.get(existing);
      if(!path)return existing;
      ensure(path===stem+suffix,'short_video_media_changed');
      const next=lib.record(path,type);
      if(requested&&lib.get(next).sha256!==old?.sha256)return next;
      unlinkSync(lib.get(next).path);delete w.assets[next];
      return existing;
    }
    const subtitles=retain(result.subtitlePath,'.srt','application/x-subrip',previous.subtitles,change.subtitles);
    const cover=retain(result.coverPath,'.jpg','image/jpeg',previous.cover,change.cover);
    retain(result.cleanPath,'.clean.mp4','video/mp4');
    retain(result.path,'.mp4','video/mp4');
    const attachments={base:previous.number,subtitles:subtitles!==previous.subtitles,cover:cover!==previous.cover};
    w.stage='chat';
    if(!attachments.subtitles&&!attachments.cover){
      const same=w.versions.find(v=>w.assets[v.video]?.sha256===prior.sha256);
      w.lastCheck={status:'duplicate',base:w.currentVersion,sameAs:same.number};
      return;
    }
    // Never inherit finalization or a successful picture check from the old edition.
    const {width,height,seconds,video,clean,decisions}=previous;
    w.versions.push({number:w.versions.length+1,attachments,video,clean,subtitles,cover,width,height,seconds,
      fps:previous.fps??30,coverAt:w.coverAt,decisions:structuredClone(decisions),
      timings:structuredClone(w.timings||[]),composeMs:Date.now()-started,request:j.request,createdAt:Date.now(),
      captions:w.captions,music:w.music,score:w.score,brief:w.brief,research:w.research,
      ...branchData(w),branch:w.branch});
    w.currentVersion=w.versions.length;
  }
  async function reviewFiles(w,lib){
    const {check}=w.job,previous=w.versions.find(v=>v.number===check.base);
    ensure(previous&&previous.number===w.currentVersion&&!check.focused,'short_video_changed');
    lib.get(previous.video);
    const started=Date.now(),fps=previous.fps??30;
    const shots=w.board.shots.map(s=>timelineShot(s,lib,fps));
    const output=lib.newFile(randomUUID(),'.mp4');
    const result=check.cover?await compose({home,output,shots,ratio:w.brief.ratio,quality:w.brief.quality,
      captions:false,signal,fps,coverAt:w.coverAt,coverOnly:true}):{};
    lib.check();
    if(check.subtitles){
      const path=output.slice(0,-4)+'.srt';
      if(!result.subtitlePath)writeFileSync(path,subtitleDocument(shots,w.brief.ratio,fps),{flag:'wx',mode:0o600});
      result.subtitlePath??=path;
    }
    finishFiles(w,lib,previous,output,result,started);
  }
  async function review(w,lib){
    const j=w.job;
    validateActions(w,j.check);
    if(j.check?.filesOnly)return reviewFiles(w,lib);
    j.label='核对原片与后期字幕';
    const indices=await checkOverlaySources(w,lib,inspectText??visual.inspect(w,lib),signal);
    if(indices.length){
      w.lastCheck={status:'inspect',indices};w.stage='chat';return;
    }
    const musicPath=w.music?await soundtrack(w):undefined;
    j.label='合成审阅版';persist(w);
    const fps=w.fps??24;
    const shots=w.board.shots.map(s=>timelineShot(s,lib,fps));
    const started=Date.now();
    const output=lib.newFile(randomUUID(),'.mp4');
    const result=await compose({home,output,shots,ratio:w.brief.ratio,quality:w.brief.quality,captions:w.captions,musicPath,signal,normalizeAudio:true,recordDecisions:true,fps,dual:w.captions||hasOverlays(shots,w.captions),coverAt:w.coverAt});
    lib.check();
    const video=lib.record(output,'video/mp4');
    const after=lib.get(video);
    const matches=v=>w.assets[v.video]?.sha256===after.sha256;
    const same=w.versions.find(v=>v.number===w.currentVersion&&matches(v))??w.versions.find(matches);
    if(same){
      lib.get(same.video);
      unlinkSync(lib.get(video).path);delete w.assets[video];
      return finishFiles(w,lib,same,output,{...result,path:undefined},started);
    }
    j.label='核对修改时段与镜头边界';persist(w);
    const verification=await verifyComposition(w,lib,after,j.check,compareFrames,signal,result.decisions,visual.enabled(w)?visual.repairReview(w,lib):undefined);
    const subtitles=lib.record(result.subtitlePath,'application/x-subrip');
    const cover=lib.record(result.coverPath,'image/jpeg'),clean=result.cleanPath?lib.record(result.cleanPath,'video/mp4'):undefined;
    w.versions.push({number:w.versions.length+1,verification,video,clean,subtitles,cover,fps,coverAt:w.coverAt,decisions:result.decisions,timings:structuredClone(w.timings||[]),composeMs:Date.now()-started,width:result.width,height:result.height,seconds:result.seconds,
      request:j.request,createdAt:Date.now(),captions:w.captions,music:w.music,score:w.score,brief:w.brief,research:w.research,
      ...branchData(w),branch:w.branch});
    w.currentVersion=w.versions.length;w.stage='chat';
  }
  async function run(w,lib){
    try{
      if(w.job.kind==='visualReview')await visual.run(w,lib);
      else if(mediaWork.has(w.job.kind)||['inspect','insertFile'].includes(w.job.kind))await produce(w,lib);
      else await planning(w,lib);
      signal.throwIfAborted();
      if(w.status==='running'){w.status='ready';delete w.job;}
    }catch(e){
      if(signal.aborted)return;
      if(w.job.kind==='research'){
        w.job.canSkipVideo=false;
        browsers.get(w.projectId)?.abort();
      }
      const code=w.error=errorName(e);
      if(Object.hasOwn(sparkErrors,e.reason)||['bailian_credentials_unavailable','happywan_credentials','spark_veda_oom','spark_image_output_empty',
        'spark_frame_size','spark_frame_result','spark_image_capabilities_unavailable',
        'video_credentials_unavailable','seedance_credentials','seedance_submit_unconfirmed','seedance_first_frame',
        'seedance_reference_rejected'].includes(e.reason))w.job.reason=e.reason;
      if(['short_video_frame_unknown','short_video_frame_text'].includes(code)&&!w.job.receipt?.video){
        // A generated still may already have its own receipt. It must never
        // turn into a video submission, including when the app restarts.
        if(w.job.kind!=='pickups'&&!w.job.frameHold)w.stage='shots';
        if(w.job.receipt&&w.job.outputId)w.receipts[w.job.outputId]=w.job.receipt;
        delete w.job.receipt;delete w.job.outputId;delete w.job.itemStartedAt;
        w.status='failed';
      }else if(code==='short_video_media_unconfirmed'||w.job.receipt&&['short_video_media_changed','short_video_media_invalid'].includes(code))w.status='unconfirmed';
      else if(code==='short_video_media_pending'||code==='short_video_music_paused')w.status='paused';
      else if(w.job.outputId&&!w.job.receipt&&!['short_video_media_invalid','short_video_media_failed'].includes(code)){
        w.status='unconfirmed';w.error='short_video_media_unconfirmed';
      }
      else if(w.job.receipt&&code!=='short_video_media_failed')w.status='paused';
      else{
        w.status='failed';
        if(w.job.outputId){
          if(w.job.receipt)w.receipts[w.job.outputId]=w.job.receipt;
          delete w.job.outputId;delete w.job.receipt;delete w.job.itemStartedAt;
        }
      }
    }
    persist(w);
    events?.publish('delivery.updated',{projectId:w.projectId});
  }
  function start(w,lib){
    const promise=run(w,lib).catch(()=>{/* Storage failure: retain the last durable reservation. */})
      .finally(()=>workers.delete(w.projectId));
    workers.set(w.projectId,{w,promise});
  }
  function action(b,documents){
    signal.throwIfAborted();
    ensure(b.expectedProject&&Number.isSafeInteger(b.revision));
    const {projectId,focus}=projects.validateExpected(b.expectedProject);
    ensure(focus==='work','project_state_changed');
    const receipt={id:'short-video-action-'+digest(identifier(b.actionId)),projectId,kind:'short_video_action',
      fingerprint:digest(b)};
    const old=lookup(ops,receipt.id);
    if(old){ensure(old.fingerprint===receipt.fingerprint,'short_video_changed');return state({projectId});}
    const current=read(projectId);
    // A progress update can race the skip button. Only tolerate a revision
    // from the same active browser session, never a prior/retried job.
    const skip=b.action==='skipVideo'&&current?.job?.canSkipVideo&&b.revision>=current.job.browserRevision&&b.revision<=current.revision;
    ensure((current?.revision??0)===b.revision||skip,'short_video_changed');
    // Re-check project selection, revision and action receipts after async I/O.
    const pending=current&&remount.restore(current);
    if(pending)return pending.then(()=>action(b,documents));
    const binding=projectBinding(projects,projectId,current);
    const data=current??{...binding,projectId,id:rowId(projectId),kind:'short_video',revision:0,status:'ready',createdAt:Date.now(),
      stage:'brief',groups:[],savedBoards:{},history:[],assets:{},versions:[],receipts:{},captions:true,music:false};
    ensure(current||b.action==='research');
    if(b.action==='revealExport'){
      const saved=current.versions.find(v=>v.number===b.number)?.saved;
      ensure(saved?.mp4&&documents,'short_video_export_unavailable');
      // Resolve the verified export of this version, never a path supplied by the page.
      const file=materialLibrary(projects,current).get(saved.mp4);
      return documents.open({id:'short-video-reveal-'+digest(b.actionId),path:file.path},{
        selectContext:false,allowVideo:true,reveal:true,deliveryVersion:JSON.stringify([projectId,b.number,file.sha256])
      }).then(result=>{
        ensure(result.status==='dispatched','short_video_export_unavailable');
        return state({projectId});
      });
    }
    const worker=workers.get(projectId);
    if(b.action==='skipVideo'){
      const browser=browsers.get(projectId);
      ensure(skip&&worker&&browser&&worker.w.job?.canSkipVideo&&data.status==='running'&&data.job.kind==='research');
      const job=worker.w.job;
      job.skipVideo=true;job.canSkipVideo=false;job.label='正在跳过视频观察';
      projects.store.transaction(()=>{persist(worker.w);ops.put(receipt);});
      browser.abort();return state({projectId});
    }
    if(b.action==='pause'){
      ensure(worker&&data.status==='running'&&['looks','shots','frames','pickups','inspect','visualReview'].includes(data.job?.kind));
      worker.w.job.stop=true;
      if(data.job.kind==='visualReview')visual.stop(projectId);
      projects.store.transaction(()=>{persist(worker.w);ops.put(receipt);});
      return state({projectId});
    }
    ensure(!worker,'short_video_busy');
    const lib=materialLibrary(projects,data);
    const explicitReview=b.action==='visualReview'||b.action==='visualAuto'&&b.enabled||
      b.action==='inspect'&&b.visual||b.action==='resume'&&data.job?.kind==='inspect'&&data.job.visual;
    if(explicitReview&&modelContext.models&&(modelContext.readVisual||modelContext.readNative))
      ensure(b.allowAnalysis===true&&visual.name()&&b.expectedVisualModel===visual.modelKey(),'short_video_analysis_permission');
    prepare(data,b,lib);
    if(data.status==='running'&&researchImages(data)&&modelContext.models&&modelContext.readNative){
      // Starting or explicitly retrying research authorizes this request
      // only. Text-only models can still use numbered references as labels.
      data.job.authorizedImages=!!visual.name();
      if(data.job.authorizedImages)ensure(b.allowAnalysis===true&&b.expectedVisualModel===visual.modelKey(),
        'short_video_analysis_permission');
    }
    if(visual.enabled(data)&&!data.job&&data.board){
      const targets=[];
      if(['replace','restoreImage'].includes(b.action)){
        const item=requireLook(data,b.key);
        if(item.image&&!item.visualReview)targets.push({kind:'look',key:b.key,image:item.image});
      }
      if(['frameUpload','frameRestore'].includes(b.action))
        targets.push({kind:'frame',index:b.index,image:selectedShot(data,b.index).keyframe.image});
      if(targets.length)queue(data,'visualReview',{queue:targets,cacheOnly:['restoreImage','frameRestore'].includes(b.action)});
    }
    if(data.job){
      data.job.expectedProject=b.expectedProject;
      data.job.visualModel=visual.modelKey();
    }
    projects.store.transaction(()=>{persist(data);ops.put(receipt);});
    if(data.status==='running')start(data,lib);
    return state({projectId});
  }
  async function close(){
    controller.abort();
    await remount.close();
    await Promise.allSettled([...workers.values()].map(v=>v.promise));
  }
  return {action,state,media,feedback,recover,close};
}

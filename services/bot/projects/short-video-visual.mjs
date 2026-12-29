/** A review never reserves a generation. Targets are resolved on the host. */
import {supportsChatImages} from '../../agent/chat-vision.mjs';
import {reviewVisualMedia} from '../images/visual-review.mjs';
import {digest,ensure,requireLook,shotLooks} from './short-video-model.mjs';
import {selectedShot} from './short-video-assembly.mjs';
import {mergeShotVisual,reviewedText} from './short-video-audit-vision.mjs';
import {reviewedWindows} from './short-video-overlays.mjs';
import {recheckRepair} from './short-video-repair.mjs';
import {cleanVisual} from './short-video-script.mjs';

const current=w=>w.versions.find(v=>v.number===w.currentVersion);
const identity=f=>[f.id,f.sha256,f.type,f.start,f.end];
const missing=reason=>({status:'uncertain',checked:false,embeddedText:'unknown',issues:[],reason,suggestion:'',regions:[]});
const label=({kind,index,key})=>kind==='look'?'定妆 · '+key:'第 '+(index+1)+' 镜 · '+({frame:'首帧',shot:'原片',repair:'修复前后'})[kind];
// Match the preview sampler's microsecond clock across timeline/clip conversions.
const clock=t=>t==null?null:Math.round(t*1e6);
const scope=({kind,asset,refs=[],brief,start,end,textOnly})=>digest(['visual/1',kind,identity(asset),refs.map(identity),brief,clock(start),clock(end),textOnly]);
const textCheck=({kind,asset,start,end})=>({kind,asset,start,end,textOnly:true,
  brief:'按可见证据核对画面中的叠字、同画面重复和实物字。'});
const linked=({status,checked,embeddedText})=>status==='accepted'||(status==='passed'&&checked===true&&embeddedText==='clear');
const consent='short_video_analysis_permission';
const changed='short_video_changed';

function inputFor(w,lib,target){
  const input=targetMedia(w,lib,target);
  return target.textOnly?textCheck(input):input;
}
function lookSlot(w,key,image){
  if(w.candidate?.key===key&&w.candidate.image===image)return w.candidate;
  const item=requireLook(w,key);
  ensure(item.image===image,changed);
  return item;
}
function targetMedia(w,lib,{kind,index,key,image,start:from,end:to,textOnly}){
  ensure(w.board&&image);
  if(kind==='look'){
    const look=requireLook(w,key),item=lookSlot(w,key,image);
    const refs=item===w.candidate&&look.image?[lib.get(look.image)]:[];
    return {kind,asset:lib.get(image),refs,brief:[look.name,look.description,item.request].filter(Boolean).join('。').slice(0,3900)};
  }
  ensure(kind==='shot'||kind==='frame');
  const s=selectedShot(w,index),frame=kind==='frame';
  ensure(image===(frame?s.keyframe?.image:s.media),changed);
  const asset=lib.get(frame?image:s.raw||image);
  ensure(frame?asset.type.startsWith('image/'):asset.type.startsWith('video/'));
  if(!frame&&s.raw)lib.get(image);
  const refs=frame&&!textOnly?[...new Set(shotLooks(w.board,index).map(l=>l.image).filter(id=>id&&id!==image))].map(lib.get):[];
  const brief=[cleanVisual(s.visual||s.prompt||''),frame?s.keyframe.request:s.actions?.join('，')].filter(Boolean).join('。').slice(0,3900);
  if(frame)return {kind,asset,refs,brief};
  const start=s.manualOffset?s.offset??0:s.audit?.audioStart??s.audit?.offset??s.offset??0;
  const end=Math.min(s.audit?.sourceDuration??Infinity,(!s.manualOffset&&s.audit?.audioEnd)||start+s.seconds);
  if(from!==undefined||to!==undefined){
    ensure(Number.isFinite(from)&&Number.isFinite(to)&&from>=0&&to-from>=.04&&to<=s.seconds);
    const span=(end-start)/s.seconds;
    return {kind,asset,brief,start:start+span*from,end:start+span*to};
  }
  return {kind,asset,brief,start,end};
}

function repairPair(w,lib,{image,index}){
  const active=current(w),v=active?.verification;
  const base=w.versions.find(old=>old.number===v?.base);
  const task=v?.tasks?.find(t=>t.index===index);
  ensure(image&&active?.video===image&&base&&task?.reviewScope&&Number.isInteger(index),changed);
  return {active,task,before:lib.get(base.video),after:lib.get(image)};
}
function targetsFor(w,lib,targets){
  ensure(Array.isArray(targets)&&targets.length>0&&targets.length<=64);
  const seen=new Set();
  return targets.map(row=>{
    ensure(row&&typeof row==='object');
    const {kind,index,key,image}=row;
    const target=kind==='look'?{kind,key,image}:{kind,index,image};
    if(row.textOnly===true){
      ensure(kind==='shot'||kind==='frame');
      target.textOnly=true;
    }
    if(row.start!==undefined||row.end!==undefined){
      ensure(kind==='shot');
      target.start=row.start;target.end=row.end;
    }
    const id=JSON.stringify([kind,target.index??target.key]);
    ensure(!seen.has(id));seen.add(id);
    if(kind==='repair')repairPair(w,lib,target);else inputFor(w,lib,target);
    return target;
  });
}

function assign(w,target,result){
  const {kind,index,key}=target;
  if(kind==='look')lookSlot(w,key,target.image).visualReview=result;
  else if(kind==='frame'){
    const f=selectedShot(w,index).keyframe;
    f.visualReview=result;
    f.textStatus=linked(result)?'clear':reviewedText(result)==='present'?'present':'unknown';
  }else if(kind==='shot'){
    const s=selectedShot(w,index);
    if(target.start!==undefined){
      const audit=s.audit??={offset:s.offset??0,cues:[],warnings:[],embeddedText:'unknown'};
      audit.windowReview=result;
      audit.windowStart=target.start;audit.windowEnd=target.end;
      return;
    }
    if(result.status==='accepted'){
      // Approval to keep this clip is not permission to burn in more text.
      s.audit??={offset:s.offset??0,cues:[],warnings:[],embeddedText:'unknown'};
      s.audit.visualReview={...s.audit.visualReview,...result,embeddedText:s.audit.embeddedText??'unknown'};
      return;
    }
    const next=mergeShotVisual(s,result);
    if(s.fixText&&digest(next.captionCandidates)!==digest(s.audit?.captionCandidates)){
      delete s.fixText;delete s.useEmbedded;
      next.warnings.push('文字位置已变化，请重新核对修复区域。');
    }
    s.audit=next;
    if(w.lastCheck?.status==='inspect'&&reviewedText(result)==='clear'&&!s.insert&&!s.timingPlan&&!reviewedWindows(s).length){
      w.lastCheck.indices=w.lastCheck.indices.filter(i=>i!==index);
      if(!w.lastCheck.indices.length)delete w.lastCheck;
    }
  }
}

export function createVisualWorkflow({modelContext,projects,signal,persist,queue,reviewMedia=reviewVisualMedia}){
  const pending=new Map();
  function provider(){
    try{return modelContext.models?.activeRef();}catch{return undefined;}
  }
  function name(){
    const ref=provider();
    return ref&&supportsChatImages(ref)&&/^[\w][\w.:/-]{0,199}$/u.test(ref.model??'')?ref.model:null;
  }
  const modelKey=()=>digest(provider()??null);
  const enabled=w=>!!w.visualAuto&&w.visualAuto===modelKey()&&!!name();
  function prepare(w,b,lib){
    if(b.expectedVisualModel!==undefined&&b.allowAnalysis===true)ensure(b.expectedVisualModel===modelKey(),consent);
    if(b.action==='visualAuto'){
      ensure(typeof b.enabled==='boolean');
      if(b.enabled)ensure(b.allowAnalysis===true&&name(),consent);
      w.visualAuto=b.enabled?modelKey():false;return true;
    }
    if(!['visualReview','acceptVisual'].includes(b.action))return false;
    const targets=targetsFor(w,lib,b.targets);
    if(b.action==='acceptVisual'){
      ensure(!targets.some(t=>t.start!==undefined||t.textOnly));
      ensure(b.confirmed===true,'short_video_confirmation');
      for(const t of targets){
        const result={status:'accepted',checked:false,reason:'已人工确认可用。',suggestion:'',issues:[]};
        if(t.kind==='repair'){
          const {task}=repairPair(w,lib,t);
          // Do not promote objective verification or alter the exported file.
          task.visualReview={...task.visualReview,...result};
        }else assign(w,t,{...result,binding:scope(inputFor(w,lib,t))});
      }
    }else{
      ensure(b.allowAnalysis===true&&name(),consent);
      queue(w,'visualReview',{queue:targets,explicit:true});
    }
    return true;
  }
  function armed(w){
    return enabled(w)||w.job?.kind==='visualReview'&&w.job.explicit||w.job?.visual===true;
  }
  function validate(w,lib){
    signal.throwIfAborted();
    lib.check();
    ensure(w.job&&!w.job.stop&&w.job.visualModel===modelKey(),changed);
    const state=projects.validateExpected(w.job.expectedProject);
    ensure(state.projectId===w.projectId&&state.focus==='work','project_state_changed');
  }
  async function request(w,lib,input,force=false){
    const binding=scope(input),key=digest([binding,modelKey()]);
    const cached=w.visualCache?.[key];
    const checkFiles=()=>{
      for(const item of [input.asset,...input.refs??[]])if(item.id){
        const own=lib.get(item.id);
        ensure(item.sha256===own.sha256&&item.path===own.path,'project_asset_changed');
      }
    };
    checkFiles();
    if(!force&&cached)return cached;
    if(w.job?.cacheOnly)return {...missing('此历史素材尚无可复用的审阅结果，可手动审阅或确认。'),binding};
    if(!armed(w))return {...missing('未开启自动视觉审阅，可手动审阅或确认。'),binding};
    const cancel=new AbortController();
    const inner=AbortSignal.any([signal,cancel.signal]);
    const verify=()=>{inner.throwIfAborted();validate(w,lib);checkFiles();};
    verify();
    pending.set(w.projectId,cancel);
    let result;
    try{
      result=await reviewMedia({...input,allowReview:true,allowVision:true,signal:inner,verify,providerRef:provider(),
        readNative:modelContext.readVisual??modelContext.readNative});
    }catch(e){
      if(e.message==='project_asset_changed')throw e;
    }finally{pending.delete(w.projectId);}
    if(w.job.stop)return missing('审阅已停止。');
    verify();
    if(!['passed','failed','uncertain'].includes(result?.status))result=missing('未能完成模型审阅，请人工复核。');
    const value={...result,binding,modelBinding:modelKey(),...(input.textOnly?{textOnly:true}:{})};
    const cache=w.visualCache??={};
    delete cache[key];
    if(result.checked===true&&result.status!=='uncertain'){
      cache[key]=value;
      if(Object.keys(cache).length>128)delete cache[Object.keys(cache)[0]];
    }
    return value;
  }
  const repairReview=(w,lib,force=false)=>({before,after,start,end,beforeStart,beforeEnd,brief})=>
    request(w,lib,{kind:'repair',asset:after,refs:[{...before,start:beforeStart,end:beforeEnd}],start,end,brief},force);
  async function one(w,lib,t,force=false){
    if(t.kind==='repair'){
      const {active,before,after}=repairPair(w,lib,t);
      const updated=await recheckRepair({verification:active.verification,index:t.index,before,after,signal,
        reviewVisual:repairReview(w,lib,force)});
      if(!w.job.stop){validate(w,lib);active.verification=updated;}
      return;
    }
    const input=inputFor(w,lib,t),binding=scope(input);
    const old=t.kind==='frame'?selectedShot(w,t.index).keyframe.visualReview:
      t.kind==='look'?lookSlot(w,t.key,t.image).visualReview:undefined;
    if(!force&&old?.textOnly&&old.binding===scope(textCheck(input))&&old.modelBinding===modelKey())return old;
    if(!force&&old?.binding===binding&&(old.status==='accepted'||old.checked&&old.modelBinding===modelKey()))return old;
    const review=await request(w,lib,input,force);
    if(!w.job.stop){
      ensure(binding===scope(inputFor(w,lib,t)),changed);
      assign(w,t,review);
    }
    return review;
  }
  async function run(w,lib){
    const j=w.job;
    while(j.position<j.queue.length&&!j.stop){
      const t=j.queue[j.position];
      j.label='视觉审阅 · '+label(t);persist(w);
      await one(w,lib,t,!!j.explicit);
      if(!j.stop){j.position++;persist(w);}
    }
  }
  function inspect(w,lib){
    return async({index,asset,start,end,shot})=>{
      const frame=asset.type.startsWith('image/');
      const t={kind:frame?'frame':'shot',index,image:frame?asset.id:shot.media};
      const main=frame?shot.keyframe?.image===asset.id:(shot.raw||shot.media)===asset.id;
      const input=main?inputFor(w,lib,t):{kind:t.kind,asset,brief:''};
      if(!frame)Object.assign(input,{start,end});
      const prev=frame?shot.keyframe?.visualReview:shot.audit?.visualReview;
      if(frame&&main&&prev?.status==='accepted'&&prev.binding===scope(input))return {status:'clear',regions:[]};
      const text=textCheck(input);
      const last=frame?prev:shot.audit?.windowReview?.binding===scope(text)?shot.audit.windowReview:prev;
      const result=last?.textOnly&&last.binding===scope(text)&&last.modelBinding===modelKey()?
        last:await request(w,lib,input);
      return {status:reviewedText(result),regions:result.regions??[],visualReview:result};
    };
  }
  return {enabled,name,prepare,modelKey,one,request,run,repairReview,inspect,stop:id=>pending.get(id)?.abort()};
}

// A draft never authorizes vision or generation. It records user input,
// original attachment identities and the last explicitly chosen canvas.
import {randomUUID} from 'node:crypto';
import {validSparkSource} from './ai-edit-spec.mjs';
import {h3Quality,sameRatio} from './h3-native.mjs';
import {socialOptions,socialSizes,sensitiveBrief} from './social-image-spec.mjs';
import {excludedSocialSource} from './social-image-target.mjs';
import {arkCanvases,chatFrame,requestedDimensions,requestedProvider,requestedQuality,staticModels} from './static-image-spec.mjs';

const check=(ok,code='image_plan_changed')=>{if(!ok)throw Error(code);};
const sizes=options=>options.map(o=>o.size);
const names=Object.keys(socialSizes);
const roleNote='当前模型不能独立引用这张角色图。可授权看图提取描述，核对后按文字重绘，或上传与目标画幅同比例的原图。';

// Both the model context and executable continuation must agree on scope.
export const ordinaryImageTurn=t=>t?.binding?.focus==='work'&&!!t.projectId&&t.binding.projectId===t.projectId&&
  ['web','text','voice'].includes(t.source)&&!t.shortVideoRef&&!t.computerOnly&&!t.networkResume&&
  !t.detached&&!t.continuationOf&&!t.deliveryRef&&!t.filmShot;

export function draftable(row){
  return row?.operation==='image_generate'&&!row.imagePlan?.sourceId&&!row.generation?.taskId&&!row.artifact&&
    (row.status==='awaiting_confirmation'||row.status==='failed'&&
      (row.imagePlan?.draft===true||row.phase==='planning'&&row.imagePlan?.canRetry===true));
}

export function validBrief(text){
  check(typeof text==='string'&&!!text.trim()&&text.length<=4000&&!sensitiveBrief.test(text),'invalid_image_arguments');
  check(!excludedSocialSource(text),'image_authorization_required');
  return text.trim();
}
export function forgetConsent(slot){
  for(const key of ['allowVision','allowReview','expected','report','description','contextId','skillVersion'])delete slot[key];
  slot.planRevision=randomUUID();
  slot.draft=true;
  slot.sizes=[];slot.editSizes=[];slot.redrawSizes=[];slot.referenceSizes=[];slot.autoSizes=[];
  delete slot.reason;
}

export function offlineDraft(slot,pipeline){
  const provider=slot.route?.provider??requestedProvider(slot.text)??pipeline.preference().provider;
  slot.route={provider,model:staticModels[provider]};
  slot.method??=slot.refs.length?'edit':'create';
  forgetConsent(slot);
  slot.reason='草稿已保留，请重新检查图片模型和可用尺寸。';
}

function desired(text){
  const dims=requestedDimensions(text);
  const quality=requestedQuality(text,dims);
  const frame=dims.length?names.find(f=>dims.every(([w,h])=>sameRatio(w,h,socialSizes[f][0].join('x')))):undefined;
  return {frame,quality,invalid:quality===null||!!dims.length&&!frame};
}
// Editing the brief is a direct user action. Text-only changes should not
// reset a manually chosen canvas; explicit new dimensions override that part.
export function updateDraftBrief(slot,text){
  slot.text=validBrief(text);
  const prior=slot.want??{},next=desired(slot.text);
  slot.want={frame:next.frame??prior.frame,quality:next.quality??prior.quality,invalid:next.invalid};
  const userModel=requestedProvider(slot.text);
  if(userModel||slot.route.provider==='ambiguous')slot.route={provider:userModel??undefined};
}
function pick(options,want,original){
  if(want.invalid)return;
  const found=options.filter(o=>(!want.frame||o.frame===want.frame)&&(!want.quality||o.quality===want.quality));
  if(original&&!want.frame){
    const same=found.find(o=>sameRatio(original.width,original.height,o.size));
    if(same)return same;
  }
  return found.find(o=>o.frame==='3:4'&&o.quality==='1K')??found.find(o=>o.frame==='3:4')??found[0];
}

// Resolve from live advertised capabilities. A redraw uses only create
// slots; its visual sources must never enter the provider's edit envelope.
export async function evaluateDraft(slot,pipeline,{signal,guard,input,method,size}){
  const {refs,text}=slot;
  const target=slot.route?.provider;
  check(target!=='ambiguous','image_model_ambiguous');
  const route=pipeline.bind({text,provider:target,frozen:!!target});
  const ark=route.provider==='ark';
  const config=ark?null:await pipeline.config();
  const caps=ark?arkCanvases:config.h3Image;
  guard();signal.throwIfAborted();pipeline.assert(route);
  check(caps,config?.sparkError??'spark_image_capabilities_unavailable');
  const usable=refs.length&&refs.every(validSparkSource);
  const edit=usable?socialOptions(caps,refs):[];
  const reference=usable&&!ark?socialOptions(caps,refs,'reference'):[];
  const auto=reference.length?socialOptions(caps,refs,'auto'):[];
  const create=socialOptions(caps);
  const redraw=usable?create:[];
  // Explicit choices survive continuations. A proposed edit from the chat
  // tool is only a request to bind the source, never a trusted mode choice.
  const choice=method??slot.methodChoice;
  const fallback=refs.length&&!edit.length&&!reference.length&&!choice;
  const mode=choice??(!refs.length?'create':slot.poseChange&&slot.referenceChoice?.startsWith('original')&&reference.length?
    'reference':auto.length?'auto':fallback?'redraw':'edit');
  check(refs.length?['edit','auto','reference','redraw'].includes(mode):mode==='create','image_action_invalid');
  const options={edit,reference,auto,create,redraw}[mode];
  if(method)check(options.length);
  const want=slot.want??desired(text);
  if(!slot.want&&slot.previousFrame){
    want.frame??=slot.previousFrame.frame;
    want.quality??=slot.previousFrame.quality;
  }
  const supplied=size&&options.find(o=>o.size===size);
  if(size){
    check(supplied,'image_plan_changed');
    Object.assign(want,{quality:supplied.quality,frame:supplied.frame,invalid:false});
  }
  let selection;
  if(input&&mode!=='redraw'&&!slot.previousFrame){
    // Keep existing exact-size, historical-source and user-hint precedence.
    const {width,height,size}=input;
    selection=chatFrame(options,{text,refs,width,height,size,provider:route.provider});
    if(!selection&&refs.length&&(refs[0].slot||refs[0].operationId)&&!want.quality&&
       h3Quality(refs[0].width+'x'+refs[0].height)==='1K')want.quality='1K';
  }else selection=pick(options,want,mode==='auto'&&refs[0]);
  if(size)check(selection?.size===size);
  forgetConsent(slot);
  if(method)slot.methodChoice=method;
  slot.method=mode;
  slot.editSizes=sizes(edit);slot.redrawSizes=sizes(redraw);slot.sizes=sizes(options);
  slot.referenceSizes=sizes(reference);slot.autoSizes=sizes(auto);
  slot.route={...route,...selection};
  if(mode==='auto'||mode==='reference'||mode==='edit'&&reference.length)slot.route.referenceMode=mode;
  slot.want=selection?{frame:selection.frame,quality:selection.quality}:want;
  const unsupported=ark?'unsupported_seedream_size':'unsupported_spark_image_size';
  if(!selection){
    slot.reason=options.length?'当前画幅或清晰度无法使用，请选择可用尺寸后更新方案。':
      '当前模型没有匹配的原生尺寸，请刷新可用画幅或更换图片。';
    return unsupported;
  }
  if(mode==='redraw'){
    slot.reason=edit.length||reference.length?'将参考角色特征重新创作，保留原图文件。':roleNote;
    return fallback?unsupported:undefined;
  }
  slot.draft=false;
  return undefined;
}

export function sameAttachments(a,b){
  return !!a?.length&&a.length===b?.length&&a.every((f,i)=>f.sha256===b[i].sha256);
}

export function inheritDraft(slot,base,delta={}){
  const fresh=slot.refs;
  const changed=fresh.length&&!sameAttachments(fresh,base.refs);
  slot.sameImage=sameAttachments(fresh,base.refs);
  if(!fresh.length){
    slot.refs=base.refs.map(f=>{
      if(!f.attachment)return {...f};
      const {path,version,...original}=f;
      return {...original,sourceRequestId:f.sourceRequestId??base.requestId};
    });
    slot.history=base.history;
  }
  // Never replace the user's original action with a tool-generated prompt
  // or an anaphoric follow-up. Preserve intent across a new file binding.
  const change=delta.change?.trim();
  slot.text=validBrief(change&&change!==base.text?base.text+'\n本轮调整：'+change:base.text);
  const next=desired(slot.original);
  const old=base.want??(base.route?.frame?{frame:base.route.frame,quality:base.route.quality}:desired(base.text));
  slot.want={
    frame:next.frame??delta.ratio??old.frame,
    quality:next.quality??delta.quality??old.quality,
    invalid:next.invalid||old.invalid&&!delta.ratio&&!delta.quality&&!next.frame&&!next.quality,
  };
  slot.method=slot.refs.length?(changed?'edit':base.method??'edit'):'create';
  if(!changed&&base.methodChoice)slot.methodChoice=base.methodChoice;
  slot.route={provider:requestedProvider(slot.original)??base.route?.provider};
}

export async function interpretTurn({turn,drafts,signal,guard,pipeline}){
  const text=validBrief(turn.input);
  const attachments=(turn.images??[]).map(f=>({sameAs:drafts.filter(d=>d.refs.some(r=>r.sha256===f.sha256)).map(d=>d.operationId)}));
  let result;
  try{
    result=await pipeline.delta({text,drafts:drafts.map(d=>({operationId:d.operationId,text:d.text,
      ratio:d.want?.frame??d.route?.frame,quality:d.want?.quality??d.route?.quality,
      refCount:d.refs.length,historical:d.historical===true})),attachments,signal,verify:guard});
  }catch{/* An unavailable planner can only lead to a user choice. */}
  guard();signal.throwIfAborted();
  if(result?.intent==='new')return {intent:'new'};
  if(result?.intent==='continue'&&drafts.length===1&&drafts[0].operationId===result.operationId)return result;
  return {intent:'unclear'};
}

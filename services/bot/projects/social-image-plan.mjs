/** One tool-free creative brief per round. The host alone selects files, model and output geometry. */
import {createTextCompletion} from '../../agent/text-completion.mjs';
import {socialConfig,socialLooks,socialScenes} from '../images/social-image-spec.mjs';
import {assertImagePrompt,compileImagePlan} from './social-image-policy.mjs';
import {imageModelTimeoutMs} from './social-image-timing.mjs';

// Historic rounds store a direction index. Keep its original range for replays.
export const socialDirectionCount=8;
const looks=options=>['camera','tone','style'].flatMap(key=>options[key]?[socialLooks[key][options[key]]]:[]);

function parseLegacy(value,refCount){
  if(!value||typeof value!=='object'||!['create','reference','edit'].includes(value.intent)||
    !['none','preserve','add','remove'].includes(value.textMode)||
    Object.keys(value).some(key=>!['intent','textMode','visual'].includes(key)))return null;
  assertImagePrompt(value.visual,refCount);
  return value;
}

export function imageBrief(options){
  const {text,scene,frame,refCount,hint,count,bindings}=options;
  return {text,scene:socialScenes[scene],looks:looks(options),frame,refCount,hint,count,bindings,
    ...options.poseChange===true&&{poseChange:true}};
}

export async function planSocialImage(options){
  const {home,models,clientFactory,signal,refCount,history=[],hint}=options;
  signal?.throwIfAborted();
  try{
    const ref=options.providerRef??models?.activeRef();
    if(!ref)return null;
    const complete=createTextCompletion({getProvider:()=>models.resolveRef(ref),modelProviderHome:home,clientFactory});
    // Deliberately project only the user-facing fields. Do not pass file objects or executor receipts.
    const input={...imageBrief(options),
      history:hint==='create'?[]:history.slice(-6).map(({group,prompt,indices,selected})=>
        ({group,prompt:prompt.slice(0,360).toWellFormed(),indices,selected}))};
    const system=options.instructions??'根据输入需求输出一个图像创作方案 JSON，字段为 intent、textMode、visual。';
    const raw=await complete({system,text:JSON.stringify(input),signal:signal??AbortSignal.timeout(imageModelTimeoutMs),
      onModelRequest:options.onModelRequest});
    signal?.throwIfAborted();
    if(options.instructions)return raw;
    if(raw.length>6000)return null;
    return parseLegacy(JSON.parse(raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,'$1')),refCount);
  }catch(error){
    signal?.throwIfAborted();
    if(options.instructions)throw error;
    return null;
  }
}

// A submitted plan is authoritative. Only the separate direct-generation
// action uses the user's original text, with the same prompt safety checks.
export function socialImagePrompts(options){
  if(options.plan!=null)return compileImagePlan(options,options.plan);
  const {text,refCount=0,count=1}=options;
  if(!Number.isInteger(count)||count<1||count>socialConfig.maxCount||
    !Number.isInteger(refCount)||refCount<0||refCount>socialConfig.maxRefs)throw Error('parse');
  assertImagePrompt(text,refCount);
  return {intent:refCount?'edit':'create',textMode:refCount?'preserve':'none',prompts:Array(count).fill(text)};
}

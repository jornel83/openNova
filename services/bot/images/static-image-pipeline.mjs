/** Shared foreground-only image routing. No background task consumes this preference. */
import {createHash,randomUUID} from 'node:crypto';
import {supportsChatImages} from '../../agent/chat-vision.mjs';
import {sparkImageConnection,sparkH3Image} from './spark-api.mjs';
import {arkImageIdentity} from './ark-credentials.mjs';
import {staticModels,arkCanvases,requestedProvider,chatFrame} from './static-image-spec.mjs';
import {socialOptions,socialFrame,sensitiveBrief} from './social-image-spec.mjs';
import {h3Capabilities} from './h3-native.mjs';
import {validSparkSource} from './ai-edit-spec.mjs';
import {ambiguousSocialSources} from './social-image-target.mjs';
import {analyzeImageRound} from '../projects/social-image-analysis.mjs';
import {validImageRoles} from '../projects/social-image-policy.mjs';
import {withinImageBudget,imageAnalysisTimeoutMs} from '../projects/social-image-timing.mjs';
import {staticPreviews,reviewStaticImage,uncertainReview} from './static-image-review.mjs';
import {chatImageUnderstanding} from './chat-image-understanding.mjs';
import {sparkErrors} from '../spark-messages.mjs';
import {mediaModelBinding,visualGrantBinding} from './media-model-binding.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function profile(home){
  const value=sparkImageConnection(home);
  if(!value)return null;
  const {endpoint,instanceId,userId}=value;
  return hash([endpoint,instanceId,userId]);
}
const changed=()=>{throw Error('image_model_changed');};
const unavailable=()=>{throw Error('image_model_unavailable');};

export function createStaticImagePipeline({home,ops,models,readNative,clientFactory,plan,completeDelta,analyze=analyzeImageRound,
  sparkIdentity=()=>profile(home),arkIdentity=()=>arkImageIdentity(),
  readH3Image=signal=>sparkH3Image(home,{signal})}){
  const db=ops.db;
  db.exec("CREATE TABLE IF NOT EXISTS opennova_image_default (id INTEGER PRIMARY KEY CHECK(id=1), provider TEXT NOT NULL CHECK(provider IN ('spark','ark')), revision TEXT NOT NULL)");
  const read=db.prepare('SELECT provider,revision FROM opennova_image_default WHERE id=1');
  const preference=()=>read.get()??{provider:'spark',revision:'initial'};
  function identity(provider){
    if(provider==='ark')return arkIdentity()||unavailable();
    if(provider==='spark')return sparkIdentity()||unavailable();
    throw Error('image_model_invalid');
  }
  function available(provider){
    try{return Boolean(identity(provider));}catch{return false;}
  }
  function active(){
    try{return models?.activeRef()??null;}catch{return null;}
  }
  function visualBinding(ref){
    const grant=visualGrantBinding(ref,models);
    return grant===ref?undefined:hash(grant);
  }
  // New foreground grants bind the exact selected analysis route. Do not
  // expose a private endpoint or reuse a generation credential as consent.
  function analysisTarget(){
    const ref=active();
    const named=typeof ref?.model==='string'&&/^[\w][\w.:/-]{0,199}$/u.test(ref.model)&&!sensitiveBrief.test(ref.model);
    return {key:visualBinding(ref)??hash(ref),vision:!!(named&&supportsChatImages(ref)&&typeof readNative==='function'),
      provider:named&&typeof ref.id==='string'&&/^[a-z]{1,32}$/.test(ref.id)?ref.id:'',model:named?ref.model:'',thinking:ref?.thinking===true};
  }
  async function settings(body={}){
    if(!body||typeof body!=='object'||Array.isArray(body))throw Error('image_model_invalid');
    let checked;
    if(Object.keys(body).length){
      if(Object.keys(body).length!==2||typeof body.provider!=='string'||!Object.hasOwn(staticModels,body.provider)||
        typeof body.revision!=='string')throw Error('image_model_invalid');
      if(body.revision!==preference().revision)changed();
      if(body.provider==='spark'){
        checked=await config();
        if(body.revision!==preference().revision)changed();
        if(!checked.available.spark)throw Error(checked.sparkError??'image_model_unavailable');
      }else if(!available('ark'))unavailable();
      const result=db.prepare("INSERT INTO opennova_image_default VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET provider=excluded.provider,revision=excluded.revision WHERE revision=?")
        .run(body.provider,randomUUID(),body.revision);
      if(!result.changes)changed();
    }
    const {available:usable,sparkError}=checked??await config();
    return {...preference(),available:usable,...sparkError&&{sparkError}};
  }
  async function config(){
    const pref=preference();
    let h3Image=null,sparkError,sparkConfigured=false;
    try{
      const key=sparkIdentity();
      if(!key)throw Error('spark_api_disconnected');
      sparkConfigured=true;
      const caps=await readH3Image();
      if(sparkIdentity()!==key)throw Error('spark_api_settings_changed');
      h3Image=h3Capabilities(caps);
      if(!h3Image)throw Error('spark_image_capabilities_unavailable');
    }catch(error){
      // Never publish raw transport errors. A denied Spark account does not
      // change the selected provider or disable independent Ark credentials.
      sparkError=Object.hasOwn(sparkErrors,error?.message)?error.message:'spark_image_capabilities_unavailable';
    }
    if(pref.revision!==preference().revision)changed();
    const usable={spark:!!h3Image,ark:available('ark')};
    // A saved Spark identity can temporarily lack connectivity or a model grant.
    // Ark only advertises local credential availability, not network health.
    const providersConfigured={spark:sparkConfigured,ark:usable.ark};
    return {...pref,h3Image,available:usable,providersConfigured,configured:usable[pref.provider],...sparkError&&{sparkError}};
  }
  function bind({text,provider,modelRevision,frozen=false,modelChoice}){
    const pref=preference();
    if(modelRevision!==undefined&&modelRevision!==pref.revision)changed();
    const explicit=frozen?provider:requestedProvider(text);
    if(explicit==='ambiguous')throw Error('image_model_ambiguous');
    // Only the social composer supplies an explicit per-draft choice. A
    // provider argument alone remains an assertion, never a routing override.
    if(modelChoice!==undefined){
      if(frozen||provider===undefined||modelRevision===undefined)throw Error('image_model_consent');
      if(modelChoice!==provider)changed();
      if(explicit&&explicit!==modelChoice)throw Error('image_model_ambiguous');
    }
    const target=explicit??modelChoice??pref.provider;
    if(provider!==undefined&&target!==provider)changed();
    const analysis=active(),grant=visualBinding(analysis);
    return {provider:target,model:staticModels[target],modelRevision:pref.revision,identity:identity(target),
      ...grant&&{visualBinding:grant},
      analysisModel:analysis?.model??'',analysisBinding:hash(mediaModelBinding(analysis))};
  }
  function assert(route,vision=false){
    const ref=active();
    if(!route||!Object.hasOwn(staticModels,route.provider)||route.model!==staticModels[route.provider]||
       route.modelRevision!==preference().revision||identity(route.provider)!==route.identity||
       route.analysisBinding!==hash(mediaModelBinding(ref))||
       vision&&ref?.id==='deepseek'&&route.visualBinding!==visualBinding(ref))changed();
  }
  async function resolve({text,provider,modelRevision,refs=[],signal,width,height,size,ratio,quality,scene=-1,frozen,
    referenceMode,imageMode}){
    signal?.throwIfAborted();
    const route=bind({text,provider,modelRevision,frozen});
    const ark=route.provider==='ark';
    const caps=ark?arkCanvases:h3Capabilities(await readH3Image(signal));
    signal?.throwIfAborted();
    assert(route);
    if(!caps)throw Error('spark_image_capabilities_unavailable');
    const selectedMode=imageMode??referenceMode;
    if(referenceMode!==undefined&&(!['auto','edit','reference'].includes(referenceMode)||!refs.length||ark)||
        imageMode!==undefined&&(!['edit','reference'].includes(imageMode)||!refs.length||ark||
          referenceMode!=='auto'&&referenceMode!==imageMode))throw Error('image_model_invalid');
    const options=refs.every(validSparkSource)?socialOptions(caps,refs,selectedMode):[];
    let frame;
    if(ratio!==undefined){
      const selected=socialFrame({ratio,quality,scene,referenceMode:selectedMode},refs[0],caps,refs.length,refs);
      frame=options.find(item=>item.size===selected?.size);
    }else{
      frame=chatFrame(options,{text,refs,width,height,size,quality,provider:route.provider});
    }
    if(!frame)throw Error(ark?'unsupported_seedream_size':'unsupported_spark_image_size');
    if(!selectedMode)return {...route,...frame};
    const allowedImageModes=['edit','reference'].filter(mode=>
      socialOptions(caps,refs,mode).some(o=>o.size===frame.size));
    return {...route,...frame,referenceMode,allowedImageModes,...imageMode&&{imageMode}};
  }
  async function verify(route,refs=[],signal){
    assert(route);
    const result=await resolve({...route,refs,ratio:route.frame,signal,frozen:true});
    if(result.size!==route.size||result.width!==route.width||result.height!==route.height)changed();
    assert(route);
    return result;
  }

  // Both callers can provide their already-bound history and preview loader.
  // No user file path or credential is placed into the model's brief.
  async function planRound({text,route,refs=[],allowVision,signal,history=[],repair=false,verify:guard,brief,progress,previews,
    roles,poseChange=false}){
    const check=()=>{signal?.throwIfAborted();guard?.();assert(route,refs.length>0);};
    check();
    if(roles!==undefined&&!validImageRoles(roles,refs.length))throw Error('image_reference_changed');
    // Changing a pose starts a fresh composition. The previous round's
    // action or rejected repair is not another instruction for the planner.
    const input={...(brief??{text,scene:-1,camera:0,tone:0,style:0,count:1,history:poseChange?[]:history,
      ...(poseChange&&!repair&&{poseChange:true}),
      bindings:refs.map((_,i)=>({picture:i+1,source:'project',...roles&&{role:roles[i]}}))}),
      frame:route.frame,provider:route.provider,executionModel:route.model,refCount:refs.length,repair,
      referenceMode:route.referenceMode};
    if(repair&&refs.length!==1)throw Error('image_repair_unavailable');
    if(sensitiveBrief.test(input.text))throw Error('image_model_invalid');
    const result=await withinImageBudget(signal,imageAnalysisTimeoutMs,inner=>analyze({
      brief:input,providerRef:active(),readNative,home,models,clientFactory,plan,signal:inner,progress,
      allowVision:allowVision===true,verify:check,ambiguous:!repair&&ambiguousSocialSources(input.text,refs.length),
      previews:previews??(async s=>{try{return await staticPreviews(refs,s,check,{white:!!route.referenceMode});}
        catch(error){if(error.message==='unsupported_spark_reference_transparency')throw error;}}),
    }));
    check();
    // The planner is the sole intent classifier. Never change an edit into
    // a redraw just because only a reference canvas fits (or vice versa).
    if(!route.referenceMode||!refs.length||repair)return result;
    if(result.state!=='planned'){
      return route.referenceMode==='auto'?{...result,canDirect:false}:result;
    }
    const mode=result.intent;
    if(!['edit','reference'].includes(mode)||route.referenceMode!=='auto'&&route.referenceMode!==mode||
      route.allowedImageModes&&!route.allowedImageModes.includes(mode)){
      return {...result,state:'failed',code:'image_mode',stage:'核对图片用途',canDirect:false,prompts:[],
        reason:mode==='edit'?'分析结果需要修改原图，请使用原图比例，或明确说明要参考原图重新创作。':
          '分析结果需要参考创作，请核对图片用途和当前可用画幅，或明确说明要保留原构图。'};
    }
    return {...result,imageMode:mode};
  }
  async function review(options){
    const check=()=>{options.signal?.throwIfAborted();options.verify?.();assert(options.route,true);};
    try{
      check();
      return await reviewStaticImage({...options,verify:check,providerRef:active(),readNative});
    }catch{return uncertainReview('已保留成图，当前账号、设置或项目已变化，请人工核对。');}
  }
  // A saved result can be checked even when its old renderer is offline.
  // The new permission only covers this read, never a generation or repair.
  async function reviewOnce(options,key){
    const providerRef=structuredClone(active());
    const verify=()=>{
      options.signal.throwIfAborted();
      options.verify();
      if(!key||hash(providerRef)!==hash(active())||analysisTarget().key!==key)changed();
    };
    verify();
    const verdict=await reviewStaticImage({...options,providerRef,readNative,verify});
    verify();
    return verdict;
  }
  // An injected planner is an isolated pipeline. Do not fall through to a
  // production model for follow-ups when it has no delta implementation.
  const understanding=chatImageUnderstanding({home,models,clientFactory,readNative,active,assert:route=>assert(route,true),
    completeDelta:completeDelta??(plan?async()=>null:undefined)});
  return {settings,preference,config,bind,resolve,identity,assert,verify,plan:planRound,review,analysisTarget,reviewOnce,...understanding};
}

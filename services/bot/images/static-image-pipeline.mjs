/** Shared foreground-only image routing. No background task consumes this preference. */
import {createHash,randomUUID} from 'node:crypto';
import {sparkImageConnection,sparkH3Image} from './spark-api.mjs';
import {arkImageIdentity} from './ark-credentials.mjs';
import {staticModels,arkCanvases,requestedProvider,requestedDimensions} from './static-image-spec.mjs';
import {socialOptions,socialFrame,sensitiveBrief} from './social-image-spec.mjs';
import {sameRatio,h3Capabilities} from './h3-native.mjs';
import {validSparkSource} from './ai-edit-spec.mjs';
import {ambiguousSocialSources} from './social-image-target.mjs';
import {analyzeImageRound} from '../projects/social-image-analysis.mjs';
import {withinImageBudget,imageAnalysisTimeoutMs} from '../projects/social-image-timing.mjs';
import {staticPreviews,reviewStaticImage,uncertainReview} from './static-image-review.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function profile(home){
  const value=sparkImageConnection(home);
  if(!value)return null;
  const {endpoint,instanceId,userId}=value;
  return hash([endpoint,instanceId,userId]);
}
const changed=()=>{throw Error('image_model_changed');};
const unavailable=()=>{throw Error('image_model_unavailable');};

export function createStaticImagePipeline({home,ops,models,readNative,clientFactory,plan,analyze=analyzeImageRound,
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
  function settings(body={}){
    if(!body||typeof body!=='object'||Array.isArray(body))throw Error('image_model_invalid');
    if(Object.keys(body).length){
      if(Object.keys(body).length!==2||typeof body.provider!=='string'||!Object.hasOwn(staticModels,body.provider)||
        typeof body.revision!=='string')throw Error('image_model_invalid');
      if(body.revision!==preference().revision)changed();
      if(!available(body.provider))unavailable();
      const result=db.prepare("INSERT INTO opennova_image_default VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET provider=excluded.provider,revision=excluded.revision WHERE revision=?")
        .run(body.provider,randomUUID(),body.revision);
      if(!result.changes)changed();
    }
    return {...preference(),available:{spark:available('spark'),ark:available('ark')}};
  }
  async function config(){
    const pref=settings();
    let h3Image=null;
    if(pref.available.spark)try{
      const key=identity('spark'),caps=await readH3Image();
      if(identity('spark')===key)h3Image=h3Capabilities(caps);
    }catch{/* Keep both the draft and offline history accessible. */}
    if(pref.revision!==preference().revision)changed();
    return {...pref,h3Image,configured:pref.available[pref.provider]};
  }
  function bind({text,provider,modelRevision,frozen=false}){
    const pref=preference();
    if(modelRevision!==undefined&&modelRevision!==pref.revision)changed();
    const explicit=frozen?provider:requestedProvider(text);
    if(explicit==='ambiguous')throw Error('image_model_ambiguous');
    const target=explicit??pref.provider;
    if(provider!==undefined&&target!==provider)changed();
    const analysis=active();
    return {provider:target,model:staticModels[target],modelRevision:pref.revision,identity:identity(target),
      analysisModel:analysis?.model??'',analysisBinding:hash(analysis)};
  }
  function assert(route){
    if(!route||!Object.hasOwn(staticModels,route.provider)||route.model!==staticModels[route.provider]||
       route.modelRevision!==preference().revision||identity(route.provider)!==route.identity||
       route.analysisBinding!==hash(active()))changed();
  }
  async function resolve({text,provider,modelRevision,refs=[],signal,width,height,size,ratio,quality,scene=-1,frozen}){
    signal?.throwIfAborted();
    const route=bind({text,provider,modelRevision,frozen});
    const ark=route.provider==='ark';
    const caps=ark?arkCanvases:h3Capabilities(await readH3Image(signal));
    signal?.throwIfAborted();
    assert(route);
    if(!caps)throw Error('spark_image_capabilities_unavailable');
    const options=refs.every(validSparkSource)?socialOptions(caps,refs):[];
    let frame;
    if(ratio!==undefined){
      const selected=socialFrame({ratio,quality,scene},refs[0],caps,refs.length);
      frame=options.find(item=>item.size===selected?.size);
    }else{
      const requested=requestedDimensions(text);
      if(requested.length)frame=options.find(item=>requested.every(([w,h])=>sameRatio(w,h,item.size)));
      else if(refs.length)frame=options[0];
      else{
        const shape=/^([1-9]\d{1,4})[xX×]([1-9]\d{1,4})$/.exec(size);
        if(width!==undefined||height!==undefined||shape){
          frame=options.find(item=>(!shape||sameRatio(+shape[1],+shape[2],item.size))&&
            (width===undefined&&height===undefined||sameRatio(width,height,item.size)));
        }else if(size==null||['1K','1.5K','2K'].includes(size))frame=options.find(item=>item.frame==='3:4')??options[0];
      }
    }
    if(!frame)throw Error(ark?'unsupported_seedream_size':'unsupported_spark_image_size');
    return {...route,...frame};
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
  async function planRound({text,route,refs=[],allowVision,signal,history=[],repair=false,verify:guard,brief,progress,previews}){
    const check=()=>{signal?.throwIfAborted();guard?.();assert(route);};
    check();
    const input={...(brief??{text,scene:-1,camera:0,tone:0,style:0,count:1,history,
      bindings:refs.map((_,i)=>({picture:i+1,source:'project'}))}),
      frame:route.frame,provider:route.provider,executionModel:route.model,refCount:refs.length,repair};
    if(repair&&refs.length!==1)throw Error('image_repair_unavailable');
    if(sensitiveBrief.test(input.text))throw Error('image_model_invalid');
    const result=await withinImageBudget(signal,imageAnalysisTimeoutMs,inner=>analyze({
      brief:input,providerRef:active(),readNative,home,models,clientFactory,plan,signal:inner,progress,
      allowVision:allowVision===true,verify:check,ambiguous:!repair&&ambiguousSocialSources(input.text,refs.length),
      previews:previews??(async s=>{try{return await staticPreviews(refs,s,check);}catch{return undefined;}}),
    }));
    check();
    return result;
  }
  async function review(options){
    const check=()=>{options.signal?.throwIfAborted();options.verify?.();assert(options.route);};
    try{
      check();
      return await reviewStaticImage({...options,verify:check,providerRef:active(),readNative});
    }catch{return uncertainReview('已保留成图，当前账号、设置或项目已变化，请人工核对。');}
  }
  return {settings,config,bind,resolve,identity,assert,verify,plan:planRound,review};
}

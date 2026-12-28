/** One tool-free plan over an explicitly projected brief. Never persist a raw
 * provider response, its chain of thought, credentials, or the preview bytes. */
import {supportsChatImages} from '../../agent/chat-vision.mjs';
import {sensitiveBrief} from '../images/social-image-spec.mjs';
import {h3Guide,conciseRemoval} from './social-image-h3.mjs';
import {imageBrief,planSocialImage,socialImagePrompts,treatment} from './social-image-plan.mjs';
import {compileImagePlan,copyPolicy,planningInstructions} from './social-image-policy.mjs';

const failures={
  consent:['引用授权','尚未授权发送这些图片的预览。核对引用后可重试分析。'],
  unsupported:['模型能力','当前模型不支持本轮分析，请切换模型。'],
  unconfigured:['模型配置','没有可用的分析模型，请检查设置。'],
  preview:['准备图片','未能生成完整的参考图预览，请检查或更换图片。'],
  transport:['请求模型','连接失败或响应中断，请检查网络和模型服务。'],
  timeout:['请求模型','等待分析超时，请稍后重试。'],
  credentials:['请求模型','模型服务未接受当前凭据，请检查模型设置。'],
  quota:['请求模型','模型服务额度不足或请求受限，请检查后再试。'],
  partial:['读取图片','模型只读到了部分内容，无法确认完整的图片要求。'],
  unreadable:['读取图片','模型未能看清图片，请更换参考图或切换视觉模型。'],
  parse:['解析方案','未收到完整、格式正确的创作方案。'],
  ambiguous:['确认需求','修改目标、参考用途或要求不明确，请重新编辑并说明。'],
  conflict:['核对方案','方案中的文案、引用或修改范围与本轮要求冲突。'],
  unsafe:['核对方案','方案包含无关指令或敏感信息，已拦截。'],
  unchanged:['核对方案','模型未给出可执行的改写，已停止生成。'],
};
function transportCode(error,signal){
  const code=String(error?.code??error?.message??'');
  if(signal.aborted||error?.name==='TimeoutError'||/timeout|timedout/i.test(code))return 'timeout';
  if(/unsupported/.test(code))return 'unsupported';
  if(/token|credential|api_key|unauthorized/.test(code))return 'credentials';
  if(/quota|rate_limited|budget/.test(code))return 'quota';
  if(/incomplete_model_response|invalid_tool_call|output_limit|invalid_request/.test(code))return 'parse';
  return 'transport';
}
function projection(data){
  if(typeof data==='string'){
    if(!data.trim()||data.length>16000)throw Error('parse');
    try{data=JSON.parse(data.trim().replace(/^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i,'$1'));}
    catch{throw Error('parse');}
  }
  if(!data||Array.isArray(data)||typeof data!=='object')throw Error('parse');
  return data;
}
function nameOf(provider){
  const name=provider?.model;
  if(typeof name==='string'&&/^[\w][\w.:/-]{0,199}$/u.test(name)&&!sensitiveBrief.test(name))return name;
  return '未指定';
}

// Keep a transition path for the older, strictly enumerated observation. It
// cannot inject copy or broaden a scoped edit. All new requests use one schema.
function compile(brief,data){
  const removal=brief.refCount===1&&conciseRemoval(data);
  if(removal&&treatment(brief.text,1).mode==='remove'){
    const result=socialImagePrompts({...brief,removal});
    if(result.prompts[0]===removal)return {...result,summary:'移除叠加文字',roles:['图1 · 修改目标'],
      visible:data.position+data.surface+'中的'+data.color+data.kind,changes:removal,keep:'其余画面',creative:'',copy:''};
  }
  return compileImagePlan(brief,data);
}

export function directImagePlan(brief,source){
  const policy=copyPolicy(brief.text,brief.refCount);
  // These are only ever offered for a separate, explicit user confirmation.
  // Do not invent ad copy on the local path or attach a conflicting no-text suffix.
  if(policy.mode==='add')return {intent:brief.refCount?'edit':'create',textMode:'add',
    prompts:Array(brief.count).fill(brief.text.trim())};
  const local=socialImagePrompts({...brief,source});
  if(policy.mode==='remove'&&local.textMode!=='remove')return {intent:'edit',textMode:'remove',
    prompts:Array(brief.count).fill(brief.text.trim())};
  return local;
}

export async function analyzeImageRound({brief,providerRef,plan=planSocialImage,readNative,home,models,clientFactory,
  signal,allowVision,previews,verify,ambiguous}){
  const visual=brief.refCount>0;
  const base={model:nameOf(providerRef),executionModel:h3Guide.model,attempted:false,channel:visual?'vision':'text'};
  function fail(code){
    const [stage,reason]=failures[code];
    return {...base,state:'failed',stage,reason,code,canDirect:!['consent','ambiguous','unsafe','preview'].includes(code),
      prompts:[]};
  }
  if(ambiguous)return fail('ambiguous');
  if(visual&&!allowVision)return fail('consent');
  if(!providerRef)return fail('unconfigured');
  if(visual&&(!readNative||!supportsChatImages(providerRef)))return fail('unsupported');
  if(!visual&&plan===planSocialImage&&!['chatgpt','google','openai','compatible','deepseek'].includes(providerRef.id))
    return fail('unsupported');
  const images=visual?await previews():null;
  if(visual&&!images)return fail(signal.aborted?'timeout':'preview');
  verify();
  if(signal.aborted)return fail('timeout');
  const instructions=planningInstructions(brief);
  let raw;
  try{
    base.attempted=true;
    if(visual){
      const [first,...referenceImages]=images;
      const question=[instructions,
        '保持附件读取器的外层格式。把方案 JSON 序列化为 content 字符串。只依据当前图片和下列创作要求。图号按实际输入顺序。',
        JSON.stringify({...imageBrief(brief),history:brief.history})].join('\n');
      const result=await readNative({...first,filename:'source.jpg',referenceImages,
        providerRef,signal,requireVision:true,question});
      if(signal.aborted)return fail('timeout');
      if(result?.status==='unreadable')return fail('unreadable');
      if(result?.status==='partial'||result?.limitation){
        const partial=fail('partial');
        if(/冲突|矛盾|conflict/i.test(result.limitation??''))partial.reason='模型只返回了部分结果，并报告要求有冲突。请核对后重试。';
        return partial;
      }
      if(result?.status!=='read'||typeof result.content!=='string')return fail('parse');
      raw=result.content;
    }else{
      raw=await plan({...brief,instructions,providerRef,models,home,clientFactory,signal});
      if(signal.aborted)return fail('timeout');
    }
  }catch(error){return fail(transportCode(error,signal));}
  try{
    const data=projection(raw);
    if(!visual&&['edit','reference'].includes(data.intent)&&brief.hint!=='create')return {needsReference:true};
    const {intent,textMode,summary,visible,roles,changes,keep,creative,copy,prompts}=compile(brief,data);
    const fields={intent,textMode,summary,visible,roles,changes,keep,creative,copy,prompts};
    if(sensitiveBrief.test(JSON.stringify(fields)))return fail('unsafe');
    if(!Array.isArray(prompts)||prompts.length!==brief.count||prompts.some(p=>typeof p!=='string'||!p.trim()))return fail('parse');
    return {...base,...fields,state:'planned',stage:visual?'图片理解与提示词检查通过':'需求理解与提示词检查通过',
      reason:'',canDirect:false};
  }catch(error){
    return fail(['parse','unsafe','conflict','ambiguous','unchanged'].includes(error.message)?error.message:'parse');
  }
}

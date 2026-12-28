/** One tool-free plan over an explicitly projected brief. Never persist a raw
 * provider response, its chain of thought, credentials, or the preview bytes. */
import {imageAnalysisProgress,imageModelTimeoutMs,withinImageBudget} from './social-image-timing.mjs';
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
  timeout:['等待分析','图片分析超时，请稍后重试或切换模型。'],
  cancelled:['取消分析','分析已取消，未提交图片生成。'],
  login:['模型授权','登录或授权已失效，请在模型设置中重新登录。'],
  sharing_not_enabled:['模型授权','当前账号的共享授权未开启，请在账号设置中开启共享授权后重试。'],
  permission:['模型授权','当前账号无权使用所选模型，请核对账号和模型权限。'],
  credentials:['请求模型','模型服务未接受当前凭据，请检查模型设置。'],
  quota:['请求模型','模型可用额度不足，请检查用量或切换模型。'],
  rate_limit:['请求模型','模型请求频率受限，请稍后重试。'],
  service:['请求模型','模型服务暂时不可用，请稍后重试或切换模型。'],
  rejected:['请求模型','模型服务未接受请求，请检查模型和输入是否兼容。'],
  response:['读取回复','模型没有返回完整可用的回复，请精简要求后重试。'],
  filtered:['读取回复','模型服务过滤了本次内容，请检查输入后再试。'],
  provider:['请求模型','模型调用失败，未能确认具体原因。请检查模型设置后重试。'],
  partial:['读取图片','模型只读到了部分内容，无法确认完整的图片要求。'],
  unreadable:['读取图片','模型未能看清图片，请更换参考图或切换视觉模型。'],
  parse:['解析方案','未收到完整、格式正确的创作方案。'],
  ambiguous:['确认需求','修改目标、参考用途或要求不明确，请重新编辑并说明。'],
  conflict:['核对方案','方案中的文案、引用或修改范围与本轮要求冲突。'],
  unsafe:['核对方案','方案包含无关指令或敏感信息，已拦截。'],
  unchanged:['核对方案','模型未给出可执行的改写，已停止生成。'],
};
// Only normalized application codes and HTTP status influence the public card.
// Never store provider text, stacks, payloads, URLs or authorization details.
function transportCode(error,signal){
  const fault=signal?.aborted?signal.reason:error;
  const code=String(fault?.code??fault?.message??'').toLowerCase();
  const status=fault?.status;
  if(fault?.name==='TimeoutError'||/timeout|timedout/.test(code)||[408,504].includes(status))return 'timeout';
  if(signal?.aborted||fault?.name==='AbortError'||/^(cancelled|canceled|abort_err)$/.test(code))return 'cancelled';
  if(code==='sharing_not_enabled')return 'sharing_not_enabled';
  if(code==='chatpass_v2_invalid_authorization_context')return 'login';
  if(/sign_in_required|authorization_required|refresh_token|token_expired|invalid_grant|refresh_not_ready|google_token_exchange/.test(code))return 'login';
  if(/credential|api_key|invalid_token|unauthorized|invalid_client|secure_storage/.test(code)||[401,407].includes(status))return 'credentials';
  if(status===403||/forbidden|scope_not_authorized|not_eligible/.test(code))return 'permission';
  if(/quota|budget|usage_limit_exceeded/.test(code)||status===402)return 'quota';
  if(/rate_limit/.test(code)||status===429)return 'rate_limit';
  if(status>=500||/server_error|overloaded|service_unavailable/.test(code))return 'service';
  if(/content_filtered/.test(code))return 'filtered';
  if(/unsupported_model_output|unsupported_model_content|invalid_stream|response_incomplete|model_empty_response|incomplete_model_response|invalid_tool_call|output_limit|response_too_large|model_provider_after_output/.test(code))return 'response';
  if(/unsupported|model_not_found|chat_image_request_rejected/.test(code))return 'unsupported';
  if(/endpoint_rejected|invalid_request|context_length_exceeded|input_too_large/.test(code)||status>=400&&status<500)return 'rejected';
  if(/connection|network|endpoint_unreachable|stream_interrupted|^econn|^enet|^eai_again|^enotfound|fetch failed/.test(code))return 'transport';
  if(code==='model_endpoint_stream_failed')return 'response';
  return 'provider';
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

function analysisBase(brief,providerRef){
  return {model:nameOf(providerRef),executionModel:h3Guide.model,attempted:false,channel:brief.refCount?'vision':'text'};
}
function failure(base,code){
  const [stage,reason]=failures[code];
  return {...base,state:'failed',stage,reason,code,
    canDirect:!['consent','ambiguous','unsafe','preview','cancelled','filtered'].includes(code),prompts:[]};
}

export function interruptedAnalysis(brief,providerRef,code,progress){
  const timing=progress.timing();
  return {...failure({...analysisBase(brief,providerRef),attempted:timing.requestStartedAt!==undefined},code),timing};
}

export async function analyzeImageRound(options){
  const progress=options.progress??imageAnalysisProgress();
  const result=await analyze(options,progress);
  if(result.needsReference)return result;
  const timing=progress.timing();
  return {...result,timing,attempted:timing.requestStartedAt!==undefined};
}

async function analyze({brief,providerRef,plan=planSocialImage,readNative,home,models,clientFactory,
  signal,allowVision,previews,verify,ambiguous},progress){
  const visual=brief.refCount>0;
  const base=analysisBase(brief,providerRef);
  const fail=code=>failure(base,code);
  if(signal?.aborted)return fail(transportCode(signal.reason,signal));
  if(ambiguous)return fail('ambiguous');
  if(visual&&!allowVision)return fail('consent');
  if(!providerRef)return fail('unconfigured');
  if(visual&&(!readNative||!supportsChatImages(providerRef)))return fail('unsupported');
  if(!visual&&plan===planSocialImage&&!['chatgpt','google','openai','compatible','deepseek'].includes(providerRef.id))
    return fail('unsupported');
  if(visual)progress.update('正在准备参考图预览');
  const images=visual?await previews(signal):null;
  if(signal?.aborted)return fail(transportCode(signal.reason,signal));
  if(visual&&!images)return fail('preview');
  verify();
  const instructions=planningInstructions(brief);
  let raw;
  progress.update('正在准备模型请求');
  try{
    const result=await withinImageBudget(signal,imageModelTimeoutMs,requestSignal=>{
      const onModelRequest=()=>{
        if(!requestSignal.aborted)progress.request();
      };
      if(!visual)return plan({...brief,instructions,providerRef,models,home,clientFactory,signal:requestSignal,onModelRequest});
      const [first,...referenceImages]=images;
      const question=[instructions,
        '保持附件读取器的外层格式。把方案 JSON 序列化为 content 字符串。只依据当前图片和下列创作要求。图号按实际输入顺序。',
        JSON.stringify({...imageBrief(brief),history:brief.history})].join('\n');
      return readNative({...first,filename:'source.jpg',referenceImages,
        providerRef,signal:requestSignal,requireVision:true,question,onModelRequest});
    });
    if(visual){
      if(result?.status==='unreadable')return fail('unreadable');
      if(result?.status==='partial'||result?.limitation){
        const partial=fail('partial');
        if(/冲突|矛盾|conflict/i.test(result.limitation??''))partial.reason='模型只返回了部分结果，并报告要求有冲突。请核对后重试。';
        return partial;
      }
      if(result?.status!=='read'||typeof result.content!=='string')return fail('parse');
      raw=result.content;
    }else raw=result;
  }catch(error){return fail(transportCode(error,signal));}
  finally{progress.endRequest();}
  progress.update('正在核对文案、图片引用和修改范围');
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

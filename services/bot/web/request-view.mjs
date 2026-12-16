import {diagnosticHint,errorEvent} from '../../agent/errors.mjs';
import {RECAST_TOOLS} from '../../agent/tool-names.mjs';
import {modelRetryLabel} from '../../agent/model-retry.mjs';
import {errorText} from './api.mjs';
import {researchPhaseLabel} from './research-view.mjs';
import {projectRoutingFailure} from '../projects/routing-failure.mjs';
import {computerReceiptText} from '../desktop/computer-receipts.mjs';
import {canOpenPractice,computerReasonText} from '../desktop/computer-outcome.mjs';

const retryClock = new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});

function networkWaitLabel(message){
  const wait=message.networkWait??{};
  const step=Number.isSafeInteger(wait.step)&&wait.step>0?`第 ${wait.step} 个模型步骤`:'当前模型步骤';
  if(wait.reason==='project_inactive')return step+'已暂停，切回此项目后自动接续。';
  if(wait.reason==='model_changed')return step+'已暂停，选回原模型后自动接续。';
  const next=new Date(wait.nextRetryAt);
  const schedule=Number.isFinite(wait.nextRetryAt)&&Number.isFinite(next.getTime())&&wait.nextRetryAt>Date.now()?'，预计 '+retryClock.format(next)+' 重连':'，等待自动重连';
  return step+'正在等待网络'+schedule+'。';
}

export function requestStatusLabel(message,failure){
  if(failure)return failure.text;
  if(message.status==='waiting_network')return networkWaitLabel(message);
  if(message.status==='interrupted'&&message.error==='network_resume_context_changed')return '项目会话或工作目录已变化，原任务已停止接续。请核对最新项目记录。';
  if(message.status==='queued')return '正在排队等待处理…';
  if(message.status==='cancelled')return '已取消本轮回答。';
  if(message.status==='running'){
    return modelRetryLabel(message)||researchPhaseLabel(message)||
      (message.phase==='tool'?'正在处理工作内容…':message.networkResumeCount>0?'正在接续原任务…':'正在思考…');
  }
  return errorText({message:message.error||message.status,code:message.status,diagnostic:message.diagnostic});
}

const outcomeLabels=new Map([
  ['not_executed','未执行'],['failed','执行失败'],['completed','已执行'],['uncertain','结果待核对'],
]);

// The reply and desktop operation can finish independently. Never infer the
// outcome or an action button from a model's text, a tool name or a prompt.
export function computerReport(message){
  if(!['completed','failed','cancelled','interrupted'].includes(message?.status))return null;
  const outcome=message.computerOutcome;
  const label=outcomeLabels.get(outcome?.status);
  // Build 40 only supplied verified receipts on failed turns.
  if(!label&&message.status!=='failed')return null;
  const lines=Array.isArray(message.computerReceipts)
    ?message.computerReceipts.map(code=>computerReceiptText(code)).filter(Boolean):[];
  if(!label&&!lines.length)return null;
  return {
    lines,label,
    reason:label&&computerReasonText(outcome.reason),
    practice:!!label&&message.computerOnly===true&&canOpenPractice(outcome),
  };
}

function failureTiming(message, code){
  const attempt=message.replyTimings?.lastModelAttempt;
  if(!attempt||!Number.isFinite(attempt.endedAt))return '';
  // Older builds stored the stream phase separately from the generic failure.
  if(['model_provider_failed','model_provider_before_output','model_provider_after_output'].includes(code)){
    const {startedAt,headersAt,endedAt,phase,firstProgressAt}=attempt;
    if(![startedAt,headersAt].every(Number.isFinite)||startedAt>headersAt||headersAt>endedAt)return '';
    const headers='已收到响应头';
    if(phase==='first_response'&&firstProgressAt==null)return headers+'，未检测到模型输出';
    if(phase==='stream'&&Number.isFinite(firstProgressAt)&&firstProgressAt>=headersAt&&firstProgressAt<=endedAt)return headers+'，已收到部分输出';
    return headers;
  }
  let start,label;
  if(code==='model_first_response_timeout'&&attempt.phase==='first_response'){
    start=attempt.startedAt;label='等待首次输出';
  }else if(code==='model_stream_idle_timeout'&&attempt.phase==='stream'){
    start=attempt.lastProgressAt;label='距上次输出';
  }else return '';
  if(!Number.isFinite(start)||attempt.endedAt<start)return '';
  return label+' '+Math.round((attempt.endedAt-start)/1000)+' 秒';
}

/** Read-only presentation of current failures and older completed routing failures. */
export function requestFailure(message){
  if(!['failed','completed'].includes(message?.status))return null;
  const routing=projectRoutingFailure(message.routing);
  if(message.status==='completed'&&!routing)return null;
  const value=message.diagnostic??routing??{code:message.error||'agent_runtime_failed',stage:'conversation'};
  const diagnostic=errorEvent(value,value.stage??'conversation');
  // Only the host's verified historical projection can explain the earlier
  // configuration. A new unsupported_tools failure must keep its own reason.
  const recovered=message.toolDiagnostic;
  const previousRecast=message.status==='failed'&&diagnostic.code==='unsupported_tools'&&diagnostic.stage==='conversation'&&
    !diagnostic.missingTools&&!diagnostic.deferredTools&&!recovered?.deferredTools&&
    Array.isArray(recovered?.missingTools)&&recovered.missingTools.length===RECAST_TOOLS.length&&
    RECAST_TOOLS.every(name=>recovered.missingTools.includes(name));
  const retry=message.modelRetry;
  const retried=retry?.status==='failed' && retry.step===diagnostic.modelStep && Number.isSafeInteger(retry.startedRetries) && retry.startedRetries>0;
  const details=[`错误代码：${diagnostic.code}`,diagnostic.modelStep&&`第 ${diagnostic.modelStep} 个模型步骤`,
    previousRecast&&'当时缺少的工具 '+RECAST_TOOLS.join('、'),
    diagnostic.missingTools?.length&&'未登记工具 '+diagnostic.missingTools.join('、'),
    diagnostic.deferredTools?.length&&'延迟加载工具 '+diagnostic.deferredTools.join('、'),
    failureTiming(message,diagnostic.code),retried&&`本步骤已自动重试 ${retry.startedRetries} 次`,diagnostic.status&&`HTTP ${diagnostic.status}`,diagnostic.requestId&&`服务请求：${diagnostic.requestId}`].filter(Boolean).join(' · ');
  const shortAnswerFailed=retried && retry.diagnostic?.code==='model_output_recovery_requested' && diagnostic.code==='model_output_limit';
  if(previousRecast)return {diagnostic,details,text:'当时缺少分镜规划和首帧制作工具。当前版本已补齐。如尚未生成分镜，请在原项目点「继续准备分镜」。'};
  return {diagnostic,text:shortAnswerFailed?'本步骤改用简短回答后仍达到输出上限。可以指定本次优先回答的一个问题。':diagnosticHint(diagnostic),details};
}

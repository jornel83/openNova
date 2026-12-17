import React,{useRef,useState} from 'react';
import {labels} from './api.mjs';
import {computerReport,requestFailure,requestStatusLabel} from './request-view.mjs';

const retryable=new Set(['ready','failed','interrupted']);
const expectedErrors=new Set(['computer_summary_unavailable','computer_summary_model_changed','computer_summary_stale','bot_busy']);
const retryErrors={
  computer_disabled:'请先在顶部「电脑操作」中开启电脑操作，再重新发起请求。',
  computer_retry_model_changed:'模型已切换，请选回原来的提供商和模型。',
  computer_retry_unavailable:'请求或项目状态已变化，请核对原项目中的最新记录。',
  bot_busy:labels.bot_busy,
};

// Both windows can observe the new attempt before this window receives the POST
// response. A stale snapshot must not replace a later, completed summary.
function latestSummary(saved,submitted){
  if(!saved||!submitted)return saved;
  if(submitted.attempt!==saved.attempt)return submitted.attempt>saved.attempt?submitted:saved;
  return saved.status==='pending'||saved.status==='ready'?submitted:saved;
}

function OpenPractice({api,disabled}){
  const sending=useRef(false);
  const [pending,setPending]=useState(false),[result,setResult]=useState(null);
  async function open(){
    if(disabled||sending.current)return;
    sending.current=true;
    setPending(true);setResult(null);
    try{
      // Never resend across a session refresh. The host picks the bundled
      // practice app. No target, previous prompt or request ID is submitted.
      const status=await api.call('computer-use',{action:'practice'},false);
      if(status?.practiceOpened===true)setResult({ok:true,text:'已请求打开练习应用。请确认窗口可见，再手动发送练习指令。'});
      else setResult({text:'暂时无法确认是否打开。请检查练习窗口或查看「电脑操作」面板。'});
    }catch(error){
      const code=error?.code||error?.message;
      setResult({text:code==='computer_disabled'?'请先在「电脑操作」面板开启电脑操作。':
        code==='computer_busy'||code==='bot_busy'?'有操作正在进行，请稍后再试。':
        '暂时无法确认是否打开。请检查练习窗口或查看「电脑操作」面板。'});
    }finally{
      sending.current=false;setPending(false);
    }
  }
  return <div className="cu-report-practice">
    <button type="button" disabled={disabled||pending} onClick={open}>{pending?'正在打开…':'打开练习应用'}</button>
    {result?<small role={result.ok?'status':'alert'}>{result.text}</small>
      :<small>只打开 OpenNova Practice，不会自动重跑任务。</small>}
  </div>;
}

function RetryComputerRequest({id,api,disabled,onRefresh}){
  const sending=useRef(false);
  const [pending,setPending]=useState(false),[started,setStarted]=useState(false),[error,setError]=useState('');
  async function submit(){
    if(disabled||started||sending.current)return;
    sending.current=true;
    setPending(true);setError('');
    try{
      // No retry on session refresh. Only the host can reconstruct the text.
      const next=await api.call('computer-retry',{id},false);
      if(!next?.id||next.id===id)throw Error('invalid_retry');
      setStarted(true);
    }catch(e){
      const code=e?.code??e?.message;
      setError(Object.hasOwn(retryErrors,code)?retryErrors[code]:'暂时无法确认是否已发起，请先查看最新对话。');
    }finally{
      try{await onRefresh?.();}catch{}
      sending.current=false;setPending(false);
    }
  }
  return <div className="cu-report-retry">
    <small>将用原指令重新调用原模型，可能消耗模型额度。每一步电脑操作都需重新确认。</small>
    <button type="button" disabled={disabled||pending||started} onClick={submit}>
      {started?'已重新发起':pending?'正在发起…':'重新发起请求'}
    </button>
    {error&&<p role="alert">{error}</p>}
  </div>;
}

/** Only the host's fixed receipt descriptions and a plain-text summary are rendered. */
export function ComputerReport({message,api,onRefresh,disabled,report=computerReport(message)}){
  const sending=useRef(false);
  const [loading,setLoading]=useState(false),[submitted,setSubmitted]=useState(null),[error,setError]=useState(null);
  if(!report)return null;
  const {lines,label,reason,practice}=report;
  const failure=requestFailure(message);
  const summary=failure&&lines.length?latestSummary(message.computerSummary,submitted):null;
  const completed=summary?.status==='completed';
  const pending=!completed&&(loading||summary?.status==='pending');
  const available=typeof api?.call==='function'&&message.id&&Number.isSafeInteger(summary?.attempt)&&summary.attempt>=0&&
    lines.length===message.computerReceipts.length;
  const canRetry=available&&retryable.has(summary.status);
  const summaryFailure=summary?.status==='failed'&&summary.diagnostic&&requestFailure(summary);
  async function retry(){
    if(disabled||!canRetry||pending||sending.current)return;
    sending.current=true;
    setError(null);setLoading(true);
    try{
      const {computerSummary}=await api.call('computer-summary',{id:message.id,attempt:summary.attempt});
      if(computerSummary?.attempt!==summary.attempt+1)throw Error('invalid_summary');
      setSubmitted(computerSummary);
    }catch(cause){
      const code=cause?.code||cause?.message;
      setError({attempt:summary.attempt,text:expectedErrors.has(code)?labels[code]:'暂时无法确认总结进度，请先查看最新记录。'});
    }finally{
      sending.current=false;
      setLoading(false);
      // A lost response may already have committed. Refresh without resubmitting.
      try{await onRefresh?.();}catch{}
    }
  }
  return <section className="cu-report" aria-label="电脑操作记录">
    <div className="cu-report-heading">
      <strong>电脑操作记录</strong>
      {label&&<span className={'cu-outcome cu-outcome-'+message.computerOutcome.status}>{label}</span>}
    </div>
    {reason&&<p>{reason}</p>}
    {lines.length>0&&<ol>{lines.map((line,i)=><li key={i}>{line}</li>)}</ol>}
    {practice&&typeof api?.call==='function'&&<OpenPractice api={api} disabled={disabled}/>}
    {failure&&!completed&&<p className="cu-report-notice">{lines.length?'模型回复中断。请先核对以上操作，避免重复执行。':'本轮模型回复未完成。'}</p>}
    {!failure&&message.status!=='completed'&&<p className="cu-report-notice">{requestStatusLabel(message)}</p>}
    {message.computerRetryAvailable===true&&message.status==='cancelled'&&message.computerOnly===true&&
      message.computerOutcome?.status==='not_executed'&&message.computerOutcome.reason==='timeout'&&
      !lines.length&&typeof api?.call==='function'&&
      <RetryComputerRequest id={message.id} api={api} disabled={disabled} onRefresh={onRefresh}/>}
    {failure&&<details>
      <summary>查看原回复错误详情</summary>
      <p>{failure.text}</p>
      <code>{failure.details}</code>
    </details>}
    {completed&&<div aria-label="模型总结" role="status" className="cu-report-summary">
      <strong>模型总结</strong>
      <p>{summary.text}</p>
    </div>}
    {(canRetry||pending)&&<div className="cu-report-retry">
      {!pending&&summary.status==='failed'&&<p role="status">总结未完成。{summaryFailure?.text}</p>}
      {!pending&&summary.status==='interrupted'&&<p role="status">上次总结已中断，操作记录已保留。</p>}
      <small>仅将脱敏的操作记录发给原模型，不调用工具。可能消耗模型额度。</small>
      <button type="button" disabled={disabled||pending||!canRetry} onClick={retry}>
        {pending?'正在生成总结…':'仅重试总结'}
      </button>
      {!pending&&error?.attempt===summary.attempt&&<p role="alert">{error.text}</p>}
    </div>}
  </section>;
}

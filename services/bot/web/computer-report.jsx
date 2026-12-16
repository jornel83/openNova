import React,{useRef,useState} from 'react';
import {labels} from './api.mjs';
import {computerReportLines,requestFailure} from './request-view.mjs';

const retryable=new Set(['ready','failed','interrupted']);
const expectedErrors=new Set(['computer_summary_unavailable','computer_summary_model_changed','computer_summary_stale','bot_busy']);

// Both windows can observe the new attempt before this window receives the POST
// response. A stale snapshot must not replace a later, completed summary.
function latestSummary(saved,submitted){
  if(!saved||!submitted)return saved;
  if(submitted.attempt!==saved.attempt)return submitted.attempt>saved.attempt?submitted:saved;
  return saved.status==='pending'||saved.status==='ready'?submitted:saved;
}

/** Only the host's fixed receipt descriptions and a plain-text summary are rendered. */
export function ComputerReport({message,api,onRefresh,disabled}){
  const sending=useRef(false);
  const [loading,setLoading]=useState(false),[submitted,setSubmitted]=useState(null),[error,setError]=useState(null);
  const lines=computerReportLines(message);
  if(!lines.length)return null;
  const failure=requestFailure(message);
  const summary=latestSummary(message.computerSummary,submitted);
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
    <strong>电脑操作记录</strong>
    <ol>{lines.map((line,i)=><li key={i}>{line}</li>)}</ol>
    {!completed&&<p className="cu-report-notice">模型回复中断。请先核对以上操作，避免重复执行。</p>}
    <details>
      <summary>查看原回复错误详情</summary>
      <p>{failure.text}</p>
      <code>{failure.details}</code>
    </details>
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

import React, {useEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {Approval, ComputerUse} from './computer-use.jsx';
import {useComputerUse} from './use-computer-use.mjs';
import {Icon} from './icons.jsx';

// One poller and one in-flight decision per window. The fixed slot stays in
// view while the transcript scrolls, and never becomes part of the transcript.
export function ComputerControls({api, surface, slot}) {
  const state = useComputerUse(api, surface);
  const [dialogOpen, setDialogOpen] = useState(false);
  const s = state.status;
  return <>
    <ComputerUse api={api} state={state} onDialogChange={setDialogOpen}/>
    {slot && s?.question && !s.review && createPortal(
      <InlineApproval key={JSON.stringify([s.instanceId, s.runId, s.question.questionId])}
        state={state} dialogOpen={dialogOpen}/>, slot)}
  </>;
}

function InlineApproval({state, dialogOpen}) {
  const {status, connection, refresh, record} = state;
  const card = useRef(null);
  const ready = connection === 'ready';
  useEffect(() => {
    if (dialogOpen || !ready || document.hidden) return;
    // A transient mount before showModal() is not an inline presentation.
    const frame = window.requestAnimationFrame(() => {
      const rect = card.current?.getBoundingClientRect();
      if (rect?.width > 0 && rect.height > 0 && !document.hidden) record('inline_shown', status);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [dialogOpen, ready, record, status]);
  return <section className="cu-inline" ref={card} aria-label="对话中的电脑操作确认"
    data-compact={dialogOpen} onMouseDown={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}>
    <div className="cu-inline-heading" role="status">
      <Icon name="shield" width={16} height={16}/>
      <strong>电脑操作待确认</strong>
      <span>{dialogOpen ? '收起弹窗后也可以在这里确认' : '请核对应用和操作内容'}</span>
    </div>
    {!dialogOpen && <div className="cu-body">
      {connection === 'lost' && <div role="alert" className="cu-warning">
        连接中断，恢复后才能确认。<button type="button" onClick={refresh}>重新连接</button>
      </div>}
      {connection === 'loading' && <p role="status">正在核对最新请求…</p>}
      {state.error && <p role="alert" className="cu-warning">{state.error}</p>}
      <Approval {...state} inline ready={ready}/>
    </div>}
  </section>;
}

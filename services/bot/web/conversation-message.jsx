import React,{useRef,useState} from 'react';
import {Bubbles} from '@opennova/ds-bot/cells.js';
import {UserMessageCell} from '@opennova/ds-bot/user-message.js';
import {OperationCard} from './operation-card.jsx';
import {ResearchSources} from './research-sources.jsx';
import {replyPresentation} from './reply-stream.mjs';
import {computerReport,requestStatusLabel,requestFailure} from './request-view.mjs';
import {ComputerReport} from './computer-report.jsx';
import {errorText} from './api.mjs';
import {TaskCard} from './tasks.jsx';
import {filmReportText} from './task-view.mjs';
import {GeneratedImage} from './generated-image.jsx';
import {Icon} from './icons.jsx';
import {extractEmbeddedJsonRender,summarizeEmbeddedSpec} from './workbench-conversation-spec.mjs';

function RichTurnBody({text,preview,roster,botId,sessionId,actions,onOpenWorkbench}){
  const raw=text||'';
  const segments=raw.includes('```json-render')
    ?extractEmbeddedJsonRender(raw,{streaming:!!preview&&!preview.interrupted,interrupted:preview?.interrupted})
    :[{kind:'text',text:raw}];
  const last=segments.at(-1);
  return <>
    {segments.map((seg,idx)=>{
      if(seg.kind==='text'){
        return <Bubbles key={idx} texts={[seg.text]} roster={roster} selfId={botId} sessionId={sessionId} actions={actions}/>;
      }
      if(seg.kind==='pending_card'){
        return <p key={idx} className="turn-status working" role="status">正在工作台生成交互卡片…</p>;
      }
      if(seg.kind==='interrupted_card')return null;
      const title=summarizeEmbeddedSpec(seg.spec);
      return <button key={idx} type="button" className="cc-embedded-card-link" onClick={e=>onOpenWorkbench?.(e)}>
        <Icon name="spark" width="14" height="14"/>
        <span className="cc-embedded-card-copy">
          <strong>{title}</strong>
          <small>在工作台查看完整卡片并操作</small>
        </span>
        <Icon name="open" width="12.5" height="12.5"/>
      </button>;
    })}
    {preview&&<p className={'turn-status '+(preview.interrupted?'interrupted':'working')} role="status">{last?.kind==='interrupted_card'?last.label:preview.label}</p>}
  </>;
}

export function ConversationMessage({message,replyStream,roster,botId,sessionId,actions,tasks=[],operations=[],busy,online,onAction,onOpenTask,onOpenWorkbench,api,project,onImageAction,onRefresh,visibleReviewIds}){
  const cancelling=useRef(false);
  const [cancelPending,setCancelPending]=useState(false),[cancelError,setCancelError]=useState('');
  const time=new Date(message.createdAt).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
  if(message.kind==='task_notification')return <section className="exchange task-notification" data-notification-id={message.id} aria-label={message.notificationObsolete?'历史任务汇报':'任务汇报'}>
    <div className="assistant-message">
      <div className="speaker-row">
        <div className="speaker-label"><span/> NOVA</div>
        <span className="cc-badge">{message.notificationResolution==='handled'?'已处理':message.notificationObsolete?'历史汇报':'任务汇报'}</span>
        <span className="speaker-time">{time}</span>
      </div>
      {message.notificationObsolete&&message.notificationResolution!=='handled'&&<p className="notification-history">历史汇报 · 任务状态已更新，请以任务详情为准。</p>}
      <RichTurnBody text={filmReportText(message.displayText||message.text)} roster={roster} botId={botId} sessionId={sessionId} actions={actions} onOpenWorkbench={onOpenWorkbench}/>
      {message.taskId&&<button type="button" className="notification-task-link" aria-label={'查看任务：'+(message.taskTitle||'任务详情')} onClick={()=>onOpenTask(message.taskId)}>查看任务 <span aria-hidden="true">→</span></button>}
    </div>
  </section>;
  const preview=replyPresentation(message,replyStream);
  const failure=requestFailure(message);
  const report=computerReport(message);
  const live=['queued','running'].includes(message.status);
  const waiting=message.status==='waiting_network';
  const recoveryProject=(waiting||message.networkResumeCount>0)
    ?message.binding?.projectContext?.project?.name||'项目对话':null;
  async function cancelWait(){
    if(cancelling.current)return;
    cancelling.current=true;setCancelPending(true);setCancelError('');
    try{await onAction('cancel',message.id);}catch(error){setCancelError(errorText(error));}
    finally{cancelling.current=false;setCancelPending(false);}
  }
  const cancelled=message.status==='cancelled'&&!failure;
  const savedMedia=operation=>project&&operations.filter(op=>op.operation===operation&&
    op.status==='completed'&&op.projectId===project.projectId&&op.artifact&&(
      operation==='image_generate'?op.file?.id:op.artifacts?.gif?.path
    )).map(record=><GeneratedImage key={record.id} record={record} api={api} project={project} disabled={busy||!online} onAction={onImageAction}/>);
  return <section className="exchange" data-request-id={message.id}>
    <div className="message-meta">{message.source==='voice'?'语音':message.source==='web'?'文字':'终端'} · {time}</div>
    <UserMessageCell node={{data:{content:[{type:'text',text:message.input}],time:message.createdAt}}} sessionId={sessionId} useRoster={select=>select(roster)} actions={actions}/>
    <div className="assistant-message">{tasks.filter(t=>t.requestId===message.id).map(task=><TaskCard key={task.id} task={task} onOpen={onOpenTask}/>)}<div className="speaker-row"><div className={'speaker-label'+(live?' is-live':'')}><span/> NOVA</div>{!cancelled&&<span className="cc-badge">{recoveryProject||(message.source==='voice'?'语音对话':'日常对话')}</span>}<span className="speaker-time">{time}</span></div>
      {!!operations.length&&<div className="inline-operations" aria-label="本轮操作">{operations.map(record=><OperationCard key={record.id} record={record} disabled={busy||!online} onAction={onAction} api={api} project={project} offline={!online} onRefresh={onRefresh} visibleReviewIds={visibleReviewIds}/>)}</div>}
      {savedMedia('image_generate')}
      {report&&<ComputerReport key={message.id} message={message} report={report} api={api} onRefresh={onRefresh}
        disabled={busy||!online||message.projectId!==project?.projectId}/>}
      {message.status==='completed'&&!failure?<>{(message.text||!report)&&<RichTurnBody text={message.text||'本轮已完成。'} roster={roster} botId={botId} sessionId={sessionId} actions={actions} onOpenWorkbench={onOpenWorkbench}/>}<ResearchSources sources={message.sources} derivations={message.derivations}/></>:<>
        {preview&&<div className={'reply-draft'+(preview.interrupted?' interrupted':'')} aria-label={preview.interrupted?'未完成的回答':'生成中的回答'} aria-busy={!preview.interrupted}>
          <RichTurnBody text={preview.text} preview={preview} roster={roster} botId={botId} sessionId={sessionId} actions={actions} onOpenWorkbench={onOpenWorkbench}/>
        </div>}
        {!report&&(!preview||preview.interrupted||waiting)&&<p className={'turn-status '+(failure?'error':cancelled?'interrupted':live?'working':'')} role="status" aria-label={failure?'本轮失败':undefined}>{requestStatusLabel(message,failure)}</p>}
        {waiting&&onAction&&<button type="button" className="notification-task-link" disabled={!online||cancelPending} onClick={cancelWait}>取消等待</button>}
        {waiting&&cancelError&&<p role="alert">{cancelError}</p>}
        {failure&&!report&&<details className="other-operations turn-diagnostic"><summary>错误详情</summary><p>{failure.details}</p></details>}
      </>}
      {savedMedia('gif_generate')}
    </div>
  </section>;
}

/** Only suppress unread cards whose current result is already in this loaded conversation page. */
export function uncoveredTaskNotices(tasks,messages){
  const notifications=messages.filter(message=>message.kind==='task_notification'&&(!message.notificationObsolete||message.notificationResolution==='handled'));
  return tasks.filter(task=>task.unread&&!notifications.some(message=>message.taskId===task.id&&message.runId===task.runId&&(!task.reportId||message.reportId===task.reportId)));
}

export function TaskNotices({tasks=[],messages=[],onOpenTask}){
  const uncovered=uncoveredTaskNotices(tasks,messages).slice(0,3);
  return uncovered.length?<div className="task-notice" role="status"><p>后台任务有新结果</p>{uncovered.map(task=><TaskCard key={task.id} task={task} onOpen={onOpenTask}/>)}</div>:null;
}

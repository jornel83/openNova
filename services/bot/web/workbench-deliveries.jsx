import {ReviewVideo} from './review-video.jsx';
import {codeGroups, changeSummary, changePage, reviewPatch} from './code-changes.mjs';
import './code-changes.css';
import React, {createContext, useContext, useEffect, useRef, useState} from 'react';
import {ImagePreviewButton} from './image-preview-button.jsx';
import {api} from './workbench-data.mjs';
import {errorText} from './api.mjs';
import {EditionLink} from './project-edition.jsx';
import {DocumentComparison} from './document-comparison.jsx';
import {DeliveryMarkdown} from './delivery-markdown.jsx';
import {FilmReviewContext} from './film-review-card.jsx';
import {RecastStoryboardContext} from './recast-storyboard.jsx';
import {filmReportText} from './task-view.mjs';
import {filmNativeSpecAnswer} from '../film-spec-answer.mjs';
import {uploadLabel} from '../spark-messages.mjs';

export const DeliveryContext = createContext({});
const statusLabels = {
  ready:'已就绪', working:'进行中', failed:'失败', partial:'部分完成', unknown:'已发出，结果未知',
  waiting_input:'待补充资料', unavailable:'文件不可用',
};
const kindLabels = {image:'图片',gif:'动图',document:'文档',table:'表格',patch:'补丁',video:'视频',audio:'音频',file:'文件',report:'报告'};
const mediaKinds = new Set(['image','gif','video','audio']);
const refOf = ({id,version}) => ({id,version});

export function DeliveryLink({props}) {
  const {focus} = useContext(DeliveryContext);
  return <button type="button" className="wb-btn-secondary jr-delivery-link" onClick={() => focus?.(props.id)}>
    {props.title || '回看交付版本'}
  </button>;
}

function TableExcerpt({text,format}) {
  if (!['csv','tsv','xlsx'].includes(format)) return <pre>{text}</pre>;
  const lines=text.replace(/\r\n/g,'\n').split('\n');
  const sheet=format==='xlsx' ? lines.shift() : null;
  const delimiter=format==='csv' ? ',' : '\t';
  const source=lines.join('\n'), rows=[];
  let row=[], cell='', quoted=false;
  // CSV fields may include commas, line breaks and doubled quotes. The worker already bounds the excerpt.
  for(let i=0;i<source.length && rows.length<8;i++){
    const ch=source[i];
    if(format==='csv' && ch==='"' && (quoted || !cell)){
      if(quoted && source[i+1]==='"'){cell+='"';i++;} else quoted=!quoted;
    } else if(!quoted && (ch===delimiter || ch==='\n')){
      row.push(cell);cell='';
      if(ch==='\n'){rows.push(row);row=[];}
    } else cell+=ch;
  }
  if(rows.length<8 && (cell || row.length))rows.push([...row,cell]);
  if(!rows.length || quoted)return <pre>{text}</pre>;
  const [headers,...sample]=rows;
  return <div className="jr-delivery-table"><table>
    <caption>{[sheet,'前 '+rows.length+' 行 · 最多 12 列'].filter(Boolean).join(' · ')}</caption>
    <thead><tr>{headers.slice(0,12).map((v,i)=><th scope="col" key={i}>{v}</th>)}</tr></thead>
    <tbody>{sample.map((values,i)=><tr key={i}>{values.slice(0,12).map((v,j)=><td key={j}>{v}</td>)}</tr>)}</tbody>
  </table></div>;
}

export function DeliveryPreview({item,videoRef,playRequest}) {
  const container = useRef(null);
  const [visible,setVisible] = useState(false), [attempt,setAttempt] = useState(0);
  const [preview,setPreview] = useState(null), [error,setError] = useState('');
  const {id,version,kind,projectId} = item;
  const stream = (kind === 'video' || kind === 'audio') && item.size > 64*1024*1024;
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') { setVisible(true); return; }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { setVisible(true); observer.disconnect(); }
    }, {rootMargin:'120px'});
    observer.observe(container.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!visible) return;
    let alive = true, url;
    setPreview(null); setError('');
    async function read() {
      if (stream) {
        const media = await api.call('delivery-media',{projectId,id,version});
        if (!/^\/web\/media\/[a-f0-9]{64}$/.test(media?.url)) throw Error('delivery_preview_unavailable');
        if (alive) setPreview({url:media.url});
        return;
      }
      const blob = await api.call('delivery-preview',{projectId,id,version});
      if (!alive) return;
      if (mediaKinds.has(kind)) {
        url = URL.createObjectURL(blob);
        setPreview({url});
      } else if (blob.type === 'application/pdf') {
        setPreview({pdf:true});
      } else {
        const limit = 16 * 1024;
        const text = await blob.slice(0,limit).text();
        if (alive) setPreview({text,truncated:blob.size > limit});
      }
    }
    read().catch(e => { if (alive) setError(errorText(e)); });
    return () => { alive=false; if (url) URL.revokeObjectURL(url); };
  },[visible,attempt,projectId,id,version,kind,stream]);
  const title = item.name || item.title;
  return <div className="jr-delivery-preview" ref={container}>
    {error ? <div role="alert">{error} <button type="button" className="wb-btn-secondary" onClick={() => setAttempt(n => n+1)}>重试预览</button></div>
      : !preview ? <span>正在读取预览…</span>
      : kind === 'video' ? <ReviewVideo src={preview.url} label={title} videoRef={videoRef} playRequest={playRequest} onError={() => setError('视频暂时无法播放。')}/>
      : kind === 'audio' ? <audio controls preload="metadata" src={preview.url} aria-label={title} onError={() => setError('音频暂时无法播放。')}/>
      : preview.url ? <div className="jr-chat-image jr-output-image">
          <ImagePreviewButton src={preview.url} title={title} onError={() => setError('无法显示这张图片。')}/>
        </div>
      : preview.pdf ? <span>PDF 文档，可打开原文件阅读。</span>
      : <><small>{kind === 'table' ? '表格预览' : kind === 'patch' ? '差异开头摘录' : '正文开头摘录'}{preview.truncated ? ' · 仅显示开头' : ''}</small>
        {kind==='table' ? <TableExcerpt text={preview.text} format={item.format}/> : <pre>{preview.text}</pre>}</>}
  </div>;
}

function Sources({sources=[]}) {
  const safe = sources.filter(source => /^https?:\/\//i.test(source?.url));
  if (!safe.length) return null;
  return <details><summary>查看来源（{safe.length}）</summary><ul>{safe.map((source,i) =>
    <li key={i}><a href={source.url} target="_blank" rel="noopener noreferrer">{source.title || source.url}</a></li>)}</ul></details>;
}

function versionLabel(item) {
  const value = item.source?.edition || item.version;
  return /^[\da-f]{64}$/i.test(value) ? value.slice(0,10) : value;
}

// Each retry of the same uncertain operation carries the original idempotency key.
export function useDeliveryAction() {
  const actionIds = useRef(new Map()), locked = useRef(false);
  const [working,setWorking] = useState(false), [error,setError] = useState('');
  async function run(endpoint, body) {
    if (locked.current) return false;
    locked.current=true; setWorking(true); setError('');
    const key = JSON.stringify([endpoint,body]);
    let actionId = actionIds.current.get(key);
    if (!actionId) { actionId=crypto.randomUUID(); actionIds.current.set(key,actionId); }
    try {
      await api.call(endpoint,{...body,actionId});
      actionIds.current.delete(key);
      return true;
    } catch(e) {
      setError(errorText(e)); return false;
    } finally { locked.current=false; setWorking(false); }
  }
  return {working,error,run};
}

function RunDecision({item,expectedProject,online,onUpdate}) {
  const [returning,setReturning]=useState(false), [text,setText]=useState('');
  const [receipt,setReceipt]=useState(null);
  const {working,error,run}=useDeliveryAction();
  const {capabilities}=item;
  const requested=capabilities.reviewAccept || capabilities.reviewReturn;
  const status=receipt || item.reviewStatus;
  if (!requested && !['accepted','changes_requested'].includes(status)) return null;
  async function decide(decision) {
    if (!expectedProject || !online || (decision==='request_changes' && !text.trim())) return;
    if(await run('delivery-review-run',{expectedProject,...refOf(item),decision,...(decision==='request_changes'?{text:text.trim()}:{})})){
      setReceipt(decision==='accept'?'accepted':'changes_requested');setReturning(false);setText('');onUpdate?.();
    }
  }
  return <section className="jr-run-decision" aria-label="本轮执行验收">
    <strong>本轮执行验收</strong>
    {status==='accepted' ? <p role="status">本轮已验收</p> : status==='changes_requested' ? <p role="status">本轮已退回</p> :
      <><p>处理“{item.title}”第 {item.version} 版执行报告。</p>
        <div className="jr-delivery-actions">
          {capabilities.reviewAccept && <button type="button" className="wb-btn-primary" disabled={!expectedProject || !online || working}
            onClick={()=>void decide('accept')}>验收本轮</button>}
          {capabilities.reviewReturn && !returning && <button type="button" className="wb-btn-secondary" disabled={!expectedProject || !online || working}
            onClick={()=>setReturning(true)}>退回并说明</button>}
        </div>
        {returning && <form className="jr-delivery-answer" onSubmit={e=>{e.preventDefault();void decide('request_changes');}}>
          <label>本轮返工要求<textarea autoFocus rows={2} maxLength={4000} value={text} onChange={e=>setText(e.target.value)}/></label>
          <div className="jr-delivery-actions">
            <button type="submit" className="wb-btn-primary" disabled={!expectedProject || !online || working || !text.trim()}>退回并开始返工</button>
            <button type="button" className="wb-btn-secondary" disabled={working} onClick={()=>setReturning(false)}>取消退回</button>
          </div>
        </form>}
      </>}
    {error && <p role="alert" className="wb-error">{error}</p>}
  </section>;
}

function DeliveryRow({item,visibility,VisibilityButton,selected,toggle,onAccepted,grouped,previewEnabled,compactReport}) {
  const {state,onUpdate,onActivate,busy,online} = useContext(FilmReviewContext);
  const recast = useContext(RecastStoryboardContext);
  const {feedback,onOpenTask,focus,feedbackVersions,records,proposalIds,renderImagePlan,imageControls} = useContext(DeliveryContext);
  const {working,error,run} = useDeliveryAction();
  const [applied,setApplied] = useState(false), [submitted,setSubmitted] = useState('');
  const [lookup,setLookup] = useState({}), lookupLock=useRef(false);
  const [answer,setAnswer] = useState(''), [confirmCancel,setConfirmCancel] = useState(false);
  const {id,version,source={},capabilities={}} = item;
  // Keep the inbox anchor and project actions. The music card already plays
  // the selected version, so avoid fetching every WAV on project open.
  const music = item.kind === 'audio' && /^music_[a-f0-9]{32}$/.test(source.operationId);
  const [playMusic,setPlayMusic] = useState(false);
  const board = recast?.board;
  const sameTask = board?.stage === 'started' && item.projectId === board.projectId && item.taskId === board.taskId;
  // The current film run has a single cancellation flow in the production bar.
  const dockRun = recast?.docked && sameTask && source.type==='film' && source.edition===board.version &&
    source.runId && source.runId===board.production?.runId ? board.production : null;
  const followLabel = dockRun && item.status==='working' &&
    ({paused:'已暂停跟进',pausing:'正在暂停',cancelling:'正在取消'})[dockRun.taskStatus];
  const failedTask = item.status === 'failed' && sameTask;
  const retry = failedTask && board.retry;
  // The remote receipt can predate the current execution report. Never attach
  // a new failure reason to an earlier attempt at the same shot.
  const shot = sameTask && source.type === 'film' && source.recordId &&
    board.production?.shots?.find(s => s.id === source.shotId && s.recordId === source.recordId);
  const upload = ['unknown','working'].includes(item.status) && source.runId === board?.production?.runId && uploadLabel(shot);
  const failedShot = retry && source.type === 'film' && source.shotId === retry.shotId &&
    (retry.recordId ? source.recordId === retry.recordId : source.runId === retry.runId);
  const failedRun = retry && source.type === 'report' && !source.artifactId && source.runId === retry.runId;
  const summary = ((failedTask || upload) && shot?.failureMessage) || (failedShot || (failedRun && retry.uploadResume) ? retry.message : source.type === 'report' && item.status === 'failed'
    ? filmReportText(item.summary) : item.summary);
  const key='delivery:'+JSON.stringify([id,version]);
  const bound = state?.focus==='work' && state.projectId===item.projectId && Number.isSafeInteger(state.revision);
  const expectedProject = bound ? {projectId:item.projectId,revision:state.revision} : null;
  const approved = item.accepted;
  const sent = item.feedbackAt || feedbackVersions?.has(JSON.stringify([id,version]));
  const label = item.status==='working' && submitted==='cancel' ? '已请求取消' :
    item.status==='waiting_input' && submitted==='answer' ? '已提交回答' : applied || item.applied ? '已应用' : approved ? '已选定' : sent ? '已提意见' : followLabel || upload || statusLabels[item.status] || item.status;
  const disabled = !online || working;
  const legacyKey=source.type==='operation' && item.kind==='image' && source.operationId ? 'image:'+source.operationId : null;
  const hiddenKey=visibility?.hidden.has(key) ? key : legacyKey && visibility?.hidden.has(legacyKey) ? legacyKey : null;
  const statusOnly = item.status==='working';
  const versionText = versionLabel(item);
  async function decide() {
    if (await run('delivery-accept',{expectedProject,items:[refOf(item)]})) {
      onAccepted(id); onUpdate?.();
    }
  }
  async function submitAnswer(text) {
    if (text && await run('delivery-answer',{expectedProject,id,version,text})) {
      setSubmitted('answer');setAnswer('');onUpdate?.();
    }
  }
  const meta = [item.deliveryRole==='primary' && item.kind==='video' ? '成片' : kindLabels[item.kind],item.name && item.name!==item.title ? item.name : null,
    item.videoInfo && item.videoInfo.width+' × '+item.videoInfo.height,
    item.videoInfo && Number(item.videoInfo.duration.toFixed(2))+' 秒',
    item.videoInfo && (item.videoInfo.hasAudio ? '含音轨' : '无音轨'),
    versionText && item.kind!=='status' ? '版本 '+versionText : null,
    grouped && item.createdAt ? new Date(item.createdAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'}) : null,
    Number.isFinite(item.size) ? (item.size>=1024*1024?(item.size/1024/1024).toFixed(1)+' MB':Math.ceil(item.size/1024)+' KB') : null].filter(Boolean);
  async function activate(){
    try { await onActivate?.(); } catch(e) {setLookup({message:errorText(e)});}
  }
  const operation=source.operationId && records?.get(source.operationId);
  async function checkOriginal() {
    if (lookupLock.current) return;
    lookupLock.current=true; setLookup({pending:true});
    try {
      const page=await api.call('project-deliveries',{projectId:item.projectId,operationId:source.operationId});
      const current=page.items.find(row=>row.projectId===item.projectId && row.source?.operationId===source.operationId);
      setLookup(current ? {message:'原操作最新记录 · '+(statusLabels[current.status] || current.status)+
        (current.summary ? ' · '+current.summary : ''),id:current.id}
        : {message:'本机尚未找到这次操作的后续回执，远端结果仍待核对。'});
      onUpdate?.();
    } catch(e) { setLookup({message:errorText(e)}); }
    finally {lookupLock.current=false;}
  }
  const report = summary && item.kind==='report' && <div className="jr-delivery-report">
      <DeliveryMarkdown text={summary} item={item}
        onOpen={bound && !disabled ? ref=>void run('delivery-open',{expectedProject,...refOf(ref)}) : undefined}/>
    </div>;
  const body = <>
    {meta.length>0 && <small>{meta.join(' · ')}</small>}
    {item.archived && <small>交付时的版本</small>}
    {report && (compactReport && summary.length>200 ? <details><summary>查看制作说明</summary>{report}</details> : report)}
    {summary && !report && (summary.length>700 ? <details><summary className="jr-delivery-summary">{summary.slice(0,240)}…</summary>
      <p className="jr-delivery-summary">{summary}</p></details> : <p className="jr-delivery-summary">{summary}</p>)}
    {previewEnabled && capabilities.preview && !item.proposal && (music && !playMusic
      ? <button type="button" className="wb-btn-secondary" onClick={()=>setPlayMusic(true)}>载入音频试听</button>
      : <DeliveryPreview item={item}/>)}
    {item.proposal && (!Array.isArray(item.proposal.changes) || !item.proposal.basePath) &&
      <small>旧版回执缺少文档对照内容，请核对原提案。</small>}
    {Array.isArray(item.proposal?.changes) && item.proposal.basePath && <DocumentComparison operationId={source.operationId} preview={item.proposal}
      project={expectedProject} api={api} offline={!online || !bound} disabled={busy || !bound}
      visibleReviewIds={proposalIds} onRefresh={async()=>onUpdate?.()}/>}
    {source.sourceId && bound && <EditionLink sourceId={source.sourceId} title="阅读完整版本" api={api} project={expectedProject} offline={!online}/>}
    {operation?.operation==='image_generate'&&renderImagePlan?.(operation,{...imageControls,disabled:imageControls.disabled||disabled})}
    {operation?.operation==='image_generate' && <details><summary>查看生成记录</summary><pre>{[
      operation.artifact?.path && '已保存　'+operation.artifact.path,
      '操作编号　'+operation.id, operation.generation?.taskId && '生成任务　'+operation.generation.taskId,
      operation.generation?.status && '服务状态　'+operation.generation.status,
      operation.generation?.errorCode && '服务错误码　'+operation.generation.errorCode,
    ].filter(Boolean).join('\n')}</pre></details>}
    <Sources sources={item.sources}/>
    {source.type==='report' && !source.artifactId && !failedRun &&
      <RunDecision item={item} expectedProject={expectedProject} online={online} onUpdate={onUpdate}/>}
    {bound && capabilities.answer && submitted!=='answer' && <form className="jr-delivery-answer" onSubmit={event=>{
      event.preventDefault();void submitAnswer(answer.trim());
    }}>
      {item.nativeSpecShot && <button type="button" className="wb-btn-primary" disabled={disabled || !!answer.trim()}
        onClick={()=>void submitAnswer(filmNativeSpecAnswer)}>接受原生规格，继续生成 {item.nativeSpecShot}</button>}
      <label>补充本轮所需资料<textarea rows={2} maxLength={4000} value={answer} onChange={e=>setAnswer(e.target.value)}/></label>
      <button type="submit" className="wb-btn-primary" disabled={disabled || !answer.trim()}>提交回答并接续任务</button>
    </form>}
    {bound && capabilities.cancel && !dockRun && submitted!=='cancel' && (confirmCancel ? <div className="jr-delivery-actions">
      <span>取消“{item.title}”的当前执行？</span>
      <button type="button" className="wb-btn-secondary" disabled={disabled || busy}
        onClick={async()=>{if(await run('delivery-cancel',{expectedProject,id,version})){setSubmitted('cancel');onUpdate?.();}setConfirmCancel(false);}}>确认取消</button>
      <button type="button" className="wb-btn-secondary" disabled={working} onClick={()=>setConfirmCancel(false)}>继续执行</button>
    </div> : <button type="button" className="wb-btn-secondary" disabled={disabled || busy} onClick={()=>setConfirmCancel(true)}>取消本轮任务</button>)}
    <div className="jr-delivery-actions">
      {failedRun && recast.focusRetry && <button type="button" className="wb-btn-secondary"
        onClick={recast.focusRetry}>查看 {retry.shotId} {retry.uploadResume?'续传选项':'重试选项'}</button>}
      {!bound && (capabilities.open || capabilities.feedback || capabilities.accept || capabilities.apply || capabilities.answer || capabilities.cancel || capabilities.reviewAccept || capabilities.reviewReturn || item.proposal || source.sourceId) &&
        <button type="button" disabled={!online || busy} className="wb-btn-secondary" onClick={()=>void activate()}>切换到此项目处理</button>}
      {bound && capabilities.open && <button type="button" className="wb-btn-secondary" disabled={disabled}
        onClick={() => void run('delivery-open',{expectedProject,id,version})}>查看文件</button>}
      {bound && capabilities.accept && !approved && <button type="button" className="wb-btn-primary" disabled={disabled}
        onClick={decide}>选定这版</button>}
      {bound && capabilities.apply && !applied && !item.applied && <button type="button" className="wb-btn-primary" disabled={disabled || busy}
        onClick={async()=>{if(await run('delivery-apply',{expectedProject,id,version})){setApplied(true);onUpdate?.();}}}>应用此补丁</button>}
      {bound && capabilities.feedback && <button type="button" className="wb-btn-secondary" disabled={disabled}
        onClick={() => feedback?.(item)}>提修改意见</button>}
      {!item.taskId && source.operationId && ['unknown','working','failed'].includes(item.status) &&
        <button type="button" className="wb-btn-secondary" disabled={lookup.pending || !online} onClick={checkOriginal}>
          {lookup.pending?'正在查询…':'查询原操作'}</button>}
      {item.taskId && ['unknown','failed','waiting_input','unavailable','partial','working'].includes(item.status) &&
        <button type="button" className="wb-btn-secondary" onClick={() => onOpenTask?.(item.taskId)}>查看原任务</button>}
      {item.previousId && <button type="button" className="wb-btn-secondary" onClick={() => focus?.(item.previousId)}>回看上一版</button>}
      {item.supersededBy && <button type="button" className="wb-btn-secondary" onClick={() => focus?.(item.supersededBy)}>查看新版</button>}
    </div>
    {lookup.message && <p role="status">{lookup.message} {lookup.id && lookup.id!==id &&
      <button type="button" className="wb-btn-secondary" onClick={()=>focus?.(lookup.id)}>查看当前交付</button>}</p>}
    {error && <p role="alert" className="wb-error">{error}</p>}
  </>;
  return <article id={'delivery-'+id} tabIndex={-1} className={'jr-delivery-row'+(hiddenKey?' is-hidden':'')} data-kind={item.kind}>
    {hiddenKey ? <VisibilityButton restoring kind="交付" title={item.title} onClick={()=>visibility.change(hiddenKey,false)}/>
      : <><header className="wb-gen-head">
        {toggle && <input type="checkbox" checked={selected} aria-label={'选择 '+item.title+' '+versionText} onChange={()=>toggle(item)}/>}
        <strong className="wb-gen-title">{item.title}</strong>
        <span className={'wb-badge wb-badge-'+(item.status==='failed'?'danger':item.status==='ready'?'emerald':'neutral')}>{label}</span>
        {visibility && <VisibilityButton kind="交付" title={item.title} onClick={()=>visibility.change(key,true)}/>}
      </header>
      {statusOnly ? <details className="wb-gen-body"><summary>{dockRun && source.shotId?'查看样片信息':'查看进度'}</summary>{body}</details> : <div className="wb-gen-body">{body}</div>}</>}
  </article>;
}

function LineStats({stats}) {
  return stats && <span className="jr-change-stats"><span>+{stats.added}</span><span>−{stats.removed}</span></span>;
}

function CodeChanges({group,renderItem,hidden}) {
  const {patch,files} = group;
  const {projectId,id,version,size} = patch;
  const [expanded,setExpanded] = useState(false), [selected,setSelected] = useState(null);
  const [preview,setPreview] = useState(null), [reviewing,setReviewing] = useState(false);
  const readable = !hidden && patch.capabilities?.preview;
  const loading = readable && !preview;
  const {text,truncated} = preview || {};
  useEffect(() => {
    if (!readable) return;
    let live = true;
    api.call('delivery-preview',{projectId,id,version}).then(async blob => {
      const text = await blob.text();
      const truncated = text.endsWith('\n…') || (Number.isFinite(size) && blob.size !== size);
      if (live) setPreview({text,truncated});
    }).catch(() => { if (live) setPreview({}); });
    return () => { live=false; };
  },[projectId,id,version,size,readable]);
  const names = JSON.stringify(files.map(item=>[item.id,item.name]));
  const {entries:rows,total,complete,attachments} = React.useMemo(()=>changeSummary(text,files,truncated),[text,names,truncated]);
  useEffect(()=>{
    if (selected?.id!==id || !truncated) return;
    let live=true;
    setReviewing(true);
    reviewPatch((name,body)=>api.call(name,body),patch).then(full=>{
      if (live && full) setPreview({text:full,truncated:false});
    }).catch(()=>{/* Keep the archived excerpt for older or busy tasks. */})
      .finally(()=>{ if(live) setReviewing(false); });
    return ()=>{ live=false; };
  },[selected?.id,id,truncated]);
  const {visible,extra} = changePage(rows,expanded);
  const active = selected && rows.find(row=>row.path===selected.path);
  function show(item,path) {
    setSelected(selected?.id===item.id && selected.path===path ? null : {id:item.id,path});
  }
  return <section className="jr-changes" aria-label="代码变更">
    <div className="jr-change-head">
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><path d="M3 1.5h6l4 4v9H3z M9 2v4h4 M5 9h6 M5 12h4"/></svg>
      <strong>{complete ? `${rows.length} 个文件变更` : loading ? '正在统计变更…' : rows.length ? `${rows.length} 个相关文件 · 统计不完整` : '代码变更'}</strong>
      <LineStats stats={total}/>
      <button type="button" className="wb-btn-secondary" aria-expanded={selected?.id===id && !selected.path}
        onClick={()=>show(patch)}>{selected?.id===id && !selected.path ? '收起变更' : '查看变更'}</button>
    </div>
    {visible.map(row=><button type="button" className="jr-change-file" key={row.path} title={row.path}
      aria-expanded={active===row} onClick={()=>show(row.items?.[0] || patch,row.path)}>
      <span>{row.path.slice(0,row.path.lastIndexOf('/')+1)}</span><strong>{row.path.split('/').pop()}</strong>
      <LineStats stats={row.stats}/>
    </button>)}
    {extra>0 && <button type="button" className="jr-change-more" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>
      {expanded ? '收起文件' : `再显示 ${extra} 个文件`}</button>}
    {selected?.id===id && text && <pre key={active?.path || id}>{active?.text || text}</pre>}
    {selected?.id===id && truncated && <small>{reviewing ? '正在核对完整差异…' : '仅显示归档差异开头，完整内容请查看补丁文件。'}</small>}
    {active?.text && selected.id!==id && <button type="button" className="jr-change-more" onClick={()=>show(patch,active.path)}>查看此文件差异</button>}
    {[patch,...files].map(item=>{
      const open=selected?.id===item.id;
      const attachment=attachments.includes(item);
      return <details className="jr-delivery-technical jr-change-detail" key={item.id} open={open}
        onToggle={e=>{
          if(e.currentTarget.open && !open) setSelected({id:item.id});
          if(!e.currentTarget.open && open) setSelected(null);
        }}>
        <summary hidden={!attachment && !open}>{attachment ? '附件 · '+item.name : '收起详情'}</summary>
        {renderItem(item,open && (item!==patch || (!loading && !text)))}
      </details>;
    })}
  </section>;
}

export function DeliveryGroupView({ids,technicalCount=0,visibility,VisibilityButton,renderFilm}) {
  const {byId} = useContext(DeliveryContext);
  const {state,online,onUpdate} = useContext(FilmReviewContext);
  const {working,error,run} = useDeliveryAction();
  const [chosen,setChosen] = useState(new Set()), [confirmed,setConfirmed] = useState(new Set());
  const [technicalOpen,setTechnicalOpen] = useState(false);
  const split=ids.length-technicalCount;
  const main=ids.slice(0,split).map(id=>byId?.get(id)).filter(Boolean);
  const groups=codeGroups(main);
  const cards=new Map(groups.map(group=>[group.patch,group]));
  const grouped=new Set(groups.flatMap(group=>[...group.files,...group.logs]));
  const primary=main.filter(item=>!grouped.has(item));
  const movieReports=new Set(primary.filter(item=>item.deliveryRole==='primary' && item.kind==='video' &&
    item.status==='ready' && item.source?.reportId).map(item=>item.source.reportId));
  const technical=ids.slice(split).map(id=>byId?.get(id)).filter(Boolean);
  const items=[...main,...technical];
  technical.push(...groups.flatMap(group=>group.logs));
  const hasProjectFiles=technical.some(item=>item.deliveryRole==='supporting');
  const unavailable=technical.filter(item=>item.status==='unavailable').length;

  const candidates=items.filter(item=>item.capabilities?.accept && item.source?.type!=='film' &&
    !item.accepted && !confirmed.has(item.id) && state?.projectId===item.projectId && state.focus==='work');
  const selected=candidates.filter(item=>chosen.has(item.id));
  const multi=candidates.length>1;
  function toggle(item) {
    setChosen(prev=>{const next=new Set(prev); if(next.has(item.id)) next.delete(item.id); else next.add(item.id); return next;});
  }
  async function acceptBatch() {
    if (!selected.length || !online) return;
    const items=selected.map(refOf);
    if(await run('delivery-accept',{expectedProject:{projectId:state.projectId,revision:state.revision},items})) {
      setConfirmed(prev=>new Set([...prev,...items.map(item=>item.id)])); setChosen(new Set()); onUpdate?.();
    }
  }
  function renderItem(item,previewEnabled) {
    return item.source?.type==='film' && item.status==='ready' && !item.supersededBy
      ? <React.Fragment key={item.id}>{renderFilm(item)}</React.Fragment>
      : <DeliveryRow key={JSON.stringify([item.id,item.version])} item={confirmed.has(item.id)?{...item,accepted:true}:item}
          compactReport={movieReports.has(item.source?.reportId)}
          visibility={visibility} VisibilityButton={VisibilityButton} grouped={items.length>1} selected={chosen.has(item.id)}
          previewEnabled={previewEnabled} onAccepted={id=>setConfirmed(prev=>new Set(prev).add(id))}
          toggle={multi && candidates.includes(item) && (selected.length<50 || chosen.has(item.id)) ? toggle : null}/>;
  }
  const counts=new Map();
  const visible=hasProjectFiles || groups.length ? primary : items;
  for(const item of visible)counts.set(item.status,(counts.get(item.status)||0)+1);
  return <div className="jr-delivery-group">
    {visible.length>1 && <div className="jr-delivery-group-heading"><strong>{visible.length} 项交付</strong>
      <span>{[...counts].map(([status,n])=>n+' 项'+(statusLabels[status]||status)).join('，')}</span></div>}
    {primary.length>0 && <div className={'jr-delivery-list'+(primary.length>1 && primary.every(item=>['image','gif'].includes(item.kind))?' is-gallery':'')}>
      {primary.map(item=>{
        if (!cards.has(item)) return renderItem(item,true);
        const key=JSON.stringify([item.id,item.version]);
        const hidden=visibility?.hidden.has('delivery:'+key);
        return <CodeChanges key={key+hidden} group={cards.get(item)} hidden={hidden} renderItem={renderItem}/>;
      })}
    </div>}
    {technical.length>0 && <details className="jr-delivery-technical" onToggle={e=>setTechnicalOpen(e.currentTarget.open)}>
      <summary>{hasProjectFiles ? '查看工程附件' : '查看技术详情'}（{technical.length}{unavailable ? '，其中 '+unavailable+' 项不可用' : ''}）</summary>
      <div className="jr-delivery-list">{technical.map(item=>renderItem(item,technicalOpen))}</div>
    </details>}
    {selected.length>0 && <div className="jr-delivery-batch">
      <p>{selected.length===50?'每次最多选定 50 项。':''}将选定 {selected.map(item=>item.title+'（'+versionLabel(item)+'）').join('、')}</p>
      <button type="button" className="wb-btn-primary" disabled={working || !online} onClick={acceptBatch}>确认选定这 {selected.length} 项</button>
    </div>}
    {error && <p className="wb-error" role="alert">{error}</p>}
  </div>;
}

import React, {createContext, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {isRecastProductionBusy, recastBoardVideoModel, recastProgress, recastRouteLabel} from '../recast-activity.mjs';
import {RecastProgress,ShotTracking} from './recast-progress.jsx';
import {isHappyWanModel, recastVideoModels, recastVideoModelLabel, sparkVeda} from '../aesthetic-video-models.mjs';
import {CHAT_IMAGE_ACCEPT, CHAT_IMAGE_MAX_BYTES} from '../chat-image-spec.mjs';
import {filmEditionButton} from '../film-edition-confirmation.mjs';
import {api, useWorkbenchRead} from './workbench-data.mjs';
import {errorText} from './api.mjs';
import {Icon} from './icons.jsx';
import {useRecastRetakes,FrameReviewOption} from './recast-retake.jsx';
import {RecastEdition} from './recast-edition.jsx';

export const RecastStoryboardContext = createContext(null);

export function matchesRecastEdition(storyboard, edition) {
  if (!storyboard || !edition || storyboard.version !== edition.version ||
      storyboard.timelineSha256 !== edition.timelineSha256 || !Array.isArray(edition.generateShots)) return false;
  const planned = [...storyboard.generateShots].sort();
  const offered = [...edition.generateShots].sort();
  return planned.length === offered.length && planned.every((id, index) => id === offered[index]);
}

// A text-only retry often follows a failed request containing the reference photos.
// Only offer recent messages for this same shot. The user chooses any photo.
function recentFeedback(board, messages) {
  let draft;
  for (const message of (messages ?? []).slice().reverse()) {
    if (message.kind !== 'request' || message.projectId !== board.projectId) continue;
    if (!['failed','completed'].includes(message.status) || !message.input?.trim() || message.input.length > 1000) break;
    const ids = new Set(message.input.match(/\bS\d+\b/gi)?.map(id => id.toUpperCase()));
    const shot = ids.size === 1 && board.previews.find(s => s.canRevise && ids.has(s.id.toUpperCase()));
    if (!shot || (draft && draft.shotId !== shot.id)) break;
    draft ??= {shotId:shot.id, feedback:message.input, failed:message.status === 'failed'};
    if (message.images?.length) {
      draft.images = message.images.filter(image => image.projectId === board.projectId);
      break;
    }
  }
  return draft;
}

function ReferenceImage({projectId, id, file, label}) {
  const [src,setSrc] = useState('');
  useEffect(() => {
    let active = true, url;
    const image = file ? Promise.resolve(file) : api.call('project-chat-image-preview', {projectId,id});
    image.then(blob => {
      if (active) { url = URL.createObjectURL(blob); setSrc(url); }
    }).catch(() => { if (active) setSrc(''); });
    return () => { active = false; if (url) URL.revokeObjectURL(url); };
  }, [projectId,id,file]);
  return src ? <img src={src} alt={label}/> : <small>{label}</small>;
}

function RevisionDialog({board, shot, Preview, initial, history, busy, error, onCancel, onSubmit}) {
  const dialog = useRef(null), picker = useRef(null), text = useRef(null);
  const [feedback,setFeedback] = useState(initial.feedback ?? '');
  const [reference,setReference] = useState(initial.reference);
  const [fileError,setFileError] = useState('');
  useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal();
    text.current.focus();
    return () => { if (node.open) node.close(); };
  }, []);
  function select(image) {
    setFileError('');
    setReference(image);
  }
  function attach(files) {
    if (busy || !files?.length) return;
    const file = files[0];
    if (files.length !== 1) return setFileError('请选择一张样式参考图。');
    if (!file.size || !CHAT_IMAGE_ACCEPT.split(',').includes(file.type)) return setFileError(errorText(Error('invalid_chat_image')));
    if (file.size > CHAT_IMAGE_MAX_BYTES) return setFileError(errorText(Error('chat_image_too_large')));
    select({file});
  }
  const linked = board.previews.filter(s => s.reused?.includes(shot.id)).map(s => s.id);
  return <dialog className="jr-recast-dialog" ref={dialog} aria-label={shot.id+' 修改首帧'}
    onCancel={event => {
      if (event.target !== event.currentTarget) return; // The enlarged preview owns its own dialog.
      event.preventDefault();
      if (!busy) onCancel();
    }}
    onPaste={event => {
      if (event.clipboardData.files?.length) { event.preventDefault(); attach(event.clipboardData.files); }
    }}>
    <div className="jr-recast-summary">
      <div className="jr-media-frame" style={{aspectRatio:board.target.width+'/'+board.target.height}}>
        <Preview projectId={board.projectId} path={shot.path} revision={board.manifestSha256} kind="image"
          alt={shot.id+' 当前首帧'} imageLabel={'放大 '+shot.id+' 当前首帧'}/>
      </div>
      <div><strong>修改 {shot.id} 首帧</strong>
        <p>当前视觉模型分析模板和参考图，本地 Spark 的 MiniMax H3 Image 只用本镜人物原照重新出图。确认整版后才生成视频。</p>
        {!!linked.length && <p>{linked.join('、')} 复用此镜，画面会同步更新。</p>}
      </div>
    </div>
    <div className="jr-recast-line">
      <strong>修改意见</strong>
      {history && !feedback && <button type="button" className="wb-btn-secondary" disabled={busy}
        onClick={() => { setFeedback(history.feedback); text.current.focus(); }}>带入上次意见</button>}
      <small>{feedback.length} / 1000</small>
    </div>
    <textarea ref={text} aria-label={shot.id+' 修改意见'} rows={4} maxLength={1000} disabled={busy}
      placeholder="写明要改的细节和希望保留的部分" value={feedback} onChange={event => setFeedback(event.target.value)}/>
    <div className="jr-recast-line">
      <button type="button" className="wb-btn-secondary" disabled={busy} onClick={() => picker.current.click()}>
        <Icon name="image"/>{reference ? '更换参考图' : '添加样式参考图'}</button>
      <input hidden type="file" ref={picker} aria-label="选择样式参考图" accept={CHAT_IMAGE_ACCEPT} disabled={busy}
        onChange={event => { attach(event.target.files); event.target.value = ''; }}/>
      {!reference && <small>选填，可粘贴一张图片</small>}
      {reference && <>
        <ReferenceImage key={reference.id || 'file'} projectId={board.projectId} {...reference} label="已选样式参考图"/>
        <button type="button" className="wb-btn-secondary" disabled={busy} onClick={() => select(null)}>移除参考图</button>
      </>}
    </div>
    {!!history?.images?.length && !reference && <div className="jr-recast-line">
      <span>从上次消息中选用</span>
      {history.images.map((image,i) => <button type="button" className="wb-btn-secondary" key={image.id}
        disabled={busy} aria-label={'用图 '+(i+1)+' 作为样式参考'} onClick={() => select({id:image.id})}>
        <ReferenceImage projectId={board.projectId} id={image.id} label={'图 '+(i+1)}/>图 {i+1}</button>)}
    </div>}
    {(fileError || error) && <p role="alert" className="wb-error">{fileError || error}</p>}
    <div className="wb-card-actions">
      <button type="button" className="wb-btn-secondary" disabled={busy} onClick={onCancel}>取消</button>
      <button type="button" className="wb-btn-primary" disabled={busy || !feedback.trim() || feedback.length > 1000}
        onClick={() => onSubmit({shotId:shot.id, feedback:feedback.trim(), reference})}>
        {busy ? '正在提交…' : '重新生成 '+shot.id+' 首帧'}</button>
    </div>
  </dialog>;
}

export function RecastStoryboardSession({project, state, online, messages, refreshProgress, openTask, analyzeTemplate, onProductionBusyChange, progressSlot, Preview, children}) {
  const bound = project?.sceneId === 'film' && state?.focus === 'work' && state.projectId === project.id &&
    Number.isSafeInteger(state.revision);
  const expectedProject = bound ? {projectId:project.id, revision:state.revision} : null;
  const read = useWorkbenchRead(bound && online !== false ? 'recast-storyboard' : null, {expectedProject});
  const feedbackId = messages?.findLast(m => m.projectId === project?.id && m.filmShot)?.id;
  const lastFeedback = useRef(feedbackId);
  useEffect(() => {
    // A new note can arrive before the next scheduled storyboard refresh.
    if (feedbackId && feedbackId !== lastFeedback.current && bound && online !== false) read.reload();
    lastFeedback.current = feedbackId;
  }, [feedbackId,bound,online,read.reload]);
  const [control,setControl]=useState(null);
  const [controlResult,setControlResult]=useState(null);
  const [controlError,setControlError]=useState(null);
  const controlFlight=useRef(null);
  const scope=bound?JSON.stringify(expectedProject):null;
  const liveScope=useRef(null);
  useLayoutEffect(()=>{liveScope.current=scope;return ()=>{liveScope.current=null;};},[scope]);
  const controlling=Boolean(scope&&control===scope);
  const value = controlResult?.scope===scope && controlResult?.previous===read.value ? controlResult?.next : read.value;
  const board = bound && !read.error && value?.projectId === project.id && ['ready','started'].includes(value.stage) ? value : null;
  // A retry keeps the approved manifest but changes the execution it belongs to.
  const key = board ? JSON.stringify([project.id, state.revision, board.manifestSha256, board.stage, board.taskId,
    board.production?.runId, board.production?.revision,
    board.retry?.runId, board.retry?.filmRevision, board.retry?.shotId, board.retry?.recordId,
    board.retry?.mode, board.retry?.uploadResume, board.retry?.remoteTaskId]) : null;
  const active = useRef(null);
  const [reviewChoice,setReviewChoice] = useState(null);
  const reviewFrames=Boolean(key && key===reviewChoice);
  const [modelChoice,setModelChoice] = useState(null);
  useLayoutEffect(() => {
    active.current = key;
    // Reset before the new board is interactive, never after its first selection.
    setReviewChoice(null);
    setModelChoice(null);
    return () => { active.current = null; };
  }, [key]);
  const flight = useRef(null);
  const [pending, setPending] = useState(null);
  const [receipt, setReceipt] = useState(null);
  const [failure, setFailure] = useState(null);
  const [editor,setEditor] = useState(null);
  const [submitting,setSubmitting] = useState(null);
  const [submitted,setSubmitted] = useState(null);
  const [editionSubmitted,setEditionSubmitted] = useState(null);
  const updatedShot = useRef(null);
  const retryButton = useRef(null);
  // Keep the successful receipt visible until polling catches up with this dispatch.
  const started = receipt?.key === key ? receipt.value : board?.stage === 'started' ? board : null;
  const retry = started === board && board?.stage === 'started' ? board.retry : null;
  const production = started?.production;
  const selectedModel = modelChoice?.key === key ? modelChoice.id : sparkVeda.id;
  const videoModel = started ? recastBoardVideoModel(started) : board?.planning?.running
    ? board.planning.videoModel ?? sparkVeda.id : selectedModel;
  const cloud = isHappyWanModel(videoModel);
  const produced = new Map(production?.shots?.map(s=>[s.id,s]));
  const retryShot = retry && produced.get(retry.shotId);
  // Ordinary retrieval must never imply consent to complete an upload and start the GPU job.
  const uploadResume = !cloud && retry?.uploadResume === true && retry.mode === 'resume' &&
    ['spark_upload_interrupted','spark_upload_memory_changed'].includes(retryShot?.recoveryCode) &&
    retryShot.status === 'unknown' && !retryShot.following && !retryShot.artifact &&
    !!retry.recordId && retryShot.recordId === retry.recordId &&
    !!retry.remoteTaskId && retryShot.remoteTaskId === retry.remoteTaskId;
  const canRetry = Boolean(retry?.runId && board.taskId && board.generateShots.includes(retry.shotId) &&
    (uploadResume || (!retry.uploadResume && !retryShot?.recoveryCode?.startsWith('spark_upload_'))) &&
    Number.isSafeInteger(retry.filmRevision) && retry.filmRevision > 0 &&
    (!board.production?.runId || board.production.runId === retry.runId) &&
    (board.production?.revision == null || board.production.revision === retry.filmRevision));
  const remaining = canRetry ? (retry.remainingShots ?? []).filter(id => id !== retry.shotId) : [];
  const failureMessage = ['paused','cancelled'].includes(production?.taskStatus) ? null : canRetry ? retry.message || retry.shotId+' 生成中断。' : started?.failureMessage;
  const revision = submitted?.board === board ? {stage:'revising',shotId:submitted.shotId} : board?.revisionRequest;
  const editionRequest = board && editionSubmitted === board ? {stage:'revising'} : board?.editionRequest;
  const creatingEdition = editionRequest?.stage === 'revising';
  const canRecoverImage=revision?.stage==='failed' && !!revision.feedback &&
    ['recast_image_pending','recast_image_disconnected','recast_image_status_unknown',
      'recast_image_delivery_failed','recast_image_download_failed'].includes(revision.reason);
  const disabled = !board || Boolean(started) || pending === key || submitting === key || creatingEdition ||
    ['revising','paused'].includes(revision?.stage) || !!board?.dispatching || !!board?.planning?.running ||
    controlling || Boolean(read.error) || online === false;
  const editing = board && !started && revision?.stage !== 'revising' && editor?.key === key &&
    board.previews.find(s => s.canRevise && s.id === editor.shotId);
  const history = board && !started ? recentFeedback(board,messages) : null;
  const redoOverlay = canRetry && retryShot?.recoveryCode?.startsWith('recast_overlay_');
  // A fresh view can see a request on the host before a new run exists.
  const dispatchBlocked = online === false || pending === key || controlling || !!read.error || !!board?.dispatching || creatingEdition;
  const retakes = useRecastRetakes({api,expectedProject,videoModel,disabled:dispatchBlocked,
    production:production && production.taskId === started.taskId && production.version === started.version &&
      production.manifestSha256 === started.manifestSha256 ? production : null,
    refresh:read.reload,onResult:result => {
      setReceipt({key,value:result});
      refreshProgress?.();
      read.reload();
    }});
  const shotActionBlocked = dispatchBlocked || !!retakes.pendingShot;
  async function submitEdition(changes) {
    if (!board.canCreateEdition || active.current!==key || working || shotActionBlocked || flight.current===key)
      throw Error('recast_storyboard_changed');
    flight.current=key;
    setPending(key);
    setFailure(null);
    try {
      const channel=changes?'recast-edition-create':'recast-edition-discard';
      const result=await api.call(channel,{expectedProject,manifestSha256:board.manifestSha256,...changes});
      if (active.current!==key) return;
      if (changes) {
        if (result?.stage!=='revising') throw Error('recast_storyboard_changed');
        setEditionSubmitted(board);
      } else {
        if (result?.stage!=='started' || result.projectId!==project.id ||
            result.taskId!==board.edition.parentTaskId || result.version!==board.edition.parentVersion)
          throw Error('recast_storyboard_changed');
        setControlResult({scope,previous:read.value,next:result});
        setReceipt(null);
      }
      refreshProgress?.();
    } finally {
      if (flight.current===key) flight.current=null;
      setPending(current=>current===key?null:current);
      if (active.current===key) read.reload();
    }
  }
  async function usePrevious() {
    if (!production?.restore || active.current !== key || shotActionBlocked || flight.current === key) return;
    const {shotId,recordId,sha256} = production.restore;
    flight.current = key;
    setPending(key);
    setFailure(null);
    try {
      const result = await api.call('recast-storyboard-restore', {expectedProject,manifestSha256:board.manifestSha256,
        taskId:started.taskId,runId:production.runId,filmRevision:production.revision,shotId,recordId,sha256});
      if (active.current !== key) return;
      const restored = result.production?.shots?.find(s => s.id === shotId);
      if (result.stage !== 'started' || result.projectId !== project.id || result.version !== board.version ||
          result.manifestSha256 !== board.manifestSha256 || result.taskId !== started.taskId ||
          result.production?.revision !== production.revision + 1 || result.production.restoredShot !== shotId ||
          restored?.recordId !== recordId || restored.artifact?.sha256 !== sha256) throw Error('recast_retake_stale');
      setReceipt({key,value:result});
      refreshProgress?.();
    } catch (error) {
      if (active.current === key) setFailure({key,message:errorText(error)});
    } finally {
      if (flight.current === key) flight.current = null;
      setPending(current => current === key ? null : current);
      if (active.current === key) read.reload();
    }
  }
  const latest = retakes.latest;
  const canRecompose = production?.outputStatus === 'outdated' && production.progress?.canRequestEdit;

  function edit(shotId, feedback) {
    if (disabled || flight.current === key) return;
    const retry = revision?.stage === 'failed' && revision.shotId === shotId;
    const saved = retry && submitted?.key === key && submitted.shotId === shotId ? submitted : null;
    setFailure(null);
    setEditor(saved ?? {key,shotId,feedback:retry ? revision.feedback : feedback,
      reference:retry && revision.referenceId ? {id:revision.referenceId} : undefined});
  }

  async function revise({shotId,feedback,reference,recoverOnly=false}) {
    if (disabled || flight.current === key || (recoverOnly
      ? !canRecoverImage || editing || revision.shotId !== shotId : editing?.id !== shotId)) return;
    flight.current = key;
    setSubmitting(key);
    setFailure(null);
    try {
      let referenceId = reference?.id;
      if (reference?.file) {
        const upload = await api.uploadProjectChatImage({projectId:project.id, file:reference.file});
        if (active.current !== key) return;
        if (!upload?.id || upload.projectId !== project.id) throw Error('recast_reference_unreadable');
        referenceId = upload.id;
      }
      const result = await api.call('recast-storyboard-revise', {expectedProject,manifestSha256:board.manifestSha256,
        shotId,feedback,...(referenceId ? {referenceId} : {}),...(recoverOnly ? {recoverOnly:true} : {})});
      if (active.current !== key) return;
      if (result.stage !== 'revising' || result.shotId !== shotId) throw Error('recast_revision_failed');
      setSubmitted({key,board,shotId,feedback,reference:referenceId ? {id:referenceId} : reference,recoverOnly});
      setEditor(null);
    } catch (error) {
      if (active.current === key) setFailure({key,message:errorText(error)});
    } finally {
      if (flight.current === key) flight.current = null;
      setSubmitting(current => current === key ? null : current);
      if (active.current === key) read.reload();
    }
  }

  // A long template may exceed the planning window. Only continue when
  // the same approved board made measurable progress and is still open.
  async function confirmBoard(request) {
    let completed=(board.planning?.videoModel ?? sparkVeda.id)===request.videoModel ? board.planning?.completed ?? 0 : 0;
    for (;;) {
      try {
        return await api.call('recast-storyboard-confirm', reviewFrames?{...request,reviewFrames:true}:request);
      } catch (error) {
        if (error.code !== 'recast_motion_timeout' || active.current !== key) throw error;
        const next=await api.call('recast-storyboard',{expectedProject});
        if (active.current !== key || next.projectId !== board.projectId ||
            next.manifestSha256 !== board.manifestSha256 || next.version !== board.version) throw error;
        if (next.stage === 'started') return next;
        if (!next.planning) throw error;
        if ((next.planning.videoModel ?? sparkVeda.id) !== request.videoModel) throw Error('recast_video_model_conflict');
        const count=next.planning.completed;
        if (next.stage !== 'ready' || !Number.isInteger(count) || count<=completed ||
            count>board.generateShots.length || next.revisionRequest?.stage==='revising') throw error;
        completed=count;
        read.reload();
      }
    }
  }

  async function startProduction(retrying = false) {
    if (active.current !== key || flight.current === key || pending === key ||
        (retrying ? !canRetry || shotActionBlocked : disabled || editing)) return;
    flight.current = key;
    setPending(key);
    setFailure(null);
    try {
      const request = {expectedProject, manifestSha256:board.manifestSha256};
      const result = retrying
        ? await api.call('recast-storyboard-retry', {...request,taskId:board.taskId,runId:retry.runId,
            filmRevision:retry.filmRevision,shotId:retry.shotId,...(uploadResume?{uploadResume:true}:{})})
        : await confirmBoard(board.generateShots.length ? {...request,videoModel} : request);
      if (active.current !== key) return;
      if (result.stage !== 'started' || result.projectId !== project.id || result.version !== board.version ||
          result.manifestSha256 !== board.manifestSha256 || !result.taskId ||
          (retrying && result.taskId !== board.taskId)) throw Error('未能核对本版制作回执。');
      if (board.generateShots.length && recastBoardVideoModel(result) !== videoModel) throw Error('recast_video_model_conflict');
      if (retrying && result.retry?.runId === retry.runId && result.retry.filmRevision === retry.filmRevision)
        throw Error('recast_retry_stale');
      setReceipt({key,value:result});
      refreshProgress?.();
    } catch (error) {
      if (active.current === key) setFailure({key,message:errorText(error)});
    } finally {
      if (flight.current === key) flight.current = null;
      setPending(current => current === key ? null : current);
      if (active.current === key) read.reload();
    }
  }

  const fixed = project?.recastMode === 'fixed-template' || value?.recastMode === 'fixed-template';
  const available = fixed && bound && online !== false && !read.error && value?.projectId === project.id;
  const canPrepare = available && analyzeTemplate && (['failed','unprepared'].includes(value.stage) || value.needsAnalysis);
  const analysis = useRef(null);
  useLayoutEffect(() => {
    // Another window can start work during recognition. A poll of our own
    // preparation, however, must not suppress the handoff to analysis.
    analysis.current = available && (canPrepare || value.stage === 'preparing') ? analyzeTemplate : null;
  }, [available,canPrepare,analyzeTemplate,value?.stage]);
  const prepFlight = useRef(null);
  const [preparingScope,setPreparingScope] = useState(null);
  const preparing = !!scope && preparingScope === scope;
  const [prepFailure,setPrepFailure] = useState(null);
  const prepError = prepFailure?.scope === scope ? prepFailure.message : '';
  const visible=started??value;
  const current=visible?.projectId===project?.id && bound;
  const working=Boolean(preparing||retakes.pendingShot||controlling||(key&&(pending===key||submitting===key))||
    revision?.stage==='revising'||creatingEdition||isRecastProductionBusy(visible));
  useLayoutEffect(()=>{
    if(!bound||!onProductionBusyChange||(!working&&(!current||read.error)))return;
    onProductionBusyChange(working);
  },[bound,current,working,onProductionBusyChange,read.error]);
  async function controlProduction(action,fields){
    if(!scope||controlFlight.current||read.error||online===false)return;
    const channel=fields.controlId?'recast-preparation-control':'recast-production-control';
    controlFlight.current=scope;
    setControl(scope);
    setControlError(null);
    try{
      const next=await api.call(channel,{expectedProject,action,...fields});
      if(liveScope.current!==scope)return;
      if(next?.projectId!==project.id||fields.taskId&&fields.taskId!==next.taskId)throw Error('recast_control_stale');
      setControlResult({scope,previous:read.value,next});
      setReceipt(null);
      refreshProgress?.();
    }catch(error){
      if(liveScope.current===scope)setControlError({key:progressKey,message:errorText(error)});
    }finally{
      controlFlight.current=null;
      setControl(null);
      if(liveScope.current===scope)read.reload();
    }
  }
  async function retryPreparation() {
    if (!canPrepare || prepFlight.current === scope || liveScope.current !== scope) return;
    prepFlight.current=scope;
    setPreparingScope(scope); setPrepFailure(null);
    try {
      const result = await api.call('recast-storyboard-prepare',{expectedProject});
      if(liveScope.current!==scope)return;
      if (result?.projectId!==project.id) throw Error('project_state_changed');
      if (result.stage==='unsupported_template') await analysis.current?.(expectedProject,result.inputPaths);
      else setControlResult({scope,previous:read.value,next:result});
    }
    catch (error) {
      if(liveScope.current===scope)setPrepFailure({scope,message:errorText(error)});
    } finally {
      if(prepFlight.current===scope)prepFlight.current=null;
      setPreparingScope(current=>current===scope?null:current);
      if(liveScope.current===scope)read.reload();
    }
  }

  // First-frame work precedes review. Planning, rendering and assembly follow it,
  // even when the confirmation receipt arrives before the next storyboard read.
  const info = current && !preparing && !creatingEdition && (fixed || board) ? recastProgress(visible) : null;
  const beforeReview = info?.kind === 'frames' || info?.kind === 'revision';
  // Render the same session-owned controls once, outside the scrollable transcript.
  // Never derive a control target from a sample delivery or a chat message.
  const docked = Boolean(progressSlot && fixed && info && (info.busy || info.stage==='paused') &&
    ['generation','retake','compose','planning'].includes(info.kind));
  const progressKey = info && JSON.stringify([scope,info.kind,info.stage,visible.taskId,
    visible.production?.runId,visible.production?.revision,visible.controlId,visible.revisionRequest?.controlId]);
  const readError = fixed && bound && read.error && <p role="alert" className="wb-error">{read.error}
    <button type="button" className="wb-btn-secondary" onClick={read.reload}>重新读取分镜</button>
  </p>;
  const progress = <>
    {info && <RecastProgress key={progressKey}
      value={visible} info={info} onAction={controlProduction} docked={docked} openTask={openTask}
      disabled={controlling || !!read.error || online===false}/>}
    {docked && readError}
    {controlError && controlError.key===progressKey && <p role="alert" className="wb-error">{controlError.message}</p>}
  </>;
  const workflow = bound && (fixed || board) ? <>
    {!docked && readError}
    {fixed && bound && preparing && <p role="status">正在按模板准备分镜…</p>}
    {beforeReview && progress}
    {canPrepare && !preparing && value.stage==='failed' && !prepError &&
      <p role="alert">{value.shotId && value.shotId+' '}{errorText(Error(value.reason || 'recast_preparation_failed'))}</p>}
    {canPrepare && !preparing && <button type="button" className="wb-btn-secondary" onClick={retryPreparation}>继续准备分镜</button>}
    {canPrepare && prepError && <p role="alert">{prepError}</p>}
    {board && <section className="wb-gen-card jr-recast-storyboard" aria-label="本地制作分镜">
      <div className="wb-gen-head"><div className="wb-gen-title"><Icon name="film" width="16" height="16"/>
        <strong>{fixed ? '本版制作分镜' : '制作分镜 · '+board.version}</strong></div>
        {started && <span className="wb-badge wb-badge-emerald">已确认</span>}
      </div>
      <div className="wb-gen-body">
        {(board.canCreateEdition || board.edition || editionRequest) &&
          <RecastEdition key={key} api={api} board={board} expectedProject={expectedProject} Preview={Preview}
            disabled={working || shotActionBlocked || !!editing} request={editionRequest} onSubmit={submitEdition}/>}
        {latest && <div className="jr-recast-line">
          <span>{latest.shotId} 最近的修改意见「{latest.feedback.length > 52 ? latest.feedback.slice(0,52)+'…' : latest.feedback}」</span>
          {retakes.button(latest.shotId,{label:'带入意见重做 '+latest.shotId})}
        </div>}
        {canRecompose && <p role="status">新样片已就绪，原成片已保留。请在「查看制作进度」中合成并另存新版。</p>}
        <p>{Number(board.target.duration.toFixed(3))} 秒 · {board.target.width} × {board.target.height} · {Number(board.target.fps.toFixed(3))} fps · {board.audioLabel}</p>
        <p>{board.previews.length} 个镜头 · {board.generateShots.length ? <>逐镜制作 {board.generateShots.length} 段视频</> : '使用现有素材合成'}
          {board.previews.some(s => s.reused?.length) && ' · 重复画面复用已安排的片段'}</p>
        {started && board.generateShots.length > 0 && <p>本版视频模型 · {recastVideoModelLabel(videoModel)}</p>}
        <div className="jr-media-grid" style={{'--jr-cols':Math.min(3, board.previews.length)}}>
          {board.previews.map(shot => <figure key={shot.id} className="jr-media-item"
            ref={revision?.stage === 'updated' && revision.shotId === shot.id ? updatedShot : null}>
            <div className="jr-media-frame" style={{aspectRatio:board.target.width+'/'+board.target.height}}>
              <Preview projectId={project.id} path={shot.path} revision={board.manifestSha256} kind="image"
                alt={shot.label||shot.id} imageLabel={'放大 '+shot.id+' 分镜'}/>
            </div>
            <figcaption className="jr-media-cap"><strong>{shot.id}{shot.label && shot.label !== shot.id ? ' · '+shot.label : ''}</strong>
              <small>{Number(shot.duration.toFixed(3))} 秒 · {shot.kind === 'generate' ? recastRouteLabel(produced.get(shot.id)?.route,produced.get(shot.id)?.model ?? videoModel) || '动态生成' : shot.reused?.length ? '复用 '+shot.reused.join('、') : '本地素材'}</small>
              <ShotTracking shot={produced.get(shot.id)}/>
              {shot.action !== shot.label && <small>{shot.action}</small>}
              {started?.production?.shots?.filter(s=>s.id===shot.id && s.quality).map(s=>
                <small key={s.id} className={s.quality.message?'wb-error':''}>{s.quality.message ||
                  (s.quality.status==='reviewed'?'已抽查 5 帧，未发现明显冲突':'已在本地检查 5 帧的亮度')}</small>)}
              {shot.caption && <small>剪辑字幕「{shot.caption}」</small>}
            </figcaption>
            {!started && shot.canRevise && <button type="button" className="wb-btn-secondary jr-recast-edit"
              aria-label={shot.id+' 提修改意见'} aria-haspopup="dialog" disabled={disabled || !!editing}
              onClick={() => edit(shot.id)}><Icon name="compose" width="14" height="14"/>
              {revision?.shotId === shot.id && revision.stage === 'revising' ? '正在修改…' : '提修改意见'}</button>}
            {shot.kind === 'generate' && retakes.button(shot.id,{className:'wb-btn-secondary jr-recast-edit'})}
          </figure>)}
        </div>
        {history?.failed && !revision && <div className="jr-recast-line">
          <span>上次关于 {history.shotId} 的消息未处理完成。</span>
          <button type="button" className="wb-btn-secondary" disabled={disabled || !!editing}
            onClick={() => edit(history.shotId,history.feedback)}>带入上次意见，修改 {history.shotId}</button>
        </div>}
        {!started && revision?.stage === 'revising' && <p role="status">
          {submitted?.key===key && submitted.recoverOnly ? '正在核对并取回' : '正在重新生成'} {revision.shotId} 首帧，请稍候。</p>}
        {!started && revision?.stage === 'updated' && <div className="jr-recast-line">
          <span role="status">{revision.shotId} 首帧已更新，请核对新画面后再确认分镜。</span>
          <button type="button" className="wb-btn-secondary"
            onClick={() => updatedShot.current?.scrollIntoView?.({block:'center'})}>查看 {revision.shotId}</button>
        </div>}
        {!started && revision?.stage === 'failed' && <div className="jr-recast-line">
          <span role="alert" className="wb-error">{revision.shotId} 修改未完成，已保留原版。{errorText(Error(revision.reason || 'recast_revision_failed'))}</span>
          {canRecoverImage && <button type="button" className="wb-btn-secondary" disabled={disabled || !!editing}
            onClick={() => revise({shotId:revision.shotId,feedback:revision.feedback,recoverOnly:true,
              reference:revision.referenceId ? {id:revision.referenceId} : undefined})}>
            {revision.reason==='recast_image_delivery_failed'?'仅重新保存':'继续取回'} {revision.shotId} 首帧</button>}
          {board.previews.some(s => s.id === revision.shotId && s.canRevise) && !canRecoverImage && <button type="button" className="wb-btn-secondary"
            disabled={disabled || !!editing} onClick={() => edit(revision.shotId)}>重试修改 {revision.shotId}</button>}
        </div>}
        {failureMessage && <p role="status" className="wb-error">{failureMessage}</p>}
        {redoOverlay && <p>只重新处理 {retry.shotId} 的本地图形，不重复提交{cloud?'百炼':' Spark'}。</p>}
        {canRetry && uploadResume && <p>先核对 {retry.shotId} 的原任务。确认尚未启动且已上传部分与本地首帧一致后，才会沿用原编号续传并启动生成。若 Spark 已接单，只取回原结果。</p>}
        {canRetry && !redoOverlay && !uploadResume && retry.mode==='resume' && <p>将按原任务号继续取回 {retry.shotId}，不会重新生成。</p>}
        {canRetry && retryShot?.route!=='local' && retry.mode==='preflight' && <p>{retry.shotId} 尚未派发。请检查素材和{cloud?'百炼配置':'本地服务'}，复检通过后继续。</p>}
        {canRetry && cloud && (remaining.length > 0 || (!redoOverlay && retry.mode!=='resume' && retryShot?.route!=='local')) &&
          <p>需要生成视频时，将沿用本版模型，上传对应镜头的首帧和提示词至阿里云百炼，可能产生费用。</p>}
        {canRetry && retry.retake && <p>只恢复本镜，保留原成片。</p>}
        {canRetry && !retry.retake && <p>{board.generateShots.length > remaining.length+1 ? '保留已完成的片段。' : '沿用已确认的分镜。'}{retry.shotId} 重试成功后，{remaining.length
          ? '自动生成 '+remaining.join('、')+' 并合成成片。' : '自动合成成片。'}</p>}
        {!started && board.generateShots.length > 0 && <>
          <p className="jr-card-desc">确认后，当前主模型会读取各动态镜头的首帧、模板抽帧和已采纳的修改意见，逐镜判断制作方式，为人物动作拟写英文提示词。图形标记在本地按画面跟踪叠加。</p>
          <label className="wb-field-label">人物镜头生成模型
            <select className="wb-field-control" value={videoModel} disabled={disabled || !!editing}
              onChange={event => {setModelChoice({key,id:event.target.value}); setFailure(null);}}>
              {recastVideoModels.map(({id,label}) => <option value={id} key={id}>{label}</option>)}
            </select>
          </label>
          {cloud && <p role="status" className="jr-recast-cloud">系统会将本版需生成视频的镜头首帧和提示词上传至阿里云百炼，可能产生费用。重做沿用本版模型。</p>}
          <FrameReviewOption checked={reviewFrames} onChange={value=>setReviewChoice(value?key:null)} disabled={disabled}/>
          {board.planning && !board.planning.running && <p role="status">已保存动作描述 · {board.planning.completed}/{board.generateShots.length} 镜
            {board.planning.videoModel && ' · '+recastVideoModelLabel(board.planning.videoModel)}</p>}
        </>}
        {started ? <div className="wb-card-actions">
          {canRetry && <button type="button" ref={retryButton} className="wb-btn-primary" disabled={shotActionBlocked}
            onClick={() => void startProduction(true)}>{pending === key ? '正在提交重试…' :
              uploadResume?'续传 '+retry.shotId+(retry.retake?' 并重做本镜':' 并继续出片'):
              redoOverlay?'复检并叠加 '+retry.shotId:retry.mode==='resume'?'继续取回 '+retry.shotId:
              retry.mode==='preflight'?'复检并继续 '+retry.shotId:'重试 '+retry.shotId+' 并继续出片'}</button>}
          {production?.restore && <button type="button" className="wb-btn-secondary"
            disabled={shotActionBlocked} onClick={usePrevious}>
            用回 {production.restore.shotId} 上一版</button>}
          {production?.restoredShot && <span role="status">已用回 {production.restoredShot} 上一版，保留了重做失败记录和原成片。</span>}
          {!failureMessage && !production?.restoredShot && !working && !['paused','cancelled'].includes(production?.taskStatus) && <span role="status">{started.production?.progress?.label||'制作已提交'}</span>}
          {openTask && <button type="button" className="wb-btn-secondary" onClick={() => openTask(started.taskId)}>查看制作进度</button>}
        </div> : <div className="wb-card-actions"><button type="button" className="wb-btn-primary" disabled={disabled || !!editing}
          onClick={() => void startProduction()}>{pending === key ? (board.generateShots.length ? '正在核对首帧并整理动作…' : '正在提交制作…') :
            board.edition && !board.generateShots.length ? '确认分镜，用现有素材合成新版' :
            cloud && board.generateShots.length ? '确认分镜，上传至百炼并自动出片' : filmEditionButton}</button></div>}
        {!editing && failure?.key === key && <p role="alert" className="wb-error">{failure.message}</p>}
        {editing && <RevisionDialog key={key} board={board} Preview={Preview} shot={editing} initial={editor}
          history={history?.shotId === editing.id ? history : null} busy={disabled}
          error={failure?.key === key ? failure.message : ''} onSubmit={revise}
          onCancel={() => { setFailure(null); setEditor(null); }}/>}
      </div>
    </section>}
    {!beforeReview && !docked && progress}
  </> : null;
  const context = bound ? {board, retakes, workflow, started, docked, refreshBoard:read.reload,
    checking:read.loading || Boolean(read.error) || online === false,
    focusRetry:canRetry ? () => {
      retryButton.current?.scrollIntoView?.({block:'center'});
      retryButton.current?.focus({preventScroll:true});
    } : null} : null;
  return <RecastStoryboardContext.Provider value={context}>
    {children}
    {docked && createPortal(progress,progressSlot)}
    {retakes.dialog}
  </RecastStoryboardContext.Provider>;
}

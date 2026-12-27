import React, {useLayoutEffect, useRef, useState} from 'react';
import {isHappyWanModel, recastVideoModelLabel, sparkVeda} from '../aesthetic-video-models.mjs';
import {recastBoardVideoModel} from '../recast-activity.mjs';
import {errorText} from './api.mjs';

export function FrameReviewOption({checked,onChange,disabled}){
  return <label className="jr-recast-line">
    <input type="checkbox" checked={checked} disabled={disabled} onChange={e=>onChange(e.target.checked)}/>
    让当前主模型复核视频画面（可选）
    <small>每段取 5 张缩略图，连同本镜要求发给当前模型。在线模型会收到这些内容，抽查结果仅作提示。</small>
  </label>;
}

function RetakeDialog({api, production, videoModel, expectedProject, offer, stale, disabled, close, submitted, refresh, busy, setBusy}) {
  const dialog = useRef(null), input = useRef(null), lock = useRef(false);
  const [reviewFrames,setReviewFrames]=useState(false);
  const [text,setText] = useState(offer.feedback ?? '');
  const [error,setError] = useState('');
  const {taskId,version,runId,revision,manifestSha256} = production;
  const {shotId,sha256,recordId,feedbackId} = offer;
  const cloud = isHappyWanModel(videoModel);
  const blocked = busy || disabled || stale || !text.trim() || text.length > 1000;
  useLayoutEffect(() => {
    // Release the native modal while the host rewrites the prompt. Keep the
    // scoped editor mounted so a failed request can restore the same draft.
    if (busy) return;
    const node = dialog.current;
    node.showModal();
    input.current.focus();
    return () => { if (node.open) node.close(); };
  }, [busy]);
  async function submit() {
    if (blocked || lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const board = await api.call('recast-storyboard-regenerate', {expectedProject,manifestSha256,taskId,runId,
        filmRevision:revision,shotId,sha256,recordId,...(reviewFrames?{reviewFrames:true}:{}),...(feedbackId ? {feedbackId} : {}),text:text.trim()});
      if (!dialog.current) return;
      const next = board?.production;
      if (board?.stage !== 'started' || board.projectId !== expectedProject.projectId || board.taskId !== taskId ||
          board.version !== version || board.manifestSha256 !== manifestSha256 || !next?.runId || next.runId === runId ||
          next.taskId !== taskId || next.projectId !== board.projectId || next.version !== version ||
          next.manifestSha256 !== manifestSha256 || next.revision !== revision + 1) throw Error('recast_retake_stale');
      if (recastBoardVideoModel(board) !== videoModel) throw Error('recast_video_model_conflict');
      submitted(board);
    } catch (e) {
      if (!dialog.current) return;
      lock.current = false;
      setBusy(false);
      setError(errorText(e));
      refresh?.();
    }
  }
  return <dialog className="jr-recast-dialog" ref={dialog} hidden={busy} aria-label={'重新生成 '+shotId+' 视频'}
    onCancel={event => {event.preventDefault(); if (!busy) close();}}>
    <strong>重新生成 {shotId} 视频</strong>
    <p>只重做 {shotId} 的动态视频。保留首帧、其他镜头和原成片，不自动合成新版。</p>
    <p>当前主模型会读取本镜首帧、原动作和修改意见。只改图形时，复用原底片，在本地跟踪人脸并调整标记。需要改变人物动作时，重新拟写英文提示词，{!cloud && '换用新随机种子，'}沿用 {recastVideoModelLabel(videoModel)} 生成底片，再按需叠加图形。</p>
    {cloud && <p className="jr-recast-cloud">如需生成新底片，会将本镜首帧和提示词上传至阿里云百炼，可能产生费用。</p>}
    <small>如有本条反馈附图、相关画面分析或同镜模板抽帧，也会一并发给当前主模型。参考图用于判断制作方式、标记位置和动效时序。</small>
    <div className="jr-recast-line"><strong>{offer.feedback ? '已带入最近一次修改意见，可编辑' : '修改意见'}</strong>
      <small>{text.length} / 1000</small></div>
    <textarea ref={input} aria-label={shotId+' 视频修改意见'} rows={4} maxLength={1000} disabled={busy}
      placeholder="描述希望调整的画面细节、人物动作或镜头运动" value={text} onChange={event => setText(event.target.value)}/>
    <FrameReviewOption checked={reviewFrames} onChange={setReviewFrames} disabled={busy}/>
    {(stale || error) && <p role="alert" className="wb-error">{stale ? '样片或修改意见已有更新，请关闭后重新打开。' : error}</p>}
    <div className="wb-card-actions">
      <button type="button" className="wb-btn-secondary" disabled={busy} onClick={close}>取消</button>
      <button type="button" className="wb-btn-primary" disabled={blocked} onClick={submit}>
        确认重新生成 {shotId} 视频</button>
    </div>
  </dialog>;
}

// The shot card, storyboard and task detail share the same host-issued offer.
// Never infer permission or feedback from chat text or a previous take.
export function useRecastRetakes({api,production,videoModel=production?.aestheticVideoModel ?? sparkVeda.id,expectedProject,disabled,onResult,refresh}) {
  const [choice,setChoice] = useState(null), [sent,setSent] = useState(null);
  const key = expectedProject && production?.projectId === expectedProject.projectId && production.manifestSha256 &&
    JSON.stringify([expectedProject,production.manifestSha256,production.taskId,production.version,production.runId,production.revision,videoModel]);
  const offers = key && sent !== key ? production.retakes ?? [] : [];
  const selected = key && choice?.key === key ? choice.offer : null;
  const pendingShot = selected && choice.pending ? selected.shotId : null;
  useLayoutEffect(() => {
    if (choice && choice.key !== key) setChoice(null);
  }, [choice,key]);
  const current = selected && offers.find(o => o.shotId === selected.shotId);
  const latest = offers.filter(o => o.feedback).sort((a,b) => (b.feedbackAt ?? 0)-(a.feedbackAt ?? 0))[0];
  function button(shotId, {sha256,feedbackId,label,className='wb-btn-secondary',blocked}={}) {
    const offer = offers.find(o => o.shotId === shotId && (!sha256 || o.sha256 === sha256) &&
      (!feedbackId || (!o.failed && o.feedbackId === feedbackId)));
    if (offer && pendingShot === shotId) return <span role="status" className="jr-recast-line">
      正在整理 {shotId} 修改意见并提交…
    </span>;
    return offer && <button type="button" className={className} aria-haspopup="dialog"
      disabled={disabled || blocked || !!selected} onClick={() => setChoice({key,offer})}>
      {label || (offer.failed ? '重试生成 ' : '重新生成 ')+shotId+' 视频'}</button>;
  }
  const close = () => setChoice(null);
  const dialog = selected && <RetakeDialog key={key} api={api} production={production} videoModel={videoModel} expectedProject={expectedProject}
    offer={selected} busy={!!pendingShot} setBusy={pending => setChoice({...choice,pending})}
    close={close} disabled={disabled} refresh={refresh}
    stale={!current || current.recordId !== selected.recordId || current.sha256 !== selected.sha256 || current.feedbackId !== selected.feedbackId}
    submitted={board => {setSent(key); close(); onResult(board);}}/>;
  return {latest,button,dialog,pendingShot};
}

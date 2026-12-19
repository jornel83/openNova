import {ReviewVideo} from './review-video.jsx';
import React, {createContext, useContext, useEffect, useRef, useState} from 'react';
import {api} from './workbench-data.mjs';
import {errorText} from './api.mjs';
import {validateFeedbackShot} from './task-view.mjs';
import {RecastStoryboardContext} from './recast-storyboard.jsx';
import {Icon} from './icons.jsx';

export const FilmReviewContext = createContext({});

// A review and several replies can refer to the same immutable export. Share
// its blob only while mounted, scoped by project revision, task and checksum.
const previews = new Map();
function retainPreview(request) {
  const key = JSON.stringify(request);
  let entry = previews.get(key);
  if (!entry) {
    entry = {users:0};
    previews.set(key,entry);
    entry.ready = api.call('background-film-production-preview',request).then(blob => {
      if (entry.users) entry.url = URL.createObjectURL(blob);
      return entry.url;
    }).catch(error => {
      if (previews.get(key) === entry) previews.delete(key);
      throw error;
    });
  }
  entry.users++;
  return {ready:entry.ready,release() {
    if (--entry.users) return;
    if (previews.get(key) === entry) previews.delete(key);
    if (entry.url) URL.revokeObjectURL(entry.url);
  }};
}

export function ReviewPlayer({taskId, projectId, revision, shotId, sha256, label, videoRef, playRequest}) {
  const container = useRef(null);
  const [visible, setVisible] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [url, setUrl] = useState('');
  const [error, setError] = useState('');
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
    let active = true;
    setError(''); setUrl('');
    const preview = retainPreview({
      id:taskId, expectedProject:{projectId,revision}, sha256, ...(shotId ? {shotId} : {}),
    });
    preview.ready.then(url => { if (active) setUrl(url); }).catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; preview.release(); };
  }, [taskId,projectId,revision,shotId,sha256,visible,attempt]);
  return <div className="jr-film-player" ref={container}>
    {error ? <div><p role="alert">{error}</p><button type="button" className="wb-btn-secondary" onClick={() => setAttempt(n => n+1)}>重试加载</button></div>
      : url ? <ReviewVideo src={url} label={label} videoRef={videoRef} playRequest={playRequest} onError={() => setError('视频暂时无法播放。')} />
      : <span>正在读取视频…</span>}
  </div>;
}

export function FilmReviewCard({id, review, dismissButton, readOnlyPreview, versionLinks, feedbackSent}) {
  const {state, online, busy:filmBusy, onActivate, onUpdate, onRequestShotChange} = useContext(FilmReviewContext);
  const recast = useContext(RecastStoryboardContext);
  const busy = filmBusy || !!recast?.retakes.pendingShot || !!recast?.board?.dispatching;
  const {projectId,taskId,version,shotId,sha256} = review;
  const label = shotId ? shotId+' 样片' : '成片';
  const bound = state?.projectId === projectId && state.focus === 'work' && Number.isSafeInteger(state.revision);
  const [accepted, setAccepted] = useState(false);
  const [pending, setPending] = useState(''), [error, setError] = useState('');
  const locked = useRef(false), live = useRef(null);
  useEffect(() => {
    live.current = {};
    return () => { live.current = null; };
  }, [projectId,taskId,version,shotId,sha256,bound,state?.revision]);
  async function act(action) {
    if (!online || busy || locked.current || (!bound && action !== 'activate')) return;
    const current = live.current;
    const expectedProject = {projectId,revision:state?.revision};
    locked.current = true; setPending(action); setError('');
    try {
      if (action === 'activate') { await onActivate(); return; }
      if (action === 'accept') {
        await api.call('background-film-production-review', {id:taskId,expectedProject,sha256,...(shotId ? {shotId} : {})});
        if (current === live.current) {
          setAccepted(true);
          if (recast?.docked && recast.started?.taskId===taskId && recast.started.version===version)
            recast.refreshBoard();
          onUpdate?.();
        }
      } else {
        const latest = await api.call('background-film-production-status', {id:taskId,expectedProject});
        if (current !== live.current) return;
        validateFeedbackShot(latest, review);
        await onRequestShotChange({projectId,taskId,version,shotId,sha256});
      }
    } catch (e) {
      if (current === live.current) { setError(errorText(e)); onUpdate?.(); }
    } finally { locked.current = false; setPending(''); }
  }
  const approved = accepted || review.accepted;
  return <section id={id} tabIndex={-1} className="wb-gen-card jr-film-review" aria-label={label+'审阅'}>
    <div className="wb-gen-head">
      <div className="wb-gen-title"><Icon name="film" width="16" height="16"/><span>{shotId ? shotId+' 样片已就绪' : '成片已就绪'}</span></div>
      <span className={'wb-badge wb-badge-'+(approved?'emerald':'amber')}>{approved?'已认可':'待审阅'}</span>
      {dismissButton}
    </div>
    <div className="wb-gen-body">
      <small>{version}</small>
      {!bound && readOnlyPreview}
      {bound ? <ReviewPlayer taskId={taskId} projectId={projectId} revision={state.revision} shotId={shotId} sha256={sha256} label={label}/>
        : <button type="button" className="wb-btn-secondary" disabled={!online || busy || !!pending || !onActivate}
            onClick={() => void act('activate')}>切换到此项目以审阅</button>}
      {bound && <div className="jr-film-actions">
        {!approved && <button className="wb-btn-primary" type="button" disabled={!online || busy || !!pending} onClick={() => void act('accept')}>
          {pending === 'accept' ? '正在保存…' : shotId ? '认可 '+label : '认可此版成片'}
        </button>}
        {shotId && onRequestShotChange && <button type="button" className="wb-btn-secondary" aria-label={shotId+' 提修改意见'}
          disabled={!online || busy || !!pending} onClick={() => void act('feedback')}>{pending === 'feedback' ? '正在核对版本…' : '提修改意见'}</button>}
        {shotId && recast?.board?.taskId === taskId && recast.board.version === version &&
          recast.retakes.button(shotId,{sha256,blocked:!online || busy || !!pending})}
      </div>}
      {feedbackSent && <small>已提意见</small>}
      {versionLinks}
      {error && <p className="wb-error" role="alert">{error}</p>}
    </div>
  </section>;
}

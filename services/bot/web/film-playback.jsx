import React, {useContext, useRef, useState} from 'react';
import {MarkdownDelegateProvider} from '@deepseek-ai/dsh-client-ui-primitives';
import {MarkdownView} from './workbench-markdown.jsx';
import {DeliveryContext, DeliveryPreview, useDeliveryAction} from './workbench-deliveries.jsx';
import {FilmReviewContext, ReviewPlayer} from './film-review-card.jsx';
import {filmExports, playableFilm} from './film-playback.mjs';
import {Icon} from './icons.jsx';

function boundTo(state, item) {
  return state?.focus === 'work' && state.projectId === item.projectId && Number.isSafeInteger(state.revision);
}

function ExportVideo({item, videoRef, playRequest}) {
  const {state} = useContext(FilmReviewContext);
  if (!boundTo(state,item) || item.source.type !== 'film') return <DeliveryPreview item={item} videoRef={videoRef} playRequest={playRequest}/>;
  return <ReviewPlayer key={item.id} projectId={item.projectId} revision={state.revision}
    taskId={item.source.taskId} sha256={item.version} label="交付视频" videoRef={videoRef} playRequest={playRequest}/>;
}

function RevealFilm({item}) {
  const {state,online} = useContext(FilmReviewContext);
  const {working,error,run} = useDeliveryAction();
  if (!boundTo(state,item) || !item.capabilities.open) return null;
  return <>
    <button className="wb-btn-secondary" type="button" disabled={!online || working}
      onClick={() => void run('delivery-open',{expectedProject:{projectId:item.projectId,revision:state.revision},
        id:item.id,version:item.version,reveal:true})}>
      <Icon name="folder" width="15" height="15"/>{working?'正在定位…':'打开所在文件夹'}
    </button>
    {error && <span role="alert" className="wb-error">{error}</span>}
  </>;
}

function filmLabel(item) {
  const {duration} = item.filmExport ?? {};
  return item.source.edition + (duration > 0 ? ' · '+duration.toFixed(2)+' 秒' : '');
}

// History is read-only. Keep a review's approval action tied to its original
// player even when the user opens another cut for comparison.
export function FilmExportActions({item,onSelect}) {
  const {byId} = useContext(DeliveryContext);
  const [open,setOpen] = useState(false);
  const [previewId,setPreviewId] = useState(null);
  const versions = filmExports(byId.values(),item.projectId);
  const previous = versions.find(f => f.id === previewId && playableFilm(f));
  return <div className="jr-export-tools">
    <div className="jr-film-actions">
      <RevealFilm key={item.id} item={item}/>
      {versions.length > 1 && <button type="button" className="wb-btn-secondary" aria-expanded={open}
        onClick={() => setOpen(!open)}>历史版本</button>}
    </div>
    {open && <div className="jr-export-history" role="group" aria-label="成片版本">
      {versions.map((film,i) => <button type="button" key={film.id} className="wb-btn-secondary"
        disabled={!playableFilm(film)} aria-pressed={(onSelect ? item.id : previous?.id ?? item.id) === film.id}
        onClick={() => {
          if (onSelect) {onSelect(film); setOpen(false);}
          else setPreviewId(film.id === item.id ? null : film.id);
        }}>
        {i === 0 ? '最新版' : i === versions.length-1 ? '最早版' : '第 '+(versions.length-i)+' 版'}
        {' · '}{filmLabel(film)}{!playableFilm(film) && ' · 不可用'}
      </button>)}
      {!onSelect && previous && <div className="jr-export-comparison">
        <strong>历史版本预览 · {filmLabel(previous)}</strong>
        <ExportVideo key={previous.id} item={previous}/>
        <RevealFilm key={'reveal-'+previous.id} item={previous}/>
      </div>}
    </div>}
  </div>;
}

export function FilmPlayback({props:{id,text,links}}) {
  const {byId} = useContext(DeliveryContext);
  const [selection,setSelection] = useState(null);
  const video = useRef(null), player = useRef(null), playRequest = useRef(false);
  const item = byId.get(selection ?? id);
  if (!playableFilm(item)) return <MarkdownView text={text}/>;
  function choose(next, play = false) {
    playRequest.current = play;
    if (play && next.id === item.id && video.current) {
      playRequest.current = false;
      video.current.play()?.catch(() => {});
    }
    setSelection(next.id);
    player.current?.scrollIntoView?.({block:'nearest'});
  }
  function resolveFileAction(path) {
    const link = links.find(l => l.path === path);
    const next = link && byId.get(link.id);
    if (playableFilm(next) && next.projectId === item.projectId) return () => choose(next,true);
  }
  return <>
    <MarkdownDelegateProvider resolveFileAction={resolveFileAction}>
      <MarkdownView text={text}/>
    </MarkdownDelegateProvider>
    <section className="wb-gen-card jr-film-review jr-film-playback" aria-label="交付视频播放" ref={player}>
      <div className="wb-gen-head">
        <div className="wb-gen-title"><Icon name="film" width="16" height="16"/>交付视频</div>
        {item.accepted && <span className="wb-badge wb-badge-emerald">已认可</span>}
      </div>
      <div className="wb-gen-body">
        <small>{filmLabel(item)}</small>
        <ExportVideo key={item.id} item={item} videoRef={video} playRequest={playRequest}/>
        <FilmExportActions item={item} onSelect={choose}/>
      </div>
    </section>
  </>;
}

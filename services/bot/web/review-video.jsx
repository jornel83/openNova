import React, {useEffect, useRef, useState} from 'react';
import {Icon} from './icons.jsx';

function timeLabel(seconds) {
  const whole = Math.floor(seconds);
  return Math.floor(whole / 60) + ':' + String(whole % 60).padStart(2, '0');
}

// Keep the native video mounted as it moves into the browser's top layer.
// Native controls still provide audio, captions and playback even in a narrow tile.
export function ReviewVideo({src, label, videoRef, playRequest, onError}) {
  const ownVideo = useRef(null), video = videoRef || ownVideo;
  useEffect(() => {
    // A link click can precede the lazy preview load. Opening a thread alone
    // never starts playback. Native controls remain usable if WebKit blocks it.
    if (playRequest?.current && video.current) {
      playRequest.current = false;
      video.current.play()?.catch(() => {});
    }
  }, [src,playRequest,video]);
  const player = useRef(null), slot = useRef(null), returnFocus = useRef(null);
  const [duration, setDuration] = useState(0), [position, setPosition] = useState(0);
  const [view, setView] = useState('inline');
  const zoomButton = useRef(null);

  useEffect(() => {
    const node = player.current;
    function fullscreenChanged() {
      const active = document.fullscreenElement === node || document.webkitFullscreenElement === node;
      setView(active ? 'fullscreen' : 'inline');
      if (!active) returnFocus.current?.focus({preventScroll:true});
    }
    node.addEventListener('fullscreenchange', fullscreenChanged);
    node.addEventListener('webkitfullscreenchange', fullscreenChanged);
    return () => {
      node.removeEventListener('fullscreenchange', fullscreenChanged);
      node.removeEventListener('webkitfullscreenchange', fullscreenChanged);
    };
  }, []);

  function pinSlot() {
    if (view === 'inline') slot.current.style.setProperty('--inline-video-height', slot.current.getBoundingClientRect().height + 'px');
  }
  function openWindow(button) {
    const node = player.current;
    if (!node) return;
    pinSlot();
    returnFocus.current = button;
    if (node.showPopover) {
      node.setAttribute('popover','manual');
      node.showPopover();
    }
    setView('window');
    zoomButton.current?.focus({preventScroll:true});
  }
  function removePopover() {
    const node = player.current;
    if (node?.hasAttribute('popover')) {
      node.hidePopover();
      node.removeAttribute('popover');
    }
  }
  function closeWindow() {
    removePopover();
    setView('inline');
    returnFocus.current?.focus({preventScroll:true});
  }
  async function toggleFullscreen(button) {
    const node = player.current;
    if (view === 'fullscreen') {
      const exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (exit) await exit.call(document);
      return;
    }
    pinSlot();
    removePopover();
    returnFocus.current = button;
    const request = node.requestFullscreen || node.webkitRequestFullscreen;
    if (request) {
      try { await request.call(node); return; } catch { /* Some desktop hosts disable system fullscreen. */ }
    }
    openWindow(button);
  }
  function updateDuration(event) {
    const seconds = event.currentTarget.duration;
    setDuration(Number.isFinite(seconds) && seconds > 0 ? seconds : 0);
  }
  function seek(event) {
    const seconds = event.currentTarget.valueAsNumber;
    if (video.current && Number.isFinite(seconds) && duration) {
      video.current.currentTime = seconds;
      setPosition(seconds);
    }
  }
  const zoomLabel = view === 'window' ? '收起视频' : '放大播放';
  const fullLabel = view === 'fullscreen' ? '退出全屏' : '全屏播放';
  return <div ref={slot} className="review-video-slot" data-enlarged={view !== 'inline'}>
    <div ref={player} className="review-video" data-view={view}
      role={view === 'window' ? 'dialog' : undefined} aria-label={view === 'window' ? label+' · 放大播放' : undefined}
      onKeyDown={event => {
        if (view !== 'window') return;
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeWindow(); }
        if (event.key === 'Tab') {
          const controls = event.currentTarget.querySelectorAll('video,input:not(:disabled),button:not(:disabled)');
          const first = controls[0], last = controls[controls.length-1];
          if (event.shiftKey && event.target === first) { event.preventDefault(); last.focus(); }
          else if (!event.shiftKey && event.target === last) { event.preventDefault(); first.focus(); }
        }
      }}>
      <div className="review-video-screen">
        <video ref={video} src={src} aria-label={label} controls playsInline preload="metadata"
          onLoadedMetadata={updateDuration} onDurationChange={updateDuration}
          onTimeUpdate={event => setPosition(event.currentTarget.currentTime || 0)}
          onEmptied={() => {setDuration(0); setPosition(0);}} onError={onError}/>
      </div>
      <div className="review-video-controls">
        <input type="range" form="" min="0" max={duration || 0} step="0.01" value={Math.min(position,duration)}
          disabled={!duration} aria-label="播放进度" aria-valuetext={timeLabel(position)+' / '+timeLabel(duration)}
          onChange={seek}/>
        <span aria-hidden="true">{timeLabel(position)} / {timeLabel(duration)}</span>
        {view !== 'fullscreen' && <button ref={zoomButton} type="button" form="" title={zoomLabel} aria-label={zoomLabel}
          onClick={event => view === 'window' ? closeWindow() : openWindow(event.currentTarget)}>
          <Icon name={view === 'window' ? 'close' : 'zoomVideo'}/>
        </button>}
        <button type="button" form="" aria-label={fullLabel} title={fullLabel} onClick={event => void toggleFullscreen(event.currentTarget)}>
          <Icon name={view === 'fullscreen' ? 'exitFullscreen' : 'fullscreen'}/>
        </button>
      </div>
    </div>
  </div>;
}

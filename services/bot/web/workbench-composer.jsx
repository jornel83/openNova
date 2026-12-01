import React, { useEffect, useRef, useState } from 'react';
import { Icon } from './icons.jsx';
import { sceneMeta } from './workbench-workflows.mjs';

const orderedScenes = ['general', 'film', 'social'];

export function WorkbenchComposer({
  value,
  onChange,
  onSubmit,
  onStop = null,
  stopping = false,
  placeholder,
  disabled = false,
  pending = false,
  sceneId = null,
  onSceneChange = null,
  leftAction = null,
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const wrapRef = useRef(null);
  const searchRef = useRef(null);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) {
        setOpen(false);
        setFilter('');
      }
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        setOpen(false);
        setFilter('');
      }
    };
    document.addEventListener('click', onDocClick);
    document.addEventListener('keydown', onKey);
    requestAnimationFrame(() => searchRef.current?.focus());
    return () => {
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const activeScene = sceneId ? sceneMeta[sceneId] || sceneMeta.general : null;
  const query = filter.trim().toLowerCase();
  const options = orderedScenes
    .map((id) => sceneMeta[id])
    .filter((s) => !query || s.name.toLowerCase().includes(query) || s.summary.toLowerCase().includes(query));

  function handleSend() {
    if (disabled || pending || !value.trim()) return;
    onSubmit?.(value.trim());
  }

  return (
    <div className="wb-composer">
      <textarea
        className="wb-composer-input"
        rows={2}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        aria-label="项目输入"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            handleSend();
          }
        }}
      />
      <div className="wb-composer-bar">
        <div className="wb-bar-left">
          {activeScene && onSceneChange && (
            <div className="wb-scene-picker" ref={wrapRef}>
              <button
                type="button"
                className="wb-scene-trigger"
                aria-haspopup="listbox"
                aria-expanded={open}
                onClick={(e) => {
                  e.stopPropagation();
                  setOpen((v) => !v);
                  setFilter('');
                }}
              >
                <span className="wb-scene-badge"><Icon name={activeScene.icon} width="13" height="13" /></span>
                <span className="wb-scene-prefix">场景 ·</span>
                <span className="wb-scene-name">{activeScene.name}</span>
                <Icon className="wb-scene-caret" name="caretDown" width="13" height="13" />
              </button>
              {open && (
                <div className="wb-scene-popover" role="listbox" aria-label="选择工作场景">
                  <div className="wb-scene-search">
                    <Icon name="search" width="13" height="13" />
                    <input
                      ref={searchRef}
                      type="text"
                      value={filter}
                      onChange={(e) => setFilter(e.target.value)}
                      placeholder="筛选工作场景…"
                      autoComplete="off"
                    />
                  </div>
                  <div className="wb-scene-list">
                    {options.map((s) => (
                      <button
                        key={s.id}
                        type="button"
                        role="option"
                        className="wb-scene-opt"
                        aria-selected={s.id === activeScene.id}
                        onClick={() => {
                          setOpen(false);
                          setFilter('');
                          onSceneChange(s.id);
                        }}
                      >
                        <span className="wb-scene-opt-icon"><Icon name={s.icon} width="15" height="15" /></span>
                        <span className="wb-scene-opt-copy">
                          <strong>{s.name}</strong>
                          <small>{s.summary}</small>
                        </span>
                        <Icon className="wb-scene-opt-check" name="check" width="15" height="15" />
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
          {leftAction}
        </div>
        <div className="wb-bar-right">
          {onStop ? (
            <button
              type="button"
              className="wb-stop-btn"
              disabled={disabled || stopping}
              aria-label="停止生成"
              title="停止生成"
              onClick={onStop}
            >
              <span className="wb-stop-square" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              className="wb-send-btn"
              disabled={disabled || pending || !value.trim()}
              aria-label="发送"
              title="发送"
              onClick={handleSend}
            >
              <Icon name="send" width="16" height="16" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

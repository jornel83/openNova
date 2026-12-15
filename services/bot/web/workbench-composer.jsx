import React, { useEffect, useRef, useState } from 'react';
import { Icon } from './icons.jsx';
import { sceneMeta } from './workbench-workflows.mjs';
import { ComposerModelSelect } from './composer-model-select.jsx';
import { api } from './workbench-data.mjs';
import { CHAT_IMAGE_ACCEPT, CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_MAX_COUNT, CHAT_IMAGE_TOTAL_BYTES } from '../chat-image-spec.mjs';

const orderedScenes = ['general', 'film', 'social'];
const noImages = [];
const mib = 1024 * 1024;

function ImageDraftItem({ file, onRemove, disabled }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const url = window.URL.createObjectURL?.(file);
    if (!url) return;
    setUrl(url);
    return () => window.URL.revokeObjectURL(url);
  }, [file]);
  return <li className="wb-draft-image">
    {url && <img src={url} alt={file.name} />}
    <span title={file.name}>{file.name}</span>
    <button type="button" className="wb-image-control wb-image-remove" disabled={disabled}
      aria-label={'移除 ' + file.name} onClick={onRemove}><Icon name="close" width="12" height="12"/></button>
  </li>;
}

function AddImageMenu({ disabled, onFiles }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef(null);
  const toggle = useRef(null);
  const item = useRef(null);
  const picker = useRef(null);
  useEffect(() => {
    if (!open) return;
    item.current?.focus();
    function dismiss(e) {
      if (!wrap.current?.contains(e.target)) setOpen(false);
    }
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);
  return <div className="wb-image-tools" ref={wrap}
    onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}
    onKeyDown={e => {
      if (open && e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
        toggle.current?.focus();
      }
    }}>
    <button ref={toggle} type="button" className="wb-image-control wb-image-add" title="添加附件"
      aria-label="添加附件" aria-haspopup="menu" aria-expanded={open} disabled={disabled}
      onClick={() => setOpen(v => !v)}
      onKeyDown={e => { if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); } }}>
      <Icon name="plus" width="17" height="17"/>
    </button>
    {open && <div className="wb-image-menu" role="menu" aria-label="添加附件">
      <button type="button" role="menuitem" ref={item} className="wb-image-control wb-image-menu-item"
        disabled={disabled} onClick={() => {
          picker.current?.click();
          setOpen(false);
          toggle.current?.focus();
        }}><Icon name="clip" width="17" height="17"/>添加图片</button>
    </div>}
    <input type="file" multiple hidden ref={picker} aria-label="选择参考图片" disabled={disabled}
      accept={CHAT_IMAGE_ACCEPT} onChange={e => {
        onFiles(Array.from(e.currentTarget.files || []));
        e.currentTarget.value = '';
      }}/>
  </div>;
}

export function WorkbenchComposer({
  value,
  onChange,
  onSubmit,
  onStop = null,
  stopping = false,
  placeholder,
  focusOnMount = false,
  disabled: submitting = false,
  inputLocked = false,
  pending = false,
  sceneId = null,
  onSceneChange = null,
  leftAction = null,
  images = noImages,
  onImagesChange = null,
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const [switchingModel, setSwitchingModel] = useState(false);
  const wrapRef = useRef(null);
  const searchRef = useRef(null);
  const inputRef = useRef(null);
  const [imageError, setImageError] = useState('');
  const disabled = submitting || inputLocked;
  const hasImages = Boolean(onImagesChange && images.length);
  const canSend = !disabled && !pending && !switchingModel && !onStop && Boolean(value.trim() || hasImages);

  function addImages(files) {
    if (!onImagesChange || disabled || !files.length) return;
    const next = [...images];
    const errors = [];
    let total = images.reduce((bytes, f) => bytes + f.size, 0);
    for (const file of files) {
      if (!CHAT_IMAGE_ACCEPT.split(',').includes(file.type.toLowerCase())) {
        errors.push(file.name + ' 格式不支持，可添加 PNG、JPEG 或 WebP。');
      } else if (!file.size || file.size > CHAT_IMAGE_MAX_BYTES) {
        errors.push(file.name + (file.size ? ' 超过单张 ' + CHAT_IMAGE_MAX_BYTES / mib + ' MB 限制。' : ' 是空文件。'));
      } else if (next.length >= CHAT_IMAGE_MAX_COUNT) {
        errors.push('每条消息最多添加 ' + CHAT_IMAGE_MAX_COUNT + ' 张图片。');
        break;
      } else if (total + file.size > CHAT_IMAGE_TOTAL_BYTES) {
        errors.push('所选图片总大小超过 ' + CHAT_IMAGE_TOTAL_BYTES / mib + ' MB。');
      } else {
        total += file.size;
        next.push(file);
      }
    }
    setImageError([...new Set(errors)].join(' '));
    if (next.length !== images.length) {
      onImagesChange(next);
      inputRef.current?.focus();
    }
  }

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
    if (canSend) {
      setImageError('');
      onSubmit?.(value.trim());
    }
  }

  return (
    <div className="wb-composer"
      onDragOver={e => {
        if (onImagesChange && Array.from(e.dataTransfer.types).includes('Files')) e.preventDefault();
      }}
      onDrop={e => {
        if (onImagesChange && e.dataTransfer.files?.length) {
          e.preventDefault();
          addImages(Array.from(e.dataTransfer.files));
        }
      }}>
      {hasImages && <ul className="wb-draft-images" aria-label="待发送参考图">
        {images.map((file, i) => <ImageDraftItem key={i} file={file} disabled={disabled} onRemove={() => {
          setImageError('');
          onImagesChange(images.filter((_, index) => index !== i));
          inputRef.current?.focus();
        }}/>)}
      </ul>}
      {onImagesChange && imageError && <p className="wb-image-error" role="alert">{imageError}</p>}
      <textarea
        ref={inputRef}
        className="wb-composer-input"
        autoFocus={focusOnMount}
        rows={2}
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        aria-label="项目输入"
        onChange={(e) => { if (!disabled) onChange(e.target.value); }}
        onPaste={e => {
          if (!onImagesChange) return;
          const files = Array.from(e.clipboardData?.files || []);
          if (files.length) {
            e.preventDefault();
            addImages(files);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            handleSend();
          }
        }}
      />
      <div className="wb-composer-bar">
        <div className="wb-bar-left">
          {onImagesChange && <AddImageMenu disabled={disabled} onFiles={addImages}/>}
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
          <ComposerModelSelect api={api} disabled={disabled || pending || !!onStop} onSwitching={setSwitchingModel} />
        </div>
        <div className="wb-bar-right">
          {onStop ? (
            <button
              type="button"
              className="wb-stop-btn"
              disabled={submitting || stopping}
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
              disabled={!canSend}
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

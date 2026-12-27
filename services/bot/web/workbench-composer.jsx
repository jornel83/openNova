import React, { useEffect, useRef, useState } from 'react';
import { Icon } from './icons.jsx';
import { sceneMeta } from './workbench-workflows.mjs';
import { ComposerModelSelect } from './composer-model-select.jsx';
import { api } from './workbench-data.mjs';
import { CHAT_IMAGE_ACCEPT, CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_MAX_COUNT, CHAT_IMAGE_TOTAL_BYTES } from '../chat-image-spec.mjs';
import { CHAT_FILE_MAX_COUNT, CHAT_FILE_TOTAL_BYTES } from '../chat-file-spec.mjs';
import { PROJECT_FILE_ACCEPT, isChatImage, isProjectAudio, projectFileError } from './workbench-attachments.mjs';

const orderedScenes = ['general', 'film', 'social', 'development'];
const noImages = [];
const mib = 1024 * 1024;

function AttachmentDraftItem({ file, onRemove, disabled }) {
  const picture = isChatImage(file);
  const audio = !picture && isProjectAudio(file);
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!picture && !audio) return;
    const url = window.URL.createObjectURL?.(file);
    if (!url) return;
    setUrl(url);
    return () => window.URL.revokeObjectURL(url);
  }, [file, picture, audio]);
  return <li className={picture ? 'wb-draft-image' : 'wb-draft-file'}>
    {picture ? (url && <img src={url} alt={file.name} />) :
      <small><Icon name="file" width="15" height="15"/>{file.name.split('.').pop().toUpperCase()} · {
        file.size >= mib ? (file.size / mib).toFixed(1) + ' MB' : Math.ceil(file.size / 1024) + ' KB'
      }</small>}
    <span title={file.name}>{file.name}</span>
    {audio && url && <audio controls preload="metadata" aria-label={'试听 ' + file.name} src={url}/>}
    <button type="button" className="wb-image-control wb-image-remove" disabled={disabled}
      aria-label={'移除 ' + file.name} onClick={onRemove}><Icon name="close" width="12" height="12"/></button>
  </li>;
}

function AttachmentMenu({ disabled, onFiles, allowProjectFiles }) {
  const [open, setOpen] = useState(false);
  const wrap = useRef(null);
  const toggle = useRef(null);
  const item = useRef(null);
  const picker = useRef(null);
  const filePicker = useRef(null);
  function choose(ref) {
    ref.current?.click();
    setOpen(false);
    toggle.current?.focus();
  }
  function picked(e) {
    onFiles(Array.from(e.currentTarget.files || []));
    e.currentTarget.value = '';
  }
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
    {open && <div className="wb-image-menu" role="menu" aria-label="添加附件" onMouseDown={e => e.preventDefault()}>
      <button type="button" role="menuitem" ref={item} className="wb-image-control wb-image-menu-item"
        disabled={disabled} onClick={() => choose(picker)}><Icon name="clip" width="17" height="17"/>添加图片</button>
      {allowProjectFiles && <button type="button" role="menuitem" className="wb-image-control wb-image-menu-item"
        disabled={disabled} onClick={() => choose(filePicker)}><Icon name="file" width="17" height="17"/>添加音频、视频或文档</button>}
    </div>}
    <input type="file" multiple hidden ref={picker} aria-label="选择参考图片" disabled={disabled}
      accept={CHAT_IMAGE_ACCEPT} onChange={picked}/>
    {allowProjectFiles && <input type="file" multiple hidden ref={filePicker} aria-label="选择项目附件"
      disabled={disabled} accept={PROJECT_FILE_ACCEPT} onChange={picked}/>}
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
  allowProjectFiles = false,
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

  function addFiles(files) {
    if (!onImagesChange || disabled || !files.length) return;
    const next = [...images];
    const errors = [];
    const pictures = images.filter(isChatImage);
    let count = pictures.length;
    let total = pictures.reduce((bytes, f) => bytes + f.size, 0);
    let fileCount = images.length - count;
    let fileBytes = images.reduce((bytes, f) => bytes + f.size, 0) - total;
    for (const file of files) {
      if (!isChatImage(file)) {
        const error = allowProjectFiles ? projectFileError(file) : file.name + ' 格式不支持，可添加 PNG、JPEG 或 WebP。';
        if (error) errors.push(error);
        else if (fileCount >= CHAT_FILE_MAX_COUNT) errors.push('每条消息最多添加 ' + CHAT_FILE_MAX_COUNT + ' 个文件，图片另计。');
        else if (fileBytes + file.size > CHAT_FILE_TOTAL_BYTES) errors.push('所选文件总大小超过 ' + CHAT_FILE_TOTAL_BYTES / mib + ' MB，图片另计。');
        else {
          fileCount++;
          fileBytes += file.size;
          next.push(file);
        }
      } else if (!file.size || file.size > CHAT_IMAGE_MAX_BYTES) {
        errors.push(file.name + (file.size ? ' 超过单张 ' + CHAT_IMAGE_MAX_BYTES / mib + ' MB 限制。' : ' 是空文件。'));
      } else if (count >= CHAT_IMAGE_MAX_COUNT) {
        errors.push('每条消息最多添加 ' + CHAT_IMAGE_MAX_COUNT + ' 张图片。');
      } else if (total + file.size > CHAT_IMAGE_TOTAL_BYTES) {
        errors.push('所选图片总大小超过 ' + CHAT_IMAGE_TOTAL_BYTES / mib + ' MB。');
      } else {
        count++;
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
          addFiles(Array.from(e.dataTransfer.files));
        }
      }}>
      {hasImages && <ul className="wb-draft-images" aria-label={images.every(isChatImage) ? '待发送参考图' : '待发送附件'}>
        {images.map((file, i) => <AttachmentDraftItem key={i} file={file} disabled={disabled} onRemove={() => {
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
            addFiles(files);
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
          {onImagesChange && <AttachmentMenu disabled={disabled} onFiles={addFiles} allowProjectFiles={allowProjectFiles}/>}
          {activeScene && onSceneChange && (
            <div className="wb-scene-picker" ref={wrapRef}>
              <button
                type="button"
                className="wb-scene-trigger"
                disabled={disabled}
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

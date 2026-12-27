import React, {useLayoutEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import './image-preview-button.css';

function FullImage({src, title, onClose, onEdit}) {
  const dialog = useRef(null);
  useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => { if (node.open) node.close(); };
  }, []);
  function dismiss() {
    dialog.current.close();
    onClose();
  }
  return createPortal(
    <dialog ref={dialog} className="jr-image-dialog" aria-label={title} onClose={event => { if (!event.currentTarget.open) onClose(); }}
      onClick={event => { if (event.target === event.currentTarget) dismiss(); }}>
      <header><strong>{title}</strong>
        {onEdit && <button type="button" onClick={() => {dismiss();onEdit();}}>继续改图</button>}
        <button type="button" onClick={dismiss}>关闭</button></header>
      <img src={src} alt={title}/>
    </dialog>, document.body
  );
}

export function ImagePreviewButton({src, title, label, className, imgStyle, width, height, onError, onEdit, placeholder, children}) {
  const [openSrc, setOpenSrc] = useState(null);
  return <>
    <button type="button" className={className} disabled={!src} aria-label={label || '放大 '+title} aria-haspopup="dialog"
      onClick={() => setOpenSrc(src)}>
      {src ? children ?? <img src={src} alt={title} style={imgStyle} width={width} height={height} onError={onError}/> : placeholder}
    </button>
    {src && src === openSrc && <FullImage src={src} title={title} onEdit={onEdit} onClose={() => setOpenSrc(null)}/>}
  </>;
}

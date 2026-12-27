import React, {useRef, useState} from 'react';
import {parseSparkInvite} from '../spark-invite.mjs';

export function SparkInvite({pending, error, activate, clearPending, clearError}) {
  const input = useRef(null);
  const [target, setTarget] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [invalid, setInvalid] = useState(false);

  function edit(value) {
    // Retain only the reviewed destination in React state, never the secret.
    const invite = parseSparkInvite(value.trim());
    setTarget(invite?.hostname || '');
    setInvalid(Boolean(value.trim() && !invite));
    setConfirmed(false);
    clearError();
  }

  function submit(e) {
    e.preventDefault();
    if (pending || !confirmed || !target) return;
    const value = input.current.value.trim();
    if (parseSparkInvite(value)?.hostname !== target) return edit(value);
    input.current.value = '';
    setTarget('');
    setConfirmed(false);
    activate(value);
  }

  return <form className="ws-editor sa-invite" onSubmit={submit}>
    <fieldset disabled={pending}>
      <label className="ws-field"><strong>{clearPending ? '继续激活' : '使用邀请码'}</strong>
        <input ref={input} type="password" aria-label="一次性邀请码" autoComplete="new-password" spellCheck={false}
          placeholder="粘贴机主提供的完整邀请码" onChange={e => edit(e.target.value)} />
      </label>
      {invalid && <p className="ws-error" role="alert">邀请码格式不完整，请重新复制。</p>}
      {target && <>
        <p className="ws-hint">将连接 <strong>{target}</strong></p>
        <p className="ws-hint">激活后，本机会保存设备凭据。机主可查看上传的提示词、歌词、图片和生成结果。</p>
        <label className="ws-check">
          <input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
          我已核对机主和域名，同意将创作所需的素材发送到这台 Spark
        </label>
      </>}
      {error && <p className="ws-error" role="alert">{error}</p>}
      <div className="ws-editor-footer">
        {clearPending && <button type="button" className="ws-remove" onClick={clearPending}>清除待确认的激活</button>}
        <button type="submit" className="ws-button ws-primary" disabled={!confirmed || !target}>
          {pending ? '正在激活…' : '激活并连接'}
        </button>
      </div>
    </fieldset>
  </form>;
}

import React, {useRef, useState} from 'react';
import {parseSparkInvite} from '../spark-invite.mjs';

const betaErrors = {
  spark_api_consent_required:'请重新核对域名和隐私说明，并勾选同意后再激活。',
  spark_api_beta_image_missing:'未获得 H3 Image 图片权限，请联系机主核对授权。',
  spark_api_beta_video_missing:'未获得 H3 Veda 视频权限，请联系机主核对授权。',
  spark_api_beta_music_missing:'未获得 ACE Music 音乐权限，请联系机主核对授权。',
  spark_api_forbidden:'访问受限，请联系机主核对设备与模型权限。',
  spark_api_unavailable:'无法连接 Spark，请检查网络或联系机主确认服务状态。',
  spark_api_invite_disconnect:'请先断开当前连接，再使用其他邀请码。',
};
export function betaInviteError(error) {
  if (Object.hasOwn(betaErrors, error?.code)) return betaErrors[error.code];
}

export function SparkInvite({pending, error, activate, clearPending, clearError, beta = false}) {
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
        {beta ? <>
          <p className="ws-hint">请向发码的机主核对上方域名。一个码只激活一台 Mac，设备凭据由本机钥匙串保护。生成时机主可查看提示词、歌词、参考图片、视频首帧和生成结果。</p>
          <p className="ws-hint">任务结束满 7 天后，服务会清理请求和结果。任务编号、去重记录及模型缓存可能保留。断开只清除本机凭据，删除数据、撤销访问或投诉请联系发码的机主。</p>
          <p className="ws-hint">请只提交已获授权且可与机主共享的内容。账号到期后停止访问，排队与上传受限，激活后可查看本人的额度。</p>
        </> : <p className="ws-hint">激活后，本机会保存设备凭据。机主可查看上传的提示词、歌词、图片和生成结果。</p>}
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

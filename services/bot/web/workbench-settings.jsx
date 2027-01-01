import React, { useEffect, useRef, useState } from 'react';
import {friendsBeta} from './friends-beta.mjs';
import { Icon } from './icons.jsx';
import { useDeveloperMode } from './developer-mode.jsx';
import { api } from './workbench-data.mjs';
import { errorText } from './api.mjs';
import { modelCapabilities } from '../../agent/model-capabilities.mjs';
import { authorizationFailureText } from '../../agent/authorization-failure.mjs';
import { modelProviderReady, notifyModelSettingsChanged, watchModelSettings } from './model-settings-events.mjs';
import './workbench-settings.css';
import { SparkAccess, SparkUsage, sparkMessage } from './spark-access.jsx';
import { SparkInvite, betaInviteError } from './spark-invite.jsx';
import { sparkBetaConsentVersion, sparkPrivateHost, sparkFunnelHost } from '../spark-invite.mjs';
import { SparkQuick } from './spark-quick.jsx';
import { imageModelName } from '../images/static-image-spec.mjs';
import { imageDestination } from './image-review.jsx';

const authNames = { chatgpt: 'ChatGPT Auth', google: 'Google OAuth' };
const descriptions = { chatgpt: 'ChatGPT 账号授权', antigravity: 'Gemini 4 Neon · Medium · 个人订阅配额', google: 'Vertex AI · Google Cloud 按量计费', deepseek: 'DeepSeek 官方 API', openai: 'OpenAI 官方 API', compatible: '自定义 API 地址' };
const settingErrors = {
  active_provider_remove: '此提供商已设为默认，请重新打开设置后确认移除。',
  default_provider_remove: '内置的 ChatGPT 提供商需要保留。',
  invalid_model_settings: '请检查模型 ID、API 地址和凭据后再保存。',
  invalid_model_base_url: '请使用 HTTPS API 地址。本机服务也可使用 HTTP。',
  invalid_model_name: '请填写有效的模型 ID，最多 200 个字符。',
  invalid_model_api_key: '密钥格式有误，请重新粘贴完整的 API 密钥。',
  unknown_model_provider: '未找到模型提供商，请重新打开设置。',
  model_provider_not_configured: '请先配置提供商并保存。',
  model_api_key_required: '请输入该提供商的 API 密钥。',
  model_authorization_required: '请先完成账号授权。',
  antigravity_cli_missing: '未检测到 Antigravity CLI，请安装 agy 后重新打开设置。',
  google_oauth_client_required: '请核对项目 ID、桌面 OAuth 客户端 ID 及客户端密钥。',
  google_credentials_unavailable: '无法读取本机保存的 Google 授权凭据。',
  google_token_exchange_failed: 'Google 未能签发访问令牌，请核对客户端信息并重新授权。',
  google_authorization_denied: 'Google 授权未获同意，可以重新发起授权。',
  google_offline_access_required: 'Google 未授予离线访问权限，请重新授权。',
  google_authorization_required: '请重新授权 Google 账号。',
  oauth_timeout: '授权已过期，请重新发起授权。',
  oauth_retry_required: '需要重新启动授权，请再试一次。',
  oauth_in_progress: '此提供商已有授权进行中，请返回发起授权的窗口继续。',
  oauth_flow_not_found: '此次授权已结束，请重新发起授权。',
  model_oauth_failed: '账号授权失败，请重新发起授权。',
  callback_port_unavailable: '授权回调端口正被占用，请结束其他登录流程后再试。',
  secure_storage_unavailable: '无法访问系统凭据存储，请检查钥匙串后重试。',
  sharing_not_enabled: '请重新授权并启用 ChatGPT 的模型共享。',
  oauth_cancelled: '授权已取消。',
  access_denied: '此次 ChatGPT 授权已取消或被拒绝。需要时可重新发起授权。',
  same_account_selected: '你选择了当前账号。请再次点击「切换账号」，在浏览器无痕窗口登录另一个账号。',
  account_mismatch: '本次登录的账号与原授权不同。要使用这个账号，请点击「切换账号」。',
  profile_not_found: '这个账号的本地授权已移除，请重新打开设置选择账号。',
  connection_busy: '正在处理另一项账号操作，请稍后再试。',
  connection_changed: '当前账号已变更，请重新打开设置确认。',
};
function settingsError(cause) {
  return settingErrors[cause?.code || cause?.message] || errorText(cause);
}

function authorizationError(id, cause) {
  if (id !== 'chatgpt') return settingsError(cause);
  const code = cause?.code || cause?.message;
  if (code === 'callback_port_unavailable')
    return 'ChatGPT 授权回调端口 14555 不可用。请先完成或取消其他窗口中的登录，再重新发起授权。';
  if (code === 'network') return '无法连接工作台，请检查 Bot 服务后重试。';
  if (!cause?.httpStatus && Object.hasOwn(settingErrors, code)) return settingErrors[code];
  return authorizationFailureText(cause);
}

function PrivateWindowLink({ url }) {
  const [copyState, setCopyState] = useState('');
  async function copy() {
    try {
      await window.navigator.clipboard.writeText(url);
      setCopyState('copied');
    } catch {
      setCopyState('manual');
    }
  }
  return <div className="ws-private-window">
    <p className="ws-hint">复制本次授权链接，在此电脑的浏览器无痕窗口打开，登录要切换的 ChatGPT 账号。</p>
    <button type="button" className="ws-button" onClick={copy}>复制授权链接</button>
    {copyState === 'copied' && <span className="ws-success" role="status">链接已复制。</span>}
    {copyState === 'manual' && <label className="ws-field">请手动复制授权链接
      <input readOnly value={url} autoFocus onFocus={e => e.target.select()} onClick={e => e.target.select()} spellCheck={false} />
    </label>}
  </div>;
}

function AccountAuthorization({ provider, onConnected, onPendingChange }) {
  const { id, connected } = provider;
  const google = id === 'google';
  const [replace, setReplace] = useState(false);
  const [choosingAccount, setChoosingAccount] = useState(false);
  const [selectingAccount, setSelectingAccount] = useState(false);
  const [projectId, setProjectId] = useState(provider.projectId || '');
  const [clientId, setClientId] = useState(provider.clientId || '');
  const [clientSecret, setClientSecret] = useState('');
  const [starting, setStarting] = useState(false);
  const [flow, setFlow] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const mounted = useRef(false);
  const pendingFlow = useRef(null);
  const waiting = starting || !!flow || selectingAccount;
  const canReuseSecret = provider.hasClientSecret && clientId.trim() === provider.clientId;
  const accounts = provider.accounts || [];

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (pendingFlow.current) void api.call('model-oauth-cancel', { id, flowId: pendingFlow.current }).catch(() => {});
    };
  }, [id]);

  useEffect(() => {
    if (!flow) return;
    let stopped = false;
    let timer;
    async function check() {
      try {
        const result = await api.call('model-oauth-status', { id, flowId: flow.flowId });
        if (stopped || pendingFlow.current !== flow.flowId) return;
        setError('');
        if (result.status === 'pending') {
          timer = setTimeout(check, 1500);
          return;
        }
        if (result.status !== 'connected') throw Object.assign(Error(result.error || 'model_oauth_failed'), {httpStatus:result.httpStatus});
        await onConnected();
        if (stopped || pendingFlow.current !== flow.flowId) return;
        if (id === 'chatgpt') notifyModelSettingsChanged();
        setClientSecret('');
        setReplace(false);
        setNotice(flow.switchAccount ? 'ChatGPT 账号已切换。' : '账号已授权。');
      } catch (cause) {
        if (stopped || pendingFlow.current !== flow.flowId) return;
        if (cause.code === 'network') {
          setError('暂时无法查询授权状态，正在重试…');
          timer = setTimeout(check, 3000);
          return;
        }
        setError(authorizationError(id, cause));
      }
      pendingFlow.current = null;
      setFlow(null);
      onPendingChange(false);
    }
    timer = setTimeout(check, 1000);
    return () => { stopped = true; clearTimeout(timer); };
  }, [flow, id, onConnected, onPendingChange]);

  async function start(switchAccount = false) {
    if (waiting) return;
    setStarting(true);
    onPendingChange(true);
    setError('');
    setNotice('');
    setChoosingAccount(false);
    try {
      const options = google ? { projectId: projectId.trim(), clientId: clientId.trim(), clientSecret: clientSecret.trim() }
        : switchAccount ? { switchAccount: true } : {};
      const result = await api.call('model-oauth-start', { id, ...options });
      if (!mounted.current) {
        void api.call('model-oauth-cancel', { id, flowId: result.flowId }).catch(() => {});
        return;
      }
      pendingFlow.current = result.flowId;
      setFlow({ ...result, switchAccount });
    } catch (cause) {
      if (mounted.current) { setError(authorizationError(id, cause)); onPendingChange(false); }
    } finally {
      if (mounted.current) setStarting(false);
    }
  }

  async function cancel() {
    setError('');
    try {
      const result = await api.call('model-oauth-cancel', { id, flowId: flow.flowId });
      if (!mounted.current || pendingFlow.current !== flow.flowId) return;
      pendingFlow.current = null;
      setFlow(null);
      if (result.status === 'connected') {
        await onConnected();
        if (!mounted.current) return;
        if (id === 'chatgpt') notifyModelSettingsChanged();
        setReplace(false);
        setClientSecret('');
        setNotice(flow.switchAccount ? 'ChatGPT 账号已切换。' : '账号已授权。');
      } else if (result.error && result.error !== 'oauth_cancelled') {
        setError(authorizationError(id, {code:result.error,httpStatus:result.httpStatus}));
      } else {
        setNotice('授权已取消。');
      }
      onPendingChange(false);
    } catch (cause) {
      if (!mounted.current) return;
      setError(authorizationError(id, cause));
      if (!pendingFlow.current) onPendingChange(false);
    }
  }

  function chooseAccount() {
    if (!accounts.length) return void start(true);
    setChoosingAccount(!choosingAccount);
    setNotice('');
    setError('');
  }

  async function selectAccount(profileId) {
    if (waiting) return;
    setSelectingAccount(true);
    onPendingChange(true);
    setNotice('');
    setError('');
    try {
      const next = await api.call('model-chatgpt-account-select', { profileId });
      await onConnected(next);
      if (!mounted.current) return;
      setChoosingAccount(false);
      setNotice('ChatGPT 账号已切换。');
    } catch (cause) {
      if (mounted.current) setError(authorizationError(id, cause));
    } finally {
      if (mounted.current) { setSelectingAccount(false); onPendingChange(false); }
    }
  }

  const hasChatGPTAccount = !google && (connected || !!provider.accountLabel || accounts.length > 0);
  const needsLogin = !connected || replace;
  return <div className="ws-account">
    <div className="ws-account-line">
      <div><strong>{authNames[id]}</strong><span className="ws-meta">{connected ? '已授权' : '未授权'}</span></div>
      {hasChatGPTAccount && !waiting && <div className="ws-account-actions">
        <button type="button" className="ws-button" onClick={chooseAccount} aria-expanded={accounts.length ? choosingAccount : undefined}>切换账号</button>
        <button type="button" className="ws-link" onClick={() => void start()}>重新授权</button>
      </div>}
      {google && connected && !replace && <button type="button" className="ws-link" onClick={() => { setReplace(true); setNotice(''); }}>重新授权</button>}
    </div>
    {!google && provider.accountLabel && <p className="ws-hint">当前账号 · {provider.accountLabel}</p>}
    {!google && <p className="ws-hint">请在 OpenAI 授权页登录自己的 ChatGPT 账号并同意模型共享。对话和视觉分析会把所选内容发送给 OpenAI，使用该账号的额度。Spark 邀请码独立生效。</p>}
    {choosingAccount && <div className="ws-account-choices" role="group" aria-label="选择 ChatGPT 账号">
      {accounts.map(account => <button type="button" key={account.id} className="ws-button" disabled={waiting} onClick={() => void selectAccount(account.id)}>{account.label}</button>)}
      <button type="button" className="ws-link" disabled={waiting} onClick={() => void start(true)}>使用其他 ChatGPT 账号</button>
      {selectingAccount && <span className="ws-hint" role="status">正在切换账号…</span>}
    </div>}
    {google && needsLogin && <>
      <p className="ws-hint">此通道按 Google Cloud 项目的 Vertex AI 用量计费。请在项目中启用 Vertex AI API，并创建「桌面应用」类型的 OAuth 客户端。</p>
      <label className="ws-field">Google Cloud 项目 ID
        <input value={projectId} onChange={e => setProjectId(e.target.value)} placeholder="my-cloud-project" disabled={waiting} autoComplete="off" spellCheck={false} />
      </label>
      <label className="ws-field">OAuth 客户端 ID
        <input value={clientId} onChange={e => setClientId(e.target.value)} placeholder="…apps.googleusercontent.com" disabled={waiting} autoComplete="off" spellCheck={false} />
      </label>
      <label className="ws-field">OAuth 客户端密钥
        <input type="password" value={clientSecret} onChange={e => setClientSecret(e.target.value)} placeholder={canReuseSecret ? '留空沿用已保存的密钥' : '输入客户端密钥'} disabled={waiting} autoComplete="new-password" />
      </label>
    </>}
    {flow ? <div className="ws-auth-wait">
      {flow.switchAccount && <PrivateWindowLink key={flow.flowId} url={flow.authorizationUrl} />}
      <a className={flow.switchAccount ? 'ws-link' : 'ws-button'} href={flow.authorizationUrl} target="_blank" rel="noopener noreferrer">
        {flow.switchAccount ? '在默认浏览器中打开' : google ? '打开 Google 授权页' : '打开 ChatGPT 授权页'} <Icon name="open" width="13" height="13" />
      </a>
      <button type="button" className="ws-link" onClick={cancel}>取消授权</button>
      <span className="ws-hint" role="status">等待浏览器完成授权…</span>
    </div> : (starting || (needsLogin && !hasChatGPTAccount)) && <button type="button" className="ws-button ws-auth-start" disabled={starting || (google && (!projectId.trim() || !clientId.trim() || (!canReuseSecret && !clientSecret.trim())))} onClick={() => void start()}>
      {starting ? '正在准备授权…' : google ? '使用 Google 账号授权' : '使用 ChatGPT 账号授权'}
    </button>}
    {connected && !needsLogin && google && provider.projectId && <p className="ws-hint">Cloud 项目 · {provider.projectId}</p>}
    {notice && <p className="ws-success" role="status">{notice}</p>}
    {error && <p className="ws-error" role="alert">{error}</p>}
  </div>;
}

function normalizedAddress(value) {
  try { return new URL(value).href.replace(/\/+$/, ''); } catch { return value.trim(); }
}

function deepSeekDescription(provider) {
  const { vision, thinking } = modelCapabilities(provider);
  if (vision) return 'V4.1 Flash · 支持看图';
  if (thinking) return 'V4 Pro · 仅支持文本';
  return '当前型号未启用看图和深度思考';
}

function ProviderEditor({ provider, suggestDefault, onRefresh, onSave, onCancel, onWriting }) {
  const oauth = provider.authType === 'oauth';
  const cli = provider.authType === 'cli';
  const custom = provider.id === 'compatible';
  const [model, setModel] = useState(provider.model || '');
  const [thinking, setThinking] = useState(provider.thinking === true);
  const deepSeek = provider.id === 'deepseek';
  const draft = { id: provider.id, model: model.trim() };
  const canThink = deepSeek && modelCapabilities(draft).thinking;
  const [baseUrl, setBaseUrl] = useState(provider.baseUrl || '');
  const [apiKey, setApiKey] = useState('');
  const [activate, setActivate] = useState(!provider.configured && suggestDefault);
  const [pending, setPending] = useState('');
  const [authPending, setAuthPending] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [error, setError] = useState('');
  const editor = useRef(null);
  useEffect(() => {
    editor.current?.querySelector('.ws-account button, .ws-field input')?.focus();
  }, []);
  const requiresKey = !provider.hasApiKey || (custom && normalizedAddress(baseUrl) !== normalizedAddress(provider.baseUrl || ''));
  const credentialsReady = provider.authType === 'apiKey' ? !requiresKey || apiKey.trim() : modelProviderReady(provider);
  const canSave = model.trim() && credentialsReady && (!custom || baseUrl.trim());

  async function submit(event) {
    event.preventDefault();
    if (!canSave || pending || authPending) return;
    setPending('save');
    onWriting(true);
    setError('');
    try {
      const body = { ...draft, active: activate };
      if (canThink) body.thinking = thinking;
      if (custom) body.baseUrl = baseUrl.trim();
      if (provider.authType === 'apiKey' && apiKey.trim()) body.apiKey = apiKey.trim();
      const next = await api.call('model-provider-save', body);
      onSave(next, '模型设置已保存。');
    } catch (cause) { setError(settingsError(cause)); }
    finally { setPending(''); onWriting(false); }
  }

  async function remove() {
    setPending('remove');
    onWriting(true);
    setError('');
    try {
      const body = { id: provider.id };
      if (provider.active) body.fallbackProvider = null;
      const next = await api.call('model-provider-remove', body);
      onSave(next, '已移除提供商。');
    } catch (cause) { setError(settingsError(cause)); }
    finally { setPending(''); onWriting(false); }
  }

  return <form ref={editor} className="ws-editor" onSubmit={submit}>
    <fieldset disabled={!!pending}>
      {cli && <div className="ws-account">
        <strong>{provider.installed ? '已检测到 Antigravity CLI' : '请先安装 Antigravity CLI'}</strong>
        <p className="ws-hint">在终端运行 <code>agy</code>，选择 Google OAuth，登录订阅 Google AI Pro 的个人账号。</p>
        <p className="ws-hint">在 CLI 的 <code>/config</code> 中关闭 Use AI Credits，以便只使用方案内配额。</p>
        <p className="ws-hint">支持文字对话和后台文字任务。需要调用 OpenNova 专用工具的任务请选用其他模式。</p>
        <a className="ws-link" href="https://antigravity.google/docs/install/" target="_blank" rel="noopener noreferrer">安装和登录说明</a>
      </div>}
      {oauth && <AccountAuthorization provider={provider} onConnected={onRefresh} onPendingChange={setAuthPending} />}
      {provider.authType === 'apiKey' && <>
        <label className="ws-field">API 密钥
          <input type="password" autoComplete="new-password" spellCheck={false} value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder={provider.hasApiKey ? '••••••••••••••••' : '输入提供商的 API 密钥'} />
        </label>
        {provider.hasApiKey && !apiKey && <p className={requiresKey ? 'ws-hint' : 'ws-success'}>{requiresKey ? '更换 API 地址时，请重新输入对应的密钥。' : '使用已保存的 API 密钥。'}</p>}
      </>}
      {!cli && <details className="ws-advanced" open={custom || !provider.model || undefined}>
        <summary><Icon name="chevron" width="12" height="12" />自定义设置</summary>
        <label className="ws-field">模型 ID
          <input value={model} onChange={e => setModel(e.target.value)} placeholder="输入提供商的模型 ID" autoComplete="off" spellCheck={false} />
        </label>
        {custom && <label className="ws-field">API 地址
          <input type="url" value={baseUrl} onChange={e => setBaseUrl(e.target.value)} placeholder="https://example.com/v1" autoComplete="off" spellCheck={false} />
        </label>}
      </details>}
      {deepSeek && <p className="ws-hint" role="status">DeepSeek {deepSeekDescription(draft)}</p>}
      {canThink && <>
        <label className="ws-check"><input type="checkbox" checked={thinking} aria-describedby="ws-thinking-hint"
          onChange={e => setThinking(e.target.checked)} />深度思考</label>
        <p className="ws-hint" id="ws-thinking-hint">开启后可能增加用量和等待时间。</p>
      </>}
      {!provider.active && <label className="ws-check"><input type="checkbox" checked={activate}
        disabled={provider.id === 'chatgpt' && (!credentialsReady || authPending)}
        onChange={e => setActivate(e.target.checked)} />保存后设为默认模型</label>}
      {error && <p className="ws-error" role="alert">{error}</p>}
      {confirmRemove ? <div className="ws-confirm">
        <span>{cli ? '从 OpenNova 移除这个提供商？' : oauth ? '断开本地授权并移除这个提供商？' : '移除这个提供商及已保存的密钥？'}{provider.active && '移除后需要重新设置默认模型。'}</span>
        <div className="ws-actions">
          <button type="button" className="ws-button" onClick={() => setConfirmRemove(false)}>保留</button>
          <button type="button" className="ws-button ws-danger-button" onClick={remove}>{pending === 'remove' ? '正在移除…' : '确认移除'}</button>
        </div>
      </div> : <div className="ws-editor-footer">
        {provider.configured && provider.id !== 'chatgpt' && <button type="button" className="ws-remove" disabled={authPending} onClick={() => setConfirmRemove(true)}>移除提供商</button>}
        <div className="ws-actions">
          <button type="button" className="ws-button" onClick={onCancel}>取消</button>
          <button className="ws-button ws-primary" type="submit" disabled={!canSave || authPending}>{pending === 'save' ? '保存中…' : '保存'}</button>
        </div>
      </div>}
    </fieldset>
  </form>;
}

function ModelSettings() {
  const [settings, setSettings] = useState(null);
  const [editing, setEditing] = useState('');
  const [choosing, setChoosing] = useState(false);
  const [activating, setActivating] = useState('');
  const [writing, setWriting] = useState(false);
  const busy = !!activating || writing;
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const order = useRef(0);
  const refresh = React.useCallback(async updated => {
    // A focus refresh from the browser callback can finish after a newer
    // account selection. Never show the previous account as active again.
    const version = ++order.current;
    try {
      const next = updated || await api.call('model-settings');
      if (version === order.current) { setSettings(next); setError(''); }
    } catch (cause) {
      if (version === order.current) throw cause;
    }
  }, []);
  const read = React.useCallback(() => { void refresh().catch(cause => setError(settingsError(cause))); }, [refresh]);
  useEffect(() => {
    read();
    return watchModelSettings(read);
  }, [read]);

  function edit(id) {
    setEditing(id);
    setChoosing(false);
    setError('');
    setNotice('');
  }
  async function useProvider(provider) {
    setActivating(provider.id);
    setNotice('');
    setError('');
    try {
      const next = await api.call('model-provider-activate', { id: provider.id });
      order.current++;
      setSettings(next);
      setNotice('默认模型已更新。');
    } catch (cause) { setError(settingsError(cause)); }
    finally { setActivating(''); }
  }

  const providers = settings?.providers || [];
  const hasDefault = providers.some(p => p.active && modelProviderReady(p));
  const choices = providers.filter(p => !p.configured && !p.active && p.id !== editing);
  return <section aria-labelledby="ws-model-heading">
    <h2 id="ws-model-heading">模型</h2>
    <p className="ws-description">对话、脚本策划和视觉分析可使用你授权的 ChatGPT 或自配模型。Spark 快速创作无需配置对话模型。</p>
    {settings && !settings.activeProvider && !hasDefault && <p className="ws-hint">尚未选择默认模型。授权或配置后，请将需要的模型设为默认。</p>}
    {error && <div className="ws-error" role="alert">{error} <button type="button" className="ws-link" onClick={read}>重新读取</button></div>}
    {!settings && !error && <p className="ws-hint" role="status">正在读取模型设置…</p>}
    <div className="ws-providers">
      {providers.filter(p => p.configured || p.active || p.id === editing).map(provider => {
        const open = editing === provider.id;
        const ready = modelProviderReady(provider);
        return <article className="ws-provider" key={provider.id}>
          <div className="ws-provider-row">
            <div className="ws-provider-copy">
              <div className="ws-provider-title">
                <strong>{provider.name}</strong>
                <span className="ws-status-dot" role="img" data-ready={!!ready} aria-label={ready ? '已配置' : '待配置'} title={ready ? '已配置' : '待配置'} />
              </div>
              <small>{provider.authType === 'oauth' && !ready && '待授权 · '}{provider.authType === 'cli' ? descriptions[provider.id] : provider.model || descriptions[provider.id]}{provider.id === 'google' && ' · Cloud 按量计费'}</small>
              {provider.id === 'deepseek' && !open && <small>{deepSeekDescription(provider)}
                {provider.thinking === true && ' · 深度思考已开启'}</small>}
            </div>
            <div className="ws-row-actions">
              {provider.active ? <span className="ws-default"><Icon name="check" width="12" height="12" />默认</span> : !open && ready && <button type="button" className="ws-link" disabled={busy} onClick={() => void useProvider(provider)}>{activating === provider.id ? '切换中…' : '设为默认'}</button>}
              <button type="button" className="ws-button ws-edit" aria-expanded={open} aria-label={`${open ? '收起' : '编辑'} ${provider.name}`} onClick={() => edit(open ? '' : provider.id)} disabled={busy}>{open ? '收起' : '编辑'}</button>
            </div>
          </div>
          {open && <ProviderEditor provider={provider} suggestDefault={!hasDefault} onWriting={setWriting} onRefresh={refresh} onCancel={() => edit('')} onSave={(next, message) => {
            order.current++;
            setSettings(next);
            edit('');
            setNotice(message);
          }} />}
        </article>;
      })}
    </div>
    {choices.length > 0 && <div className="ws-add-area">
      <button type="button" className="ws-add" disabled={busy} aria-expanded={choosing} onClick={() => { setChoosing(!choosing); setNotice(''); }}><Icon name="plus" width="15" height="15" />添加模型提供商</button>
      {choosing && <div className="ws-choices" aria-label="可添加的提供商">
        {choices.map(provider => <button className="ws-choice" type="button" disabled={busy} key={provider.id} onClick={() => edit(provider.id)}>
          <span><strong>{provider.name}</strong><small>{provider.id === 'deepseek' ? deepSeekDescription(provider) : descriptions[provider.id]}</small></span><Icon name="chevron" width="14" height="14" />
        </button>)}
      </div>}
    </div>}
    {notice && <p className="ws-success" role="status">{notice}</p>}
  </section>;
}

function MediaCredential({ provider, title, label, description, onUpdated }) {
  const bailian = provider === 'bailian';
  const request = bailian ? { provider } : {};
  const [credential, setCredential] = useState(null);
  const [apiKey, setApiKey] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const { status, configured, managed } = credential || {};

  async function read() {
    setError('');
    try {
      setCredential(await api.call('media-credentials', request));
    } catch {
      setError(`无法读取本机的${label}凭据状态。`);
    }
  }
  useEffect(() => { void read(); }, []);

  async function save(event) {
    event.preventDefault();
    if (saving || managed || !apiKey.trim()) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const result = await api.call('media-credential-save', { ...request, apiKey: apiKey.trim() });
      setCredential(result);
      onUpdated?.();
      setApiKey('');
      setNotice(bailian ? '百炼密钥已保存到本机。' : '凭据已保存到本机。回到原对话后可重试生成。');
    } catch (cause) {
      if (cause?.code === 'invalid_media_credential') setError(`请输入完整的${label} API Key，密钥中不能包含空格或换行。`);
      else setError(`无法保存${label}凭据，请检查本机配置目录的写入权限和工作台连接。`);
    } finally {
      setSaving(false);
    }
  }

  return <article className="ws-provider" aria-label={title}>
    <div className="ws-provider-copy">
      <div className="ws-provider-title">
        <strong>{title}</strong>
        {status && <span className="ws-meta">{{ configured: '本机已配置', missing: '尚未配置', invalid: '本机凭据不可用' }[status]}</span>}
      </div>
      <small>{description}</small>
    </div>
    {!status && !error && <p className="ws-hint" role="status">正在读取凭据状态…</p>}
    {status && managed && <p className="ws-hint">密钥由环境变量 DASHSCOPE_API_KEY 管理。</p>}
    {status && !managed && <form className="ws-editor" onSubmit={save}>
      <fieldset disabled={saving}>
        <label className="ws-field">{label} API Key
          <input type="password" value={apiKey} autoComplete="new-password" spellCheck={false}
            placeholder={configured ? '输入新密钥以替换已保存的密钥' : `粘贴${label} API Key`}
            onChange={event => { setApiKey(event.target.value); setError(''); setNotice(''); }} />
        </label>
        <div className="ws-editor-footer">
          <div className="ws-actions">
            <button type="submit" className="ws-button ws-primary" disabled={!apiKey.trim()}>
              {saving ? '保存中…' : '保存凭据'}
            </button>
          </div>
        </div>
      </fieldset>
      {notice && <p className="ws-success" role="status">{notice}</p>}
    </form>}
    {error && <p className="ws-error" role="alert">{error} {!status && <button type="button" className="ws-link" onClick={read}>重新读取</button>}</p>}
  </article>;
}

// An invitation grants models, not all image sizes. Keep both signals intact so
// quick creation can distinguish unavailable sizes from missing permissions.
export function sparkQuickProps(profile, probe) {
  if (!profile?.configured || !sparkFunnelHost.test(profile.endpoint) ||
      probe?.check !== 'ok' || probe.role !== 'guest' || probe.endpoint !== profile.endpoint) return {};
  return {models:probe.models, h3Image:probe.h3Image, daily:probe.quota?.daily};
}

function SparkConnection({ onUpdated }) {
  const [profile, setProfile] = useState(null);
  const [advanced, setAdvanced] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [endpoint, setEndpoint] = useState('');
  const [token, setToken] = useState('');
  const [pending, setPending] = useState('');
  const [probe, setProbe] = useState(null);
  const [managing, setManaging] = useState(false);
  const [error, setError] = useState('');
  const funnel = profile?.channel === 'funnel' || sparkFunnelHost.test(profile?.endpoint);
  const recovering = profile?.status === 'pending';
  const invalid = profile?.status === 'invalid';
  const canUsePrivate = profile && !invalid && !funnel && !recovering;
  const showInvite = profile && !profile.configured && !invalid && !advanced && !disconnecting;
  const changed = endpoint.trim() !== profile?.endpoint || Boolean(token.trim());
  const ready = endpoint.trim() && (token.trim() || !changed);
  // Only a fresh check of the saved private connection can authorize management.
  const verifiedOwner = canUsePrivate && profile.configured && !changed && !disconnecting &&
    sparkPrivateHost.test(profile.endpoint) && probe?.endpoint === profile.endpoint &&
    probe.role === 'owner' && /^[a-f0-9]{64}$/.test(probe.binding);

  function toggleAdvanced() {
    if (pending || managing) return;
    // Never carry an unsaved private credential or its probe into another mode.
    if (changed || !profile.configured) setProbe(null);
    setEndpoint(profile.endpoint || '');
    setToken('');
    setError('');
    setAdvanced(!advanced);
  }
  function edit(set, value) {
    set(value);
    setProbe(null);
    setError('');
  }
  async function run(action, inviteCode) {
    if (pending || managing) return;
    setPending(action);
    setError('');
    try {
      const body = {provider:'spark'};
      if (inviteCode) {
        body.inviteCode = inviteCode;
        body.consentVersion = sparkBetaConsentVersion;
      } else if (canUsePrivate && (action === 'check' || action === 'save')) {
        body.endpoint = endpoint.trim();
        if (token.trim()) body.token = token.trim();
      }
      const state = await api.call(action === 'read' ? 'media-credentials' : 'media-credential-' + action, body);
      if (action !== 'check') {
        setAdvanced(false);
        setDisconnecting(false);
        setProfile(state);
        if (action !== 'read') onUpdated?.();
        setEndpoint(state.endpoint || '');
        setToken('');
      }
      setProbe(action !== 'read' && state.check === 'ok' && Array.isArray(state.models) ? state : null);
    } catch (cause) {
      setProbe(null);
      if (inviteCode) {
        // Activation may have succeeded remotely. Reload only the local state.
        const saved = await api.call('media-credentials', {provider:'spark'}).catch(() => null);
        if (saved) {
          setProfile(saved);
          onUpdated?.();
          setEndpoint(saved.endpoint || '');
          setAdvanced(false);
        }
      }
      setError((inviteCode && betaInviteError(cause)) ||
        sparkMessage(cause, inviteCode ? '未能确认激活结果，请联系机主核对设备状态并重新签发。' : '无法更新 Spark 连接，请检查本机工作台。'));
    } finally {
      setPending('');
    }
  }
  useEffect(() => { void run('read'); }, []);
  return <article className="ws-provider" aria-label="Spark">
    <div className="ws-provider-copy">
      <div className="ws-provider-title">
        <strong>Spark</strong>
        {profile && <span className="ws-spark-state">
          <span className="ws-status-dot" data-ready={profile.configured} />
          {funnel && profile.configured ? '邀请码已激活' : {configured:'直连已启用', missing:'未连接',
            disconnected:'已断开', invalid:'配置不可用', pending:'激活待确认'}[profile.status]}
        </span>}
      </div>
      <small>{showInvite ? (recovering ? '请再次粘贴原邀请码，核对这台设备的激活结果。' : '受邀用户无需安装 Tailscale，也无需填写 API Key。')
        : '生成时会将提示词、歌词、底图、参考图或视频首帧发送到这台 Spark。'}</small>
    </div>
    {showInvite && <SparkInvite beta pending={!!pending} error={error} clearError={() => setError('')}
      activate={code => run('save', code)} clearPending={recovering ? () => setDisconnecting(true) : null} />}
    {(typeof __OPENNOVA_FRIENDS_BETA__ === 'undefined' || !__OPENNOVA_FRIENDS_BETA__) &&
      canUsePrivate && <button type="button" className="ws-link sa-advanced" aria-expanded={advanced}
      disabled={!!pending || managing} onClick={toggleAdvanced}>
      <Icon name="chevron" aria-hidden="true" />高级连接设置
    </button>}
    {profile && !showInvite && <form className="ws-editor" onSubmit={e => {
        e.preventDefault();
        if (ready && !disconnecting && !recovering && !invalid) void run('check');
      }}>
      <fieldset disabled={!!pending || managing}>
        {invalid ? <p className="ws-hint">本机配置无法读取，请先清除后重新连接。</p>
          : funnel ? <p className="ws-hint">受邀连接 · {profile.endpoint}</p> :
          (typeof __OPENNOVA_FRIENDS_BETA__ === 'undefined' || !__OPENNOVA_FRIENDS_BETA__) && canUsePrivate && advanced && <>
          {!profile.configured && <p className="ws-hint sa-private">私网连接需先登录 Tailscale。已有邀请码？<button
            type="button" className="ws-link" onClick={toggleAdvanced}>返回使用邀请码</button></p>}
          <label className="ws-field">私网地址
            <input type="url" autoComplete="off" spellCheck={false} value={endpoint}
              placeholder="https://spark.example.ts.net:9443" onChange={e => edit(setEndpoint, e.target.value)} />
          </label>
          <label className="ws-field">访问令牌
            <input type="password" autoComplete="new-password" spellCheck={false} value={token}
              placeholder={profile.endpoint === endpoint.trim() ? '留空使用已保存的令牌' : '粘贴个人访问令牌'}
              onChange={e => edit(setToken, e.target.value)} />
          </label>
        </>}
        {probe && <div className="ws-spark-availability" role="status">
          <strong>{probe.models.map(id => ({
            'minimax-h3-image':'H3 Image', 'minimax-h3-veda':'H3 Veda（' + probe.vedaMemoryGiB + ' GiB）',
            'ace-music-v1-flash':'ACE Music',
          })[id]).filter(Boolean).join('、')} 可用</strong>
          <span>{probe.role ? `我的任务 · ${probe.running} 个运行中` : probe.running ? 'GPU 使用中' : 'GPU 空闲'} · {probe.queued} 个任务排队</span>
        </div>}
        {probe?.role === 'guest' && <SparkUsage account={probe} guest />}
        {profile.configured && !probe && !changed && !error && <p className="ws-hint">{funnel ? '测试连接可查看可用模型和今日用量。' : '测试连接可核对当前账号和可用模型。'}</p>}
        {error && <p className="ws-error" role="alert">{error}</p>}
        {disconnecting ? <div className="ws-confirm">
          {invalid ? '清除后需要重新配置 Spark 凭据。' : '断开将清除本机凭据。重新连接需要机主签发新的邀请码，请先下载所需结果。'}
          <div className="ws-actions">
            <button type="button" className="ws-button" onClick={() => setDisconnecting(false)}>取消</button>
            <button type="button" className="ws-button ws-danger-button" onClick={() => run('clear')}>确认断开</button>
          </div>
        </div> : <div className="ws-editor-footer">
          {invalid || funnel || (advanced && profile.configured)
            ? <button type="button" className="ws-remove" onClick={() => funnel || invalid ? setDisconnecting(true) : run('clear')}>
              {invalid ? '清除无效配置' : '断开并清除令牌'}</button>
            : !profile.configured && <span className="ws-meta">测试连接不会启动生成</span>}
          {!recovering && !invalid && <div className="ws-actions">
            <button type="submit" className="ws-button" disabled={!ready}>{pending === 'check' ? '测试中…' : '测试连接'}</button>
            {canUsePrivate && changed && <button type="button" className="ws-button ws-primary" disabled={!probe || !ready}
              onClick={() => run('save')}>{pending === 'save' ? '启用中…' : '启用直连'}</button>}
          </div>}
        </div>}
      </fieldset>
    </form>}
    {(typeof __OPENNOVA_FRIENDS_BETA__ === 'undefined' || !__OPENNOVA_FRIENDS_BETA__) &&
      verifiedOwner &&
      <SparkAccess key={probe.binding} binding={probe.binding} available={probe.models} endpoint={profile.endpoint}
        disabled={!!pending} onBusy={setManaging} />}
    {profile?.configured && funnel && <SparkQuick key={profile.endpoint}
      {...sparkQuickProps(profile, probe)}
      disabled={!!pending || disconnecting} onBusy={setManaging} />}
    {!profile && (error ? <p className="ws-error" role="alert">{error} <button className="ws-link" type="button"
      onClick={() => run('read')}>重试</button></p> : <p className="ws-hint">正在读取本机连接设置…</p>)}
  </article>;
}

function ImageModelSettings({credentialsVersion}) {
  const [model,setModel]=useState(null), [choice,setChoice]=useState('');
  const [pending,setPending]=useState('read'), [error,setError]=useState(''), [saved,setSaved]=useState(false);
  const sequence=useRef(0), saving=useRef(false);
  async function request(save=false) {
    if (save && (saving.current || !model || choice===model.provider)) return;
    const id=++sequence.current;
    saving.current=save;
    setPending(save?'save':'read');
    setSaved(false);
    setError('');
    try {
      const result=await api.call('media-image-model',save?{provider:choice,revision:model.revision}:{});
      if (id!==sequence.current) return;
      if (!['spark','ark'].includes(result?.provider) || !result.revision || !result.available) throw Error();
      setModel(result);
      setChoice(result.provider);
      setSaved(save);
      if(save)window.dispatchEvent(new window.Event('opennova.image-settings.changed'));
    } catch (cause) {
      if (id!==sequence.current) return;
      setError(cause?.code?errorText(cause):'无法确认默认图片模型，请重新读取。');
    } finally {
      if (id===sequence.current) { saving.current=false; setPending(''); }
    }
  }
  useEffect(()=>{
    void request();
    return ()=>{sequence.current++;};
  },[credentialsVersion]);
  return <article className="ws-provider" aria-label="默认图片模型">
    <div className="ws-provider-row">
      <div className="ws-provider-title"><strong>默认图片模型</strong></div>
      <button type="button" className="ws-link" disabled={!!pending} onClick={()=>request()}>刷新模型状态</button>
    </div>
    <p className="ws-hint">用于图片创作和项目对话。可以在描述中指定模型，不可用时不会自动切换。</p>
    {model&&<div className="ws-image-models">
      {['spark','ark'].map(provider=><label key={provider}>
        <input type="radio" name="default-image-model" checked={choice===provider} disabled={!!pending||!!error||!model.available[provider]}
          onChange={()=>{setChoice(provider);setSaved(false);}}/>
        <span>{imageModelName(provider)} · {model.available[provider]?'已配置':'暂不可用'}
          <small>提示词与所选图片发往{imageDestination(provider)}</small>
        </span>
      </label>)}
    </div>}
    {error&&<p className="ws-error" role="alert">{error}</p>}
    <div className="ws-editor-footer">
      <span className="ws-meta" role="status">{pending==='read'?'正在读取模型…':model?
        (saved?'已保存 · ':'当前默认 · ')+imageModelName(model.provider):''}</span>
      <button type="button" className="ws-button ws-primary" disabled={!!pending||!!error||!model||choice===model?.provider}
        onClick={()=>request(true)}>{pending==='save'?'正在保存…':'保存默认模型'}</button>
    </div>
  </article>;
}

function MediaSettings() {
  const [credentialsVersion,refresh]=useState(0);
  const onUpdated=()=>{
    refresh(v=>v+1);
    window.dispatchEvent(new window.Event('opennova.image-settings.changed'));
  };
  return <section aria-labelledby="ws-media-heading">
    <h2 id="ws-media-heading">媒体生成</h2>
    <div className="ws-providers ws-media-providers">
      <ImageModelSettings credentialsVersion={credentialsVersion}/>
      <SparkConnection onUpdated={onUpdated}/>
      <MediaCredential provider="ark" title="火山方舟 Ark" label="方舟" onUpdated={onUpdated} description="Seedream 生图和 Seedance 视频生成共用方舟密钥。" />
      <MediaCredential provider="bailian" title="阿里云百炼" label="百炼" description="HappyWan 标准版和优速版（Prime）使用北京地域的百炼密钥。" />
    </div>
  </section>;
}

function DeveloperSetting({mode, onDismiss}) {
  const {enabled, saving, loading, error, reload, setEnabled} = mode;
  const panel = useRef(null);
  useEffect(() => { panel.current?.scrollIntoView?.({block:'nearest'}); }, []);
  const title = enabled ? '开发者模式已开启' : '开启开发者模式？';
  return <div ref={panel} className="ws-general-row ws-developer" role="group" aria-label="开发者模式">
    {error ? <>
      <p className="ws-error" role="alert">{error}</p>
      <button type="button" className="ws-button" onClick={async () => { if (await reload()) onDismiss(); }}>重新读取</button>
    </> : loading ? <p className="ws-hint" role="status">正在读取当前模式…</p> : <>
      <strong>{title}</strong>
      <p className="ws-hint">{enabled
        ? '关闭后将隐藏 OpenNova 自主开发和构建升级入口，已有的项目和任务历史会保留。'
        : '允许在当前数据空间关联 OpenNova 源码、发起自主开发任务和构建升级。应用修改和安装升级仍需单独确认。'}</p>
      <p className="ws-hint">不影响普通代码项目、模型账号或 Spark 权限。</p>
      <div className="ws-actions">
        {!enabled && <button type="button" className="ws-button" disabled={saving} onClick={onDismiss}>取消</button>}
        <button type="button" className={'ws-button' + (enabled ? '' : ' ws-primary')} disabled={saving}
          onClick={async () => { if (await setEnabled(!enabled)) onDismiss(); }}>
          {saving ? enabled ? '正在关闭…' : '请在系统弹窗中确认…' : enabled ? '关闭开发者模式' : '确认开启'}
        </button>
      </div>
    </>}
  </div>;
}

function AppVersion() {
  const mode = useDeveloperMode();
  const [revealed, setRevealed] = useState(false);
  const taps = useRef(0);
  const lastTap = useRef(0);
  useEffect(() => { if (mode.enabled) { taps.current = 0; setRevealed(false); } }, [mode.enabled]);
  function tapVersion() {
    if (mode.enabled || mode.saving || revealed) return;
    const now = performance.now();
    taps.current = now - lastTap.current > 1500 ? 1 : taps.current + 1;
    lastTap.current = now;
    if (taps.current === 7) {
      taps.current = 0;
      setRevealed(true);
    }
  }
  const [release, setRelease] = useState(null);
  const [copyState, setCopyState] = useState('');
  useEffect(() => {
    let active = true;
    api.call('app-version').then(data => { if (active) setRelease(data); })
      .catch(() => { if (active) setRelease({}); });
    return () => { active = false; };
  }, []);
  const [year, month, day] = release?.releaseDate?.split('-').map(Number) || [];
  async function copyVersion() {
    try {
      await window.navigator.clipboard.writeText(release.version);
      setCopyState('已复制');
    } catch {
      setCopyState('请手动复制');
    }
  }
  return <>
    <div className="ws-general-row ws-about">
      <div><strong>{friendsBeta ? '关于 OpenNova Beta' : '关于 OpenNova'}</strong>
        {friendsBeta && <span>好友内测版 · 手动更新 · 未经 Apple 公证</span>}
        {release?.version ? <>
          <button type="button" className="ws-version" onClick={tapVersion}
            onBlur={() => { taps.current = 0; }}>版本 {release.version}</button>
          <time dateTime={release.releaseDate}>发布于 {year}年{month}月{day}日</time>
        </> : <span>{release ? '暂无正式版信息' : '正在读取版本…'}</span>}
      </div>
      {release?.version && <button type="button" className="ws-button" onClick={copyVersion}
        aria-live="polite">{copyState || '复制版本号'}</button>}
    </div>
    {(revealed || mode.enabled || mode.changeFailed) && <DeveloperSetting mode={mode} onDismiss={() => setRevealed(false)} />}
  </>;
}

export function WorkbenchSettings({ theme, onThemeChange, onClose, initialSection = friendsBeta ? 'media' : 'models' }) {
  const [category, setCategory] = useState(initialSection);
  const dialog = useRef(null);
  useEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);

  return <dialog ref={dialog} className="ws-dialog" aria-labelledby="ws-title" onCancel={onClose} onClick={e => {
    if (e.target === dialog.current) onClose();
  }}>
    <div className="ws-layout">
      <aside className="ws-sidebar">
        <h1 id="ws-title">设置</h1>
        <nav aria-label="设置分类">
          {[['general', 'settings', '通用设置'], ['models', 'models', '模型'], ['media', 'image', '媒体生成']].map(([key, icon, title]) => <button
            key={key} type="button" aria-current={category === key ? 'page' : undefined} onClick={() => setCategory(key)}
          ><Icon name={icon} />{title}</button>)}
        </nav>
      </aside>
      <button type="button" className="ws-close wb-icon-btn" aria-label="关闭设置" title="关闭设置" onClick={onClose}><Icon name="close" /></button>
      <div className="ws-body">
        {category === 'models' && <ModelSettings />}
        {category === 'media' && <MediaSettings />}
        {category === 'general' && <section aria-labelledby="ws-general-heading">
          <h2 id="ws-general-heading">通用设置</h2>
          <div className="ws-general-row"><strong>外观</strong><div className="wb-mode-switch" role="group" aria-label="工作台外观">
            <button type="button" aria-pressed={theme === 'light'} onClick={() => onThemeChange('light')}>浅色</button>
            <button type="button" aria-pressed={theme === 'dark'} onClick={() => onThemeChange('dark')}>深空</button>
          </div></div>
          <AppVersion />
        </section>}
      </div>
    </div>
  </dialog>;
}

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { errorText } from './api.mjs';
import {friendsBeta} from './friends-beta.mjs';
import { modelProviderReady, watchModelSettings } from './model-settings-events.mjs';
import './composer-model-select.css';

export function ComposerModelSelect({ api, disabled, onSwitching }) {
  const [settings, setSettings] = useState(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const order = useRef(0);
  const switching = useRef(false);

  const refresh = useCallback(async () => {
    const version = ++order.current;
    try {
      const next = await api.call('model-settings');
      if (version === order.current) { setSettings(next); setError(''); }
    } catch (cause) {
      if (version === order.current) setError(errorText(cause));
    }
  }, [api]);

  useEffect(() => {
    void refresh();
    const stop = watchModelSettings(refresh);
    return () => { stop(); order.current++; };
  }, [refresh]);

  async function select(id) {
    if (disabled || switching.current || id === settings?.activeProvider) return;
    switching.current = true;
    setPending(true);
    onSwitching(true);
    setError('');
    try {
      const next = await api.call('model-provider-activate', { id });
      order.current++;
      setSettings(next);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      switching.current = false;
      setPending(false);
      onSwitching(false);
    }
  }

  const choices = settings?.providers?.filter(p => (!friendsBeta || p.id !== 'chatgpt') &&
    (p.active || (p.configured && modelProviderReady(p)))) || [];
  return <div className="composer-model">
    <label title="切换所有对话的默认模型">
      <span>默认模型</span>
      <select aria-label="默认对话模型" disabled={disabled || pending || !choices.length}
        value={settings?.activeProvider ?? ''} onChange={event => void select(event.target.value)}>
        {!choices.length && <option value="">{error ? '读取失败' : settings ? '请在设置中添加模型' : '读取中…'}</option>}
        {friendsBeta && choices.length > 0 && !settings.activeProvider && <option value="" disabled>请选择默认模型</option>}
        {choices.map(p => <option key={p.id} value={p.id} disabled={!modelProviderReady(p)}>
          {p.authType === 'cli' ? p.name : p.model || p.name}{p.id === 'google' && ' · Vertex AI'}{!modelProviderReady(p) && ' · 待配置'}
        </option>)}
      </select>
    </label>
    {error && <span className="composer-model-error" role="alert">{error} <button type="button" onClick={refresh}>刷新</button></span>}
  </div>;
}

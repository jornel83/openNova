const changeKey = 'opennova.model-settings.changed';

export function modelProviderReady(provider) {
  if (provider.authType === 'cli') return provider.installed;
  return provider.authType === 'oauth' ? provider.connected : provider.hasApiKey;
}

export function notifyModelSettingsChanged() {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new window.Event(changeKey));
  try { window.localStorage.setItem(changeKey, crypto.randomUUID()); } catch {}
}

export function watchModelSettings(refresh) {
  const onStorage = event => { if (event.key === changeKey) refresh(); };
  window.addEventListener(changeKey, refresh);
  window.addEventListener('focus', refresh);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(changeKey, refresh);
    window.removeEventListener('focus', refresh);
    window.removeEventListener('storage', onStorage);
  };
}

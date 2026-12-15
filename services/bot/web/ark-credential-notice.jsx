import React, { createContext, useContext } from 'react';

export const OpenSettingsContext = createContext(null);

export function ArkCredentialNotice({ title, summary }) {
  const openSettings = useContext(OpenSettingsContext);
  return <section className="wb-gen-card" aria-label="方舟凭证提示">
    <div className="wb-gen-head"><strong>{title}</strong></div>
    <div className="wb-gen-body">
      <p className="jr-card-desc">{summary}</p>
      {openSettings && <button type="button" className="wb-btn-secondary" onClick={() => openSettings('media')}>去配置方舟凭证</button>}
    </div>
  </section>;
}

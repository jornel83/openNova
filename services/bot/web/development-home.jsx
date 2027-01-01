import React, {useLayoutEffect, useRef, useState} from 'react';
import {Icon} from './icons.jsx';
import {useDeveloperMode} from './developer-mode.jsx';
import {errorText} from './api.mjs';
import {api} from './workbench-data.mjs';
import './development-home.css';

export function pickProjectDirectory() {
  const picker = window.webkit?.messageHandlers?.openNovaDirectoryPicker;
  return picker ? picker.postMessage({}) : api.call('project-directory-pick');
}

const choices = [
  {kind: 'local', icon: 'folder', title: '打开本地项目', text: '选择已有文件夹，和 Nova 一起读写代码。'},
  {kind: 'opennova', icon: 'code', title: 'OpenNova 自主开发', text: '自动关联源码，在对话中改进工作台。'},
];

export function DevelopmentHome({catalogState, onCreated, onToast}) {
  const {enabled} = useDeveloperMode();
  const [pending, setPending] = useState('');
  const [manual, setManual] = useState('');
  const [path, setPath] = useState('');
  const [error, setError] = useState('');
  const active = useRef(null);
  useLayoutEffect(() => () => { active.current = null; }, []);
  // A native folder picker can outlive the setting that opened it.
  useLayoutEffect(() => {
    if (enabled) return;
    if (pending === 'opennova') {
      active.current = null;
      setPending('');
    }
    if (manual === 'opennova') showForm('');
    else if (error?.kind === 'opennova') setError('');
  }, [enabled, pending, manual, error]);
  const revision = catalogState?.revision;
  const disabled = !!pending || !Number.isSafeInteger(revision);

  function showForm(kind, value = '') {
    setError('');
    setManual(kind);
    setPath(value);
  }

  async function open(kind, method) {
    if (disabled || active.current || (kind === 'opennova' && !enabled)) return;
    const actionId = crypto.randomUUID();
    active.current = actionId;
    setPending(kind);
    setError('');
    let directory;
    try {
      if (method === 'pick') {
        const selected = await pickProjectDirectory();
        if (!selected?.directory || active.current !== actionId) return;
        directory = selected.directory;
      } else if (method === 'manual') {
        directory = path.trim();
      }
      const response = await api.call('project-development-open', {kind, actionId, revision, directory});
      if (active.current !== actionId) return;
      const {result, state} = response;
      if (!result?.id || result.id !== state?.projectId || state.focus !== 'work') throw Error('project_state_changed');
      onToast?.(kind === 'opennova' ? '已关联 OpenNova 源码' : '已打开 ' + result.name);
      onCreated(result.id);
    } catch (e) {
      if (active.current !== actionId) return;
      const code = e.code || e.message;
      if (['self_development_source_required', 'directory_picker_unavailable', 'directory_pick_failed',
        'invalid_project_directory', 'invalid_project_path', 'project_directory_unavailable'].includes(code)) {
        showForm(kind, directory);
      }
      setError({kind, text:code === 'self_development_source_required'
        ? '请选择这台电脑上包含 .git 和 package.json 的 OpenNova 源码根目录。若只安装了应用，请先克隆或同步完整的 Git 仓库。'
        : errorText(e)});
    } finally {
      if (active.current === actionId) {
        active.current = null;
        setPending('');
      }
    }
  }

  return <section className="wb-hero wb-development">
    <div className="wb-hero-inner">
      <div className="wb-hero-eyebrow">软件开发</div>
      <h1 className="wb-hero-title">你想开发哪个项目？</h1>
      <div className="wb-wf-grid">
        {choices.filter(({kind}) => kind === 'local' || enabled).map(({kind, icon, title, text}) => <button type="button" key={kind}
          className="wb-dev-card" data-kind={kind} aria-label={title} disabled={disabled}
          aria-busy={pending === kind} onClick={() => void open(kind, kind === 'local' ? 'pick' : 'auto')}>
          <span className="wb-dev-icon"><Icon name={icon} width="26" height="26"/></span>
          <Icon name="arrowUpRight" width="18" height="18"/>
          <strong>{title}</strong>
          <span>{pending === kind ? (kind === 'opennova' ? '正在核对源码目录…' : '正在打开项目…') : text}</span>
        </button>)}
      </div>
      {error && <p className="wb-error" role="alert">{error.text}</p>}
      {manual && (manual === 'local' || enabled) ? <form className="wb-dev-path" onSubmit={e => { e.preventDefault(); void open(manual, 'manual'); }}>
        <label>{manual === 'opennova' ? 'OpenNova 源码目录' : '本地项目目录'}
          <input className="wb-field-control" placeholder="输入项目文件夹的绝对路径" value={path}
            autoFocus required disabled={disabled} onChange={e => setPath(e.target.value)}/>
        </label>
        <button type="button" className="wb-btn-secondary" disabled={disabled}
          onClick={() => void open(manual, 'pick')}>选择目录</button>
        <button type="submit" className="wb-btn-primary" disabled={disabled || !path.trim()}>打开项目</button>
        <button type="button" className="wb-btn-secondary" disabled={disabled} onClick={() => showForm('')}>取消</button>
      </form> : <button type="button" className="wb-dev-manual" disabled={disabled}
          onClick={() => showForm('local')}>手动输入本地项目路径</button>}
    </div>
  </section>;
}

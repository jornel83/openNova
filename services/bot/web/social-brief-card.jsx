import React, { useRef, useState } from 'react';
import { socialBriefModes, visibleBriefFields } from '../projects/social-brief.mjs';
import { errorText } from './api.mjs';
import { Icon } from './icons.jsx';
import { api } from './workbench-data.mjs';

export function BriefFields({ mode, values, disabled, onChange }) {
  return <div className="wb-form-row-2">
    {visibleBriefFields(mode, values).map(field => (
      <label key={field.key} className="wb-field-label" style={field.values ? undefined : {gridColumn:'1 / -1'}}>
        <span>{field.name}</span>
        {field.values ? (
          <select className="wb-field-control" value={values[field.key] ?? field.values[0]}
            disabled={disabled} onChange={event => onChange(field.key, event.target.value)}>
            {field.values.map(value => <option key={value} value={value}>{value}</option>)}
          </select>
        ) : (
          <input className="wb-field-control" type="text" maxLength={400} placeholder={field.placeholder}
            value={values[field.key] ?? ''} disabled={disabled} onChange={event => onChange(field.key, event.target.value)}/>
        )}
      </label>
    ))}
  </div>;
}

export function SocialBriefCard({ project, reload, onChange }) {
  // Keep the acknowledged state until a project-detail refresh catches up.
  const [lastSaved, setLastSaved] = useState(null);
  const [editing, setEditing] = useState(null);
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const [failure, setFailure] = useState(null);
  const current = lastSaved?.revision > project.revision ? lastSaved : project;
  const brief = current.socialBrief;
  const mode = socialBriefModes[brief.mode];
  if (!mode) return null;
  const locked = pending || current.status === 'archived';
  const { done, choices, onlyPending } = brief;

  async function save(patch, retry) {
    if (saving.current || locked) return;
    const action = retry || {
      action:'update', projectId:current.id, revision:editing?.revision ?? current.revision,
      actionId:crypto.randomUUID(), socialBrief:{ ...brief, ...patch },
    };
    saving.current = true;
    setPending(true);
    setFailure(null);
    try {
      const { result } = await api.call('project-action', action);
      if (result?.id !== current.id || !result.socialBrief) throw Error('project_changed');
      setLastSaved(result);
      setEditing(null);
    } catch (error) {
      const conflict = error.code === 'project_changed' || error.message === 'project_changed';
      setFailure({text:errorText(error), action:conflict ? null : action});
      if (conflict) reload();
      return;
    } finally {
      saving.current = false;
      setPending(false);
    }
    reload();
    onChange?.();
  }

  function saveParameters() {
    const fields = visibleBriefFields(mode, editing.values);
    void save({choices:Object.fromEntries(fields.map(field => [field.key, editing.values[field.key] ?? '']))});
  }
  const stale = editing && editing.revision !== current.revision;
  return <section className="wb-gen-card wb-social-brief wb-social-checklist" aria-label={mode.title + '检查清单'}>
    <div className="wb-gen-head">
      <strong className="wb-gen-title"><Icon name={mode.icon}/>{mode.title} · 检查清单</strong>
      <span role="status">{pending ? '正在保存…' : '已核对 ' + done.length + ' / ' + mode.steps.length}</span>
    </div>
    <div className="wb-gen-body">
      <div className="wb-social-brief-text">{brief.brief}</div>
      {editing ? <>
        <BriefFields mode={mode} values={editing.values} disabled={locked} onChange={(key,value) =>
          setEditing({...editing,values:{...editing.values,[key]:value}})}/>
        {stale && <span className="wb-error">项目已更新，请取消后核对最新参数。</span>}
        <div className="wb-social-row">
          <button className="wb-btn-secondary" disabled={pending} onClick={()=>{setEditing(null);setFailure(null);}}>取消</button>
          <button className="wb-btn-primary" disabled={locked || stale} onClick={saveParameters}>保存参数</button>
        </div>
      </> : <div className="wb-social-row">
        <span>{visibleBriefFields(mode, choices).filter(f=>choices[f.key]).map(f=>f.name+'：'+choices[f.key]).join(' · ')}</span>
        <button className="wb-btn-secondary" disabled={locked} onClick={()=>{
          setEditing({values:choices,revision:current.revision});
          setFailure(null);
        }}>修改参数</button>
      </div>}
      <label className="wb-social-check">
        <input type="checkbox" checked={onlyPending} disabled={locked || !!editing}
          onChange={()=>void save({onlyPending:!onlyPending})}/>只看待完成
      </label>
      {mode.steps.map((step, index) => {
        const checked = done.includes(index);
        if (checked && onlyPending) return null;
        return <label className="wb-social-check" key={index}>
          <input type="checkbox" checked={checked} disabled={locked || !!editing}
            onChange={()=>void save({done:checked ? done.filter(i=>i!==index) : [...done,index]})}/>{step}
        </label>;
      })}
      {done.length === mode.steps.length && <strong>已核对全部事项</strong>}
      <small>勾选仅记录核对进度。保存参数不会自动执行或重新发送需求。</small>
      {failure && <div className="wb-alert" role="alert">
        <span>{failure.text}</span>
        {failure.action && <button className="wb-btn-secondary" disabled={locked} onClick={()=>void save(null, failure.action)}>重试保存</button>}
      </div>}
    </div>
  </section>;
}

import React, { useLayoutEffect, useRef, useState } from 'react';
import { BoardAvatar, BoardIcon } from './team-board-icons.jsx';
import { boardDay, boardPriorities, boardStatuses, hasBoardValue, planDate, planFields } from './team-board-view.mjs';

const icons = {
  title: 'planText', priority: 'priority', due: 'calendar', status: 'planStatus',
  ownerId: 'users', start: 'calendar', projectId: 'folder',
};
const prompts = { ownerId: '选择员工', projectId: '选择项目', priority: '选择优先级' };

function available(options, id) {
  return options.some(option => option.id === id && !option.unavailable);
}

function fitTitle(input) {
  input.style.height = 'auto';
  input.style.height = input.scrollHeight + 'px';
}

function initialValues(item, ownerId, members, projects, view) {
  if (item) return Object.fromEntries(Object.keys(icons).map(key => [key, item[key]]));
  const defaults = Object.fromEntries((view.match === 'all' ? view.filters : [])
    .filter(rule => rule.op === '等于' && hasBoardValue(rule))
    .map(rule => [rule.key, rule.value]));
  const owner = ownerId || defaults.ownerId;
  return {
    title: '',
    ownerId: available(members, owner) ? owner : '',
    projectId: available(projects, defaults.projectId) ? defaults.projectId : '',
    priority: defaults.priority || 'P1',
    status: defaults.status || '新建',
    start: defaults.start || boardDay(),
    due: defaults.due || '',
  };
}

function Property({ field, value, options, original, disabled, onChange }) {
  const input = useRef(null);
  const { name, type } = planFields[field];
  const control = {
    id: 'plan-' + field, name: field, ref: input, disabled, value,
    onChange: e => onChange(field, e.target.value),
  };
  const clear = <button type="button" className="plan-clear" aria-label={'清除' + name} disabled={disabled}
    onClick={() => { onChange(field, ''); input.current.focus(); }}>
    <BoardIcon name="close" size={13} />
  </button>;
  let content;
  if (field === 'title') {
    content = <textarea {...control} rows={1} required maxLength={500} placeholder="输入工作事项"
      onInput={e => fitTitle(e.currentTarget)} />;
  } else if (type === 'date') {
    content = <>
      <span className={value ? '' : 'plan-placeholder'}>{planDate(value)}</span>
      <span className="plan-date-actions">{value && clear}<BoardIcon name="planClock" size={16} /></span>
      <input {...control} type="date" max="9999-12-31" />
    </>;
  } else {
    const selected = options.find(option => option.id === value);
    let preview;
    if (!value) {
      preview = <span className="plan-placeholder">{prompts[field]}</span>;
    } else if (field === 'priority') {
      preview = <span className="plan-detail-chip plan-priority" data-level={value}>{value}{clear}</span>;
    } else if (field === 'status') {
      preview = <span className="plan-status" data-status={value}>{value}</span>;
    } else if (field === 'ownerId' && selected) {
      preview = <span className="plan-person-chip"><BoardAvatar member={selected} /><span>{selected.name}</span>{clear}</span>;
    } else {
      preview = <span className="plan-value-text">{selected?.name || name + '不可用'}</span>;
    }
    content = <>
      {preview}
      <select {...control} required>
        {prompts[field] && <option value="">{prompts[field]}</option>}
        {value && !selected && <option value={value} disabled>{name}不可用</option>}
        {options.map(option => <option key={option.id} value={option.id}
          disabled={option.unavailable && option.id !== original}>
          {option.name}{field === 'ownerId' && (option.chief || option.role) && ' · ' + (option.chief ? '总管' : option.role)}
        </option>)}
      </select>
    </>;
  }
  return <div className="plan-property">
    <label className="plan-property-label" htmlFor={control.id}><BoardIcon name={icons[field]} size={16} />{name}</label>
    <div className="plan-property-value">{content}</div>
  </div>;
}

export function BoardEditor({ item, ownerId, members, projects, view, onSave, onDelete, onClose, disabled, error }) {
  const [draft, setDraft] = useState(() => initialValues(item, ownerId, members, projects, view));
  const [deleting, setDeleting] = useState(false);
  const dialog = useRef(null);
  const cancel = useRef(null);
  const remove = useRef(null);
  const choices = {
    ownerId: members, projectId: projects,
    priority: boardPriorities.map(id => ({ id, name: id })),
    status: boardStatuses.map(id => ({ id, name: id })),
  };

  useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal();
    node.querySelector(item ? 'h2' : 'textarea').focus();
    return () => node.close();
  }, []);

  useLayoutEffect(() => {
    if (deleting) return;
    const input = dialog.current.querySelector('textarea');
    const resize = () => fitTitle(input);
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [deleting]);

  function change(field, value) {
    const controls = dialog.current.querySelector('form').elements;
    controls.namedItem(field).setCustomValidity('');
    if (field === 'start') controls.namedItem('due').setCustomValidity('');
    setDraft(current => ({ ...current, [field]: value }));
  }

  function cancelEdit() {
    if (disabled) return;
    if (deleting) {
      setDeleting(false);
      requestAnimationFrame(() => remove.current?.focus());
    } else onClose();
  }

  function submit(e) {
    e.preventDefault();
    if (disabled) return;
    if (deleting) return onDelete();
    const form = e.currentTarget;
    const { start, due } = draft;
    const title = draft.title.trim();
    form.elements.namedItem('title').setCustomValidity(title ? '' : '请输入工作事项');
    form.elements.namedItem('due').setCustomValidity(start && due && start > due ? '截止日期不能早于开始日期' : '');
    for (const field of ['ownerId', 'projectId']) {
      const id = draft[field];
      const valid = id && (id === item?.[field] || available(choices[field], id));
      form.elements.namedItem(field).setCustomValidity(valid ? '' : '请' + prompts[field]);
    }
    if (form.reportValidity()) onSave({ ...draft, title });
  }

  return <dialog ref={dialog} className="plan-editor" aria-labelledby="planDialogTitle"
    onCancel={e => { e.preventDefault(); cancelEdit(); }}
    onClick={e => { if (e.target === e.currentTarget && !disabled) onClose(); }}>
    <form noValidate onSubmit={submit}>
      <header>
        <h2 id="planDialogTitle" tabIndex={-1}>{draft.title.trim() || (item ? '工作事项' : '新建事项')}</h2>
        <button type="button" className="wb-icon-btn" aria-label="关闭" disabled={disabled} onClick={onClose}>
          <BoardIcon name="close" size={17} />
        </button>
      </header>
      <section hidden={deleting} aria-labelledby="planDetailHeading">
        <h3 className="plan-detail-heading" id="planDetailHeading"><span>详情</span></h3>
        {Object.keys(icons).map(field => <Property key={field} field={field} value={draft[field]}
          options={choices[field]} original={item?.[field]} disabled={disabled} onChange={change} />)}
      </section>
      {deleting && <p className="plan-deleting" role="alert">确定从团队看板中删除「{item.title}」吗？此操作无法撤销。</p>}
      {error && <p className="wb-error" role="alert">{error}</p>}
      <footer>
        {item && <button ref={remove} type="button" className="plan-remove" hidden={deleting} disabled={disabled}
          onClick={() => { setDeleting(true); cancel.current.focus(); }}>
          <BoardIcon name="trash" size={15} />删除事项
        </button>}
        <button ref={cancel} type="button" className="wb-btn-secondary" disabled={disabled} onClick={cancelEdit}>取消</button>
        <button type="submit" className={'wb-btn-primary' + (deleting ? ' plan-confirm' : '')} disabled={disabled}>
          {deleting ? '确认删除' : item ? '保存修改' : '添加到看板'}
        </button>
      </footer>
    </form>
  </dialog>;
}

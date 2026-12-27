import React, { useEffect, useRef, useState } from 'react';
import { api, useWorkbenchRead } from './workbench-data.mjs';
import { errorText } from './api.mjs';
import { ReadState } from './workbench-projects.jsx';
import { BoardIcon, BoardAvatar } from './team-board-icons.jsx';
import { BoardEditor } from './team-board-editor.jsx';
import { BoardTools } from './team-board-tools.jsx';
import { boardLanes, boardStatuses, hasBoardValue, matchesBoardFilters, matchesRule, planDate } from './team-board-view.mjs';

// Preserve existing cards when an employee is disabled or a project is archived.
// New assignments only use available entries. Never infer a card from a real task.
function includeReferences(options, items, key, fallback) {
  const byId = new Map(options.map(option => [option.id, option]));
  for (const item of items) {
    const id = item[key];
    if (!byId.has(id)) byId.set(id, { id, name: fallback, unavailable: true });
  }
  return [...byId.values()];
}

export function useTeamBoard(active) {
  const read = useWorkbenchRead(active ? 'team-board' : null);
  const [written, setWritten] = useState(null);
  const [pending, setPending] = useState(false);
  // A poll started before the write must not replace a newer snapshot.
  const value = written && (!read.value || written.revision > read.value.revision) ? written : read.value;
  const items = value?.items || [];
  const members = includeReferences(value?.members || [], items, 'ownerId', '原负责人不可用')
    .map((m, avatarIndex) => ({ ...m, avatarIndex, unavailable: !m.enabled }));
  async function save(change) {
    setPending(true);
    try {
      const result = await api.call('team-board-item', change);
      setWritten(result);
      return result;
    } catch (error) {
      read.reload();
      throw error;
    } finally {
      setPending(false);
    }
  }
  return { ...read, value, members, items, save, pending };
}

export function BoardDirectory({ board, onLocate, onAdd }) {
  return <div className="plan-directory">
    <p className="wb-nav-label">定位员工</p>
    {board.members.map(member =>
      <button key={member.id} type="button" className="wb-section-link" onClick={() => onLocate(member.id)}>
        <BoardAvatar member={member} />
        <span className="title">{member.name}{member.unavailable && '（已停用）'}</span>
      </button>)}
    {board.value?.teamEnabled && <button type="button" className="wb-section-link plan-add-person" onClick={onAdd}>
      <BoardIcon name="plus" />添加员工
    </button>}
  </div>;
}

function BoardCard({ item, project, owner, disabled, onEdit, onStatus, onDrag }) {
  return <article className="plan-card" draggable={!disabled && !owner} data-item={item.id}
    onDragStart={e => {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', item.title);
      e.currentTarget.classList.add('moving');
      onDrag(item);
    }}
    onDragEnd={e => {
      e.currentTarget.classList.remove('moving');
      onDrag(null);
    }}>
    <button type="button" className="plan-title" title={project.name + ' · ' + item.title} onClick={onEdit} disabled={disabled}>
      {item.title}
    </button>
    {owner && <div className="plan-row">负责人：<span className="plan-project" title={owner.name}>{owner.name}{owner.unavailable && '（已停用）'}</span></div>}
    <div className="plan-row">
      <BoardIcon name="priority" size={15} />优先级：<span className="plan-priority" data-level={item.priority}>{item.priority}</span>
      <label className="plan-status" data-status={item.status}>{item.status}
        <select aria-label={item.title + '的状态'} disabled={disabled} value={item.status} onChange={e => onStatus(e.target.value)}>
          {boardStatuses.map(status => <option key={status}>{status}</option>)}
        </select>
      </label>
    </div>
    <div className="plan-row"><BoardIcon name="folder" size={15} />项目：<span className="plan-project">{project.name}</span></div>
    <div className="plan-row"><BoardIcon name="calendar" size={15} />开始日期：{planDate(item.start)}</div>
    <div className="plan-row"><BoardIcon name="due" size={15} />截止日期：{planDate(item.due)}</div>
  </article>;
}

export function TeamBoard({ board, catalog, view, onView, destination, onArrived, notify }) {
  const [editor, setEditor] = useState(null);
  const [error, setError] = useState('');
  const [target, setTarget] = useState(null);
  const grid = useRef(null), drag = useRef(null);
  const { members, items, pending } = board;
  const revision = board.value?.revision;
  const ready = !!board.value && !!catalog.value;
  const disabled = pending || !ready || !!board.error || !!catalog.error;
  const referenced = new Set(items.map(item => item.projectId));
  const projects = includeReferences((catalog.value?.projects || [])
    .filter(p => p.status === 'active' || referenced.has(p.id))
    .map(p => ({ id:p.id, name:p.name + (p.status === 'active' ? '' : '（已归档）'), unavailable:p.status !== 'active' })),
    items, 'projectId', '原项目不可用');
  const projectById = new Map(projects.map(p => [p.id, p]));
  const canCreate = projects.some(p => !p.unavailable) && members.some(m => !m.unavailable);
  const byDue = view.groupBy === 'due';
  const ownerById = new Map(members.map(member => [member.id, member]));
  const { lanes, shownCount } = boardLanes(view, items, members, projects);

  function renderCard(item) {
    return <BoardCard key={item.id} item={item} project={projectById.get(item.projectId)}
      owner={byDue ? ownerById.get(item.ownerId) : null}
      disabled={disabled} onEdit={() => edit(item.ownerId, item)} onDrag={startDrag}
      onStatus={status => {
        const { id, ...fields } = item;
        void change('update', id, { ...fields, status }, revision, '事项状态已更新为「' + status + '」', false);
      }} />;
  }

  function edit(ownerId, item = null) {
    setError('');
    setEditor({ item, ownerId, revision });
  }
  function reveal(id) {
    const card = grid.current?.querySelector('[data-item="' + CSS.escape(id) + '"]');
    card?.scrollIntoView({ block:'nearest', inline:'nearest' });
    card?.querySelector('.plan-title').focus({ preventScroll:true });
  }
  function changeView(next) {
    onView(next);
    requestAnimationFrame(() => {
      const el = grid.current;
      if (!el) return;
      el.scrollTop = 0;
      const lane = el.querySelector('.plan-card')?.closest('.plan-lane');
      el.scrollLeft = lane ? lane.getBoundingClientRect().left - el.getBoundingClientRect().left + el.scrollLeft - 1 : 0;
    });
  }

  useEffect(() => {
    if (!destination || !ready || pending) return;
    if (!destination.itemId && byDue) {
      onView({ ...view, groupBy: 'ownerId' });
      return;
    }
    onArrived();
    if (destination.itemId) {
      const item = items.find(entry => entry.id === destination.itemId);
      if (!item) return notify('未找到该看板事项');
      if (!matchesBoardFilters(item, view)) onView({ ...view, filters:[] });
      edit(item.ownerId, item);
    } else {
      const lane = grid.current.querySelector('[data-owner="' + CSS.escape(destination.ownerId) + '"]');
      lane?.scrollIntoView({ inline:'center', block:'start' });
      lane?.focus({ preventScroll:true });
    }
  }, [destination, ready, pending, byDue]);

  async function change(action, id, item, baseRevision, message, focus = true) {
    if (pending) return;
    setError('');
    try {
      const result = await board.save({ action, revision:baseRevision, id, item });
      setEditor(null);
      if (focus && item) {
        if (editor && !matchesBoardFilters(item, view)) {
          onView({ ...view, filters:view.filters.filter(rule => !hasBoardValue(rule) || matchesRule(item, rule)) });
        }
        requestAnimationFrame(() => reveal(result.itemId));
      }
      notify(message);
    } catch (e) {
      setError(errorText(e));
      if (e.code === 'team_board_project_unavailable') catalog.reload();
    }
  }

  function startDrag(item) {
    drag.current = item && { item, revision };
    setTarget(null);
  }
  function canDrop(member) {
    return !disabled && !member.unavailable && drag.current && drag.current.item.ownerId !== member.id;
  }
  function drop(e, member) {
    if (!canDrop(member)) return;
    e.preventDefault();
    const { item:{ id, ...fields }, revision:baseRevision } = drag.current;
    startDrag(null);
    void change('update', id, { ...fields, ownerId:member.id }, baseRevision, '看板负责人已改为' + member.name);
  }

  return <section className="plan-page" aria-label="团队看板">
    <div className="plan-heading">
      <div><h1>团队看板</h1><p>{byDue ? '点击事项可修改截止日期和负责人' : '拖动卡片可更换负责人'}，点击状态可更新进度。看板不会触发后台派工。</p></div>
      <button type="button" className="wb-btn-primary" onClick={() => edit('')} disabled={disabled || !canCreate}>
        <BoardIcon name="plus" />新建事项
      </button>
    </div>
    <ReadState read={board} />
    <ReadState read={catalog} />
    {!editor && error && <div className="wb-alert" role="alert">{error}
      <button type="button" className="wb-btn-secondary" onClick={() => setError('')}>关闭</button>
    </div>}
    {ready && !canCreate && <p className="plan-notice">
      {projects.some(p => !p.unavailable)
        ? <>请先在<a href="#/staff/roster">员工名册</a>中启用员工。</>
        : <>尚无可用项目，请先在<a href="#/work">工作台</a>创建项目。</>}
    </p>}
    {ready && <>
      <BoardTools view={view} onChange={changeView} items={items} members={members} projects={projects} shownCount={shownCount} disabled={disabled} />
      <div className="plan-grid" aria-label={byDue ? '按截止日期分列的工作事项' : '按负责人分列的工作事项'} role="region" tabIndex={0} ref={grid}>
        {byDue && !shownCount && <p className="plan-notice">{items.length ? '没有匹配的事项' : '暂无工作事项'}</p>}
        {lanes.map(({ key, member, cards }) => {
          if (byDue) {
            const label = key ? planDate(key) : '未设置截止日期';
            return <section key={'due:' + key} className="plan-lane" aria-label={label + '的工作事项'}>
              <header className="plan-lane-head">
                <BoardIcon name="due" />
                <div className="plan-person"><h2>{label}<b className="plan-tally">{cards.length}</b></h2></div>
              </header>
              <div className="plan-cards">{cards.map(renderCard)}</div>
            </section>;
          }
          const add = () => edit(member.id);
          const canAdd = canCreate && !disabled && !member.unavailable;
          return <section key={member.id} tabIndex={-1} data-owner={member.id} aria-label={member.name + '的工作事项'}
            className={'plan-lane' + (target === member.id ? ' target' : '')}
            onDragOver={e => {
              if (!canDrop(member)) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              setTarget(member.id);
            }}
            onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget)) setTarget(null); }}
            onDrop={e => drop(e, member)}>
            <header className="plan-lane-head">
              <BoardAvatar member={member} />
              <div className="plan-person">
                <h2><span title={member.name}>{member.name}</span><b className="plan-tally">{cards.length}</b></h2>
                <small>{member.unavailable ? '已停用' : member.chief ? '总管' : member.role}</small>
              </div>
              <button className="wb-icon-btn" type="button" aria-label={'为' + member.name + '新建事项'} title="新建事项" disabled={!canAdd} onClick={add}>
                <BoardIcon name="plus" />
              </button>
            </header>
            <div className="plan-cards">
              {!cards.length && !member.unavailable && <button type="button" className="plan-empty" disabled={!canAdd} onClick={add}>
                {view.filters.some(hasBoardValue) ? '没有匹配的事项 · 新建' : '＋ 添加工作事项'}
              </button>}
              {cards.map(renderCard)}
            </div>
          </section>;
        })}
      </div>
    </>}
    {editor && <BoardEditor {...editor} members={members} projects={projects} view={view} disabled={pending}
      error={error} onClose={() => { setEditor(null); setError(''); }}
      onSave={fields => change(editor.item ? 'update' : 'create', editor.item?.id, fields, editor.revision,
        editor.item ? '已保存看板事项' : '已添加到团队看板')}
      onDelete={() => change('delete', editor.item.id, undefined, editor.revision, '已从看板删除事项')} />}
  </section>;
}

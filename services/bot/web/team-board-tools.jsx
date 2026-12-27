import React, { useEffect, useId, useRef, useState } from 'react';
import { BoardIcon } from './team-board-icons.jsx';
import {
  boardPreset, freezeBoardOrder, hasBoardValue, noValue, parseBoardPresets,
  planFields, planOperators, quickBoardFilters,
} from './team-board-view.mjs';

const fields = Object.keys(planFields);
const storageKey = 'opennova.workbench.teamBoard.views';

function FieldOptions({ keys = fields }) {
  return keys.map(key => <option value={key} key={key}>{planFields[key].name}</option>);
}

function Help({ children }) {
  return <span className="plan-help" tabIndex={0} role="note" aria-label={children}>
    <BoardIcon name="boardInfo" size={14} /><span>{children}</span>
  </span>;
}

function RemoveRule({ label, onClick }) {
  return <button type="button" className="wb-icon-btn plan-remove-rule" aria-label={label} onClick={onClick}>
    <BoardIcon name="close" size={14} />
  </button>;
}

function FilterValue({ rule, choices, onChange }) {
  if (noValue(rule.op)) return <span data-value="" />;
  const { type, name } = planFields[rule.key];
  const props = {
    'data-value': '', 'aria-label': name + '筛选值',
    value: rule.value, onChange: e => onChange(e.target.value),
  };
  if (type !== 'choice') return <input {...props} type={type} placeholder="请输入" />;
  const options = choices[rule.key];
  return <select {...props}>
    <option value="">请选择</option>
    {rule.value && !options.some(o => o.id === rule.value) &&
      <option value={rule.value} disabled>已不可用</option>}
    {options.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
  </select>;
}

function Filters({ view, change, members, projects, titleId }) {
  const [query, setQuery] = useState('');
  const list = useRef(null);
  const { filters, match } = view;
  const labels = order => order.map(id => ({ id, name: id }));
  const choices = {
    ownerId: members, projectId: projects,
    status: labels(planFields.status.order), priority: labels(planFields.priority.order),
  };
  function update(index, patch) {
    change({ filters: filters.map((rule, i) => i === index ? { ...rule, ...patch } : rule) });
  }
  function add() {
    change({ filters: [...filters, { key: 'title', op: '等于', value: '' }] });
    window.requestAnimationFrame(() => list.current?.lastElementChild?.querySelector('select')?.focus());
  }
  function applyQuery(e) {
    e.preventDefault();
    if (!query.trim()) return;
    change({ filters: quickBoardFilters(query, choices), match: 'all' });
    setQuery('');
  }
  return <>
    <div className="plan-panel-head">
      <strong id={titleId}>设置筛选条件</strong>
      <Help>设置后立即筛选。填写多条条件时，可选择全部满足或满足任一条。</Help>
      {filters.length > 1 && <select aria-label="条件组合" value={match} onChange={e => change({ match: e.target.value })}>
        <option value="all">满足全部条件</option>
        <option value="any">满足任一条件</option>
      </select>}
    </div>
    <div className="plan-rules" ref={list}>
      {filters.map((rule, i) => <div className="plan-rule" key={i}>
        <select aria-label={'筛选字段 ' + (i + 1)} value={rule.key}
          onChange={e => update(i, { key: e.target.value, op: '等于', value: '' })}>
          <FieldOptions />
        </select>
        <select aria-label={'筛选关系 ' + (i + 1)} value={rule.op} onChange={e => update(i, { op: e.target.value })}>
          {planOperators[planFields[rule.key].type].map(op => <option key={op}>{op}</option>)}
        </select>
        <FilterValue rule={rule} choices={choices} onChange={value => update(i, { value })} />
        <RemoveRule label={'移除筛选条件 ' + (i + 1)} onClick={() =>
          change({ filters: filters.filter((_, j) => i !== j), match: filters.length > 2 ? match : 'all' })} />
      </div>)}
    </div>
    <div className="plan-actions">
      <button type="button" className="plan-link" onClick={add}><BoardIcon name="plus" size={14} />添加条件</button>
      {!!filters.length && <button type="button" className="plan-link muted" onClick={() =>
        change({ filters: [], match: 'all' })}>清空筛选</button>}
    </div>
    <form className="plan-query" onSubmit={applyQuery}>
      <input type="text" aria-label="快捷筛选" autoComplete="off" value={query} onChange={e => setQuery(e.target.value)}
        placeholder={'输入关键词，如「' + (members[0]?.name || 'Nova') + ' P0 进行中」'} />
      <button type="submit" className="wb-icon-btn" title="生成筛选条件" aria-label="生成筛选条件" disabled={!query.trim()}>
        <BoardIcon name="send" size={16} />
      </button>
    </form>
  </>;
}

function Direction({ rule, onChange }) {
  const { name, type, order } = planFields[rule.key];
  const labels = order ? ['选项顺序', '选项倒序'] : type === 'date' ? ['0　→　9', '9　→　0'] : ['A　→　Z', 'Z　→　A'];
  const hints = order ? [order.join(' → '), [...order].reverse().join(' → ')]
    : type === 'date' ? ['从早到晚', '从晚到早'] : ['按名称升序', '按名称降序'];
  return <div className="plan-order" role="group" aria-label={name + '排序方向'}>
    {[1, -1].map((dir, i) => <button type="button" key={dir} aria-pressed={dir === rule.dir}
      title={hints[i]} aria-label={name + (i ? '降序' : '升序')} onClick={() => onChange(dir)}>{labels[i]}</button>)}
  </div>;
}

function SortRules({ sorts, available, onChange }) {
  const list = useRef(null);
  const [drag, setDrag] = useState(null);
  function move(from, to) {
    if (from === to || to < 0 || to >= sorts.length) return;
    const next = [...sorts];
    next.splice(to, 0, ...next.splice(from, 1));
    onChange(next);
    window.requestAnimationFrame(() => list.current?.children[to]?.querySelector('.plan-grip')?.focus());
  }
  function start(e, from) {
    if (e.button !== 0 || !e.isPrimary || sorts.length < 2) return;
    const centers = [...list.current.children].map(row => row.getBoundingClientRect().top + row.offsetHeight / 2);
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ from, to: from, centers });
  }
  function preview(e) {
    if (!drag || !e.isPrimary) return;
    const distance = i => Math.abs(e.clientY - drag.centers[i]);
    const to = drag.centers.reduce((best, _, i) => distance(i) < distance(best) ? i : best, drag.from);
    if (drag.to !== to) setDrag({ ...drag, to });
  }
  function finish() {
    if (drag) move(drag.from, drag.to);
    setDrag(null);
  }
  function update(index, patch) {
    onChange(sorts.map((rule, i) => index === i ? { ...rule, ...patch } : rule));
  }
  return <div className="plan-rules" ref={list}>
    {sorts.map((rule, i) => {
      const dragging = drag?.from === i;
      const order = dragging ? drag.to * 2 + Math.sign(drag.to - i) : i * 2;
      return <div className={'plan-rule' + (dragging ? ' dragging' : '')} key={rule.key} data-sort={rule.key}
        style={drag ? { order } : undefined}>
        <button type="button" className="wb-icon-btn plan-grip" aria-label={'调整' + planFields[rule.key].name + '排序顺位'}
          title="拖动或使用上下方向键调整顺位"
          onKeyDown={e => {
            if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
            e.preventDefault();
            move(i, i + (e.key === 'ArrowUp' ? -1 : 1));
          }}
          onPointerDown={e => start(e, i)} onPointerMove={preview} onPointerUp={finish}
          onLostPointerCapture={() => setDrag(null)}>
          <BoardIcon name="boardGrip" size={17} />
        </button>
        <select aria-label={'排序字段 ' + (i + 1)} value={rule.key} onChange={e => update(i, { key: e.target.value, dir: 1 })}>
          <FieldOptions keys={fields.filter(key => key === rule.key || available.includes(key))} />
        </select>
        <Direction rule={rule} onChange={dir => update(i, { dir })} />
        <RemoveRule label={'移除排序条件 ' + (i + 1)} onClick={() => onChange(sorts.filter((_, j) => i !== j))} />
      </div>;
    })}
  </div>;
}

function readPresets() {
  try { return parseBoardPresets(window.localStorage.getItem(storageKey)); } catch { return []; }
}

function SavedViews({ view, apply }) {
  const [presets, setPresets] = useState(readPresets);
  const [saving, setSaving] = useState(false);
  function save(e) {
    e.preventDefault();
    const input = e.currentTarget.elements.namedItem('preset');
    const name = input.value.trim();
    const current = readPresets();
    input.setCustomValidity(!name ? '请输入视图名称' : current.some(p => p.name === name) ? '该名称已使用' : '');
    if (!input.reportValidity()) return;
    const next = [...current, boardPreset(name, view)];
    try { window.localStorage.setItem(storageKey, JSON.stringify(next)); }
    catch {
      input.setCustomValidity('无法保存视图，请检查本地存储权限及剩余空间。');
      input.reportValidity();
      return;
    }
    setPresets(next);
    setSaving(false);
  }
  if (saving) return <form className="plan-actions plan-views" onSubmit={save}>
    <input name="preset" aria-label="视图名称" placeholder="视图名称" required autoFocus maxLength={40}
      onChange={e => e.target.setCustomValidity('')} />
    <button type="submit" className="plan-link primary">保存</button>
    <button type="button" className="plan-link muted" onClick={() => setSaving(false)}>取消</button>
  </form>;
  if (!view.sorts.length && !presets.length) return null;
  return <div className="plan-actions plan-views">
    {!!view.sorts.length && <button type="button" className="plan-link primary" onClick={() => setSaving(true)}>另存为新视图</button>}
    {!!presets.length && <select aria-label="应用已存视图" value="" onChange={e => {
      if (e.target.value === '') return;
      const { match, filters, sorts, auto } = presets[Number(e.target.value)];
      apply({ match, filters, sorts, auto });
    }}>
      <option value="">已存视图</option>
      {presets.map((preset, index) => <option key={index} value={index}>{preset.name}</option>)}
    </select>}
  </div>;
}

function Sorts({ titleId, view, change, items, members, projects, close }) {
  const { sorts, auto } = view;
  const available = fields.filter(key => !sorts.some(sort => sort.key === key));
  function setSorts(next) {
    change(next.length ? { sorts: next } : { sorts: [], auto: true, frozen: null });
  }
  function apply(patch) {
    const frozen = patch.auto ? null : freezeBoardOrder({ ...view, ...patch }, items, members, projects);
    change({ ...patch, frozen });
  }
  return <>
    <div className="plan-panel-head">
      <strong id={titleId}>设置排序条件</strong>
      <Help>{view.groupBy === 'due' ? '日期列始终从早到晚，未设置的排在最后。排序条件仅调整列内卡片顺序。' : '按从上到下的顺序依次比较。负责人调整列顺序，其他字段调整列内卡片顺序。空日期排在最后。'}</Help>
      {!!sorts.length && <label className="plan-auto">自动排序
        <input type="checkbox" role="switch" checked={auto} onChange={e => apply({ auto: e.target.checked })} />
      </label>}
    </div>
    <SortRules sorts={sorts} available={available} onChange={setSorts} />
    <div className="plan-actions">
      {!!available.length && <select aria-label="选择排序条件" value="" onChange={e => {
        if (e.target.value) setSorts([...sorts, { key: e.target.value, dir: 1 }]);
      }}>
        <option value="">选择条件</option>
        <FieldOptions keys={available} />
      </select>}
      {!!sorts.length && <button type="button" className="plan-link muted" onClick={() => setSorts([])}>清空排序</button>}
      {!auto && <button type="button" className="wb-btn-primary" onClick={() => { apply({ auto: false }); close(); }}>立即排序</button>}
    </div>
    <SavedViews key={sorts.length ? 'editing' : 'empty'} view={view} apply={apply} />
  </>;
}

export function BoardTools({ view, onChange, items, members, projects, shownCount, disabled }) {
  const [panel, setPanel] = useState('');
  const tools = useRef(null);
  const panelId = useId();
  const titleId = panelId + '-title';
  const change = patch => onChange({ ...view, ...patch });

  function close() {
    tools.current?.querySelector('[aria-expanded="true"]')?.focus();
    setPanel('');
  }
  useEffect(() => {
    if (!panel) return;
    if (disabled) { setPanel(''); return; }
    function outside(e) {
      if (!tools.current?.contains(e.target)) setPanel('');
    }
    function escape(e) {
      if (e.key === 'Escape' && !e.isComposing) {
        e.stopPropagation();
        close();
      }
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [panel, disabled]);

  function trigger(key, label, icon, count) {
    return <button type="button" className={'plan-tool' + (count ? ' active' : '')} data-panel={key}
      aria-controls={panelId} aria-haspopup="dialog" aria-expanded={panel === key} disabled={disabled}
      onClick={() => setPanel(panel === key ? '' : key)}>
      <BoardIcon name={icon} size={16} />{!!count && <span>{count}</span>}{label}
    </button>;
  }

  const props = { titleId, view, change, members, projects };
  return <div className="plan-tools" ref={tools} onBlur={e => {
    if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setPanel('');
  }}>
    <button className="plan-all" type="button" title="显示全部事项" disabled={disabled}
      onClick={() => { setPanel(''); change({ filters: [], match: 'all' }); }}>
      全部 <span className="plan-tally" aria-live="polite">{shownCount === items.length ? shownCount : shownCount + '/' + items.length}</span>
    </button>
    {trigger('filter', '筛选', 'boardFilter', view.filters.filter(hasBoardValue).length)}
    {trigger('sort', '排序', 'boardSort', view.sorts.length)}
    <div className="plan-order plan-grouping" role="group" aria-label="看板分列方式">
      {['ownerId', 'due'].map(groupBy => <button key={groupBy} type="button" disabled={disabled}
        aria-pressed={(view.groupBy || 'ownerId') === groupBy} onClick={() => { setPanel(''); change({ groupBy }); }}>
        按{planFields[groupBy].name}
      </button>)}
    </div>
    {panel && <div className="plan-panel" id={panelId} role="dialog" aria-labelledby={titleId}>
      {panel === 'filter' ? <Filters {...props} /> : <Sorts {...props} items={items} close={close} />}
    </div>}
  </div>;
}

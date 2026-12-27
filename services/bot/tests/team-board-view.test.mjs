import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import {
  boardOrder, boardPreset, createBoardView, freezeBoardOrder, matchesBoardFilters,
  matchesRule, parseBoardPresets, planDate,
} from '../web/team-board-view.mjs';

const root = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(root, 'engine/harness/packages/client/ui-primitives/package.json'));
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const React = require('react');
const { render, fireEvent, cleanup } = require('@testing-library/react');
const directory = mkdtempSync(join(tmpdir(), 'nova-board-tools-'));
const bundle = await build({
  stdin: {
    contents: "export {BoardTools} from './team-board-tools.jsx'; export {BoardEditor} from './team-board-editor.jsx';",
    resolveDir: join(root, 'services/bot/web'),
  },
  bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
  plugins: [{ name: 'shared-react', setup(builder) {
    builder.onResolve({ filter: /^react(?:\/.*)?$/ }, args => ({ path: require.resolve(args.path), external: true }));
  } }],
});
writeFileSync(join(directory, 'tools.cjs'), bundle.outputFiles[0].text);
const { BoardTools, BoardEditor } = require(join(directory, 'tools.cjs'));
afterEach(() => { cleanup(); window.localStorage.clear(); });
after(() => { dom.window.close(); rmSync(directory, { recursive: true, force: true }); });

const members = [{ id: 'nova', name: 'Nova' }, { id: 'a', name: 'Amy' }];
const projects = [{ id: 'z', name: '样片' }, { id: 'a', name: '样片 2' }];
const items = [
  { id: 'card-1', title: '整理备忘', ownerId: 'nova', projectId: 'z', status: '新建', priority: 'P1', start: '', due: '' },
  { id: 'card-2', title: '文案 10', ownerId: 'a', projectId: 'a', status: '进行中', priority: 'P0', start: '2026-03-01', due: '2026-03-09' },
  { id: 'card-3', title: '文案 2', ownerId: 'a', projectId: 'z', status: '完成', priority: 'P0', start: '2026-03-02', due: '2026-03-03' },
];
const ids = rows => rows.map(row => row.id);

function editor(props) {
  // jsdom doesn't implement the modal top layer in every supported version.
  const dialog = window.HTMLDialogElement.prototype;
  dialog.showModal ??= function () { this.open = true; };
  dialog.close ??= function () { this.open = false; };
  return render(React.createElement(BoardEditor, { members, projects, view: createBoardView(), ...props }));
}

test('editor keeps all seven attributes visible, prefills a column and validates dates before creating a card', () => {
  const filters = ['ownerId', 'projectId', 'priority'].map((key, i) => ({ key, op:'等于', value:['nova','z','P0'][i] }));
  const writes = [];
  const ui = editor({ ownerId:'a', view:{...createBoardView(), filters}, onSave:value => writes.push(value) });
  const set = (field, value) => fireEvent.change(ui.getByLabelText(field), { target:{ value } });
  const form = ui.container.querySelector('form');
  assert.equal(form.querySelectorAll('.plan-property').length, 7);
  assert.equal(ui.queryByText(/历史|排版打印|添加插件|隐藏字段/), null);
  assert.equal(ui.getByLabelText('负责人').value, 'a');
  assert.equal(ui.getByLabelText('所属项目').value, 'z');
  set('工作事项', '  设计封面  ');
  set('开始日期', '2026-12-23');
  set('截止日期', '2026-12-22');
  fireEvent.submit(form);
  assert.equal(writes.length, 0);
  assert.equal(ui.getByLabelText('截止日期').validationMessage, '截止日期不能早于开始日期');
  set('截止日期', '2026-12-25');
  fireEvent.submit(form);
  assert.deepEqual(writes, [{ title:'设计封面', ownerId:'a', projectId:'z', priority:'P0', status:'新建',
    start:'2026-12-23', due:'2026-12-25' }]);
});

test('editing a card retains archived references and requires explicit confirmation to delete', () => {
  const writes = [];
  const ui = editor({
    item:items[0], projects:projects.map(p => ({...p, unavailable:true})),
    onSave:value => writes.push(value), onDelete:() => writes.push('delete'),
  });
  fireEvent.change(ui.getByLabelText('任务状态'), {target:{value:'完成'}});
  fireEvent.click(ui.getByText('保存修改'));
  const { id, ...fields } = items[0];
  assert.deepEqual(writes, [{ ...fields, status:'完成' }]);
  fireEvent.click(ui.getByText('删除事项'));
  assert.equal(writes.length, 1);
  fireEvent.click(ui.getByText('确认删除'));
  assert.equal(writes[1], 'delete');
});

test('filter rules treat blank dates separately, ignore incomplete conditions and preserve ID case', () => {
  const rule = (key, op, value) => ({ key, op, value });
  assert.equal(planDate(items[0].due), '未设置');
  assert.equal(planDate(items[2].due), '2026/03/03');
  assert.ok(matchesRule(items[0], rule('due', '为空')));
  assert.ok(!matchesRule(items[0], rule('due', '早于', '2026-03-04')));
  assert.ok(matchesRule(items[2], rule('due', '不晚于', '2026-03-03')));
  assert.ok(matchesRule(items[1], rule('due', '不早于', '2026-03-09')));
  assert.ok(!matchesRule(items[0], rule('ownerId', '等于', 'NOVA')));
  const filters = [rule('title', '包含', ' '), rule('priority', '等于', 'P1'), rule('status', '等于', '完成')];
  const matched = match => ids(items.filter(row => matchesBoardFilters(row, { filters, match })));
  assert.deepEqual(matched('all'), []);
  assert.deepEqual(matched('any'), ['card-1', 'card-3']);
});

test('sorting uses display names, numeric titles and option order and keeps missing dates last', () => {
  const sort = (...keys) => boardOrder({
    ...createBoardView(), sorts: keys.map(([key, dir = 1]) => ({ key, dir })),
  }, items, members, projects);
  const ordered = sort(['ownerId'], ['priority'], ['title']);
  assert.deepEqual(ids(ordered.members), ['a', 'nova']);
  assert.deepEqual(ids(ordered.items), ['card-3', 'card-2', 'card-1']);
  assert.deepEqual(ids(sort(['due', -1]).items), ['card-2', 'card-3', 'card-1']);
  assert.deepEqual(ids(sort(['status', -1]).items), ['card-3', 'card-2', 'card-1']);
  assert.deepEqual(ids(sort(['projectId']).items), ['card-1', 'card-3', 'card-2']);
  assert.deepEqual(ids(items), ['card-1', 'card-2', 'card-3']);
  assert.deepEqual(ids(members), ['nova', 'a']);
});

test('manual sorting keeps the last applied ID order through edits, refetches, removal and creation', () => {
  const view = { ...createBoardView(), sorts: [{ key: 'due', dir: 1 }], auto: false };
  const frozen = freezeBoardOrder(view, items, members, projects);
  const changed = [{ ...items[0], id: 'new' }, { ...items[1] }, { ...items[2], due: '2026-03-17' }];
  const order = frozen => ids(boardOrder({ ...view, frozen }, changed, members, projects).items);
  assert.deepEqual(order(frozen), ['card-3', 'card-2', 'new']);
  assert.deepEqual(order(freezeBoardOrder(view, changed, members, projects)), ['card-2', 'card-3', 'new']);
});

test('saved views discard unrelated properties, incomplete filters, frozen positions and malformed presets', () => {
  const view = {
    ...createBoardView(), items, frozen: { items }, sorts: [{ key: 'priority', dir: 1 }],
    filters: [{ key: 'title', op: '包含', value: ' ' }, { key: 'due', op: '为空', value: '2026-04-01' }],
  };
  const preset = boardPreset('空日期', view);
  assert.deepEqual(preset.filters, [{ key: 'due', op: '为空', value: '' }]);
  assert.ok(!('items' in preset || 'frozen' in preset));
  const invalid = [{ ...preset, sorts: [{ key: '__proto__', dir: 1 }] }, { ...preset, filters: [null] }];
  assert.deepEqual(parseBoardPresets(JSON.stringify([null, ...invalid, preset])), [preset]);
  assert.deepEqual(parseBoardPresets('{'), []);
});

function tools() {
  let current;
  function Controlled() {
    const [view, onChange] = React.useState(createBoardView);
    current = view;
    const shownCount = items.filter(row => matchesBoardFilters(row, view)).length;
    return React.createElement(BoardTools, { view, onChange, items, members, projects, shownCount });
  }
  const ui = render(React.createElement(Controlled));
  return {
    ...ui, state: () => current,
    click: label => fireEvent.click(ui.getByText(label)),
    change: (label, value) => fireEvent.change(ui.getByLabelText(label), { target: { value } }),
  };
}

test('toolbar combines local quick filters with field rules, clears filters and restores keyboard focus', () => {
  const ui = tools();
  ui.click('筛选');
  ui.change('快捷筛选', 'amy 样片 2 p0 进行中 文案');
  fireEvent.click(ui.getByLabelText('生成筛选条件'));
  assert.deepEqual(ui.state().filters.map(f => f.value), ['a', 'a', '进行中', 'P0', '文案']);
  assert.ok(ui.getByText('1/3'));
  ui.change('条件组合', 'any');
  assert.ok(ui.getByText('2/3'));
  ui.click('清空筛选');
  ui.click('添加条件');
  ui.change('筛选字段 1', 'due');
  ui.change('筛选关系 1', '为空');
  assert.ok(ui.getByText('1/3'));
  assert.equal(ui.queryByLabelText('截止日期筛选值'), null);
  fireEvent.keyDown(ui.getByLabelText('筛选关系 1'), { key: 'Escape' });
  assert.equal(ui.queryByRole('dialog'), null);
  assert.equal(document.activeElement, ui.getByText('筛选'));
  ui.click('全部');
  assert.deepEqual(ui.state().filters, []);
  assert.equal(window.localStorage.length, 0);
});

test('sorting controls support reordering, manual apply and loading an explicitly saved view after remount', () => {
  const ui = tools();
  ui.click('筛选');
  ui.click('添加条件');
  ui.change('筛选字段 1', 'ownerId');
  ui.change('负责人筛选值', 'a');
  ui.click('排序');
  ui.change('选择排序条件', 'due');
  ui.change('选择排序条件', 'priority');
  fireEvent.keyDown(ui.getByLabelText('调整优先级排序顺位'), { key: 'ArrowUp' });
  assert.equal(ui.getByLabelText('排序字段 1').value, 'priority');
  assert.equal(ui.getByLabelText('选择排序条件').options.length, 6);
  fireEvent.click(ui.getByRole('switch'));
  const previous = ui.state().frozen;
  fireEvent.click(ui.getByLabelText('优先级降序'));
  assert.equal(ui.state().frozen, previous);
  assert.equal(window.localStorage.length, 0);
  ui.click('另存为新视图');
  ui.change('视图名称', '安排');
  ui.click('保存');
  assert.equal(window.localStorage.length, 1);
  ui.click('立即排序');
  assert.equal(ui.queryByRole('dialog'), null);
  assert.notEqual(ui.state().frozen, previous);
  ui.unmount();
  const next = tools();
  next.click('排序');
  assert.deepEqual(next.state(), createBoardView());
  next.change('应用已存视图', '0');
  assert.deepEqual(next.state().sorts, [{ key: 'priority', dir: -1 }, { key: 'due', dir: 1 }]);
  assert.equal(next.state().auto, false);
  assert.equal(next.state().frozen.items.size, 3);
  assert.ok(next.getByText('2/3'));
  next.click('清空排序');
  assert.equal(next.state().frozen, null);
  fireEvent.pointerDown(document.body);
  assert.equal(next.queryByRole('dialog'), null);
});

test('dragging a sort grip previews the row position and commits it only on release', () => {
  const ui = tools();
  ui.click('排序');
  ui.change('选择排序条件', 'start');
  ui.change('选择排序条件', 'status');
  const rows = ui.container.querySelectorAll('[data-sort]');
  rows.forEach((row, i) => { row.getBoundingClientRect = () => ({ top: i * 45 }); });
  const handle = ui.getByLabelText('调整任务状态排序顺位');
  handle.setPointerCapture = () => {};
  const pointer = { pointerId: 1, isPrimary: true, button: 0 };
  fireEvent.pointerDown(handle, { ...pointer, clientY: 45 });
  fireEvent.pointerMove(handle, { ...pointer, clientY: 0 });
  assert.equal(rows[1].style.order, '-1');
  assert.equal(ui.state().sorts[0].key, 'start');
  fireEvent.pointerUp(handle, { ...pointer, clientY: 0 });
  assert.equal(ui.state().sorts[0].key, 'status');
  assert.equal(rows[1].style.order, '');
});

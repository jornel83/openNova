import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { createBoardView } from '../web/team-board-view.mjs';

const require = createRequire(new URL('../../../engine/harness/packages/client/ui-primitives/package.json', import.meta.url));
const { JSDOM } = require('jsdom');
const css = readFileSync(new URL('../web/team-board.css', import.meta.url), 'utf8');
const dom = new JSDOM(`<style>${css}</style>`, { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = window.document;
globalThis.HTMLElement = window.HTMLElement;
globalThis.requestAnimationFrame = () => 0;
const React = require('react');
const { render, cleanup, fireEvent, act } = require('@testing-library/react');
const dir = mkdtempSync(join(tmpdir(), 'nova-board-owner-'));
afterEach(cleanup);
after(() => { window.close(); rmSync(dir, { recursive: true, force: true }); });
const outfile = join(dir, 'board.cjs');
const bundle = await build({
  entryPoints: [join(import.meta.dirname, '../web/team-board.jsx')],
  bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
  plugins: [{ name: 'shared-react', setup(builder) {
    builder.onLoad({ filter: /workbench-projects\.jsx$/ }, () => ({ contents: 'export const ReadState = () => null;' }));
    builder.onResolve({ filter: /^react(?:\/.*)?$/ }, args => ({ path: require.resolve(args.path), external: true }));
  } }],
});
writeFileSync(outfile, bundle.outputFiles[0].text);
const { TeamBoard } = require(outfile);

function board(count, save, view = createBoardView()) {
  const members = Array.from({ length: count }, (_, i) => ({ id: `m${i}`, name: `员工${i}` }));
  const items = ['x'.repeat(300), '事项二'].map((title, i) => ({ id: `t${i}`, title, ownerId: 'm0', projectId: 'p', status: '新建', priority: 'P1', start: '', due: '' }));
  return React.createElement(TeamBoard, {
    board: { value: { revision: 1 }, members, items, save }, view, notify() {},
    catalog: { value: { projects: [{ id: 'p', name: '测试', status: 'active' }] } },
  });
}

test('owner lanes keep fixed sizing for one, two and overflowing teams; due lanes stay flexible', () => {
  const { container, rerender } = render(board(1));
  const grid = container.querySelector('.plan-grid');
  const style = el => window.getComputedStyle(el);
  assert.equal(style(grid).overflow, 'auto');
  assert.equal(style(grid).display, 'flex');
  for (const count of [1, 2, 12]) {
    rerender(board(count));
    assert.equal(grid.children.length, count);
    assert.equal(grid.querySelectorAll('.plan-empty').length, count - 1);
    assert.equal(grid.querySelectorAll('.plan-card').length, 2);
    for (const lane of grid.children) {
      const s = style(lane);
      assert.equal(s.flex, '0 0 256px');
      assert.equal(s.boxSizing, 'border-box');
      assert.equal(s.paddingInline, '8px');
      assert.equal(style(lane.querySelector('.plan-cards')).gridTemplateColumns, 'minmax(0, 1fr)');
    }
  }
  const title = style(grid.querySelector('.plan-title'));
  assert.equal(title.whiteSpace, 'normal');
  assert.equal(title.overflowWrap, 'anywhere');
  rerender(board(2, null, { ...createBoardView(), groupBy: 'due' }));
  assert.notEqual(style(grid.querySelector('.plan-lane')).flexBasis, '256px');
});

test('both views keep the WebKit scrollbar enabled with room to drag', () => {
  const { container, rerender } = render(board(7));
  function checkGrid() {
    const grid = window.getComputedStyle(container.querySelector('.plan-grid'));
    assert.equal(grid.overflow, 'auto');
    assert.equal(grid.scrollbarWidth, 'auto');
  }
  checkGrid();
  rerender(board(7, null, { ...createBoardView(), groupBy: 'due' }));
  checkGrid();
  // jsdom exposes pseudo-element rules through the stylesheet, without layout.
  const rules = [...document.styleSheets[0].cssRules];
  const scrollbar = part => rules.find(rule => rule.selectorText === '.plan-grid::-webkit-scrollbar' + part)?.style;
  assert.ok(parseFloat(scrollbar('')?.height) >= 16);
  assert.equal(scrollbar('-thumb')?.backgroundColor, 'var(--ink-muted)');
});

test('status and drag actions save changes, and empty lane opens the editor', async () => {
  const changes = [];
  const { container } = render(board(2, async change => { changes.push(change); return { itemId: change.id }; }));
  const card = container.querySelector('.plan-card');
  const empty = container.querySelector('[data-owner="m1"]');
  await act(async () => fireEvent.change(card.querySelector('select'), { target: { value: '完成' } }));
  assert.equal(changes[0].item.status, '完成');
  const dataTransfer = { setData() {} };
  fireEvent.dragStart(card, { dataTransfer });
  fireEvent.dragOver(empty, { dataTransfer });
  assert.ok(empty.classList.contains('target'));
  await act(async () => fireEvent.drop(empty, { dataTransfer }));
  assert.equal(changes[1].item.ownerId, 'm1');
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; };
  fireEvent.click(empty.querySelector('.plan-empty'));
  assert.ok(document.querySelector('.plan-editor'));
});

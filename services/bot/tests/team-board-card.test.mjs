import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { createBoardView, boardStatuses } from '../web/team-board-view.mjs';

const require = createRequire(new URL('../../../engine/harness/packages/client/ui-primitives/package.json', import.meta.url));
const { JSDOM } = require('jsdom');
const web = name => readFileSync(new URL(`../web/${name}`, import.meta.url), 'utf8');
const dom = new JSDOM(`<style>${web('team-board.css')}</style><style>${web('team-board-card.css')}</style>`);
globalThis.window = dom.window;
globalThis.document = window.document;
globalThis.HTMLElement = window.HTMLElement;
globalThis.requestAnimationFrame = () => 0;
const React = require('react');
const { render, cleanup, fireEvent, act } = require('@testing-library/react');
const dir = mkdtempSync(join(tmpdir(), 'nova-board-card-'));
afterEach(cleanup);
after(() => { window.close(); rmSync(dir, { recursive: true, force: true }); });
const outfile = join(dir, 'board.cjs');
await build({
  entryPoints: [join(import.meta.dirname, '../web/team-board.jsx')], outfile,
  bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic',
  plugins: [{ name: 'board-fixture', setup(builder) {
    builder.onLoad({ filter: /workbench-projects\.jsx$/ }, () => ({ contents: 'export const ReadState = () => null;' }));
    builder.onResolve({ filter: /^react(?:\/.*)?$/ }, args => ({ path: require.resolve(args.path), external: true }));
  } }],
});
const { TeamBoard } = require(outfile);
const title = '长标题' + 'x'.repeat(300);
function board(groupBy, save, pending = false) {
  const members = Array.from({ length: 10 }, (_, i) => ({ id: `m${i}`, name: `员工${i}` }));
  const items = boardStatuses.map((status, i) => ({ id: `t${i}`, title, status, ownerId: 'm0', projectId: 'p', priority: 'P1', start: '', due: '' }));
  return React.createElement(TeamBoard, {
    board: { value: { revision: 1 }, members, items, pending, save }, notify() {},
    view: { ...createBoardView(), groupBy },
    catalog: { value: { projects: [{ id: 'p', name: '项目'.repeat(100), status: 'active' }] } },
  });
}
const style = element => window.getComputedStyle(element);

test('card overrides load after the board and cannot reach editor or conversation controls', () => {
  assert.match(web('workbench.jsx'), /import '\.\/team-board\.css';\s*import '\.\/team-board-card\.css';/);
  const rules = [...document.styleSheets[1].cssRules];
  assert.ok(rules.length);
  for (const rule of rules) {
    for (const selector of rule.selectorText.split(',')) assert.match(selector.trim(), /^\.plan-grid \.plan-card\b/);
  }
});

test('compact cards keep owner sizing, wrap uninterrupted titles and reserve the status control in both views', () => {
  const { container, rerender } = render(board('owner'));
  const grid = container.querySelector('.plan-grid');
  const lane = style(grid.querySelector('[data-owner]'));
  assert.equal(grid.children.length, 10);
  assert.equal(style(grid).overflow, 'auto');
  assert.ok(['', 'normal', 'flex-start'].includes(style(grid).justifyContent));
  assert.equal(lane.flex, '0 0 256px');
  assert.equal(lane.boxSizing, 'border-box');
  assert.equal(parseFloat(lane.flexBasis) - 2 * parseFloat(lane.paddingInline), 240);
  for (const group of ['owner', 'due']) {
    rerender(board(group));
    const card = grid.querySelector('.plan-card');
    const button = card.querySelector('.plan-title');
    const row = style(card.querySelector('.plan-row'));
    assert.equal(style(card).boxSizing, 'border-box');
    assert.equal(style(card).gap, '5px');
    assert.equal(button.textContent, title);
    assert.equal(style(button).whiteSpace, 'normal');
    assert.equal(style(button).overflowWrap, 'anywhere');
    assert.ok(parseFloat(style(button).fontSize) > parseFloat(row.fontSize));
    assert.equal(style(card.querySelector('.plan-project')).textOverflow, 'ellipsis');
    for (const status of boardStatuses) {
      const label = grid.querySelector(`.plan-status[data-status="${status}"]`);
      assert.equal(label.firstChild.textContent, status);
      assert.equal(style(label).zIndex, '1');
      assert.equal(style(label).whiteSpace, 'nowrap');
      assert.equal(label.querySelector('select').value, status);
    }
  }
});

test('status saves without opening the editor and pending cards disable both actions', async () => {
  const changes = [];
  const save = async change => { changes.push(change); return { itemId: change.id }; };
  const { container, rerender } = render(board('owner', save));
  const card = container.querySelector('[data-item="t0"]');
  const select = card.querySelector('select');
  await act(async () => fireEvent.change(select, { target: { value: '暂停' } }));
  assert.equal(changes.length, 1);
  assert.equal(changes[0].item.status, '暂停');
  assert.equal(changes[0].item.title, title);
  assert.equal(document.querySelector('.plan-editor'), null);
  rerender(board('owner', save, true));
  assert.ok(select.disabled && card.querySelector('.plan-title').disabled);
  assert.equal(card.draggable, false);
});

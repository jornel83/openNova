import test from 'node:test';
import assert from 'node:assert/strict';
import { boardLanes, createBoardView } from '../web/team-board-view.mjs';

const members = [{ id: 'a', name: 'Alice' }, { id: 'b', name: 'Bob' }];
const items = [
  { id: '1', ownerId: 'a', due: '' },
  { id: '2', ownerId: 'b', due: '2027-01-01' },
  { id: '3', ownerId: 'a', due: '2026-12-31' },
  { id: '4', ownerId: 'a', due: '2027-01-01' },
  { id: '5', ownerId: 'b' },
];
const view = { ...createBoardView(), groupBy: 'due', sorts: [{ key: 'due', dir: -1 }, { key: 'ownerId', dir: 1 }] };

test('date columns stay chronological across years, combine owners and retain undated cards', () => {
  const { lanes, shownCount } = boardLanes(view, items, members, []);
  assert.equal(shownCount, 5);
  assert.deepEqual(lanes.map(l => l.key), ['2026-12-31', '2027-01-01', '']);
  assert.deepEqual(lanes[1].cards.map(c => c.ownerId), ['a', 'b']);
  assert.deepEqual(lanes[2].cards.map(c => c.id), ['1', '5']);
});

test('edited dates regroup immediately and switching back retains filters and empty employee columns', () => {
  const filtered = { ...view, filters: [{ key: 'due', op: '为空', value: '' }] };
  const edited = items.map(c => c.id === '1' ? { ...c, due: '2026-12-31' } : c);
  const result = boardLanes(filtered, edited, members, []);
  assert.equal(result.shownCount, 1);
  assert.deepEqual(result.lanes.map(l => l.cards), [[items[4]]]);
  const owners = boardLanes({ ...filtered, groupBy: 'ownerId' }, edited, members, []);
  assert.deepEqual(owners.lanes.map(l => [l.member.id, l.cards]), [['a', []], ['b', [items[4]]]]);
  assert.deepEqual(boardLanes(filtered, edited.slice(0, 4), members, []), { lanes: [], shownCount: 0 });
});

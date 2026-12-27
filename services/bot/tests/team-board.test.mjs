import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createBridge} from '../http.mjs';
import {createControls} from '../controls.mjs';
import {Operations} from '../operations.mjs';
import {ProjectStore, DEFAULT_PROJECT_ID} from '../projects/store.mjs';
import {TeamRegistry} from '../team/registry.mjs';

const item = {
  title: '核对本周计划', ownerId: 'chief', projectId: DEFAULT_PROJECT_ID, status: '新建',
  priority: 'P1', start: '2028-02-29', due: '',
};
const create = (revision = 0, changes = {}) => ({action: 'create', revision, item: {...item, ...changes}});

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'nova-team-board-')), workspace = join(home, 'work');
  const state = {mainBotIds: ['chief'], bots: {
    chief: {id: 'chief', name: 'Nova', role: '总管', instructions: 'private'},
    artist: {id: 'artist', name: '小艺', role: '设计', instructions: 'private'},
  }};
  const events = [], connections = new Set();
  t.after(() => {
    for (const connection of connections) connection.close();
    rmSync(home, {recursive: true, force: true});
  });
  function connect() {
    const ops = new Operations({home, workspace});
    connections.add(ops);
    const store = new ProjectStore({ops, home, workspace});
    const team = new TeamRegistry({rt: {state}, db: ops.db, workspace});
    if (!team.get('bot:artist')) team.put('bot:artist', {enabled: true, revision: 1});
    const tasks = new Proxy({}, {get() { assert.fail('Board must not read or dispatch tasks'); }});
    team.tasks = tasks;
    const handle = createControls({ops, team, projects: {store}, tasks, events: {publish: (...args) => events.push(args)}});
    return {
      db: ops.db, store, team, handle, events, home, connect,
      read: (body = {}) => handle('/team-board', body),
      write: body => handle('/team-board-item', body),
      close() { connections.delete(ops); ops.close(); },
    };
  }
  return connect();
}

test('board survives restarts and never imports, updates or dispatches execution tasks', async t => {
  const f = fixture(t);
  f.db.exec('CREATE TABLE background_task (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  const task = JSON.stringify({id: 'existing-task', projectId: DEFAULT_PROJECT_ID, title: item.title, status: 'running'});
  f.db.prepare('INSERT INTO background_task VALUES (?, ?)').run('existing-task', task);
  const initial = await f.read();
  assert.deepEqual(initial, {
    revision: 0, items: [], teamEnabled: true, members: [
      {id: 'chief', name: 'Nova', role: '总管', chief: true, enabled: true},
      {id: 'artist', name: '小艺', role: '设计', chief: false, enabled: true},
    ],
  });
  const project = f.store.mutate({action: 'create', actionId: 'proj', name: '周计划'}).result;
  const projectState = f.store.view();
  const first = await f.write(create(0, {title: '  核对本周计划  '}));
  const second = await f.write(create(1, {ownerId: 'artist', projectId: project.id, start: '', priority: 'P0'}));
  assert.deepEqual(second.items.map(i => i.id), [second.itemId, first.itemId]);
  assert.notEqual(first.itemId, second.itemId);
  assert.deepEqual(first.items, [{id: first.itemId, ...item}]);
  assert.deepEqual(second.members, initial.members);
  const changed = {...item, ownerId: 'artist', status: '进行中', due: '2028-03-01', priority: 'P2'};
  const update = await f.write({action: 'update', id: first.itemId, revision: 2, item: changed});
  assert.deepEqual(update.items, [second.items[0], {id: first.itemId, ...changed}]);
  assert.deepEqual(f.store.view(), projectState);
  f.close();
  const next = f.connect();
  assert.deepEqual((await next.read()).items, update.items);
  const result = await next.write({action: 'delete', id: second.itemId, revision: 3});
  assert.deepEqual(result.items, [{id: first.itemId, ...changed}]);
  assert.deepEqual(next.db.prepare('SELECT body FROM background_task').all().map(row => row.body), [task]);
  assert.equal(next.db.prepare('SELECT COUNT(*) AS count FROM records').get().count, 0);
  assert.deepEqual(next.events, [1, 2, 3, 4].map(revision => ['team.board.updated', {revision}]));
});

test('invalid fields, task links, and impossible or reversed dates are rejected atomically', async t => {
  const f = fixture(t);
  await assert.rejects(f.read({taskId: 'other'}), /invalid_team_board_item/);
  for (const body of [
    {action: 'create', item}, {...create(), taskId: 'other'}, {...create(), id: 'other'},
    {...create(), revision: -1}, {...create(), revision: '0'}, {...create(), action: 'dispatch'},
    {...create(), item: {title: 'missing owner'}}, create(0, {taskId: 'task'}), create(0, {title: '  '}),
    create(0, {title: 'x'.repeat(501)}), create(0, {ownerId: []}), create(0, {projectId: null}),
    create(0, {status: 'running'}), create(0, {priority: 'P3'}),
  ]) await assert.rejects(f.write(body), /invalid_team_board_item/);
  for (const patch of [
    {due: '2028-02-28'}, {start: '2027-02-29'}, {start: '0000-01-01'}, {due: '2028-13-02'},
    {start: '2028/03/01'}, {due: null}, {start: '2028-02-29T12:00:00Z'},
  ]) await assert.rejects(f.write(create(0, patch)), /invalid_team_board_dates/);
  assert.equal((await f.read()).revision, 0);
  assert.deepEqual(f.events, []);
  assert.equal((await f.write(create(0, {due: item.start}))).revision, 1);
});

test('a stale window cannot replay creates or overwrite later edits and deletions', async t => {
  const f = fixture(t), other = f.connect();
  const {revision} = await other.read();
  const {itemId: id} = await f.write(create(revision));
  await assert.rejects(other.write(create(revision)), /team_board_changed/);
  await assert.rejects(f.write({action: 'delete', id: 'missing', revision: 1}), /team_board_changed/);
  const change = {action: 'update', id, item: {...item, status: '暂停'}, revision: 1};
  await other.write(change);
  await assert.rejects(f.write({...change, item}), /team_board_changed/);
  await assert.rejects(f.write({action: 'delete', id, revision: 1}), /team_board_changed/);
  assert.equal((await f.read()).items[0].status, '暂停');
  await f.write({action: 'delete', id, revision: 2});
  await assert.rejects(other.write({...change, revision: 3}), /team_board_changed/);
  assert.deepEqual((await other.read()).items, []);
  assert.equal((await other.read()).revision, 3);
});

test('disabled employees and archived projects retain existing cards, without requiring dispatch to be enabled', async t => {
  const f = fixture(t);
  f.team.put('settings', {schemaVersion: 1, enabled: false});
  const project = f.store.mutate({action: 'create', actionId: 'project', name: '短片'}).result;
  const historical = {ownerId: 'artist', projectId: project.id};
  const {itemId: id, teamEnabled} = await f.write(create(0, historical));
  assert.equal(teamEnabled, false);
  f.team.put('bot:artist', {enabled: false, revision: 2});
  f.store.mutate({action: 'archive', actionId: 'archive', projectId: project.id, revision: project.revision});
  for (const ownerId of ['artist', 'unknown', '__proto__']) {
    await assert.rejects(f.write(create(1, {ownerId})), /team_board_owner_unavailable/);
  }
  for (const projectId of [project.id, 'unknown']) {
    await assert.rejects(f.write(create(1, {projectId})), /team_board_project_unavailable/);
  }
  const completed = {...item, ...historical, status: '完成'};
  const result = await f.write({action: 'update', revision: 1, id, item: completed});
  assert.equal(result.members[1].enabled, false);
  assert.deepEqual(result.items, [{id, ...completed}]);
  assert.deepEqual((await f.write({action: 'update', revision: 2, id, item})).items, [{id, ...item}]);
});

test('workbench routes enforce session and CSRF checks before reading or changing the board', async t => {
  const f = fixture(t);
  const server = createBridge({token: 'test-only', web: {assets: f.home}, handle: f.handle});
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const post = (path, body = {}, headers = {}) => fetch(origin + '/web/' + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: {Origin: origin, 'Content-Type': 'application/json', 'X-OpenNova-Web': '1', ...headers},
  });
  assert.equal((await post('api/team-board')).status, 401);
  const session = await post('session');
  const Cookie = session.headers.get('set-cookie').split(';')[0];
  const auth = {Cookie, 'X-OpenNova-CSRF': (await session.json()).csrf};
  assert.equal((await post('api/team-board-item', create(), {Cookie})).status, 403);
  const created = await post('api/team-board-item', create(), auth);
  assert.equal(created.status, 200);
  const {itemId: id} = await created.json();
  assert.deepEqual((await (await post('api/team-board', {}, auth)).json()).items, [{id, ...item}]);
});

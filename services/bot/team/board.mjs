/** User-maintained plans. Only roster and project identities are shared with the workbench. */
import {randomUUID} from 'node:crypto';

const fields = ['title', 'ownerId', 'projectId', 'status', 'priority', 'start', 'due'];
const actions = {
  create: ['action', 'revision', 'item'],
  update: ['action', 'revision', 'id', 'item'],
  delete: ['action', 'revision', 'id'],
};
const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 128 && !value.includes('\0');

function validDate(value) {
  if (value === '') return true;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validate(item, previous, members, projects) {
  if (!exact(item, fields)) throw Error('invalid_team_board_item');
  const {title, ownerId, projectId, status, priority, start, due} = item;
  if (typeof title !== 'string' || !title.trim() || title.length > 500 || title.includes('\0')
    || !identifier(ownerId) || !identifier(projectId)
    || !['新建', '进行中', '完成', '暂停'].includes(status) || !['P0', 'P1', 'P2'].includes(priority)) {
    throw Error('invalid_team_board_item');
  }
  if (!validDate(start) || !validDate(due) || (start && due && start > due)) throw Error('invalid_team_board_dates');

  // Existing cards remain editable after an employee is disabled or a project is archived.
  if (ownerId !== previous?.ownerId && !members.some(member => member.id === ownerId && member.enabled)) {
    throw Error('team_board_owner_unavailable');
  }
  if (projectId !== previous?.projectId) {
    try {
      projects.store.active(projectId);
    } catch (error) {
      if (['unknown_project', 'project_archived'].includes(error.message)) throw Error('team_board_project_unavailable');
      throw error;
    }
  }
  return {...item, title: title.trim()};
}

export function createTeamBoard({db, team, projects, events}) {
  db.exec(`CREATE TABLE IF NOT EXISTS team_board_state (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL);
    INSERT OR IGNORE INTO team_board_state VALUES (1, 0);
    CREATE TABLE IF NOT EXISTS team_board_item (id TEXT PRIMARY KEY, body TEXT NOT NULL)`);
  const version = db.prepare('SELECT revision FROM team_board_state WHERE id=1');
  const rows = db.prepare('SELECT id, body FROM team_board_item ORDER BY rowid DESC');
  const advance = db.prepare('UPDATE team_board_state SET revision=revision+1 WHERE id=1 AND revision=?');

  function atomic(run) {
    db.exec('SAVEPOINT team_board');
    try {
      const value = run();
      db.exec('RELEASE team_board');
      return value;
    } catch (error) {
      db.exec('ROLLBACK TO team_board; RELEASE team_board');
      throw error;
    }
  }
  function snapshot(members = team.directory()) {
    const items = rows.all().map(({id, body}) => ({id, ...JSON.parse(body)}));
    return {revision: version.get().revision, items, members, teamEnabled: team.enabled()};
  }
  return {
    read(input) {
      if (!exact(input, [])) throw Error('invalid_team_board_item');
      return atomic(snapshot);
    },
    mutate(input) {
      const {action, revision} = input ?? {};
      if (typeof action !== 'string' || !Object.hasOwn(actions, action) || !exact(input, actions[action])
        || !Number.isSafeInteger(revision) || revision < 0 || (action !== 'create' && !identifier(input.id))) {
        throw Error('invalid_team_board_item');
      }
      const itemId = action === 'create' ? randomUUID() : input.id;
      const result = atomic(() => {
        // Checking and advancing the revision in one write also rejects replayed creates.
        if (!advance.run(revision).changes) throw Error('team_board_changed');
        const members = team.directory();
        if (action === 'delete') {
          if (!db.prepare('DELETE FROM team_board_item WHERE id=?').run(itemId).changes) throw Error('team_board_changed');
        } else {
          const old = action === 'update' && db.prepare('SELECT body FROM team_board_item WHERE id=?').get(itemId);
          if (action === 'update' && !old) throw Error('team_board_changed');
          const item = validate(input.item, old && JSON.parse(old.body), members, projects);
          if (old) db.prepare('UPDATE team_board_item SET body=? WHERE id=?').run(JSON.stringify(item), itemId);
          else db.prepare('INSERT INTO team_board_item VALUES (?, ?)').run(itemId, JSON.stringify(item));
        }
        return {itemId, ...snapshot(members)};
      });
      events?.publish('team.board.updated', {revision: result.revision});
      return result;
    },
  };
}

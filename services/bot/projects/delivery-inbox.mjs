import {validDeliveryId} from './delivery-destination.mjs';

export function initDeliveryInbox(db, now = Date.now()) {
  db.exec(`CREATE TABLE IF NOT EXISTS project_delivery_inbox_start (id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS project_delivery_seen (project_id TEXT NOT NULL, delivery_id TEXT NOT NULL,
      PRIMARY KEY(project_id, delivery_id)) WITHOUT ROWID`);
  db.prepare('INSERT OR IGNORE INTO project_delivery_inbox_start VALUES (1, ?)').run(now);
}

// Read receipts concern one concrete version. Two windows can acknowledge overlapping
// pages, and a late receipt with an older timestamp can still become unread.
export function createDeliveryInbox({ops, tasks, projects}, list) {
  const db = ops.db;
  const since = db.prepare('SELECT started_at FROM project_delivery_inbox_start WHERE id = 1').get().started_at;
  const seen = db.prepare('SELECT 1 FROM project_delivery_seen WHERE project_id = ? AND delivery_id = ?');
  const mark = db.prepare('INSERT OR IGNORE INTO project_delivery_seen VALUES (?, ?)');
  const changes = db.prepare('SELECT total_changes() AS own, (SELECT data_version FROM pragma_data_version) AS external');
  let cached;
  function latestUnread(projectId) {
    let cursor;
    do {
      const page = list({ops, tasks}, {projectId, after: since, limit: 50, cursor});
      const item = page.items.find(item => {
        const reviewable = item.status === 'ready' || (item.kind === 'proposal' && item.status === 'waiting_input');
        return item.createdAt > since && reviewable && item.deliveryRole !== 'supporting' && !seen.get(projectId, item.id);
      });
      if (item) return {projectId, deliveryId: item.id, title: item.title, createdAt: item.createdAt};
      cursor = page.nextCursor;
    } while (cursor);
    return null;
  }
  return {
    read() {
      const stamp = changes.get(), now = Date.now();
      if (cached && cached.own === stamp.own && cached.external === stamp.external && now - cached.at < 30_000) return cached.value;
      const items = [];
      for (const project of projects.store.list({includeArchived: false})) {
        const item = latestUnread(project.id);
        if (item) items.push({...item, projectName: project.name});
      }
      items.sort((a, b) => b.createdAt - a.createdAt || b.deliveryId.localeCompare(a.deliveryId));
      const value = {since, items};
      cached = {...stamp, at: now, value};
      return value;
    },
    seen({projectId, ids}) {
      if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every(validDeliveryId)) throw Error('invalid_delivery_receipt');
      projects.store.get(projectId);
      db.exec('SAVEPOINT delivery_seen');
      try {
        for (const id of new Set(ids)) mark.run(projectId, id);
        db.exec('RELEASE delivery_seen');
      } catch (error) {
        db.exec('ROLLBACK TO delivery_seen; RELEASE delivery_seen');
        throw error;
      }
      return {ok: true};
    },
  };
}

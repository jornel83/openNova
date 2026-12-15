import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { listProjectDeliveries, resolveDelivery } from '../projects/deliveries.mjs';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nova-report-links-')));
  const workspace = join(root, '医美09');
  const home = join(root, 'tasks', 'agents', 'owner');
  t.after(() => { db.close(); rmSync(root, { recursive:true, force:true }); });
  db.exec('CREATE TABLE records(id TEXT PRIMARY KEY,kind TEXT,body TEXT);' +
    'CREATE TABLE background_task(id TEXT PRIMARY KEY,body TEXT);' +
    'CREATE TABLE task_video_remote(id TEXT PRIMARY KEY,body TEXT);' +
    'CREATE TABLE team_report(id TEXT PRIMARY KEY,body TEXT)');
  const deps = { ops:{ db }, tasks:{ agentHome:() => home } };
  const owner = { id:'owner', projectId:'p', title:'测试', sourceWorkspace:workspace, runId:'run', status:'completed' };
  function task(extras = {}) {
    db.prepare('INSERT OR REPLACE INTO background_task VALUES (?,?)').run(owner.id,JSON.stringify({ ...owner,...extras }));
  }
  task();
  function report(version, summary, artifacts) {
    const id = 'report-' + version;
    const row = { id, taskId:owner.id, runId:owner.runId, projectId:'p', summary, artifacts,
      status:'completed', version, createdAt:version, sources:[{ url:'https://example.com' }] };
    db.prepare('INSERT INTO team_report VALUES (?,?)').run(id,JSON.stringify(row));
  }
  function saved(id, sourcePath, data = id) {
    const path = join(root, 'private-' + id);
    writeFileSync(path,data);
    return { id, name:basename(sourcePath), path, sourcePath, size:Buffer.byteLength(data),
      status:'available', sha256:createHash('sha256').update(data).digest('hex') };
  }
  const list = (args = {}) => listProjectDeliveries(deps,{ projectId:'p', ...args }).items;
  return { workspace, home, deps, task, report, saved, list };
}

test('a report links only to its own verified delivery and preserves archived versions after pagination', t => {
  const f = fixture(t);
  const name = 'exports/项目 A/final-r5.mp4';
  const path = join(f.workspace,name);
  const old = f.saved('r5',path);
  const current = f.saved('r6',path);
  f.report(5,`[成片](file://${encodeURI(path)})\n[另一种写法](<${path}>)\n[相对](${encodeURI(name)})\n[相对二](./${encodeURI(name)})`,[old]);
  f.report(6,`[当前](<file://${path}>)`,[current]);
  const reports = f.list().filter(item => item.kind === 'report');
  const [latest, prior] = reports;
  const [oldReport] = f.list({ id:prior.id });
  assert.deepEqual(oldReport.fileLinks.map(link => link.path),[path,name,'./'+name]);
  assert.equal(latest.fileLinks.length,1);
  assert.equal(latest.fileLinks[0].version,current.sha256);
  assert.ok(oldReport.fileLinks.every(link => link.version === old.sha256));
  const archived = resolveDelivery(f.deps,'p',oldReport.fileLinks[0]);
  assert.equal(archived.artifact.path,old.path);
  assert.equal(archived.item.archived,true);
  assert.equal(JSON.stringify(oldReport).includes(old.path),false);
  assert.throws(() => resolveDelivery(f.deps,'other',oldReport.fileLinks[0]),/delivery_version_changed/);
  unlinkSync(old.path);
  assert.equal(f.list({ id:prior.id })[0].fileLinks,undefined);
});

test('the same film output supplies the link target and its workspace JSON is marked as a sidecar', t => {
  const f = fixture(t);
  const path = join(f.workspace,'exports','final-r5.mp4');
  mkdirSync(join(f.workspace,'exports'),{ recursive:true });
  writeFileSync(path,'film');
  const file = f.saved('film',path);
  const sidecar = f.saved('manifest',join(f.home,'workspace','r5.json'));
  f.task({ filmProduction:{ version:'v5', shots:[] } });
  f.deps.tasks.filmStatus = () => ({ version:'v5', shots:[], output:{ ...file,path,readyAt:10 },outputStatus:'available' });
  f.report(13,`**已完成**\n\n[打开新版成片 final-r5.mp4](file://${path})`,[file,sidecar]);
  const items = f.list();
  const film = items.find(item => item.source.type === 'film');
  const report = items.find(item => item.kind === 'report');
  assert.deepEqual(report.fileLinks,[{ path,id:film.id,version:film.version }]);
  assert.equal(items.filter(item => item.kind === 'video').length,1);
  assert.equal(items.find(item => item.name === 'r5.json').source.workspaceSidecar,true);
  assert.equal(JSON.stringify(items).includes(f.home),false);
});

test('unknown, malformed, remote, ambiguous and out-of-report paths stay inert', t => {
  const f = fixture(t);
  const source = join(f.workspace,'exports','final.mp4');
  const file = f.saved('one',source);
  const other = f.saved('two',join(f.workspace,'other','final.mp4'));
  const json = f.saved('only',join(f.home,'workspace','only.json'));
  f.report(1,'附件',[other]);
  f.report(2,[
    'file://evil'+source, 'file:///'+source, 'file:///not-in-project', 'file://'+source+'?x=1',
    'file://'+source+'#fragment','exports/%XX', 'exports/../exports/final.mp4', 'final.mp4',
    'file://'+other.sourcePath,'file://'+file.path,'file://'+source+'%00',
  ].map(uri => '[文件]('+uri+')').join('\n'),[file]);
  f.report(3,'[冲突](file://'+source+')',[file,f.saved('three',source)]);
  f.report(4,'单独交付',[json]);
  for (const item of f.list()) {
    assert.equal(item.fileLinks,undefined);
    assert.equal(item.source.workspaceSidecar,undefined);
  }
});

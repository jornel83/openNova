import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {initDeliveryInbox,createDeliveryInbox} from '../projects/delivery-inbox.mjs';
import {deliveryHash} from '../projects/delivery-destination.mjs';
import {workbenchRoute} from '../web/workbench-navigation.mjs';

test('workbench links open one project and delivery version', () => {
  assert.deepEqual(workbenchRoute(deliveryHash('p-1','delivery-a')), {menu:'work',view:'project',id:'p-1',deliveryId:'delivery-a'});
  assert.equal(deliveryHash('../another','delivery-a'),null);
  assert.equal(deliveryHash('p-1','https://no'),null);
  assert.deepEqual(workbenchRoute('#/work/project/p-1/delivery/delivery-a/tail'),{menu:'work',view:'home'});
});

test('acknowledging an exported movie does not promote a source file to an unread result', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  initDeliveryInbox(db,100);
  const store = { list:()=>[{id:'a',name:'舞台'}], get:id=>({id}) };
  const items = ['primary','supporting'].map(deliveryRole=>({
    id:'delivery-'+deliveryRole, status:'ready', createdAt:101, deliveryRole,
  }));
  const inbox = createDeliveryInbox({ops:{db},projects:{store}},()=>({items}));
  assert.equal(inbox.read().items[0].deliveryId,'delivery-primary');
  inbox.seen({projectId:'a',ids:['delivery-primary']});
  assert.deepEqual(inbox.read().items,[]);
});

test('unread results survive a restart, ignore upgrade history and acknowledge exact versions across windows', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  initDeliveryInbox(db, 100);
  db.exec('CREATE TABLE fixture (project TEXT, id TEXT, at INTEGER, status TEXT)');
  const put = (project,id,at,status='ready') => db.prepare('INSERT INTO fixture VALUES(?,?,?,?)').run(project,'delivery-'+id,at,status);
  const store = {
    list: () => [{id:'a',name:'项目甲'},{id:'b',name:'项目乙'}],
    get: id => { if (!['a','b'].includes(id)) throw Error('unknown_project'); return {id}; },
  };
  const list = (_services, {projectId,after,cursor}) => {
    const rows = db.prepare('SELECT id, at AS createdAt, status FROM fixture WHERE project=? AND at>? ORDER BY at DESC,id DESC LIMIT 1 OFFSET ?').all(projectId,after,Number(cursor)||0);
    return {items: rows.map(row=>({...row,title:row.id})),nextCursor: rows.length ? String((Number(cursor)||0)+1) : null};
  };
  const open = () => createDeliveryInbox({ops:{db},projects:{store}},list);
  const first = open(), second = open();
  put('a','history',95);
  put('a','unfinished',105,'working');
  assert.deepEqual(first.read(),{since:100,items:[]});
  put('a','v1',108); put('a','v2',108); put('b','v1',109);
  assert.deepEqual(first.read().items.map(x=>[x.projectId,x.deliveryId]),[['b','delivery-v1'],['a','delivery-v2']]);
  first.seen({projectId:'a',ids:['delivery-v2']});
  assert.equal(second.read().items.find(x=>x.projectId==='a').deliveryId,'delivery-v1');
  second.seen({projectId:'a',ids:['delivery-v2','delivery-v1']});
  initDeliveryInbox(db,200);
  assert.deepEqual(open().read().items.map(x=>x.projectId),['b']);
  put('a','late',102);
  assert.equal(first.read().items.find(x=>x.projectId==='a').deliveryId,'delivery-late');
  assert.throws(()=>first.seen({projectId:'bad',ids:['delivery-v1']}),/unknown_project/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {mkdtempSync, writeFileSync, rmSync, realpathSync, unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, basename} from 'node:path';
import {listProjectDeliveries, resolveDelivery, resolveDeliveries} from '../projects/deliveries.mjs';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  const dir = realpathSync(mkdtempSync(join(tmpdir(),'nova-deliveries-')));
  t.after(() => {db.close(); rmSync(dir,{recursive:true,force:true});});
  db.exec('CREATE TABLE records(id TEXT PRIMARY KEY,kind TEXT,body TEXT)');
  for (const table of ['background_task','task_video_remote','team_report']) db.exec('CREATE TABLE '+table+'(id TEXT PRIMARY KEY,body TEXT)');
  const deps = {ops:{db}};
  function put(row, table = 'records') {
    const args = table === 'records' ? [row.id,row.kind,JSON.stringify(row)] : [row.id,JSON.stringify(row)];
    db.prepare('INSERT OR REPLACE INTO '+table+' VALUES ('+args.map(() => '?').join(',')+')').run(...args);
    return row;
  }
  function artifact(name, data) {
    const path = join(dir,name);
    writeFileSync(path,data);
    return {name,path,format:name.split('.').at(-1),size:Buffer.byteLength(data),sha256:createHash('sha256').update(data).digest('hex')};
  }
  const list = (args = {}) => listProjectDeliveries(deps,{projectId:'p',...args});
  const task = (extras = {}) => put({id:'t',status:'completed',requestId:'request',projectId:'p',assignmentVersion:1,createdAt:1,updatedAt:4,runId:'run',title:'任务',...extras},'background_task');
  const report = (extras = {}) => put({id:'report',taskId:'t',status:'completed',version:1,runId:'run',assignmentVersion:1,projectId:'p',createdAt:3,summary:'研究结论',sources:[],artifacts:[],...extras},'team_report');
  return {list,task,report,put,artifact,deps,dir};
}
const ref = item => ({id:item.id,version:item.version});

test('project timeline merges verified foreground, background and archived receipts; decisions are content-bound', t => {
  const f = fixture(t), img = f.artifact('output.png','first'), archive = f.artifact('archive.png','first');
  f.task();
  const op = {kind:'task_media',operation:'image_generate',status:'completed',projectId:'p',taskId:'t',runId:'run',
    id:'media',scope:'project',finishedAt:2,artifacts:{image:{...img,scope:'project',role:'image',operationId:'media'}}};
  f.put(op);
  f.report({artifacts:[{...archive,id:'a',name:'output.png',sourcePath:img.path,mediaOperationId:'media',mediaRole:'image',status:'available'},
    {id:'contact',...archive,mediaOperationId:'media',mediaRole:'contactSheet',status:'available'}]});
  const [first] = f.list().items;
  assert.equal(f.list().items.length,1);
  assert.equal(first.source.reportId,'report'); assert.equal(first.source.type,'task_media');
  assert.equal(first.createdAt,2); assert.equal(first.groupId,'request');
  assert.equal(first.capabilities.accept,true); assert.equal(JSON.stringify(first).includes(f.dir),false);
  assert.equal(f.list({after:2}).items.length,0,'a later report cannot make old media unread');
  assert.deepEqual(f.list({id:first.id}).items,[first]);
  unlinkSync(img.path);
  const historical = resolveDelivery(f.deps,'p',ref(first));
  assert.equal(historical.artifact.path,archive.path); assert.equal(historical.item.archived,true);
  assert.equal(historical.item.capabilities.accept,false); assert.equal(historical.item.capabilities.preview,true);
  const changed = f.artifact('output.png','second');
  f.put({id:'next',kind:'tool',projectId:'p',requestId:'later',operation:'image_generate',status:'completed',finishedAt:4,
    workspace:f.dir,artifact:changed,file:{id:'file',path:changed.path}});
  const [latest,old] = f.list().items;
  assert.equal(latest.previousId,old.id); assert.equal(old.supersededBy,latest.id);
  assert.equal(latest.capabilities.accept,true); assert.equal(old.capabilities.feedback,false);
  assert.throws(() => resolveDelivery(f.deps,'other',ref(latest)),/version_changed/);
  assert.throws(() => resolveDelivery(f.deps,'p',{id:first.id,version:latest.version}),/version_changed/);
  assert.deepEqual(resolveDeliveries(f.deps,'p',[ref(old),ref(latest)]).map(r => r.item.id),[old.id,latest.id]);
});

test('bounded pages at equal times preserve all project deliveries and exact lookups beyond the recent window', t => {
  const f = fixture(t);
  for (let n=0; n<64; n++) f.put({id:'op-'+n,kind:'tool',projectId:'p',requestId:'batch',operation:'image_generate',createdAt:1,status:n%2?'unknown':'failed'});
  f.put({id:'foreign',kind:'tool',projectId:'q',operation:'image_generate',createdAt:100,status:'failed'});
  f.put({id:'orphan',kind:'tool',operation:'image_generate',createdAt:300,status:'unknown'});
  f.put({id:'internal',kind:'tool',projectId:'p',operation:'gif_review',createdAt:200,status:'completed'});
  const pages = [], ids = new Set(); let cursor;
  do {
    const page = f.list({limit:7,cursor});
    pages.push(page);
    for (const item of page.items) {
      assert.equal(item.projectId,'p'); assert.ok(!ids.has(item.id)); ids.add(item.id);
      assert.equal(item.capabilities.accept,false);
    }
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(ids.size,64);
  const last = pages.at(-1).items.at(-1);
  assert.deepEqual(f.list({id:last.id}).items,[last]);
  assert.throws(() => f.list({projectId:'q',cursor:pages[0].nextCursor}),/invalid_delivery_cursor/);
  assert.equal(f.list({after:1}).items.length,0);
});

test('reports keep text, sources, table, generic file, partial failure and verified patch independently', t => {
  const f = fixture(t);
  f.task({kind:'agent',mode:'edit'});
  const table = f.artifact('numbers.csv','rank,name\n1,A\n'), binary = f.artifact('bundle.bin','binary');
  const patch = f.artifact('changes.patch','diff --git a/main b/main');
  f.report({evidence:{codeChanges:[{name:'main'}]},sources:[{title:'Source',url:'https://example.com/doc'},{url:'javascript:1'}],artifacts:[
    {...table,id:'table',status:'available'},{...binary,id:'binary',status:'available'},{...patch,id:'patch',status:'available'},
    {id:'lost',name:'missing.txt',status:'missing'}]});
  const byKind = new Map(f.list().items.map(i => [i.kind,i]));
  assert.equal(byKind.get('report').sources.length,1);
  assert.equal(byKind.get('table').capabilities.preview,true); assert.equal(byKind.get('table').capabilities.accept,false);
  assert.equal(byKind.get('file').capabilities.preview,false); assert.equal(byKind.get('file').capabilities.open,true);
  assert.equal(byKind.get('patch').source.patchRunId,'run'); assert.equal(byKind.get('patch').capabilities.apply,true);
  assert.equal(byKind.get('document').status,'unavailable'); assert.match(byKind.get('document').summary,/移走/);
  const raw = resolveDelivery(f.deps,'p',ref(byKind.get('table')));
  assert.equal(raw.artifact.sha256,table.sha256);
  f.task({runId:'next'});
  assert.equal(f.list({id:byKind.get('patch').id}).items[0].capabilities.apply,undefined);
});

test('GIF drafts, project proposals, reports with a question and no-file tasks remain distinct from publication', t => {
  const f = fixture(t);
  f.task({status:'waiting_input'}); f.report({status:'waiting_input',question:'请选择输出格式'});
  f.task({id:'nofile',runId:'nofile-run',title:'检查版本'});
  f.put({id:'proposal',kind:'tool',operation:'document_generate',projectId:'p',createdAt:4,status:'completed',proposal:{
    id:'proposal-1',projectId:'p',basePath:join(f.dir,'guide.docx'),baseSha256:'a'.repeat(64),createdAt:3,status:'pending',changes:[]}});
  f.put({id:'gif',kind:'tool',projectId:'p',operation:'gif_generate',createdAt:2,status:'partial',artifacts:{firstFrame:f.artifact('first.png','frame')}});
  const items = f.list().items;
  assert.equal(items.find(i => i.kind==='gif').status,'partial');
  assert.equal(items.filter(i => i.kind==='image').length,0);
  assert.equal(items.find(i => i.kind==='proposal').capabilities.accept,false);
  assert.equal(items.find(i => i.kind==='proposal').source.proposalId,'proposal-1');
  assert.equal(items.find(i => i.source.reportId==='report').summary,'请选择输出格式');
  assert.equal(items.find(i => i.source.taskId==='nofile').kind,'status');
  f.task(); f.report();
  f.put({id:'request',kind:'request',projectId:'p',text:'研究结论',createdAt:1});
  assert.equal(f.list().items.some(i => i.source.reportId==='report'),false);
});

test('film shot retries retain prior files using the same delivery id, grafted receipts are deduplicated', t => {
  const f = fixture(t);
  const older = f.artifact('take01.mp4','old'), latest = f.artifact('take02.mp4','new');
  const master = {id:'master',filmProduction:{version:'V2',shots:[{id:'S05',outputDir:'renders'}]},sourceWorkspace:f.dir,
    filmHistory:[{taskId:'t',shotId:'S05',recordId:'record-old'}],filmAttempts:[]};
  f.task();f.task(master);
  f.put({id:'record-old',taskId:'t',runId:'run',remoteStatus:'succeeded',autoGenerate:true,deliveredAt:2,artifact:older},'task_video_remote');
  let shot = {id:'S05',sourceTaskId:'t',recordId:'record-old',artifact:older,readyAt:2};
  f.deps.tasks={filmStatus(){return {version:'V2',shots:[{...shot,status:'succeeded',fileStatus:'available'}]};}};
  f.report({artifacts:[{...older,id:'copy',sourcePath:older.path,media:true,status:'available'}]});
  const initial = f.list().items.find(i => i.kind==='video');
  assert.equal(f.list().items.filter(i => i.kind==='video').length,1); assert.equal(initial.source.reportId,'report');
  f.task({...master,filmAttempts:master.filmHistory});
  shot = {id:'S05',sourceTaskId:'master',recordId:'record-new',artifact:latest,readyAt:10};
  const videos = f.list().items.filter(i => i.kind==='video');
  assert.equal(videos.length,2);
  assert.equal(videos[0].source.type,'film'); assert.equal(videos[1].id,initial.id); assert.equal(videos[1].supersededBy,videos[0].id);
  assert.equal(videos[1].capabilities.feedback,false);
});

test('read-time edition replay preserves fixed text and the original publication time', t => {
  const f = fixture(t);
  f.put({kind:'project_handoff_edition',id:'handoff-1',projectId:'p',requestId:'req',createdAt:20,title:'第二轮交接',text:'完整交接内容'});
  f.put({kind:'tool',id:'read',projectId:'p',operation:'project_handoff',createdAt:30,status:'completed',sourceIds:['handoff-1']});
  const items = f.list().items;
  assert.equal(items.length,1); assert.equal(items[0].source.sourceId,'handoff-1');
  assert.equal(items[0].summary,'完整交接内容'); assert.equal(items[0].createdAt,20);
  assert.equal(f.list({after:20}).items.length,0);
});

test('only the current run needing human review offers whole-run decisions, independently of file decisions', t => {
  const f=fixture(t);
  f.task({kind:'agent'});
  const artifact=f.artifact('review.md','ready');
  const report=f.report({artifacts:[{...artifact,id:'file',status:'available'}],evidence:{execution:{cleanupConfirmed:true,exitCode:0},commands:[]}});
  let review;
  f.deps.tasks={
    reports:{currentId:()=>report.id,get:()=>structuredClone(report)},
    supervisor:{history:()=>review?[review]:[]},
  };
  const current=()=>f.list().items.find(r=>r.source.reportId===report.id && !r.source.artifactId);
  assert.equal(current().capabilities.reviewAccept,true);
  assert.equal(current().capabilities.reviewReturn,true);
  assert.equal(f.list().items.find(r=>r.source.artifactId).capabilities.reviewAccept,undefined);
  review={id:'accepted',source:'user',status:'accepted',runId:'run',assignmentVersion:1,reportId:report.id};
  assert.equal(current().reviewStatus,'accepted'); assert.equal(current().capabilities.reviewReturn,undefined);
  f.task({kind:'agent',management:{enabled:true}});
  review={...review,source:'supervisor',status:'reviewing'};
  assert.equal(current(),undefined);
  review={...review,status:'needs_user'};
  assert.equal(current().capabilities.reviewAccept,true);
  f.task({kind:'agent',runId:'other'});
  assert.equal(current(),undefined);
});

test('film replays retain older verified cuts across pages without leaking absolute filenames or changing pagination', t => {
  const f = fixture(t);
  const files = {old:f.artifact('original.mp4','original'),next:f.artifact('final.mp4','final')};
  for (const id of Object.keys(files)) f.task({id,sourceWorkspace:f.dir,filmProduction:{version:id,shots:[]}});
  f.deps.tasks={filmStatus(id){return {version:id,shots:[],outputStatus:'available',
    output:{...files[id],metadata:{duration:32.467},readyAt:id==='old'?100:200}};}};
  const page = f.list({limit:1});
  assert.equal(page.items.length,1);
  assert.equal(page.items[0].source.taskId,'next');
  assert.equal(page.olderFilms.length,1);
  assert.deepEqual(page.olderFilms[0].filmExport,{path:'original.mp4',duration:32.467});
  assert.equal(JSON.stringify(page).includes(f.dir),false);
  const next = f.list({limit:1,cursor:page.nextCursor});
  assert.deepEqual(next.items,page.olderFilms);
  assert.equal(next.olderFilms,undefined);
  assert.equal(f.list({id:page.items[0].id}).olderFilms,undefined);
  writeFileSync(files.old.path,'replaced');
  const changed = f.list({limit:1}).olderFilms[0];
  assert.equal(changed.status,'unavailable');
  assert.equal(changed.capabilities.open,false);
  assert.equal(changed.capabilities.preview,false);
});

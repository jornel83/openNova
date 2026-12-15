import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {realpathSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, unlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {prepareFilmHistory} from '../tasks/film-production-history.mjs';
import {importFilmHistory} from '../../../scripts/import-film-history.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
function fixture(t) {
  const db = new DatabaseSync(':memory:');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'opennova-historical-receipt-')));
  t.after(() => { db.close(); rmSync(root, {recursive:true,force:true}); });
  const put = (table, item) => db.prepare(`INSERT INTO ${table} (id,body) VALUES (?,?)`).run(item.id, JSON.stringify(item));
  for (const name of ['opennova_project','background_task','background_run','task_video_remote','task_video_action','opennova_project_record']) {
    db.exec(`CREATE TABLE ${name} (id TEXT PRIMARY KEY,body TEXT NOT NULL)`);
  }
  db.exec('CREATE TABLE records (id TEXT PRIMARY KEY,kind TEXT,body TEXT)');
  put('opennova_project',{id:'project',workspace:root});
  put('background_task',{id:'host',kind:'agent',status:'failed',projectId:'project',permission:'full',sourceWorkspace:root});
  put('background_task',{id:'source-task',kind:'agent',status:'failed',projectId:'project',permission:'full',sourceWorkspace:root});
  put('background_run',{id:'run',taskId:'source-task',projectId:'project'});
  const dir=join(root,'shots','take-two'), path=join(dir,'video.mp4'), bytes=Buffer.from('existing movie');
  mkdirSync(dir,{recursive:true});
  writeFileSync(path,bytes);
  const config = {model:'minimax-h3-veda',prompt:'shot two'};
  for (const name of [join(root,'request.json'),join(dir,'config.json')]) writeFileSync(name,JSON.stringify(config));
  writeFileSync(join(root,'timeline.json'),JSON.stringify({outputTarget:{durationSeconds:3,fps:24,width:576,height:1024},
    segments:[{shot:'A',inFrame:0,outFrame:24,plan:'intro'},{shot:'B',inFrame:24,outFrame:72,request:'request.json'}]}));
  const artifact = {path,size:bytes.length,sha256:digest(bytes)};
  const receipt = {id:'record',taskId:'source-task',runId:'run',generationActionId:'action',configHash:digest(JSON.stringify(config)),
    model:config.model,outputDir:dir,remoteTaskId:'remote',remoteStatus:'succeeded',deliveredAt:9,artifact};
  put('task_video_remote',receipt);
  put('task_video_action',{id:'action',taskId:'source-task',runId:'run',name:'video_generate',status:'settled',
    result:{videoRecordId:receipt.id,task_id:'remote',status:'succeeded',path,sha256:artifact.sha256,size_bytes:bytes.length}});
  const quote='镜头 B 我看过了，可以保留。';
  put('opennova_project_record',{id:'review',projectId:'project',type:'decision',status:'active',createdAt:10,
    text:'认可 B 的文件 shots/take-two/video.mp4',sourceRequestId:'request',source:{kind:'user',quote}});
  db.prepare('INSERT INTO records VALUES (?,?,?)').run('request','request',JSON.stringify({projectId:'project',input:quote}));
  const manifest = {id:'host',projectId:'project',version:'v1',timelinePath:'timeline.json',
    history:[{shotId:'B',taskId:'source-task',recordId:'record'}],reviews:[{shotId:'B',sourceId:'review',quote}]};
  return {db,root,manifest,path};
}

test('history reconstruction joins the receipt to its source task and the exact project decision', t => {
  const {db,manifest,root}=fixture(t);
  const first=prepareFilmHistory(db,manifest);
  assert.deepEqual(prepareFilmHistory(db,manifest),first);
  assert.deepEqual(first.filmProduction.scope,{generateShots:[],allowEdit:false});
  assert.deepEqual(first.filmProduction.shots.map(s=>[s.id,s.kind,s.start,s.end]),[['A','local',0,1],['B','generate',1,3]]);
  assert.equal(first.artifacts[0].remoteTaskId,'remote');
  assert.equal(first.reviews[0].sha256,first.artifacts[0].sha256);
  assert.deepEqual(first.history,manifest.history);
  assert.deepEqual(JSON.parse(db.prepare('SELECT body FROM background_task WHERE id=?').get('host').body),
    {id:'host',kind:'agent',status:'failed',projectId:'project',permission:'full',sourceWorkspace:root});
});

test('foreign ownership, switched files, different configs or unverified approval never become historical evidence', t => {
  const {db,manifest,root,path}=fixture(t);
  const withChange = (change) => { const input=structuredClone(manifest);change(input);return prepareFilmHistory(db,input); };
  assert.throws(()=>withChange(m=>{m.history[0].taskId='host';}),/unowned_receipt/);
  assert.throws(()=>withChange(m=>{m.history.push({...m.history[0],shotId:'A'});}),/duplicate_link/);
  assert.throws(()=>withChange(m=>{m.reviews[0].quote='通过';}),/review_mismatch/);
  db.prepare("UPDATE records SET body=json_set(body,'$.projectId','other')").run();
  assert.throws(()=>prepareFilmHistory(db,manifest),/user_quote_mismatch/);
  manifest.reviews=[];
  db.prepare("UPDATE background_run SET body=json_set(body,'$.projectId','other')").run();
  assert.throws(()=>prepareFilmHistory(db,manifest),/unowned_receipt/);
  db.prepare("UPDATE background_run SET body=json_set(body,'$.projectId','project')").run();
  writeFileSync(path,'replaced movie');
  assert.throws(()=>prepareFilmHistory(db,manifest),/artifact_mismatch/);
  writeFileSync(join(root,'request.json'),JSON.stringify({model:'minimax-h3-veda',prompt:'different motion'}));
  assert.throws(()=>prepareFilmHistory(db,manifest),/config_mismatch/);
});

test('links escaping the project cannot provide a frame or an artifact',t=>{
  const {db,manifest,path}=fixture(t);
  const outside=mkdtempSync(join(tmpdir(),'opennova-other-movie-'));
  t.after(()=>rmSync(outside,{recursive:true,force:true}));
  const stolen=join(outside,'video.mp4');writeFileSync(stolen,'existing movie');
  unlinkSync(path);symlinkSync(stolen,path);
  assert.throws(()=>prepareFilmHistory(db,manifest),/outside_project/);
});

test('an explicit import only changes film metadata and replays without duplicating the user review',t=>{
  const {db,manifest,root}=fixture(t);
  writeFileSync(join(root,'review.mp4'),'occupied');
  assert.throws(()=>importFilmHistory(db,manifest,{apply:true}),/export_path_in_use/);
  manifest.exportPath='review-edition.mp4';
  const first=importFilmHistory(db,manifest,{apply:true});
  assert.equal(first.filmProduction.exportPath,manifest.exportPath);
  assert.deepEqual(importFilmHistory(db,manifest,{apply:true}),first);
  const task=JSON.parse(db.prepare("SELECT body FROM background_task WHERE id='host'").get().body);
  assert.equal(task.status,'failed');
  assert.deepEqual(task.filmProduction.scope,{generateShots:[],allowEdit:false});
  assert.equal(db.prepare('SELECT count(*) AS n FROM film_production_review').get().n,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM background_run').get().n,1);
});

test('a failed review rolls back the task attachment and new schema',t=>{
  const {db,manifest}=fixture(t);
  db.exec("CREATE TABLE film_production_review (task_id TEXT,subject TEXT,sha256 TEXT,body TEXT); CREATE TRIGGER reject_review BEFORE INSERT ON film_production_review BEGIN SELECT RAISE(ABORT,'simulated review failure'); END;");
  assert.throws(()=>importFilmHistory(db,manifest,{apply:true}),/simulated review failure/);
  assert.equal(JSON.parse(db.prepare("SELECT body FROM background_task WHERE id='host'").get().body).filmProduction,undefined);
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='film_task_edition'").get().n,0);
});

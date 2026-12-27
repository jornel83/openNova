import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {syncFilmDownload} from '../tasks/film-download-sync.mjs';
import {initFilmEvidence} from '../tasks/film-production-evidence.mjs';
import {filmStatus} from '../tasks/film-production.mjs';
import {videoConfigHash} from '../skills/video.mjs';
import {recastMediaFor} from '../aesthetic-video-models.mjs';
import {ROOT} from '../../runtime/sources.mjs';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');

function fixture(t,cloud=false) {
  const db=new DatabaseSync(':memory:');
  const root=realpathSync(mkdtempSync(join(tmpdir(),'film-download-sync-')));
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  for(const table of ['opennova_project','opennova_project_record','background_task','background_run','task_video_remote','task_video_action']){
    db.exec(`CREATE TABLE ${table}(id TEXT PRIMARY KEY,body TEXT NOT NULL)`);
  }
  db.exec('CREATE TABLE records(id TEXT PRIMARY KEY,kind TEXT,body TEXT NOT NULL)');
  initFilmEvidence(db);
  const put=(table,value)=>db.prepare(`INSERT OR REPLACE INTO ${table}(id,body) VALUES(?,?)`).run(value.id,JSON.stringify(value));
  const scope={generateShots:[],allowEdit:false};
  const model=cloud?'happywan-prime':'minimax-h3-veda',filename='video.mp4';
  const shot={id:'S02',kind:'generate',model,outputDir:'shots/S02-r3'};
  const task={id:'master',sourceWorkspace:root,runId:'run',projectId:'project',filmProduction:{version:'v4',scope,shots:[shot]},status:'waiting_event'};
  if(cloud){
    shot.firstFrame={path:'approved.png',sha256:digest('frame')};
    task.aestheticVideoModel=model;
    task.recastStoryboard={mediaProfile:recastMediaFor(model),recipes:[{id:shot.id,duration:4,prompt:'自然眨眼'}],
      motions:[{id:shot.id,sha256:shot.firstFrame.sha256,prompt:'A person blinks.',route:'veda'}]};
  }
  put('background_task',task);
  put('opennova_project',{id:'project',workspace:root});
  put('background_run',{id:'run',taskId:task.id,projectId:task.projectId});
  const dir=join(root,shot.outputDir),path=join(dir,filename);
  mkdirSync(dir,{recursive:true});
  execFileSync('ffmpeg',['-nostdin','-loglevel','error','-f','lavfi','-i',cloud?'color=c=red:s=720x1280:r=25':'color=c=black:s=16x16:r=24',
    '-frames:v',cloud?'100':'2','-c:v','mpeg4',path]);
  const bytes=readFileSync(path),sha256=digest(bytes);
  const config=cloud?{model,prompt:'A person blinks.',first_frame_path:join(root,shot.firstFrame.path),
    duration:4,ratio:'9:16',resolution:'720p',generate_audio:false,watermark:false}:{model,prompt:'test'};
  const record={id:'video-'+digest(dir),taskId:task.id,runId:task.runId,outputDir:dir,provider:cloud?'bailian':model,model,configHash:videoConfigHash(config),filename,
    autoGenerate:true,remoteStatus:'running',remoteTaskId:cloud?'cloud-existing':'veda_existing',following:false,generationActionId:'action',createdAt:1};
  const json=(name,value)=>writeFileSync(join(dir,name+'.json'),JSON.stringify(value));
  const journal={task_id:record.remoteTaskId,filename};
  const receipt={id:record.remoteTaskId,provider:record.provider,status:'succeeded'};
  if(cloud){
    Object.assign(receipt,{model,workspace_id:'ws-0123456789abcdef'});
    record.resumeCode='video_download_stalled';
    record.referenceDigest=digest(JSON.stringify([[config.first_frame_path,shot.firstFrame.sha256]]));
    config.first_frame_path=join(root,'first-frame-abc123',shot.firstFrame.sha256+'.png');
    const code='import sys,json; sys.path.insert(0,sys.argv[1]); from tools.video.tool import generation_fingerprint; print(generation_fingerprint(*json.load(sys.stdin)))';
    journal.fingerprint=execFileSync('python3',['-I','-B','-c',code,ROOT],
      {encoding:'utf8',input:JSON.stringify([config,{[config.first_frame_path]:shot.firstFrame.sha256}])}).trim();
    journal.artifact={task_id:record.remoteTaskId,sha256,size_bytes:bytes.length,metadata:{width:720,height:1280,fps:25,duration:4,has_audio:false}};
  }else receipt.sha256=sha256;
  json('generate',journal);
  json('config',config);
  json('task',receipt);
  put('task_video_remote',record);
  put('task_video_action',{id:'action',taskId:task.id,runId:task.runId,videoRecordId:record.id,name:'video_generate',status:'settled',
    result:{task_id:record.remoteTaskId,output_dir:dir,videoRecordId:record.id,status:'running',waitingForVideo:true}});
  const quote=cloud?'认可 S02 样片':'「S02 · Spark 原版试样」：认可 S02 原版试样';
  const decision={id:'decision',type:'decision',status:'active',source:{kind:'user',quote},sourceRequestId:'request',
    text:`认可 ${record.remoteTaskId} ${shot.outputDir}/${filename} ${sha256}`,projectId:task.projectId,createdAt:3};
  put('opennova_project_record',decision);
  const request=input=>db.prepare('INSERT OR REPLACE INTO records VALUES(?,?,?)').run('request','request',JSON.stringify({id:'request',projectId:task.projectId,input}));
  request(quote);
  const apply=(on=true)=>syncFilmDownload(db,{taskId:task.id,shotId:shot.id,decisionId:decision.id},{apply:on});
  const status=()=>filmStatus(db,task);
  return {apply,db,status,task,record,decision,request,put,json,path,sha256,config,receipt,journal};
}

test('HappyWan sync binds the frozen frame and CLI artifact to one approved cloud task and its measured video',t=>{
  const {apply,db,status,record,put,json,config,receipt,journal}=fixture(t,true);
  assert.match(status().shots[0].failureMessage,/百炼/);
  for(const mismatch of [{provider:'ark'},{model:'happywan'},{route:'hybrid'}]){
    put('task_video_remote',{...record,...mismatch});
    assert.throws(()=>apply(),/attempt_mismatch/);
    assert.equal(status().shots[0].recoveryCode,undefined);
  }
  put('task_video_remote',record);
  const {artifact}=journal;
  for(const [file,valid,change] of [
    ['task',receipt,{model:'happywan'}],['task',receipt,{workspace_id:'foreign'}],
    ['config',config,{seed:123}],['config',config,{first_frame_path:'other.png'}],
    ['generate',journal,{fingerprint:'0'.repeat(64)}],['generate',journal,{artifact:{...artifact,task_id:'other'}}],
    ['generate',journal,{artifact:{...artifact,metadata:{...artifact.metadata,fps:24}}}],
  ]){
    json(file,{...valid,...change});
    assert.throws(()=>apply(),/receipt_mismatch/);
    json(file,valid);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM film_production_review').get().n,0);
  assert.equal(apply().changed,true);
  const shot=status().shots[0];
  assert.equal(shot.status,'succeeded');
  assert.equal(shot.review.sha256,artifact.sha256);
  assert.deepEqual(shot.metadata,artifact.metadata);
  assert.equal(apply().alreadySynchronized,true);
});

test('local Spark receipt and verified approval reach the normal workbench status atomically without scheduling a job',t=>{
  const {apply,db,status,task,record,sha256}=fixture(t);
  assert.equal(apply(false).changed,false);
  assert.equal(status().shots[0].status,'running');
  db.exec("CREATE TRIGGER fail_review BEFORE INSERT ON film_production_review BEGIN SELECT RAISE(ABORT,'review failed'); END");
  assert.throws(()=>apply(),/review failed/);
  assert.equal(status().shots[0].artifact,undefined);
  assert.equal(JSON.parse(db.prepare('SELECT body FROM task_video_action').get().body).result.status,'running');
  db.exec('DROP TRIGGER fail_review');
  assert.equal(apply().changed,true);
  const shot=status().shots[0];
  assert.equal(shot.fileStatus,'available');
  assert.equal(shot.review.status,'accepted');
  assert.equal(shot.review.sha256,sha256);
  assert.equal(shot.review.at,3);
  assert.equal(shot.remoteTaskId,record.remoteTaskId);
  assert.equal(shot.status,'succeeded');
  assert.equal(shot.following,false);
  assert.equal(shot.metadata.width,16);
  const snapshot=()=>['task_video_remote','task_video_action','film_production_review'].map(table=>db.prepare(`SELECT body FROM ${table}`).all());
  const first=snapshot();
  assert.equal(apply().alreadySynchronized,true);
  assert.deepEqual(snapshot(),first);
  assert.ok(first.every(rows=>rows.length===1));
  assert.deepEqual(JSON.parse(db.prepare('SELECT body FROM background_task').get().body),task);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM background_run').get().n,1);
});

test('receipt reconciliation rejects a foreign task, changed file, absent approval or mismatched remote identity',t=>{
  const {db,apply,record,decision,request,put,json,path,status}=fixture(t);
  put('task_video_remote',{...record,taskId:'other'});
  assert.throws(()=>apply(),/attempt_mismatch/);
  put('task_video_remote',{...record,following:true});
  assert.throws(()=>apply(),/attempt_busy/);
  put('task_video_remote',record);
  const negative='暂不认可 S02 原版试样';
  put('opennova_project_record',{...decision,source:{kind:'user',quote:negative}});
  request(negative);
  assert.throws(()=>apply(),/review_mismatch/);
  put('opennova_project_record',decision);
  request('只是讨论，没有确认。');
  assert.throws(()=>apply(),/user_quote_mismatch/);
  request(decision.source.quote);
  json('generate',{task_id:'other',filename:record.filename});
  assert.throws(()=>apply(),/receipt_mismatch/);
  json('generate',{task_id:record.remoteTaskId,filename:record.filename});
  writeFileSync(path,'modified after approval');
  assert.throws(()=>apply(),/file_changed/);
  assert.equal(status().shots[0].artifact,undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM film_production_review').get().n,0);
});

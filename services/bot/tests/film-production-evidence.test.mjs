import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createControls} from '../controls.mjs';
import {Operations} from '../operations.mjs';
import {Requests} from '../requests.mjs';
import {ProjectService} from '../projects/service.mjs';
import {verifyFilmExport,enrichFilmStatus,initFilmEvidence,recordFilmReview} from '../tasks/film-production-evidence.mjs';

test('a completed edit records the probed export independently of the final model reply',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'film-export-')));
  const db=new DatabaseSync(':memory:');t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  initFilmEvidence(db);
  db.exec('CREATE TABLE task_video_action (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  const task={id:'master',projectId:'film',sourceWorkspace:root,status:'failed'};
  const path=join(root,'edition.mp4'),target={duration:13.5,width:720,height:1280,fps:30};
  const bytes=Buffer.from('export bytes'),sha256=createHash('sha256').update(bytes).digest('hex');
  writeFileSync(path,bytes);
  const plan={exportPath:'edition.mp4',target};
  const result={status:'completed',path,size_bytes:bytes.length,metadata:{...target,has_audio:false}};
  assert.equal((await verifyFilmExport(task,{...plan,target:{...target,width:576}},result)).withinTarget,false);
  await assert.rejects(verifyFilmExport(task,{...plan,exportPath:'other.mp4'},result),/film_export_receipt_invalid/);
  const receipt=await verifyFilmExport(task,plan,result);
  assert.equal(receipt.sha256,sha256);
  const tasks={db,row:()=>task,assertOpen(){},changed(){},
    filmStatus:()=>enrichFilmStatus(db,task,{shots:[],taskStatus:task.status})};
  const projects={validateExpected(expected){if(expected.revision!==1)throw Error('project_state_changed');return {...expected,focus:'work'};}};
  const handle=createControls({tasks,projects}),expectedProject={projectId:'film',revision:1},args={id:'master',expectedProject};
  const status=()=>handle('/background-film-production-status',args);
  assert.equal((await status()).output,undefined);
  db.prepare('INSERT INTO task_video_action VALUES(?,?)').run('edit',JSON.stringify({
    taskId:task.id,name:'video_edit',status:'settled',result:{...result,filmExport:receipt}}));
  assert.equal((await status()).outputStatus,'available');
  assert.equal((await status()).taskStatus,'failed');
  const review=()=>handle('/background-film-production-review',{...args,sha256});
  assert.equal((await review()).output.review.status,'accepted');await review();
  assert.equal(db.prepare('SELECT count(*) AS n FROM film_production_review').get().n,1);
  assert.deepEqual((await handle('/background-film-production-preview',{...args,sha256})).bytes,bytes);
  await assert.rejects(handle('/background-film-production-status',{...args,expectedProject:{projectId:'other',revision:1}}),/project_task_mismatch/);
  writeFileSync(path,'replacement');
  assert.equal((await status()).outputStatus,'changed');
  assert.equal((await status()).output.review,undefined);
  await assert.rejects(review(),/film_artifact_changed/);
  await assert.rejects(handle('/background-film-production-preview',{...args,sha256}),/film_artifact_changed/);
  rmSync(path);assert.equal((await status()).outputStatus,'missing');
});

test('an accepted export follows the shot takes used for that edit, including receipts from older packages',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'film-retake-'))),db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  initFilmEvidence(db);
  db.exec('CREATE TABLE task_video_action (id TEXT PRIMARY KEY,body TEXT)');
  const task={id:'master',sourceWorkspace:root};
  const shot={id:'S06',kind:'generate',outputDir:'s06-v1'};
  const plan={exportPath:'review.mp4',target:{duration:1,width:720,height:1280,fps:24},shots:[shot]};
  const path=join(root,plan.exportPath);
  writeFileSync(path,'clip');
  const receipt=await verifyFilmExport(task,plan,{path,status:'completed',size_bytes:4,metadata:plan.target});
  const save=filmExport=>db.prepare('INSERT OR REPLACE INTO task_video_action VALUES(?,?)').run('edit',JSON.stringify({
    taskId:task.id,name:'video_edit',status:'settled',createdAt:30,result:{status:'completed',filmExport}}));
  save(receipt);
  recordFilmReview(db,{taskId:task.id,sha256:receipt.sha256,sourceId:'user',quote:'认可成片'});
  const status=shot=>enrichFilmStatus(db,task,{shots:[shot]});
  assert.equal(status(shot).output.review.status,'accepted');
  const next={...shot,outputDir:'s06-v2'};
  assert.equal(status(next).outputStatus,'outdated');
  assert.equal(status(next).output.review,undefined);
  const {takeSignature,...legacy}=receipt;
  assert.ok(takeSignature);
  save(legacy);
  assert.equal(status(shot).output.review.status,'accepted');
  task.filmAttempts=[{shotId:shot.id,outputDir:shot.outputDir}];
  assert.equal(status(next).outputStatus,'outdated');
  const downloaded={...next,recordId:'s06-retry'};
  assert.equal(status(downloaded).outputStatus,'unverified');
  db.exec('CREATE TABLE task_video_remote (id TEXT PRIMARY KEY,body TEXT)');
  for(const [createdAt,expected] of [[31,'outdated'],[20,'available']]){
    db.prepare('INSERT OR REPLACE INTO task_video_remote VALUES(?,?)').run(downloaded.recordId,JSON.stringify({createdAt}));
    assert.equal(status(downloaded).outputStatus,expected);
  }
});

test('shot feedback admits one project message and replays its original reference after the clip changes',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'nova-shot-feedback-')));
  const ops=new Operations({home:root,workspace:root});
  const state={focus:'work',projectId:'film',revision:1},ctx={kind:'none'};
  const projects=new ProjectService({ops,store:{state:()=>({...state}),get:id=>({id,revision:1,workspace:root}),context:id=>({project:{id}})},
    sessions:{capture:()=>({cwd:root,sessionId:'session-film'})},context:{capture:()=>ctx},
    router:{classify:()=>assert.fail('an explicitly selected shot cannot change project through classification')}});
  let runs=0,verified=0;
  const requests=new Requests(ops,async(record,current)=>{
    runs++;
    const {binding}=await projects.bind(record,current);
    assert.equal(binding.projectId,'film');assert.deepEqual(binding.context,ctx);return {text:'收到'};
  },{admit:entry=>projects.admit(entry)});
  t.after(async()=>{await requests.close();ops.close();rmSync(root,{recursive:true,force:true});});
  const clip={id:'S06',fileStatus:'available',artifact:{sha256:'a'.repeat(64)}};
  const task={id:'main',kind:'agent',projectId:'film',filmProduction:{version:'v1'}};
  const tasks={row:(kind,id)=>{assert.equal(kind,'task');assert.equal(id,task.id);return task;},
    assertOpen:()=>{if(task.closure)throw Error('task_closed');},filmStatus:()=>{verified++;return {shots:[clip]};}};
  const handle=createControls({ops,projects,requests,tasks});
  const arg={id:'shot-feedback',webClient:true,source:'web',text:'转头幅度再小一点。',expectedProject:{projectId:'film',revision:1},
    filmShot:{taskId:'main',version:'v1',shotId:'S06',sha256:clip.artifact.sha256}};
  const submit=delta=>handle('/ask',{...arg,...delta});
  await assert.rejects(submit({filmShot:{...arg.filmShot,version:'v2'}}),/film_artifact_changed/);
  await assert.rejects(submit({filmShot:{...arg.filmShot,shotId:'S05'}}),/film_artifact_changed/);
  clip.fileStatus='missing';await assert.rejects(submit(),/film_artifact_changed/);clip.fileStatus='available';
  task.closure={status:'closed'};await assert.rejects(submit(),/task_closed/);delete task.closure;
  assert.equal(ops.list('request').length,0);
  const first=await submit();
  const work=requests.active?.work;if(work)await work;
  assert.equal(first.input,'关于 v1 的 S06 样片（文件版本 aaaaaaaaaaaa），我的修改意见：\n转头幅度再小一点。');
  assert.deepEqual(first.filmShot,arg.filmShot);
  assert.equal(ops.request(arg.id).status,'completed');
  assert.equal(ops.request(arg.id).projectId,'film');
  const readsBeforeReplay=verified;
  clip.artifact={sha256:'b'.repeat(64)};task.closure={status:'closed'};state.revision++;
  assert.equal((await submit()).duplicate,true);
  assert.equal(verified,readsBeforeReplay);
  await assert.rejects(submit({filmShot:{...arg.filmShot,sha256:'a'.repeat(63)+'c'}}),/request_conflict/);
  await assert.rejects(submit({filmShot:{...arg.filmShot,taskId:'other'}}),/request_conflict/);
  await assert.rejects(submit({text:'修改另一版'}),/request_conflict/);
  await assert.rejects(submit({filmShot:undefined,text:first.input}),/request_conflict/);
  state.projectId='other';
  await assert.rejects(submit(),/project_task_mismatch/);
  await assert.rejects(submit({expectedProject:{projectId:'other',revision:state.revision}}),/project_task_mismatch/);
  assert.equal(runs,1);assert.equal(ops.list('request').length,1);
});

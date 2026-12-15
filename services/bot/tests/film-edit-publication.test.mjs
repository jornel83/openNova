import assert from 'node:assert/strict';
import {existsSync,linkSync,mkdtempSync,readFileSync,realpathSync,rmSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {VideoService} from '../skills/video.mjs';
import {allocateFilmCandidate,preparePublication} from '../tasks/film-edit-publication.mjs';
import {enrichFilmStatus} from '../tasks/film-production-evidence.mjs';

for(const checkpoint of ['verified','linked','unlinked','occupied','unverified','cancelled'])test('restart at film publication checkpoint '+checkpoint,async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'nova-film-publish-')));
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  const target={duration:1,width:96,height:64,fps:24},timelineSha256='a'.repeat(64);
  const task={id:'film',runId:'edit',status:'interrupted',sourceWorkspace:root,filmProduction:{exportPath:'exports/review.mp4',target,shots:[],scope:{allowEdit:true}}};
  const run={id:'edit',taskId:'film',filmEditPlan:{config:{output:task.filmProduction.exportPath},timelineSha256}};
  const path=join(root,run.filmEditPlan.config.output),candidate=allocateFilmCandidate(task,run);
  writeFileSync(candidate,'verified edit');
  const publication=await preparePublication(task,run,candidate,{status:'completed',path:candidate,size_bytes:13,metadata:target});
  const action={id:'receipt',name:'video_edit',stepId:'film-edit-export',status:'running',taskId:task.id,runId:run.id,
    filmEdit:true,...checkpoint!=='unverified'?{publication}:{}};
  if(['linked','unlinked'].includes(checkpoint))linkSync(candidate,path);
  if(checkpoint==='unlinked')unlinkSync(candidate);
  if(checkpoint==='occupied')writeFileSync(path,'unrelated');
  if(checkpoint==='cancelled')task.stopIntent='cancelled';
  db.exec('CREATE TABLE task_video_action (id TEXT PRIMARY KEY,body TEXT NOT NULL)');
  db.prepare('INSERT INTO task_video_action VALUES(?,?)').run(action.id,JSON.stringify(action));
  const tasks={row:(kind,id)=>({film:task,edit:run}[id])};
  const service=new VideoService({db,tasks,home:root,transport:()=>assert.fail('recovery must not run a renderer')});
  await service.close();
  const result=JSON.parse(db.prepare('SELECT body FROM task_video_action').get().body).result;
  if(['verified','linked','unlinked'].includes(checkpoint)){
    assert.equal(result.status,'completed',JSON.stringify(result));assert.equal(readFileSync(path,'utf8'),'verified edit');
    assert.equal(result.filmExport.timelineSha256,timelineSha256);
    const status=enrichFilmStatus(db,task,{shots:[],timelineSha256});
    assert.equal(status.outputStatus,'available');
    assert.equal(existsSync(candidate),false);
  }else if(checkpoint==='occupied'){
    assert.equal(result.error,'film_output_occupied');assert.equal(readFileSync(path,'utf8'),'unrelated');
  }else{
    assert.notEqual(result.status,'completed');assert.equal(existsSync(path),false);
  }
});

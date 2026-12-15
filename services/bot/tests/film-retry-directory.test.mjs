import assert from 'node:assert/strict';
import {linkSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {authorizeFilmTool} from '../tasks/film-production.mjs';

function fixture(t,shotId='S02'){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'nova-retry-dir-'))),db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  db.exec('CREATE TABLE task_video_remote(id TEXT PRIMARY KEY,body TEXT NOT NULL)');
  const shot={id:shotId,kind:'generate',model:'minimax-h3-veda',outputDir:shotId+'-r3'};
  const task={id:'task',sourceWorkspace:root,filmAttempts:[{shotId}],filmProduction:{shots:[shot],scope:{generateShots:[shotId],allowEdit:false}}};
  const directory=join(root,shot.outputDir);
  const authorize=()=>authorizeFilmTool(db,task,{},'video_generate',{config:{model:shot.model},output_dir:directory});
  return {root,directory,authorize};
}

test('a retry can dispatch after the worker saves only this shot’s preflight files',t=>{
  for(const id of ['S02','intro-1']){
    const {directory,authorize}=fixture(t,id);
    authorize(); // Also preserve retries that have not created a directory yet.
    mkdirSync(directory);
    const files=new Map([
      [id+'_generation_input.json','{"duration":4}'],
      [id+'_native_generation_input.json','{"model":"minimax-h3-veda"}'],
      [id+'_verification.md','# Offline validation'],
      [id+'_native_preflight.md','# Native settings'],
    ]);
    for(const [name,contents] of files){writeFileSync(join(directory,name),contents);authorize();}
    assert.deepEqual(readdirSync(directory).sort(),[...files.keys()].sort());
    for(const [name,contents] of files)assert.equal(readFileSync(join(directory,name),'utf8'),contents);
  }
});

test('empty or occupied retry directories and files linked to other paths remain unavailable',t=>{
  const {root,directory,authorize}=fixture(t);
  mkdirSync(directory);
  const rejected=()=>assert.throws(authorize,/invalid_film_retry/);
  rejected();
  writeFileSync(join(directory,'S02_generation_input.json'),'{}');
  for(const name of ['video.mp4','alternate.mp4','generate.json','task.json','.generate.lock','config.json','request.json',
      'reference_uploads.json','unknown.txt','S01_verification.md']){
    const path=join(directory,name);writeFileSync(path,'preserve');
    rejected();assert.equal(readFileSync(path,'utf8'),'preserve');rmSync(path);
  }
  const path=join(directory,'S02_verification.md'),target=join(root,'original');
  writeFileSync(target,'preserve');
  for(const create of [()=>symlinkSync(target,path),()=>symlinkSync(join(root,'absent'),path),()=>linkSync(target,path),()=>mkdirSync(path)]){
    create();rejected();rmSync(path,{recursive:true});
  }
  assert.equal(readFileSync(target,'utf8'),'preserve');
  rmSync(directory,{recursive:true});mkdirSync(join(root,'different'));symlinkSync(join(root,'different'),directory);
  assert.throws(authorize,/film_path_changed/);
});

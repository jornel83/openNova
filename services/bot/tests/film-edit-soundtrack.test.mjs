import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {confirmedFilmTimelineSha,prepareFilmEdit} from '../tasks/film-edit-plan.mjs';
import {stageFilmEditFiles} from '../tasks/film-edit-files.mjs';

test('film soundtrack is project-local, hash-bound, and staged with its original clip at most once',async t=>{
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'film-audio-')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const production={version:'v1',exportPath:'export.mp4',timelinePath:'timeline.json',
    target:{width:40,height:40,duration:1,fps:24},shots:[{id:'A',kind:'local',start:0,end:1}]};
  const task={cwd,filmProduction:production};
  const source={path:'template.mp4',sha256:createHash('sha256').update('test template').digest('hex')};
  writeFileSync(join(cwd,source.path),'test template');
  const recipe={kind:'film_edit_v1',version:'v1',audio:source,
    segments:[{shot:'A',inFrame:0,outFrame:24,source:{path:source.path}}]};
  const save=audio=>writeFileSync(join(cwd,production.timelinePath),JSON.stringify({...recipe,audio}));
  save(source);
  assert.ok(confirmedFilmTimelineSha(task));
  const plan=await prepareFilmEdit(task,production);
  assert.equal(plan.inputs.length,1);
  const dir=join(cwd,'private');mkdirSync(dir);
  const staged=await stageFilmEditFiles(cwd,dir,plan);
  assert.equal(staged.soundtrack,staged.clips[0].path);
  assert.equal(readFileSync(staged.soundtrack,'utf8'),'test template');
  save({path:source.path});
  assert.equal(confirmedFilmTimelineSha(task),null);
  await assert.rejects(prepareFilmEdit(task,production),/film_edit_timeline_invalid/);
  save({...source,path:'../elsewhere.mp4'});
  assert.equal(confirmedFilmTimelineSha(task),null);
  await assert.rejects(prepareFilmEdit(task,production),/film_edit_input_missing:audio/);
  save(source);
  writeFileSync(join(cwd,source.path),'changed template');
  assert.equal(confirmedFilmTimelineSha(task),null);
  await assert.rejects(prepareFilmEdit(task,production),/film_edit_input_changed:audio/);
});

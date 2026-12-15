import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {filmTimelineIdentity,prepareFilmEdit} from '../tasks/film-edit-plan.mjs';

test('a supplemental executable edit is bound to both the old timeline and the selected materials',async t=>{
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'film-recipe-')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const production={version:'test',exportPath:'out.mp4',timelinePath:'timeline.json',
    target:{width:40,height:40,duration:1,fps:24},shots:[{id:'A',kind:'local',start:0,end:1}]};
  const task={cwd,filmProduction:production},path=join(cwd,production.timelinePath),sidecar=path+'.edit.json';
  const base=JSON.stringify({segments:[{shot:'A',inFrame:0,outFrame:24}]});
  writeFileSync(path,base);
  const baseSha=filmTimelineIdentity(task).digest;
  const clip='frame.jpg',sha256=createHash('sha256').update('one').digest('hex');
  const segment={shot:'A',inFrame:0,outFrame:24,source:{path:clip,sha256}};
  const recipe={kind:'film_edit_v1',version:'test',basedOnSha256:baseSha,segments:[segment]};
  const prepare=()=>prepareFilmEdit(task,production);
  await assert.rejects(prepare(),/film_edit_unsupported:A/);
  writeFileSync(sidecar,JSON.stringify(recipe));
  await assert.rejects(prepare(),/film_edit_input_missing:A/);
  writeFileSync(join(cwd,clip),'one');
  const plan=await prepare();
  assert.notEqual(plan.timelineSha256,baseSha);
  assert.equal(plan.inputs[0].sha256,sha256);
  writeFileSync(join(cwd,clip),'two');
  await assert.rejects(prepare(),/film_edit_input_changed:A/);
  writeFileSync(sidecar,JSON.stringify({...recipe,segments:[{...segment,layout:'unsupported'}]}));
  await assert.rejects(prepare(),/film_edit_unsupported:A/);
  writeFileSync(path,base+'\n');
  await assert.rejects(prepare(),/film_edit_timeline_changed/);
});

test('a landscape comparison binds the correct side and privately stages each reused clip once',async t=>{
  const {stageFilmEditFiles}=await import('../tasks/film-edit-files.mjs');
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'film-sides-')));
  t.after(()=>rmSync(cwd,{force:true,recursive:true}));
  const file=join(cwd,'timeline.json');
  const paths=['before.mp4','after.mp4'].map(name=>join(cwd,name));
  paths.forEach((p,i)=>writeFileSync(p,String(i)));
  const shots=['left','right'].map((id,i)=>({id,kind:'generate',fileStatus:'available',
    artifact:{path:paths[i],sha256:createHash('sha256').update(String(i)).digest('hex')}}));
  const production={timelinePath:'timeline.json',exportPath:'sides.mp4',version:'v',target:{width:128,height:72,fps:24,duration:3},
    shots:[...shots,{id:'pair',kind:'local'}]};
  const pair={shot:'pair',inFrame:48,outFrame:72,source:{shotId:'left'},right:{shotId:'right'},leftWidth:48};
  const run=(last=pair)=>{
    writeFileSync(file,JSON.stringify({kind:'film_edit_v1',version:'v',audio:'mute',segments:[
      ...shots.map(({id},i)=>({shot:id,inFrame:i*24,outFrame:i*24+24,source:{shotId:id}})),last]}));
    return prepareFilmEdit({cwd,filmProduction:production},production);
  };
  const plan=await run(),stage=mkdtempSync(join(cwd,'stage-'));
  const {clips}=await stageFilmEditFiles(cwd,stage,plan);
  assert.equal(plan.inputs.length,2);
  assert.equal(clips[2].path,clips[0].path);
  assert.equal(clips[2].right.path,clips[1].path);
  assert.ok(clips[2].right.path.startsWith(stage+'/'));
  assert.equal(clips[2].leftWidth,48);
  for(const extra of [{leftWidth:65},{leftWidth:128},{bottom:pair.right,topHeight:36},{right:null}]){
    await assert.rejects(run({...pair,...extra}),/film_edit_unsupported:pair/);
  }
});

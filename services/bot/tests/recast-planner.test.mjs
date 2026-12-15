import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Readable} from 'node:stream';
import test from 'node:test';
import {Operations} from '../operations.mjs';
import {uploadProjectAsset} from '../projects/assets.mjs';
import {ProjectService} from '../projects/service.mjs';
import {ProjectStore} from '../projects/store.mjs';
import {TaskManager} from '../tasks/manager.mjs';
import {recastStoryboard} from '../tasks/recast-storyboard.mjs';
import {existsSync} from 'node:fs';
import {createRecastPlanTool} from '../tasks/recast-planner.mjs';
import {prepareRecastStoryboard} from '../tasks/recast-preparation.mjs';

test('custom plan stages a bound draft and refuses stale previews, uploads and detached calls',async t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-new-recast-'))), workspace=join(home,'work');
  mkdirSync(workspace);
  const ops=new Operations({home,workspace});
  const tasks=new TaskManager({ops,home,workspace});
  t.after(async()=>{await tasks.close();ops.close();rmSync(home,{recursive:true,force:true});});
  const store=new ProjectStore({ops,home,workspace}),projects=new ProjectService({store,ops});
  const film=store.mutate({action:'create',actionId:'create',name:'滚动镜序',directory:workspace,sceneId:'film',recastMode:'fixed-template'}).result;
  store.select({actionId:'enter-film',projectId:film.id,focus:'work',revision:store.state().revision});
  const expectedProject={projectId:film.id,revision:store.state().revision};
  const image=Buffer.from('89504e470d0a1a0a01020304','hex');
  const mp4=Buffer.from('000000186674797069736f6d00000000','hex');
  const upload=(slot,filename,bytes)=>uploadProjectAsset({projects,requests:{exclusive:fn=>fn()}},
    {projectId:film.id,slot,filename,stream:Readable.from([bytes])});
  await upload('template','ref.mp4',mp4);await upload('before','old.png',image);await upload('after','new.png',image);
  const request={binding:{...expectedProject,focus:'work'}};
  const version='adaptive-'+'1'.repeat(24),dir='analysis/'+version;
  const manifest=join(workspace,'analysis/recast-storyboard.json');
  const firstFrame={path:dir+'/first.png',sha256:createHash('sha256').update(image).digest('hex')};
  const shot={shotId:'later',frameIndex:3,purpose:'wardrobe',portrait:'after'};
  const run=async (selection,extra,script)=>{
    assert.equal(script,'plan_storyboard.py');
    assert.equal(selection.projectId,film.id);
    if(!extra.length)return {stage:'observed'};
    if(!extra.includes('--images-json'))return {stage:'needs_images',shots:[shot]};
    mkdirSync(join(workspace,dir),{recursive:true});
    writeFileSync(join(workspace,firstFrame.path),image);
    const timelinePath=dir+'/timeline.json',target={duration:2,width:90,height:160,fps:24};
    writeFileSync(join(workspace,timelinePath),JSON.stringify({kind:'film_edit_v1',version,firstFrames:{later:firstFrame},
      audio:'mute',segments:[{shot:'later',inFrame:0,outFrame:24,source:{shotId:'later'}},
        {shot:'again',inFrame:24,outFrame:48,source:{shotId:'later'}}]}));
    const shots=[{id:'later',kind:'generate',firstFrame,model:'minimax-h3-veda',outputDir:'exports/'+version+'/shots/later',prompt:'微笑',duration:4},
      {id:'again',kind:'local'}];
    const previews=shots.map(({id})=>({id,path:firstFrame.path}));
    writeFileSync(join(workspace,dir,'storyboard.json'),JSON.stringify({kind:'recast_storyboard_v1',version,target,
      timelinePath,exportPath:'exports/'+version+'/final.mp4',shots,previews}));
    return {stage:'review',version,previews};
  };
  const newPlanner=()=>createRecastPlanTool({projects,tasks,getRequest:()=>request},run)[3];
  let plan=newPlanner();
  const prepare={action:'prepare',shots:[{id:'later',portrait:'after',type:'wardrobe'}]};
  const publish={action:'publish',version};
  await assert.rejects(plan(prepare),/invalid_recast_frame/);
  await prepareRecastStoryboard(tasks,projects,{expectedProject},recastStoryboard,async()=>({stage:'unsupported_template'}));
  request.execution={detached:true};
  await assert.rejects(plan(prepare),/invalid_recast_frame/);
  request.execution={};
  assert.equal((await plan({action:'inspect'})).stage,'observed');
  await assert.rejects(plan({...prepare,model:'other'}),/invalid_recast_plan/);
  await assert.rejects(plan(publish),/recast_draft_missing/);
  let n=0;
  tasks.recastFrame=async (_,s,{check,geometry})=>{
    check();
    assert.deepEqual(s,shot);
    assert.equal(geometry,'video');
    return {stage:++n===1?'pending':'ready',...s};
  };
  assert.equal((await plan(prepare)).stage,'pending');
  assert.equal((await plan(prepare)).stage,'review');
  assert.ok(!existsSync(manifest));
  plan=newPlanner(); // Discard all in-memory drafts before publishing.
  const path=join(workspace,firstFrame.path);
  writeFileSync(path,Buffer.concat([image,Buffer.from('change')]));
  await assert.rejects(plan(publish),/film_first_frame_changed/);
  writeFileSync(path,image);
  assert.equal((await plan(publish)).stage,'ready');
  assert.equal((await plan(publish)).stage,'ready');
  const board=await recastStoryboard(tasks,projects,{expectedProject});
  assert.deepEqual(board.generateShots,['later']);
  assert.deepEqual(board.previews[1].reused,['later']);
  await upload('after','updated.png',image);
  await assert.rejects(plan(publish),/invalid_recast_frame/);
  assert.equal(ops.db.prepare('SELECT count(*) AS n FROM background_task').get().n,0);
});

test('only a confirmed, matching edition offers template structure without project content',async t=>{
  const {confirmedLayout,previousLayout,stageLayout}=await import('../tasks/recast-layouts.mjs');
  const {DatabaseSync}=await import('node:sqlite');
  const home=mkdtempSync(join(tmpdir(),'recast-layout-'));
  t.after(()=>rmSync(home,{force:true,recursive:true}));
  const db=new DatabaseSync(':memory:'),tasks={db,home};
  t.after(()=>db.close());
  db.exec('CREATE TABLE background_task (body TEXT NOT NULL)');
  const signature='b'.repeat(64);
  stageLayout(tasks,'film','candidate',signature,[{id:'private',type:'wardrobe',endFrame:14,
    label:'name',caption:'private',portrait:'after',motion:'expression',frameIndex:4,independent:true},
    {type:'compare',layout:'side',endFrame:50,first:'private',second:'before'}]);
  assert.equal(previousLayout(tasks,signature),undefined);
  assert.deepEqual(confirmedLayout(tasks,'another','candidate'),{});
  assert.deepEqual(confirmedLayout(tasks,'film','other'),{});
  db.prepare('INSERT INTO background_task VALUES(?)').run(JSON.stringify({
    recastStoryboard:confirmedLayout({db,home},'film','candidate')}));
  assert.deepEqual(previousLayout(tasks,signature),[{type:'portrait',endFrame:14,frameIndex:4,independent:true},
    {type:'compare',layout:'side',endFrame:50}]);
  assert.equal(previousLayout(tasks,'e'.repeat(64)),undefined);
});

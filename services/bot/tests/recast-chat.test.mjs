import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createControls} from '../controls.mjs';
import {assertRecastChatAllowed,trackDispatch,recastContext} from '../tasks/recast-session.mjs';
import {revisionFlights} from '../tasks/recast-preparation.mjs';
import {isRecastProductionBusy,recastProgress} from '../recast-activity.mjs';

function fixture(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE background_task(id TEXT PRIMARY KEY,body TEXT NOT NULL)');
  const set=(status,projectId='p',recastStoryboard={})=>db.prepare('INSERT OR REPLACE INTO background_task VALUES(?,?)')
    .run('current',JSON.stringify({status,projectId,recastStoryboard}));
  const state={focus:'work',projectId:'p',revision:1};
  const projects={state:()=>state,store:{get:id=>({id,sceneId:'film',recastMode:'fixed-template'})},
    validateExpected:expected=>({...state,...expected})};
  const accepted=[];
  const tasks={db};
  const control=createControls({tasks,projects,ops:{request(){throw Error('unknown_id');}},
    requests:{submit:id=>accepted.push(id)}});
  const ask=(id,extra={})=>control('/ask',{expectedProject:{projectId:'p',revision:1},id,webClient:true,projectScoped:true,text:'继续',...extra});
  return {set,state,projects,tasks,accepted,ask};
}

test('busy recast refuses chat before staging or scheduling, only in its own project',async t=>{
  const {ask,set,accepted}=fixture(t);
  for(const status of ['queued','blocked','running','waiting_event','pausing','cancelling']){
    set(status);
    assert.equal(isRecastProductionBusy({production:{taskStatus:status}}),true);
    await assert.rejects(ask(status),/recast_production_busy/);
    await assert.rejects(ask(status+'-file',{imageIds:['unused']}),/recast_production_busy/);
  }
  assert.deepEqual(accepted,[]);
  await ask('elsewhere',{expectedProject:{projectId:'elsewhere',revision:2}});
  set('running','p',null);
  await ask('unrelated');
  for(const status of ['paused','cancelled','failed','completed']){
    set(status);
    assert.equal(isRecastProductionBusy({production:{taskStatus:status}}),false);
    await ask(status);
  }
  assert.deepEqual(accepted,['elsewhere','unrelated','paused','cancelled','failed','completed']);
});

test('initial dispatch, overlapping attempts and image revisions protect the full wait and release after errors',async t=>{
  const {ask,tasks,projects,state,accepted}=fixture(t);
  const gate=Promise.withResolvers();
  const inflight=trackDispatch(tasks,'p','confirm',()=>gate.promise);
  await assert.rejects(trackDispatch(tasks,'p','confirm',async()=>{throw Error('preflight');}),/preflight/);
  await assert.rejects(ask('early'),/recast_production_busy/);
  gate.resolve();await inflight;
  revisionFlights(projects).set('p',{});
  assert.throws(()=>assertRecastChatAllowed(tasks,projects,state),/recast_production_busy/);
  await assert.rejects(ask('during'),/recast_production_busy/);
  revisionFlights(projects).delete('p');
  await ask('review');
  assert.deepEqual(accepted,['review']);
});

test('model status counts verified shots and omits private control identifiers and sources',async t=>{
  const {tasks,projects}=fixture(t);
  const board={projectId:'p',stage:'preparing',imagePhase:'running',controlId:'private',shotId:'S04',
    shotIds:['S02','S04','S05','S06'],completed:1,feedback:'private',path:'/private'};
  const context=await recastContext(tasks,projects,'p',async()=>board);
  assert.equal(context.progress.total,4);
  assert.equal(context.progress.completed,1);
  assert.match(context.progress.label,/Spark/);
  assert.equal(context.progress.busy,true);
  assert.doesNotMatch(JSON.stringify(context),/private/);
  assert.equal(await recastContext(tasks,projects,'other',async()=>board),undefined);
  const progress=recastProgress({production:{taskStatus:'waiting_event',shots:[
    {kind:'generate',id:'S01',status:'succeeded',fileStatus:'available'},
    {kind:'generate',id:'S02',status:'succeeded',fileStatus:'missing'},
    {kind:'local',id:'S03',status:'succeeded',fileStatus:'available'}]}});
  assert.equal(progress.total,2);
  assert.equal(progress.completed,1);
  assert.equal(progress.busy,true);
});

test('the current shot determines the method displayed to both chat and workbench',()=>{
  const production={taskStatus:'running',shots:[
    {kind:'generate',id:'a',route:'local',status:'planned'},
    {kind:'generate',id:'b',route:'hybrid',status:'planned'},
    {kind:'generate',id:'c',route:'veda',status:'planned'},
    {kind:'generate',id:'legacy',status:'planned'}]};
  const current=shotId=>recastProgress({production:{...production,progress:{shotId}}});
  assert.doesNotMatch(current('a').model,/Spark|Veda/);
  assert.match(current('a').model,/本地/);
  assert.match(current('b').model,/Veda.*本地叠加/);
  assert.match(current('c').model,/Veda/);
  assert.equal(current('legacy').model,'MiniMax H3 Veda');
});

test('the assistant points to the available revision action without exposing draft notes',async t=>{
  const {tasks,projects}=fixture(t);
  const board={projectId:'p',stage:'started',canCreateEdition:true,production:{taskStatus:'completed',shots:[]}};
  const current=async fields=>recastContext(tasks,projects,'p',async()=>({...board,...fields}));
  assert.equal((await current({})).edition.action,'创建修订版');
  assert.equal((await current({stage:'ready',production:undefined,previews:[],generateShots:[]})).edition.action,'调整修订版');
  const failed=await current({editionRequest:{stage:'failed',feedback:'private'}});
  assert.equal(failed.edition.action,'继续修订');
  assert.doesNotMatch(JSON.stringify(failed),/private/);
  assert.equal((await current({editionRequest:{stage:'revising'}})).edition,undefined);
  assert.equal((await current({canCreateEdition:false})).edition,undefined);
});

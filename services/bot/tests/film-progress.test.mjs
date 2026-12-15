import assert from 'node:assert/strict';
import test from 'node:test';
import {filmProgress} from '../tasks/film-progress.mjs';

const sha256='a'.repeat(64);
const scope={allowEdit:false,generateShots:[]};
const accepted={id:'S01',kind:'generate',status:'succeeded',fileStatus:'available',artifact:{sha256},review:{status:'accepted',sha256}};
const retry={id:'S02',kind:'generate',status:'planned',previousAttempts:[{recordId:'old'}]};
const current=(changes={},evidence={})=>filmProgress({shots:[accepted],taskStatus:'completed',scope,...changes},{editPlan:'ready',canResume:true,...evidence});

test('the current attempt determines planning, monitoring and review even when earlier samples were accepted',()=>{
  const shot=(s,e={})=>current({shots:[accepted,{...retry,...s}],scope:{...scope,generateShots:['S02']},...e});
  let p=shot({});
  assert.equal(p.phase,'redo_planned');assert.equal(p.shotId,'S02');assert.equal(p.canRequestEdit,false);
  assert.deepEqual(p.acceptedShotIds,['S01']);assert.deepEqual(p.reviewShotIds,[]);
  assert.equal(shot({previousAttempts:[]}).phase,'generation_planned');
  assert.equal(shot({status:'running',following:true}).phase,'generating');
  assert.match(shot({status:'unknown',following:true}).summary,/原任务/);
  assert.equal(shot({status:'unknown',following:false}).phase,'generation_attention');
  assert.equal(shot({status:'pending',following:true,waitingTimedOut:true}).phase,'generation_attention');
  assert.match(shot({status:'failed'}).summary,/失败/);
  assert.match(shot({status:'succeeded'}).summary,/本地文件/);
  p=shot({status:'succeeded',fileStatus:'available',artifact:{sha256}});
  assert.equal(p.phase,'review_shots');assert.deepEqual(p.reviewShotIds,['S02']);
  p=shot({status:'succeeded',fileStatus:'available',artifact:{sha256},review:{status:'accepted',sha256}});
  assert.equal(p.phase,'awaiting_edit');assert.deepEqual(p.acceptedShotIds,['S01','S02']);assert.equal(p.canRequestEdit,true);
  p=shot({status:'succeeded',fileStatus:'changed',artifact:{sha256},review:{status:'accepted',sha256}});
  assert.equal(p.phase,'file_attention');assert.deepEqual(p.acceptedShotIds,['S01']);assert.equal(p.canRequestEdit,false);
});

test('only an actual current edit action reports active editing and unsafe resume is not offered',()=>{
  const edit=(changes={},ctx={})=>current({scope:{...scope,allowEdit:true},taskStatus:'running',...changes},{canResume:false,...ctx});
  assert.equal(edit().phase,'edit_authorized');
  assert.equal(edit({}, {editAction:{status:'running'}}).phase,'editing');
  assert.equal(edit({taskStatus:'failed'}, {editAction:{status:'settled'},canResume:true}).canRequestEdit,true);
  assert.equal(edit({taskStatus:'interrupted'}).phase,'edit_attention');
  for(const state of ['occupied','unavailable']){
    const p=edit({taskStatus:'failed'},{editPlan:state,canResume:true});
    assert.equal(p.phase,'file_attention');assert.equal(p.canRequestEdit,false);
  }
  assert.equal(current({}, {editPlan:'incomplete'}).canRequestEdit,false);
});

test('hiding an edition requires a current, available export accepted by digest',()=>{
  const output={sha256,review:{status:'accepted',sha256}};
  assert.equal(current({output,outputStatus:'available'}).hideFromDock,true);
  const unreviewed=current({output:{sha256},outputStatus:'available',taskStatus:'failed'});
  assert.equal(unreviewed.phase,'review_export');assert.equal(unreviewed.hideFromDock,false);
  assert.equal(current({output:{...output,review:{status:'accepted',sha256:'old'}},outputStatus:'available'}).hideFromDock,false);
  for(const outputStatus of ['missing','mismatch','unverified','changed']){
    const p=current({output,outputStatus});
    assert.equal(p.phase,'file_attention');assert.equal(p.hideFromDock,false);assert.equal(p.canRequestEdit,outputStatus==='missing');
  }
  const stale={output,outputStatus:'outdated'};
  assert.equal(current(stale).phase,'edit_attention');assert.equal(current(stale).canRequestEdit,false);
  assert.match(current(stale).summary,/在项目对话中.*另建制作版本/);
  assert.equal(current({...stale,shots:[retry],scope:{...scope,generateShots:['S02']}}).phase,'redo_planned');
  assert.equal(current({...stale,shots:[{...accepted,review:undefined}]}).phase,'review_shots');
});

test('queued, checking, rendering and recoverable errors reflect the current local dispatch',()=>{
  const run={composeReceipt:{runId:'r2'},scope:{allowEdit:true,generateShots:[]}};
  assert.equal(current({...run,taskStatus:'queued'},{canResume:false}).phase,'edit_queued');
  assert.equal(current({...run,taskStatus:'running'},{canResume:false}).phase,'edit_preparing');
  assert.equal(current({...run,taskStatus:'running'},{canResume:false,editAction:{status:'running'}}).phase,'editing');
  const failure=current({...run,taskStatus:'failed',error:'film_edit_input_missing:S03'});
  assert.equal(failure.phase,'edit_attention');assert.equal(failure.canRequestEdit,true);
  assert.match(failure.summary,/S03 .*缺少本地素材/);
  assert.equal(current({...run,outputStatus:'available',output:{sha256}}).phase,'review_export');
});

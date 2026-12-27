import assert from 'node:assert/strict';
import test from 'node:test';
import {locateRepair,repairProposal,compositionCheck,validateActions,verifyComposition} from '../projects/short-video-repair.mjs';

const shots=[3,2,3,3,3,2,3,3,2,2,2,2].map((seconds,i)=>({seconds,media:'old-'+i,method:'h3'}));
const locate=(s,f)=>locateRepair(shots,s,f).map(t=>[t.index+1,t.from,t.to]);

test('26.1227.94: bound explicit, ordinal and paused-frame targets to half-open intervals',()=>{
  assert.deepEqual(locate('第 22 秒的字幕'),[[8,21,22]]);
  assert.deepEqual(locate('第 4、8 镜的字幕'),[[4,8,11],[8,19,22]]);
  assert.deepEqual(locate('21–21.67 秒重复'),[[8,21,21.67]]);
  assert.deepEqual(locate('第八镜画面重复'),[[8,19,22]]);
  assert.deepEqual(locate('第 8 镜在 22.000 秒'),[]);
  assert.deepEqual(locate('第 99 镜的字幕'),[]);
  assert.deepEqual(locate('播放到 22.000 画面叠字'),[[9,22,22.6]]);
  assert.deepEqual(locate('00:22.000 字卡'),[[9,22,22.6]]);
  assert.deepEqual(locate('这一帧叠字',{time:21.999}),[[8,21.599,22]]);
  assert.deepEqual(locate('这一帧叠字',{time:22}),[[9,22,22.6]]);
  assert.throws(()=>locateRepair(shots,'',null,{index:7,from:21,to:22.01}),/short_video_invalid/);
});

function sample(){
  const board={shots:structuredClone(shots)},brief={ratio:'9:16',quality:720};
  const v={board:structuredClone(board),brief,fps:24,number:4,seconds:30,captions:false,music:false,video:'v4'};
  const w={currentVersion:4,board,brief,versions:[v],music:false,captions:false,fps:24,
    assets:{'old-7':{sha256:'old'},fresh:{sha256:'fresh'},raw:{sha256:'raw'}},
    receipts:{fresh:{requestId:'fresh',video:{taskId:'new'},artifact:{sha256:'fresh'}}}};
  const task={method:'redo',index:7,from:21,to:22,start:19,end:22};
  return {w,repair:{base:4,tasks:[task]}};
}

test('verify the selected master, preview, task and request before accepting a generated take',()=>{
  const {w,repair}=sample();
  const s=w.board.shots[7];
  s.title='改个名字';
  assert.throws(()=>compositionCheck(w,repair),/short_video_no_change/);
  s.media='fresh';
  const check=compositionCheck(w,repair);
  assert.doesNotThrow(()=>validateActions(w,check));
  s.raw=w.assets.fresh.raw='raw';
  w.receipts.fresh.master={sha256:'raw'};
  assert.doesNotThrow(()=>validateActions(w,check));
  for(const tamper of [
    x=>delete x.receipts.fresh,
    x=>x.receipts.fresh.requestId='unrelated',
    x=>x.receipts.fresh.artifact.sha256='other',
    x=>x.receipts.fresh.master.sha256='other',
    x=>x.assets.raw.sha256=x.receipts.fresh.master.sha256='old',
    x=>x.receipts.stale={video:{taskId:'new'}},
    x=>delete x.board.shots[7].raw,
  ]){
    const bad=structuredClone(w);tamper(bad);
    assert.throws(()=>validateActions(bad,check),/short_video_repair_receipt/);
  }
  w.board.shots[8].pitchRatio=1.1;
  assert.throws(()=>compositionCheck(w,repair),/short_video_repair_scope/);
});

test('a visual change with the wrong encoder decision or changed adjacent frame cannot clear a repair',async()=>{
  const {w,repair}=sample();
  w.board.shots[7].media='fresh';
  const check=compositionCheck(w,repair);
  const verify=(asset,adjacent=false)=>verifyComposition(w,{get:id=>({id})},{id:'v5'},check,async({samples})=>{
    const results=samples.map(({after})=>({changed:adjacent||after>=21&&after<22,beforeRegions:[{}],afterRegions:[]}));
    return {results};
  },undefined,{7:{picture:[{asset}]}});
  assert.equal((await verify('fresh')).status,'cleared');
  assert.equal((await verify('stale')).status,'unresolved');
  assert.equal((await verify('fresh',true)).status,'review');
});

// Valid bands on every inspected shot make unsafe targets immediately executable.
// Neighbouring shots may be sampled for comparison but must never acquire repairs.
async function suspectPlan(request,options={}){
  const {w}=sample(),original=structuredClone(w);
  const plan=await repairProposal(w,{get:id=>({id,path:id})},{request,...options},
    async()=>({status:'suspect',regions:[{x:.25,y:.68,w:.5,h:.1}]}));
  assert.deepEqual(w,original);
  return plan;
}

test('repair scope: apply removal only to the requested shots and keep explicit protected neighbours',async()=>{
  for(const [request,expected] of [
    ['只去掉第8镜重复字幕，不要改第9镜',[[8,19,22]]],
    ['只修改第8镜的重复字幕，第4镜保持不变',[[8,19,22]]],
    ['不要动第4镜，第8镜去掉重复字幕，第9镜保留',[[8,19,22]]],
    ['第4、8镜的重复字幕去掉，第9镜保持原样',[[4,8,11],[8,19,22]]],
    ['第4镜和第8镜的重复字幕去掉，原声保持不变',[[4,8,11],[8,19,22]]],
    ['第八至第九镜去掉字幕，第一到第四镜不做修改',[[8,19,22],[9,22,24]]],
    ['只去掉第8镜的重复字幕，第9镜不做任何修改',[[8,19,22]]],
    ['00:21-00:22秒的重复字幕去除',[[8,21,22]]],
    ['00:21.000到00:21.670秒去掉字幕',[[8,21,21.67]]],
    ['去掉21.00秒至21.67秒的字幕，22秒以后画面保持不变',[[8,21,21.67]]],
    ['第22秒去掉字幕，00:22后别动',[[8,21,22]]],
    ['去掉00:22.000秒的字幕，保留第8镜',[[9,22,22.6]]],
    ['00：21.000—00：22.500 的重复字幕去掉',[[8,21,22],[9,22,22.5]]],
  ]){
    const p=await suspectPlan(request);
    assert.equal(p.repair.blocked,false,request);
    assert.deepEqual(p.repair.tasks.map(t=>[t.index+1,t.from,t.to]),expected,request);
    assert.deepEqual(p.shots.flatMap((s,i)=>s.textRepair?[i+1]:[]),expected.map(([n])=>n),request);
    assert.deepEqual(p.changed,[]);assert.equal(p.pickups,undefined);
    for(const t of p.repair.tasks){
      assert.equal(t.method,'local');
      const [r]=p.shots[t.index].textRepair.regions;
      assert.equal(r.start,+(t.from-t.start).toFixed(4));assert.equal(r.end,+(t.to-t.start).toFixed(4));
    }
  }
});

test('repair scope: negatives, contradictory scopes, ambiguous alternatives and invalid clocks cannot authorize edits',async()=>{
  for(const request of [
    '第8镜不要去掉字幕','第8镜不要删重复字幕','别删第8镜字幕','保持第八镜字幕不变','第8镜字幕重复，但不要去掉',
    '第8镜或第9镜去掉字幕','去掉第8镜字幕，第8镜保持不变','去掉第8镜的字幕，21.5秒以后的画面不要改',
    '去掉00:21.000–00:22.200的字幕，不要改第9镜','00:21到00:22秒字幕重复，第22秒不动',
    '去掉21秒到22秒的字幕，21.3秒到21.5秒也去掉','去掉00:60-00:22的字幕','去掉00:22-00:21秒的字幕',
    '去掉第8镜00:22.000的字幕','第8镜的字幕不要动，第9镜也要保持原样',
    '去掉第8镜字幕，保留第7镜至第9镜','第8镜的字幕没有重复','第8镜不许删除字幕',
  ]){
    const p=await suspectPlan(request,{feedback:{frame:{time:21.2}}});
    assert.equal(p.repair.blocked,true,request);
    assert.deepEqual(p.repair.tasks,[],request);
    assert.deepEqual(p.shots,shots,request);
    assert.deepEqual(p.changed,[]);assert.equal(p.pickups,undefined);
  }
  const selection={index:7,from:21,to:21.67};
  const selected=await suspectPlan('第8镜或第9镜去掉字幕',{selection,strategy:'local'});
  assert.deepEqual(selected.repair.tasks.map(t=>t.index),[7]);
  assert.equal(selected.repair.blocked,false);
  const forbidden=await suspectPlan('第9镜去掉字幕，第8镜保持原样',{selection,strategy:'redo'});
  assert.equal(forbidden.repair.blocked,true);
  assert.deepEqual(forbidden.changed,[]);
  const partial='21.00秒至21.67秒去掉重复字幕，21.7秒以后画面不动';
  const redo=await suspectPlan(partial,{strategy:'redo'});
  assert.equal(redo.repair.blocked,true);assert.deepEqual(redo.changed,[]);
  assert.match(redo.repair.tasks[0].reason,/保留/);
  const local=await suspectPlan(partial,{strategy:'local'});
  assert.equal(local.repair.blocked,false);
  assert.deepEqual(local.repair.tasks.map(t=>[t.index,t.from,t.to]),[[7,21,21.67]]);
});

test('repair scope: exclusion language does not turn a neutral observation into a removal command',async()=>{
  const p=await suspectPlan('第8镜的字幕，不要删除第9镜的字幕');
  assert.equal(p.repair.blocked,true);
  assert.deepEqual(p.shots,shots);
  assert.deepEqual(p.changed,[]);assert.equal(p.pickups,undefined);
});

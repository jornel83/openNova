import assert from 'node:assert/strict';
import test from 'node:test';
import {locateRepair,compositionCheck,validateActions,verifyComposition} from '../projects/short-video-repair.mjs';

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

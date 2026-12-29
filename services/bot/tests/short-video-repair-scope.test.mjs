import assert from 'node:assert/strict';
import test from 'node:test';
import {locateRepair,repairProposal} from '../projects/short-video-repair.mjs';

const shots=[3,2,3,3,3,2,3,3,2,2,2,2].map((seconds,index)=>({
  seconds,media:'shot-'+index,method:'h3',prompt:'锅中豆腐',dialogue:'',
}));
const old={index:7,from:21,to:21.67};
const ninth='第 9 镜，去掉重复字幕。';
const locate=(selection,request=selection.request,frame)=>locateRepair(shots,request,frame,selection)
  .map(({index,from,to})=>[index+1,from,to]);

test('edited suggestion: a request without coordinates resolves the new shot and time from text',()=>{
  const fields={request:ninth,strategy:'auto'};
  assert.deepEqual(locate(fields),[[9,22,24]]);
  assert.deepEqual(locate({...fields,index:undefined,from:undefined,to:undefined},ninth,{time:21.4}),[[9,22,24]]);
  assert.deepEqual(locate({request:'第 9 镜，22–22.67 秒，去掉重复字幕。'}),[[9,22,22.67]]);
  assert.deepEqual(locate({request:'去掉重复字幕。'}),[]);
  assert.deepEqual(locate({},'这一帧的字幕重复了',{time:22}),[[9,22,22.6]]);
});

test('edited suggestion: partial, null, invalid or out-of-shot coordinates are never treated as free text',()=>{
  for(const fields of [
    {index:7},{from:21},{to:21.67},{from:21,to:21.67},{index:null},{from:null},{to:null},
    {...old,index:null},{...old,from:null},{...old,to:null},{...old,index:'7'},{...old,from:'21'},
    {...old,to:22.01},{...old,from:21.67},{...old,index:8},{...old,index:99},{...old,to:NaN},
  ])assert.throws(()=>locate({...fields,request:ninth}),/short_video_invalid/);
});

test('edited suggestion: stale coordinates block all repair strategies before inspection, including paid retakes',async()=>{
  const board={shots},w={board,versions:[{number:4,board}],currentVersion:4,fps:24};
  const unexpected=()=>assert.fail('conflicting targets must not inspect media or schedule a repair');
  for(const request of [
    ninth,'镜头九的字幕去掉','第9镜，21–21.67 秒，去掉重复字幕','第8镜，19–20秒，去掉重复字幕',
    '去掉 22.000 秒的重复字幕','00:21.300–00:21.500 去掉重复字幕','第4镜或第9镜去掉字幕',
    '保留第8镜，去掉第9镜的字幕','第99镜的重复字幕去掉',
  ])for(const strategy of ['auto','local','post','pickup','redo']){
    const p=await repairProposal(w,{get:unexpected},{request,selection:old,strategy},unexpected);
    assert.ok(p.repair.blocked,request);
    assert.deepEqual(p.repair.tasks,[]);
    assert.deepEqual(p.shots,shots);
    assert.deepEqual(p.changed,[]);
    assert.equal(p.pickups,undefined);
  }
});

test('edited suggestion: matching coordinates, a narrower selection and explicit disambiguation stay usable',()=>{
  for(const request of [
    '第 8 镜，21–21.67 秒，去掉重复字幕。','第八镜的重复字幕去掉','第22秒重复字幕去掉',
    '去掉第8镜或第9镜的重复字幕','检查并移除重复字幕',
  ])assert.deepEqual(locate(old,request),[[8,21,21.67]],request);
});

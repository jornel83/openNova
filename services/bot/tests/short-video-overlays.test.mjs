import assert from 'node:assert/strict';
import test from 'node:test';
import {normalizeOverlays,activeOverlays,sidecarOverlays,hasOverlays,recordWindowReview,
  reviewedWindows,pendingWindowReviews,carryWindowReviews} from '../projects/short-video-overlays.mjs';

const shot={seconds:3,dialogue:'放入豆腐'};
const row={kind:'title',text:'第三步',start:0,end:3};

test('only bounded post-production cues can be rendered',()=>{
  const normalized=normalizeOverlays([{...row,action:'redo',file:'/tmp/not-media'}],3);
  assert.deepEqual(normalized,[{...row,position:'top',enabled:true}]);
  for(const data of [null,{},[null],new Array(1),Array(33).fill(row),Array(9).fill({...row,text:'好'.repeat(500)})])
    assert.throws(()=>normalizeOverlays(data,3),/short_video_invalid/);
  for(const bad of [{start:-.1},{end:3.04},{end:.01},{end:0},{end:Infinity},{start:'0'},
      {position:'{\\pos(0,0)}'},{enabled:1},{kind:'layer'},{text:'x\0'},{text:' '},{text:'一'.repeat(501)}])
    assert.throws(()=>normalizeOverlays([{...row,...bad}],3),/short_video_invalid/);
});

test('legacy speech timing and subtitle overrides are preserved, locked originals are untouched',()=>{
  const timed={...shot,locked:true,audit:{cues:[{text:'放入',start:0,end:1},{text:'豆腐',start:1.5,end:3}]}};
  const before=structuredClone(timed);
  assert.deepEqual(activeOverlays(timed,true).map(({text,start,end})=>[text,start,end]),[['放入',0,1],['豆腐',1.5,3]]);
  assert.deepEqual(activeOverlays({...timed,subtitle:'换个说法'},true).map(r=>r.text),['换个说法']);
  assert.deepEqual(activeOverlays({...timed,subtitle:''},true),[]);
  assert.deepEqual(activeOverlays({...timed,overlays:[{...row,kind:'dialogue',enabled:false}]},true),[]);
  assert.equal(hasOverlays([timed],false),false);
  assert.equal(hasOverlays([{...timed,overlays:[row]}],false),true);
  assert.deepEqual(timed,before);
});

test('do not burn duplicate captions or place any layer over unreviewed embedded text',()=>{
  const duplicate={...shot,overlays:[{...row,kind:'teaching',text:'放入 豆腐',start:1,end:2}]};
  assert.deepEqual(activeOverlays(duplicate,true).map(r=>[r.start,r.end]),[[0,1],[1,2],[2,3]]);
  const source={...shot,overlays:[row],audit:{burnIn:true,captionCandidates:[{start:2,end:2.67}]}};
  for(const s of [source,{...source,suppressBurn:true},{...source,audit:{...source.audit,burnIn:false}}]){
    const actual=activeOverlays(s,true);
    assert.equal(actual.length,4);
    assert.ok(actual.every(r=>r.end<=2||r.start>=2.67));
    assert.equal(sidecarOverlays(s).length,2);
  }
  assert.deepEqual(activeOverlays({...source,useEmbedded:true},true),[]);
  assert.equal(activeOverlays({...source,useEmbedded:false},true).length,2);
  assert.equal(activeOverlays({...source,audit:{burnIn:true}},true).length,0);
  assert.equal(activeOverlays({...source,timingPlan:{ranges:[]}},true).length,0);
  assert.equal(activeOverlays({...source,audit:{embeddedText:'suspect'}},true).length,0);
  assert.equal(activeOverlays({...source,audit:{physicalText:true}},true).length,2);
});

test('narration is present once, measured cues and manual overrides take precedence',()=>{
  const voiced={...shot,narration:'轻轻推动'};
  const rows=s=>activeOverlays(s,true).map(r=>[r.text,r.start,r.end]);
  assert.deepEqual(rows(voiced),[['放入豆腐',0,1.5],['轻轻推动',1.5,3]]);
  assert.deepEqual(rows({...voiced,dialogue:''}),[['轻轻推动',0,3]]);
  assert.deepEqual(rows({...voiced,narration:shot.dialogue}),[['放入豆腐',0,3]]);
  assert.deepEqual(rows({...voiced,subtitle:'自定台词'}),[['自定台词',0,3]]);
  assert.deepEqual(rows({...voiced,audit:{cues:[{start:.3,end:2.8,text:'放入豆腐轻轻推动'}]}}),[['放入豆腐轻轻推动',.3,2.8]]);
});

test('only the covered rectangle and portion of time are cleared for new captions',()=>{
  const band={x:.2,y:.61,w:.5,h:.07,start:1,end:2.9};
  const subject={seconds:3,media:'clip',overlays:[{kind:'teaching',text:'加豆腐',start:0,end:3}],
    audit:{burnIn:true,captionCandidates:[band,{...band,y:.76,start:1.8,end:2.1}]},
    textRepair:{media:'clip',regions:[{...band,start:1.5,end:2.4}]}};
  assert.deepEqual(activeOverlays(subject,false).map(r=>[r.start,r.end]),[[0,1],[1.5,1.8],[2.1,2.4],[2.9,3]]);
  subject.textRepair.media='old';
  assert.deepEqual(activeOverlays(subject,false).map(r=>[r.start,r.end]),[[0,1],[2.9,3]]);
});

test('a narrow positive review outranks full-shot clear only within its own window and confirmed region',()=>{
  const band={x:.2,y:.68,w:.5,h:.08,start:3,end:3.67};
  const second={...band,y:.81};
  const subject={seconds:3,media:'clip',overlays:[row],audit:{offset:1,embeddedText:'clear',physicalText:true,
    windowStart:2,windowEnd:2.67,windowReview:{status:'failed',checked:true,embeddedText:'present',
      duplicates:true,regions:[band,second]}}};
  const visible=()=>activeOverlays(subject,false).map(r=>[r.start,r.end]);
  assert.deepEqual(visible(),[[0,2],[2.67,3]]);
  subject.textRepair={media:'clip',regions:[{...band,start:2,end:2.67}]};
  assert.deepEqual(visible(),[[0,2],[2.67,3]]);
  subject.textRepair.regions.push({...second,start:2,end:2.67});
  assert.deepEqual(visible(),[[0,3]]);
  subject.audit.windowReview.regions=[];
  assert.deepEqual(visible(),[[0,2],[2.67,3]]);
  // A window is not a replacement for inspection of a newly inserted shot.
  subject.insert={media:'other'};
  assert.deepEqual(visible(),[[0,3]]);
});

test('hold all conflicting intervals across a legacy load, other reviews and repairs, bound to one cut',()=>{
  const band={x:.15,y:.72,w:.6,h:.07,start:3,end:3.67};
  const risk={checked:true,status:'failed',embeddedText:'present',regions:[band]};
  const ok={checked:true,status:'passed',embeddedText:'clear',regions:[]};
  const s={media:'clip',raw:'raw',seconds:3,overlays:[row],audit:{offset:1,sourceDuration:5,
    windowStart:2,windowEnd:2.67,windowReview:risk}};
  const visible=()=>activeOverlays(s,false).map(r=>[r.start,r.end]);
  const inspect=(start,end,result)=>recordWindowReview(s,{start,end},result);
  inspect(0,1,ok);
  assert.deepEqual(visible(),[[0,2],[2.67,3]]);
  inspect(0,1,{...risk,regions:[]});
  inspect(0,3,ok);
  inspect(1,2,ok);
  s.audit=structuredClone(s.audit);
  assert.equal(pendingWindowReviews(s).length,2);
  assert.deepEqual(visible(),[[1,2],[2.67,3]]);
  const next={audioStart:1,audioEnd:4,offset:1,sourceDuration:5};
  carryWindowReviews(s,next);s.audit=next;
  assert.equal(reviewedWindows(s).length,2);
  for(const change of [{media:'new'},{raw:'new'},{seconds:4},{manualOffset:true,offset:.5},
    {audit:{...next,audioStart:1.1}},{audit:{...next,audioEnd:4.5}},{timingPlan:{}}])
    assert.deepEqual(reviewedWindows({...s,...change}),[]);
  s.textRepair={media:s.media,regions:[{...band,start:2,end:2.67}]};
  assert.deepEqual(visible(),[[1,3]]);
  assert.deepEqual(pendingWindowReviews(s).map(e=>e.start),[0]);
  inspect(0,1,ok);
  assert.deepEqual(visible(),[[0,3]]);
  delete s.textRepair;
  assert.deepEqual(visible(),[[0,2],[2.67,3]]);
  inspect(2,2.67,ok);
  assert.deepEqual(visible(),[[0,3]]);
});

test('partial or inconclusive evidence cannot authorize another overlay or a guessed repair',()=>{
  const s={seconds:3,media:'clip',overlays:[row],audit:{visualChecked:true,embeddedText:'clear'}};
  const scope={start:2,end:2.67};
  const review={checked:false,partial:true,status:'uncertain',duplicates:true,cells:[3,4],embeddedText:'unknown',
    regions:[{...scope,x:.1,y:.7,w:.65,h:.1}]};
  s.textRepair={media:s.media,regions:review.regions};
  recordWindowReview(s,scope,review);
  assert.deepEqual(reviewedWindows(s),[scope]);
  recordWindowReview(s,{start:0,end:2},{checked:true,status:'passed',embeddedText:'clear'});
  assert.deepEqual(pendingWindowReviews(s)[0].review.cells,[3,4]);
  assert.deepEqual(activeOverlays(s,false).map(r=>[r.start,r.end]),[[0,2],[2.67,3]]);
});

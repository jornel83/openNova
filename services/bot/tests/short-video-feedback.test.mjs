import assert from 'node:assert/strict';
import test from 'node:test';
import {chatFeedback,editFeedback,shotSeconds} from '../projects/short-video-feedback.mjs';
import {planShortVideo} from '../projects/short-video-plan.mjs';

const projectId='mapo',revision=5;
const ref={revision,version:1,video:'review',time:2,shotIndex:1,imageIndex:0};
const images=[{projectId}];
const invalid=/short_video_feedback_invalid/;
const changed=/short_video_changed/;
function workflow(){
  const brief={ratio:'9:16',quality:720,topic:'麻婆豆腐 https://example.org/note?xsec_token=hidden1'};
  const board={looks:{role:{name:'小蓝',description:'精灵耳 /中文素材/hidden2.png',image:'hidden3'}},shots:[
    {title:'开场',seconds:2,prompt:'推近 api_key=hidden4',dialogue:'开饭了',media:'hidden5'},
    {title:'特写',seconds:3,prompt:'锅边',dialogue:'好辣',media:'hidden6',
      audit:{transcriptMatched:false,burnIn:true,warnings:['对白可能不完整'],missing:['撒葱'],path:'/tmp/hidden7'}},
  ]};
  return {projectId,revision,brief,board,currentVersion:1,stage:'chat',status:'ready',receipts:{task:'hidden8'},
    versions:[{video:ref.video,number:1,seconds:5,brief,board:structuredClone(board)}]};
}

test('pause targeting validates the exact saved timeline, uploaded image and workflow scope',()=>{
  const w=workflow();
  const read=(r,files=images)=>chatFeedback(w,r,files);
  assert.deepEqual(shotSeconds(w.versions[0]),[2,3]);
  assert.deepEqual(shotSeconds({...w.versions[0],seconds:4}),[]);
  for(const board of [undefined,{shots:[]},{shots:[null]}]){
    const old={...w,versions:[{...w.versions[0],board}]};
    assert.deepEqual(shotSeconds(old.versions[0]),[]);
    assert.throws(()=>chatFeedback(old,ref,images),invalid);
    assert.equal(chatFeedback(old,{revision,version:1},[]).context.shots.length,2);
  }
  assert.deepEqual(read({...ref,time:0,shotIndex:0}).context.frame,{time:0,secondsIntoShot:0,shotNumber:1,imageNumber:1});
  assert.equal(read(ref).context.frame.secondsIntoShot,0);
  assert.equal(read({...ref,time:5}).context.frame.secondsIntoShot,3);
  const precise={...ref,time:2.123456789};
  assert.deepEqual(read(precise).ref,precise);
  for(const extra of [{time:NaN},{time:Infinity},{time:-1},{time:5.01},{time:1.999},{time:'2'},
    {shotIndex:0},{shotIndex:1.1},{imageIndex:1},{imageIndex:-1},{version:2},{version:null},{version:'1'},
    {video:'wrong'},{video:undefined},{context:{}},{revision:'5'}])
    assert.throws(()=>read({...ref,...extra}),invalid);
  for(const files of [[],[{}],[{projectId:'other'}]])assert.throws(()=>read(ref,files),invalid);
  assert.throws(()=>read({revision,version:1,time:0}),invalid);
  assert.throws(()=>read({revision,version:null}),changed);
  assert.throws(()=>read({...ref,revision:4}),changed);
  for(const state of [{status:'running'},{stage:'shots'}])
    assert.throws(()=>chatFeedback({...w,...state},ref,images),changed);
});

test('review data is read-only, scoped and redacted, using current locks and saved historical cuts',()=>{
  const w=workflow();
  w.board.shots[0].locked=true;
  const before=structuredClone(w);
  const {context}=chatFeedback(w,ref,images);
  assert.deepEqual(w,before);
  assert.equal(context.editable,true);
  assert.equal(context.shots[0].locked,true);
  assert.deepEqual(context.shots[1].missing,['撒葱']);
  assert.equal(context.shots[1].hasEmbeddedText,true);
  assert.equal(context.shots[1].transcriptMatched,false);
  assert.match(context.looks[0].description,/精灵耳/);
  assert.doesNotMatch(JSON.stringify(context),/hidden|token=|api_key=|example\.org|receipts/);
  w.board.shots[1].dialogue='已修改';
  const historical=chatFeedback(w,ref,images).context;
  assert.equal(historical.editable,false);
  assert.equal(historical.shots[1].dialogue,'好辣');
  const current=chatFeedback(w,{revision,version:1},[]).context;
  assert.equal(current.editable,true);
  assert.equal(current.shots[1].dialogue,'已修改');
});

test('a continued reply uses only its original feedback, frame and latest completed project reply',async()=>{
  const w=workflow(),binding={projectId,focus:'work'};
  const first={id:'first',entryProject:binding,binding,source:'web',projectScoped:true,projectId,
    shortVideoRef:ref,shortVideoContext:chatFeedback(w,ref,images).context,images,input:'只剪短最后一镜',
    status:'failed',error:'model_connection_interrupted'};
  const last={...first,id:'last',input:'继续',images:undefined,continuationOf:first.id,status:'completed',text:'图1是锅边'};
  const active=(row=last,parent=first)=>editFeedback({
    request:id=>id===first.id?parent:undefined,db:{prepare:()=>({all:()=>[]})},
  },{latestWorkRequest:()=>row},w,last.id);
  for(const extra of [{id:first.id},{projectId:'other'},{entryProject:{...binding,projectId:'other'}},
    {projectScoped:false},{binding:{...binding,focus:'daily'}},{source:'project-panel'},{filmShot:{}},{deliveryRef:{}},
    {status:'failed'},{text:' '},{continuationOf:last.id}])
    assert.throws(()=>active({...last,...extra}),invalid);
  for(const extra of [{projectId:'other'},{status:'completed'},{shortVideoRef:{...ref,time:3}},{images:[]}])
    assert.throws(()=>active(last,{...first,...extra}),invalid);
  const prior={shots:w.board.shots,...active()};
  let captured;
  const result=await planShortVideo({stage:'edit',prior,complete:async input=>{
    captured=JSON.parse(input.text);
    return JSON.stringify({edits:[{index:1,seconds:2}],summary:'缩短特写'});
  }});
  assert.equal(captured.request,first.input);
  assert.equal(captured.feedback.assistant,last.text);
  assert.equal(captured.feedback.frame.shotNumber,2);
  assert.equal(result.shots[1].seconds,2);
  assert.equal(w.board.shots[1].seconds,3);
});

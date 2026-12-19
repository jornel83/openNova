import test from 'node:test';
import assert from 'node:assert/strict';
import {rewriteMotionPlan} from '../tasks/recast-prompt.mjs';
import {normalizeOverlay} from '../tasks/recast-route.mjs';

const base={motion:'平视镜头，呼吸自然',duration:4,visibleSeconds:2};
const first={hasBase:false,hasTemplate:true};
const retake={...first,hasBase:true};
const prompt='Her shoulders rise gently with each breath in a steady close-up.';
const result=fields=>JSON.stringify({prompt,exclude:[],...fields});
const face=[0.2,0.1,0.6,0.8];
const line={kind:'line',points:[[0.25,0.4],[0.4,0.55],[0.49,0.4]],start:0.3,end:1.6};
const overlay={face,elements:[line]};
const clean={elements:[]};
const plan=(routing,fields,feedback)=>rewriteMotionPlan(async()=>result(fields),{...base,feedback,routing});

test('one visual rewrite returns the route and the full timed drawing independently of the Veda prompt',async()=>{
  let calls=0;
  const drawing={face,elements:[
    line,
    {kind:'grid',points:[[0.39,0.4],[0.29,0.45]],fade:0.1},
    {kind:'arrow',points:[[0.6,0.4],[0.5,0.5],[0.55,0.6],[0.54,0.7]],slide:[-0.05,0.01]},
    {kind:'ellipse',points:[[0.35,0.5],[0.65,0.6]],opacity:0.7,width:0.01,color:'#FAfbFc'},
    {kind:'text',points:[[0.1,0.6],[0.3,0.8]],text:'局部示意',track:false}
  ],zoom:{start:1.7,scale:1.2}};
  const decision=await rewriteMotionPlan(async({system,text})=>{
    calls++;
    assert.deepEqual(JSON.parse(text),base);
    assert.match(system,/"hasTemplate":true/);
    assert.match(system,/干净底片/);
    assert.match(system,/hybrid/);
    assert.doesNotMatch(system,/PRIVATE_PATH/);
    return result({route:'hybrid',overlay:drawing});
  },{...base,routing:{...first,path:'PRIVATE_PATH'}});
  assert.equal(calls,1);
  assert.equal(decision.route,'hybrid');
  assert.ok(decision.prompt.includes(prompt));
  assert.doesNotMatch(decision.prompt,/hybrid|ellipse|局部示意|zoom|overlay|grid|arrow|line/);
  assert.equal(decision.overlay.visibleSeconds,2);
  assert.deepEqual(decision.overlay.zoom,drawing.zoom);
  assert.deepEqual(decision.overlay.elements[0],{...line,fade:0,slide:[0,0],color:'#ffffff',width:0.003,opacity:1,track:true});
  assert.equal(decision.overlay.elements[1].end,2);
  assert.equal(decision.overlay.elements[4].track,false);
  assert.deepEqual(normalizeOverlay(decision.overlay,2),decision.overlay);
});

test('visible face mesh is a separate tracked selection for a requested or template effect',async()=>{
  const mesh={kind:'mesh',points:[[0.2,0.1],[0.8,0.9]],color:'#2BC0f0',width:0.001,
    start:0.2,end:1.8,opacity:0.45,fade:0.3};
  const drawing={face,elements:[mesh]};
  const decision=await rewriteMotionPlan(async({system})=>{
    assert.match(system,/只有用户明确要求画出三维面部网格.*模板本镜.*三角网格.*mesh/);
    assert.match(system,/仅要求跟踪、定位或保持贴合时，不绘制可见网格/);
    return result({route:'local',overlay:drawing});
  },{...base,routing:{hasBase:true,hasTemplate:false},feedback:'给整张脸画出三维面部网格'});
  assert.equal(decision.route,'local');
  assert.deepEqual(decision.overlay,{visibleSeconds:2,face,elements:[{...mesh,slide:[0,0],track:true}]});
  assert.doesNotMatch(decision.prompt,/mesh|2BC0f0/);
  const inherited=await plan({...retake,previousOverlay:decision.overlay},{route:'veda'},'眨眼慢一点');
  assert.equal(inherited.route,'hybrid');
  assert.deepEqual(inherited.overlay,decision.overlay);

  const local={...mesh,points:[[0.56,0.49],[0.34,0.26]],track:true,slide:[0,0]};
  const template={face,elements:[local,line]};
  const hybrid=await plan(first,{route:'hybrid',overlay:template});
  assert.deepEqual(hybrid.overlay.elements[0],local);
  const still=await plan({...first,canAnimateStill:true},{route:'local',baseMode:'still',overlay:template});
  assert.equal(still.baseMode,'still');
  assert.deepEqual(still.overlay,hybrid.overlay);
});

test('mesh needs a tracked face and a bounded selection without free motion or external inputs',async()=>{
  const mesh={kind:'mesh',points:[[0.25,0.2],[0.7,0.8]]};
  for(const item of [mesh,{...mesh,track:true},{...mesh,track:false}])
    assert.equal(normalizeOverlay({elements:[item]},2),undefined);
  for(const change of [{track:false},{slide:[0.01,0]},{slide:[0,-0.1]},{slide:[null,0]},
    {points:[[0.1,0.2],[0.1,0.5]]},{points:[[0.1,0.2],[0.2,0.2]]},{points:[[0,0],[1,1.01]]},
    {points:line.points},{points:[[0,0]]},{text:'x'},{vertices:[]},{model:'external.task'}])
    assert.equal(normalizeOverlay({face,elements:[{...mesh,...change}]},2),undefined);
  const invalid={face,elements:[{...mesh,track:false}]};
  await assert.rejects(plan(retake,{route:'local',overlay:invalid}),/recast_route_invalid/);
  await assert.rejects(plan({...retake,previousOverlay:invalid},{route:'veda'}),/recast_route_invalid/);
});

test('legacy curved grids and ordinary tracked lines keep the stored overlay schema',()=>{
  const grid={kind:'grid',points:[[0.25,0.2],[0.7,0.8]],track:false,slide:[0.2,-0.1]};
  const legacy={visibleSeconds:2,face,elements:[
    {...grid,color:'#ffffff',width:0.003,start:0,end:2,fade:0,opacity:1},
    {...line,color:'#ffffff',width:0.003,fade:0,slide:[0,0],opacity:1,track:true},
  ]};
  assert.deepEqual(normalizeOverlay({face,elements:[grid,line]},2),legacy);
  assert.deepEqual(normalizeOverlay(legacy,2),legacy);
});

test('local requires a real source or explicitly authorized still, otherwise movement needs a new base',async()=>{
  const request={route:'local',overlay};
  const opinion='请把它稍稍往下挪';
  assert.equal((await plan(retake,request,opinion)).route,'local');
  assert.equal((await plan(first,request)).route,'hybrid');
  assert.equal((await plan({hasTemplate:false,hasBase:false},request,opinion)).route,'hybrid');
  assert.equal((await plan({...first,canAnimateStill:true},request)).route,'hybrid');
  const still={...request,baseMode:'still'};
  const decision=await plan({...first,canAnimateStill:true},still);
  assert.equal(decision.route,'local');
  assert.equal(decision.baseMode,'still');
  const zoom=await plan(retake,{route:'local',overlay:{elements:[],zoom:{start:0.5,scale:1.5}}},opinion);
  assert.equal(zoom.route,'local');
  for(const [routing,output] of [[first,still],[{...retake,canAnimateStill:true},still],
    [{...first,canAnimateStill:true},{...still,route:'hybrid'}],[retake,{...request,baseMode:'template'}]]){
    await assert.rejects(plan(routing,output),/recast_route_invalid/);
  }
});

test('old graphics follow a motion retake unless explicitly removed, and empty layers cannot erase baked pixels',async()=>{
  const previousOverlay=normalizeOverlay(overlay,2);
  const state={...retake,previousOverlay};
  const inherited=await plan(state,{route:'veda'},'Slow the blink.');
  assert.equal(inherited.route,'hybrid');
  assert.deepEqual(inherited.overlay,previousOverlay);
  const removal=await plan(state,{route:'local',overlay:clean},'删除全部标注');
  assert.equal(removal.route,'local');
  assert.deepEqual(removal.overlay,{elements:[],visibleSeconds:2});
  const reset=await plan(state,{route:'veda',overlay:clean},'删除全部标注，眨眼慢一点');
  assert.equal(reset.route,'veda');
  assert.ok(!('overlay' in reset));
  const plain=await plan(first,{route:'veda'});
  assert.equal(plain.route,'veda');
  assert.ok(!('overlay' in plain));
  await assert.rejects(plan(state,{route:'veda',overlay:clean}),/recast_route_invalid/);
  for(const [routing,route] of [[first,'local'],[retake,'local'],[first,'veda'],[state,'hybrid'],[{...state,hasBase:false},'local']]){
    await assert.rejects(plan(routing,{route,overlay:clean},'去掉标记'),/recast_route_invalid/);
  }
  await assert.rejects(plan({...retake,previousOverlay:{...overlay,command:'invalid'}},{route:'veda'}),/recast_route_invalid/);
});

test('a missing or unsafe route has one repair and never silently chooses a paid video call',async()=>{
  for(const invalid of [{},{route:'other'},{route:'local'},{route:'hybrid'},
    {route:'veda',overlay},{route:'local',overlay:{...overlay,file:'capture.mp4'}},
    {route:'local',overlay:{...overlay,elements:[{...line,source:'script'}]}}]){
    let calls=0;
    const rewrite=async({system})=>{
      if(++calls===2)assert.match(system,/补全 route/);
      return result(invalid);
    };
    await assert.rejects(rewriteMotionPlan(rewrite,{...base,routing:retake}),/recast_route_invalid/);
    assert.equal(calls,2);
  }
  let count=0;
  const decision=await rewriteMotionPlan(async()=>++count===1?result({}):result({route:'local',overlay}),
    {...base,routing:retake});
  assert.equal(count,2);
  assert.equal(decision.route,'local');
  await assert.rejects(rewriteMotionPlan(async()=>result({route:'veda'}),base),/recast_prompt_invalid/);
});

test('a partial reading must still confirm the source and retain existing constraints',async()=>{
  let count=0;
  const decision=await rewriteMotionPlan(async()=>({status:'partial',
    content:result({route:'local',overlay,...(++count===2?{visualBasis:'confirmed'}:{})})}),
    {...base,routing:retake,feedback:'稍微挪下位置'},undefined,1000,['eyeglasses']);
  assert.equal(count,2);
  assert.equal(decision.route,'local');
  assert.deepEqual(decision.exclude,['eyeglasses']);
});

test('hybrid revisions repair explicit baked effects without rejecting natural lines or clothing',async()=>{
  const dirty='A white arrow slides across her face.';
  const clean='Her natural smile lines remain visible as she blinks in a shirt with white lines.';
  let calls=0;
  const plan=await rewriteMotionPlan(async()=>result({route:'hybrid',overlay,prompt:++calls===1?dirty:clean}),
    {...base,routing:first,initialFeedback:'衣服保留细白条纹'});
  assert.equal(calls,2);
  assert.ok(plan.prompt.includes(clean));
  assert.doesNotMatch(plan.prompt,/arrow/);
});

test('only bounded normalized geometry and plain text enter the renderer',()=>{
  const rect=[[0.1,0.2],[0.3,0.4]];
  const label={kind:'text',points:rect,text:'部位'};
  const invalid=[null,{},[],{...overlay,visibleSeconds:4},{...overlay,elements:Array(25).fill(line)},
    {...overlay,face:[0.8,0.1,0.3,0.3]},{...overlay,face:[0,0,0,0]},{...overlay,face:['x',0,1,1]},
    {...overlay,zoom:{scale:2.1,start:1}},{...overlay,zoom:{scale:2,start:2}},{...overlay,zoom:{scale:1,start:0}},
    {elements:[{...line,track:true}]},{elements:[{...label,text:'line\nbreak'}]},{elements:[{...label,text:'a'.repeat(81)}]},
    ...[null,{},{kind:'command'},{...line,points:[[0,0]]},{...line,points:[[0,0],[0,0]]},{...line,kind:'ellipse'},
      {...line,points:[[0,-0.01],[0,0]]},{...line,points:[[0,0],[1,1.01]]},
      {...label,points:[[0.3,0.1],[0.3,0.5]]},{...label,text:' '},{...label,text:'unsafe\u2028break'},
      ...[{end:2.01},{start:-1},{start:1.6},{end:Infinity},{fade:3},{text:'unnecessary'},{color:'#ffffff;'},
        {width:0},{width:0.051},{slide:[0,-1.01]},{opacity:0},{opacity:NaN},{track:'true'}].map(changes=>({...line,...changes}))
    ].map(item=>({face,elements:[item]}))];
  for(const value of invalid)assert.equal(normalizeOverlay(value,2),undefined,JSON.stringify(value));
  for(const time of [0,-1,60.001,'2',Infinity,NaN])assert.equal(normalizeOverlay(overlay,time),undefined);
  const stationary=normalizeOverlay({elements:[label]},2);
  assert.equal(stationary.elements[0].track,false);
});

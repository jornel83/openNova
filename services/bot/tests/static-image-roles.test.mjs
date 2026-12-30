import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createStaticImagePipeline} from '../images/static-image-pipeline.mjs';

function planning(t,roles,plan){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const reads=[],provider={id:'chatgpt',model:'offline-vision'};
  const pipeline=createStaticImagePipeline({ops:{db},models:{activeRef:()=>provider},
    sparkIdentity:()=> 'offline-spark',arkIdentity:()=> 'offline-ark',
    readNative:async req=>{reads.push(req);return {status:'read',content:JSON.stringify(plan)};},
    clientFactory:async()=>{throw Error('unexpected_client');}});
  const refs=roles.map((_,i)=>({path:'private-'+i+'.png'}));
  const previews=refs.map((_,i)=>({mime:'image/jpeg',bytes:Buffer.from([i])}));
  const route={...pipeline.bind({text:''}),frame:'3:4',referenceMode:'auto'};
  const options={route,roles,refs,allowVision:true,previews:async()=>previews,
    history:[{prompt:'穿蓝衣的人物正在奔跑'}]};
  return {reads,run:patch=>pipeline.plan({...options,...patch})};
}

test('chat pose planning keeps the approved role order, drops past movement and uses the authored H3 prompt verbatim',async t=>{
  const roles=['动作','角色外观','风格','构图'];
  const prompts=['<Picture 2> 的精灵单膝跪地，重心落在后腿，按 <Picture 1> 的手势调整道具。借用 <Picture 3> 的画法和 <Picture 4> 的景别。'];
  const {reads,run}=planning(t,roles,{intent:'reference',textMode:'none',roles,prompts});
  const text='参考这些素材重新画精灵单膝跪地的动作。';
  const result=await run({text,poseChange:true});
  assert.equal(result.state,'planned',result.reason);
  assert.equal(result.imageMode,'reference');
  assert.deepEqual(result.prompts,prompts);
  assert.equal(reads.length,1);
  const [{bytes,referenceImages,question}]=reads;
  assert.deepEqual([bytes[0],...referenceImages.map(i=>i.bytes[0])],[0,1,2,3]);
  const input=JSON.parse(question.split('\n').at(-1));
  assert.equal(input.text,text);
  assert.equal(input.poseChange,true);
  assert.deepEqual(input.history,[]);
  assert.deepEqual(input.bindings,roles.map((role,i)=>({picture:i+1,source:'project',role})));
  assert.match(question,/重构身体/);
  assert.match(question,/不写上一动作/);
  assert.match(question,/重心.*关节.*支撑点/);
  assert.match(question,/<Picture N>/);
  assert.doesNotMatch(question,/private|奔跑|offline-spark/);
});

test('ordinary local edits keep relevant history without requesting new poses or changing selected scope',async t=>{
  const roles=['修改目标'],prompts=['只将袖扣改成金色，保留姿势和画面。'];
  const {reads,run}=planning(t,roles,{intent:'edit',roles,textMode:'preserve',prompts});
  const result=await run({text:'把主角的袖扣改成金色。'});
  assert.equal(result.state,'planned',result.reason);
  assert.equal(result.imageMode,'edit');
  assert.deepEqual(result.prompts,prompts);
  assert.match(reads[0].question,/修改目标.*奔跑/);
  assert.doesNotMatch(reads[0].question,/重构身体/);
});

test('a role never authorizes a preview or a new source slot',async t=>{
  const {reads,run}=planning(t,['角色外观'],{});
  const text='精灵向左跳跃。';
  for(const roles of [[],['角色外观','风格'],['伪造的用途'],new Array(1),null]){
    await assert.rejects(run({text,roles}),/image_reference_changed/);
  }
  assert.equal((await run({text,allowVision:false})).code,'consent');
  assert.equal((await run({text:'不要上传图1。'})).code,'excluded');
  assert.deepEqual(reads,[]);
});

test('review-driven repairs constrain planning to the selected result even when the initial job changed the pose',async t=>{
  const roles=['修改目标'],prompts=['只将支撑腿的鞋带改为细绳，保留屈膝姿势。'];
  const {reads,run}=planning(t,roles,{intent:'edit',roles,textMode:'preserve',prompts});
  const result=await run({text:'原需求为屈膝，待修正问题为鞋带过宽。',poseChange:true,repair:true});
  assert.equal(result.state,'planned',result.reason);
  assert.deepEqual(result.prompts,prompts);
  assert.match(reads[0].question,/只修复审阅指出的偏差/);
  assert.doesNotMatch(reads[0].question,/重构身体|poseChange|奔跑/);
});

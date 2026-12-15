import test from 'node:test';
import assert from 'node:assert/strict';
import {readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fixture,response} from './fixtures/recast-retake.mjs';
import {initChatImages,uploadChatImage} from '../projects/chat-images.mjs';
import {filmFeedbackPrefix} from '../tasks/film-production-evidence.mjs';
import {rewriteMotionPlan} from '../tasks/recast-prompt.mjs';
import {errorText} from '../web/api.mjs';

const visual='A soft animated curve follows the cheek as the person blinks once.';
const completed=JSON.stringify({prompt:visual,exclude:[],visualBasis:'confirmed'});
const partial={status:'partial',content:completed,limitation:'无法完全判断模板时序 PRIVATE_RECORD_TOKEN'};

test('a draft with a valid partial reading needs explicit support for the requested edit',async()=>{
  let count=0;
  const result=await rewriteMotionPlan(async({system})=>{
    if(++count===1)return {...partial,content:response(visual).content};
    assert.match(system,/重新核对/);
    return partial;
  },{motion:'静止',feedback:'加上白色标记线条'},undefined,1000,['artificial skin marks','skin smoothing']);
  assert.equal(count,2);
  assert.ok(result.prompt.includes(visual));
  assert.deepEqual(result.exclude,['skin smoothing']);
  await assert.rejects(rewriteMotionPlan(async()=>({...partial,content:'unverified'}),{motion:'one'}),/recast_motion_partial/);
  const released=await rewriteMotionPlan(async()=>JSON.stringify({prompt:'A warm spotlight shines on the subject.',exclude:[],release:['warm spotlight']}),
    {motion:'portrait',feedback:'Please add a warm spotlight.'},undefined,1000,['warm spotlight','eyeglasses']);
  assert.deepEqual(released.exclude,['eyeglasses']);
  for(const release of [['eyeglasses'],['foreign'],null]){
    await assert.rejects(rewriteMotionPlan(async()=>JSON.stringify({prompt:visual,exclude:[],release}),
      {motion:'portrait',feedback:'Please add a warm spotlight.'},undefined,1000,['eyeglasses']),/recast_prompt_invalid/);
  }
});

test('the active take uses its reference pixels, timing notes and edited feedback during planning only',async t=>{
  const {tasks,ops,expectedProject,taskId,manifestSha256,control,regenerate,settled,submitted}=await fixture(t);
  const film=await settled(),shot=film.shots[1],sha256=shot.artifact.sha256;
  const filmShot={taskId,version:film.version,shotId:shot.id,sha256};
  const note=await control('/ask',{id:'sample-note',source:'web',webClient:true,projectScoped:true,expectedProject,filmShot,text:'参照图中标记'});
  const {projectId}=expectedProject;
  initChatImages(ops.db);
  const png=readFileSync(join(tasks.row('task',taskId).sourceWorkspace,'S01.png'));
  const ref=await uploadChatImage(ops,{state:()=>({focus:'work',projectId})},{projectId,filename:'private.png',
    stream:(async function*(){yield png;})()});
  ops.put({...note,status:'completed',text:'| 0.8 秒 | 线条淡入 |\n请点击重新生成',images:[ref]});
  const click={expectedProject,taskId,runId:film.runId,filmRevision:film.revision,manifestSha256,
    shotId:shot.id,sha256,recordId:shot.recordId,feedbackId:note.id,text:'动作减慢，保留构图'};
  let calls=0,reading={...partial,content:'unable'};
  tasks.recastVision=async ({referenceImages,question,bytes,requireVision})=>{
    calls++;
    assert.ok(requireVision);
    assert.deepEqual(referenceImages.map(image=>image.role),['feedback']);
    assert.ok(referenceImages[0].bytes.length>0);
    assert.deepEqual(bytes,readFileSync(join(tasks.row('task',taskId).sourceWorkspace,'S02.png')));
    const data=JSON.parse(question.split('\n').at(-1));
    assert.equal(data.feedback,click.text);
    assert.match(question,/"hasBase":true/);
    assert.match(data.visualAnalysis,/0.8 秒/);
    assert.doesNotMatch(question,/private\.png|请点击重新生成/);
    return reading;
  };
  await assert.rejects(regenerate(click),/recast_motion_partial/);
  assert.equal(calls,2);
  const dir=join(tasks.home,'recast-diagnostics');
  const diagnostic=readFileSync(join(dir,readdirSync(dir)[0]),'utf8');
  assert.doesNotMatch(diagnostic,/PRIVATE_RECORD_TOKEN|private\.png|动作减慢/);
  assert.deepEqual(JSON.parse(diagnostic).attempts.map(a=>a.status),['partial','partial']);
  assert.match(diagnostic,/motion_timing/);
  reading={status:'unreadable',content:'',limitation:'无法读取参考图'};
  await assert.rejects(regenerate(click),/recast_motion_references_unreadable/);
  assert.equal(submitted.length,2);
  const motion='The person blinks once slowly, facing the steady camera.';
  reading={...partial,content:JSON.stringify({prompt:motion,exclude:[],visualBasis:'confirmed',route:'veda'})};
  await regenerate(click);
  await settled();
  assert.equal(calls,4);
  assert.equal(submitted.length,3);
  assert.ok(submitted[2].prompt.includes(motion));
  assert.doesNotMatch(submitted[2].prompt,/0.8 秒|private\.png|visualBasis|动作减慢/);
  assert.equal(submitted[2].frame,shot.firstFrame.sha256);
});

test('a later note for the last good video replaces a failed draft as a unit',async t=>{
  const {tasks,ops,expectedProject,taskId,manifestSha256,read,regenerate,settled}=await fixture(t,{failFirstRetake:true});
  const film=await settled(),shot=film.shots[1],sha256=shot.artifact.sha256;
  const filmShot={taskId,version:film.version,shotId:shot.id,sha256};
  await regenerate({expectedProject,taskId,runId:film.runId,filmRevision:film.revision,manifestSha256,
    shotId:shot.id,sha256,recordId:shot.recordId,text:'只改动作'});
  await settled();
  assert.equal(tasks.row('task',taskId).status,'failed');
  ops.put({id:'later',projectId:expectedProject.projectId,projectScoped:true,kind:'request',source:'web',
    createdAt:Date.now(),status:'completed',filmShot,input:filmFeedbackPrefix(filmShot)+'只修改位置'});
  const [offer]=(await read()).production.retakes;
  assert.equal(offer.failed,true);
  assert.equal(offer.feedbackId,'later');
  assert.equal(offer.feedback,'只修改位置');
});

test('retake UI distinguishes preparation failures from a render failure',()=>{
  for(const [code,label] of Object.entries({recast_motion_partial:/部分/,recast_motion_references_unreadable:/组合图片/,
    recast_reference_template_changed:/版本/,recast_reference_image_unavailable:/附图/,recast_motion_timeout:/超时/,recast_motion_auth:/授权/})){
    const text=errorText(Object.assign(Error(code),{code}));
    assert.match(text,label);assert.match(text,/尚未提交视频/);
  }
});

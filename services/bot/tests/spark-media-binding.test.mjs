import test from 'node:test';
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
import {digest} from '../projects/short-video-model.mjs';

// Simulate the system provider store's scoped binding contract without
// switching the test runner's real account space.
const boundary=new URL('../images/media-model-binding.mjs',import.meta.url).href;
const hook=registerHooks({resolve(name,ctx,next){
  if(ctx.parentURL!==boundary||name!=='../model-providers.mjs')return next(name,ctx);
  return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(`
    export function modelBindingRef(ref){
      if(!ref?.dataProfile)return ref;
      const {dataProfile,...legacy}=ref;
      if(dataProfile!==globalThis.mockMediaSpace)throw Error('model_provider_changed');
      return dataProfile==='test'?ref:legacy;
    }
  `)};
}});
const {createStaticImagePipeline}=await import('../images/static-image-pipeline.mjs');
const {createVisualWorkflow}=await import('../projects/short-video-visual.mjs');
const {fixture}=await import('./fixtures/recast-retake.mjs');
const {motionProgress}=await import('../tasks/recast-motion.mjs');
hook.deregister();

for(const profile of ['main','beta','test'])test('frozen image cards and visual review consent stay in '+profile,t=>{
  globalThis.mockMediaSpace=profile;
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();delete globalThis.mockMediaSpace;});
  const legacy={id:'openai',model:'fixture-vision',endpointKey:'test-only'};
  let ref={...legacy,dataProfile:profile};
  const models={activeRef:()=>ref};
  const images=createStaticImagePipeline({models,ops:{db},sparkIdentity:()=>'same-device'});
  const visual=createVisualWorkflow({modelContext:{models}});
  const card=images.bind({text:'画一幅风景'});
  const old={...card,analysisBinding:digest(legacy)},workflow={visualAuto:old.analysisBinding};
  images.assert(card);
  if(profile==='test')assert.throws(()=>images.assert(old),/image_model_changed/);
  else images.assert(old);
  assert.equal(visual.enabled(workflow),profile!=='test');
  assert.equal(ref.dataProfile,profile);
  ref={...ref,model:'other'};
  assert.throws(()=>images.assert(card),/image_model_changed/);
  assert.equal(visual.enabled(workflow),false);
  ref={...legacy,dataProfile:profile==='main'?'beta':'main'};
  assert.throws(()=>images.assert(card),/model_provider_changed/);
  assert.throws(()=>visual.modelKey(),/model_provider_changed/);
});

test('a .109 motion journal and failed retake reuse the original analysis only inside the same space',async t=>{
  globalThis.mockMediaSpace='beta';
  t.after(()=>delete globalThis.mockMediaSpace);
  const f=await fixture(t,{failFirstRetake:true});
  const {tasks,expectedProject,taskId,manifestSha256,settled,regenerate,rewrites}=f;
  const first=await settled(),shot=first.shots[1],text='人物全程不戴眼镜';
  const body={expectedProject,taskId,manifestSha256,runId:first.runId,filmRevision:first.revision,
    shotId:shot.id,sha256:shot.artifact.sha256,recordId:shot.recordId,text};
  await regenerate(body);
  const failed=await settled();
  assert.equal(failed.taskStatus,'failed');
  const ref=tasks.modelProviderRef();
  // No WeakMap state is shared by this reopened host.
  const progress=space=>motionProgress({home:tasks.home,modelProviderRef:()=>({...ref,dataProfile:space})},
    expectedProject.projectId,manifestSha256);
  assert.equal(progress('main'),undefined);
  assert.equal(progress('beta')?.completed,2);
  tasks.modelProviderRef=()=>({...ref,dataProfile:'beta'});
  tasks.recastVision=()=>assert.fail('must reuse the approved motion');
  await regenerate({...body,runId:failed.runId,filmRevision:failed.revision,recordId:failed.shots[1].recordId});
  assert.equal((await settled()).taskStatus,'completed');
  assert.equal(rewrites.length,1);
});

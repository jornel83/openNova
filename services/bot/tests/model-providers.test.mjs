import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {createModelProviderStore,modelBindingRef} from '../model-providers.mjs';

test('DeepSeek thinking is opt-in, survives key edits and keeps old and new run bindings distinct', t => {
  const home = mkdtempSync(join(tmpdir(),'nova-thinking-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const id='deepseek',model='deepseek-flash',apiKey='offline-only';
  const store=createModelProviderStore(home);
  const visible=()=>store.snapshot().providers.find(p=>p.id===id);
  assert.equal(visible().thinking,false);
  const legacy={activeProvider:id,entries:{chatgpt:{model:'gpt-6.2-sol'},deepseek:{model,apiKey}}};
  writeFileSync(join(home,'model-providers.json'),JSON.stringify(legacy),{mode:0o600});
  const original={id,model,endpointKey:createHash('sha256').update(JSON.stringify([id,'https://api.deepseek.com'])).digest('hex')};
  assert.equal(store.active().thinking,false);
  assert.equal(JSON.stringify(store.activeRef()),JSON.stringify(original));
  store.save({id,thinking:true});
  assert.equal(visible().thinking,true);
  const on=store.activeRef();
  assert.equal(on.thinking,true);
  assert.notEqual(on.endpointKey,original.endpointKey);
  assert.notDeepEqual(modelBindingRef(on),modelBindingRef(original));
  assert.doesNotMatch(JSON.stringify([on,store.snapshot()]),/offline-only/);
  const restarted=createModelProviderStore(home);
  assert.equal(restarted.selected().thinking,true);
  restarted.save({id,apiKey:'rotated'});
  assert.equal(restarted.active().thinking,true);
  assert.equal(restarted.resolveRef(original).thinking,false);
  assert.equal(restarted.resolveRef(original).apiKey,'rotated');
  assert.throws(()=>restarted.resolveRef({...original,thinking:true}),/model_provider_changed/);
  restarted.save({id,thinking:false});
  assert.equal(JSON.stringify(restarted.activeRef()),JSON.stringify(original));
  restarted.save({id,model:'unknown'});
  restarted.activate('chatgpt');
  assert.equal(restarted.active().model,'gpt-6.2-sol');
  const bound=restarted.resolveRef(JSON.parse(JSON.stringify(on)));
  assert.equal(bound.model,model);
  assert.equal(bound.thinking,true);
  assert.equal(bound.apiKey,'rotated');
  assert.throws(()=>restarted.resolveRef({...on,model:'unknown'}),/model_provider_changed/);
  assert.throws(()=>restarted.resolveRef({...on,thinking:'true'}),/model_provider_changed/);
});

test('only the official DeepSeek models accept a boolean thinking flag', t => {
  const home=mkdtempSync(join(tmpdir(),'nova-thinking-scope-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const store=createModelProviderStore(home);
  const id='deepseek',apiKey='fixture-only';
  for (const model of ['deepseek-flash','deepseek-v4-flash','deepseek-v4-flash-vision-exp','deepseek-v4-pro']) {
    store.save({id,model,apiKey,thinking:true,active:true});
    assert.equal(store.active().thinking,true);
    assert.equal(store.resolveRef(store.activeRef()).thinking,true);
  }
  for (const thinking of [0,1,null,'true',{},[]])
    assert.throws(()=>store.save({id,thinking}),/invalid_model_settings/);
  for (const provider of ['compatible','openai','chatgpt','google','antigravity'])
    assert.throws(()=>store.save({id:provider,model:'deepseek-flash',thinking:true}),/invalid_model_settings/);
  assert.throws(()=>store.save({id,model:'custom',thinking:true}),/invalid_model_settings/);
  assert.equal(store.active().model,'deepseek-v4-pro');
  store.save({id,model:'custom'});
  assert.equal(Object.hasOwn(store.active(),'thinking'),false);
  assert.equal(Object.hasOwn(store.activeRef(),'thinking'),false);
  store.save({id,model:'deepseek-flash'});
  assert.equal(store.active().thinking,false);
  store.save({id:'compatible',baseUrl:'https://example.invalid/v1',model:'deepseek-flash',apiKey,active:true});
  assert.equal(Object.hasOwn(store.active(),'thinking'),false);
  assert.throws(()=>store.resolveRef({...store.activeRef(),thinking:true}),/model_provider_changed/);
  const corrupt={activeProvider:'chatgpt',entries:{chatgpt:{model:'deepseek-flash',thinking:true}}};
  writeFileSync(join(home,'model-providers.json'),JSON.stringify(corrupt));
  assert.throws(()=>store.snapshot(),/invalid_model_settings/);
});

test('DeepSeek visual consent is stable on no-op edits but never revives after switching away or restoring settings', t=>{
  const home=mkdtempSync(join(tmpdir(),'nova-visual-revision-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const id='deepseek',model='deepseek-flash',apiKey='fixture-a';
  const store=createModelProviderStore(home);
  assert.equal(store.visualRevision(),null);
  store.save({id,model,apiKey,active:true});
  const original=store.activeRef(), history=new Set();
  function rotated(){
    const revision=store.visualRevision();
    assert.match(revision,/^[a-f0-9]{32}$/);
    assert.ok(!history.has(revision));
    history.add(revision);
    assert.equal(createModelProviderStore(home).visualRevision(),revision);
    assert.ok(!JSON.stringify([store.snapshot(),store.active(),store.activeRef(),store.resolveRef(original)]).includes(revision));
    return revision;
  }
  const first=rotated();
  store.save({id,model,apiKey:' ',thinking:false,active:true});
  store.save({id,apiKey:' '+apiKey+' '});
  store.activate(id);
  store.save({id:'openai',apiKey:'other'});
  assert.throws(()=>store.save({id,visualRevision:'0'.repeat(32)}),/invalid_model_settings/);
  assert.throws(()=>store.save({id,apiKey:'bad key'}),/invalid_model_api_key/);
  assert.equal(store.visualRevision(),first);
  for(const fields of [{apiKey:'fixture-b'},{apiKey},{model:'deepseek-v4-flash'},{model},{thinking:true},{thinking:false}]){
    store.save({id,...fields});
    rotated();
  }
  store.activate('chatgpt');
  assert.equal(store.visualRevision(),null);
  store.activate(id);
  rotated();
  store.save({id:'openai',active:true});
  assert.equal(store.visualRevision(),null);
  store.save({id,active:true});
  rotated();
  store.remove(id,'chatgpt');
  assert.equal(store.visualRevision(),null);
  store.save({id,model,apiKey,active:true});
  rotated();
  assert.deepEqual(store.activeRef(),original);
  assert.equal(store.resolveRef(original).apiKey,apiKey);
});

test('reading and resaving unchanged DeepSeek settings does not migrate old visual authorizations',t=>{
  const home=mkdtempSync(join(tmpdir(),'nova-legacy-visual-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const file=join(home,'model-providers.json');
  const id='deepseek',model='deepseek-flash',apiKey='fixture';
  const json=JSON.stringify({activeProvider:id,entries:{chatgpt:{model:'legacy'},deepseek:{model,apiKey}}});
  writeFileSync(file,json,{mode:0o600});
  const store=createModelProviderStore(home);
  assert.equal(store.visualRevision(),null);
  assert.equal(readFileSync(file,'utf8'),json);
  store.save({id,model,thinking:false,active:true});
  assert.equal(store.visualRevision(),null);
  store.save({id,apiKey:'replacement'});
  assert.ok(store.visualRevision());
  const changed=JSON.parse(readFileSync(file,'utf8'));
  changed.entries.deepseek.visualRevision='malformed';
  writeFileSync(file,JSON.stringify(changed));
  assert.throws(()=>store.visualRevision(),/invalid_model_settings/);
});

test('model settings survive restart and expose only credential presence', t => {
  const home = mkdtempSync(join(tmpdir(),'nova-models-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const store = createModelProviderStore(home);
  assert.equal(store.active().id,'chatgpt');
  const updates = store.save({id:'compatible',model:'local-chat',baseUrl:'http://127.0.0.1:8071/v1/',apiKey:'test-secret',active:true});
  assert.ok(!JSON.stringify(updates).includes('test-secret'));
  assert.equal(statSync(join(home,'model-providers.json')).mode & 0o777,0o600);
  const fresh = createModelProviderStore(home);
  fresh.save({id:'compatible',model:'local-chat-2',apiKey:''});
  assert.equal(fresh.active().apiKey,'test-secret');
  assert.equal(fresh.active().model,'local-chat-2');
  assert.throws(()=>fresh.save({id:'compatible',baseUrl:'https://other.example/v1'}),/model_api_key_required/);
  assert.throws(()=>fresh.save({id:'deepseek',baseUrl:'https://other.example',apiKey:'test-secret'}),/invalid_model_base_url/);
  assert.throws(()=>fresh.remove('compatible'),/active_provider_remove/);
  assert.equal(fresh.active().baseUrl,'http://127.0.0.1:8071/v1');
  fresh.activate('chatgpt');
  assert.equal(fresh.remove('compatible').providers.find(p=>p.id==='compatible').hasApiKey,false);
  writeFileSync(join(home,'model-providers.json'),'malformed "test-secret"');
  assert.throws(()=>fresh.snapshot(),{message:'invalid_model_settings'});
});

test('an agent run and its file reader retain one model after the user switches providers',t=>{
  const home=mkdtempSync(join(tmpdir(),'nova-model-run-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const store=createModelProviderStore(home);
  store.save({id:'compatible',model:'vision-a',baseUrl:'http://localhost:8071/v1',apiKey:'private-test',active:true});
  const ref=store.activeRef();
  assert.ok(!JSON.stringify(ref).includes('private-test'));
  store.activate('chatgpt');
  store.save({id:'compatible',model:'vision-b',apiKey:'renewed'});
  assert.equal(store.resolveRef(ref).model,'vision-a');
  assert.equal(store.resolveRef(ref).apiKey,'renewed');
  store.save({id:'compatible',baseUrl:'http://localhost:8072/v1',apiKey:'another'});
  assert.throws(()=>store.resolveRef(ref),/model_provider_changed/);
  store.remove('compatible');assert.throws(()=>store.resolveRef(ref),/model_provider_changed/);
});

test('personal Antigravity uses a fixed CLI selection and cannot store Cloud credentials or an alternate endpoint', t => {
  const home = mkdtempSync(join(tmpdir(),'nova-antigravity-store-'));
  t.after(() => rmSync(home,{recursive:true,force:true}));
  const store = createModelProviderStore(home);
  const update = store.save({id:'antigravity', active:true});
  assert.equal(update.activeProvider,'antigravity');
  assert.equal(store.active().model,'gemini-4-neon-medium');
  assert.equal(store.active().authType,'cli');
  assert.equal(store.active().apiKey,undefined);
  const ref = store.activeRef();
  for (const fields of [{model:'gemini-custom'},{apiKey:'test-key'},{baseUrl:'https://example.org'},{projectId:'test-project'}]) {
    assert.throws(() => store.save({id:'antigravity', ...fields}), /invalid_model_settings/);
  }
  const restored = createModelProviderStore(home);
  restored.activate('chatgpt');
  assert.equal(restored.resolveRef(ref).id,'antigravity');
  assert.throws(() => restored.resolveRef({...ref,model:'gemini-custom'}), /model_provider_changed/);
  restored.remove('antigravity');
  assert.throws(() => restored.resolveRef(ref), /model_provider_changed/);
});

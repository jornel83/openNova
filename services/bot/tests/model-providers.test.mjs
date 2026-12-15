import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createModelProviderStore} from '../model-providers.mjs';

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

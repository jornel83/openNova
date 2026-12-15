import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createModelProviderStore} from '../model-providers.mjs';
import {createModelSettingsControls} from '../model-settings-controls.mjs';

test('workbench requires authorization before activation and returns only public Google settings',async t=>{
  const home=mkdtempSync(join(tmpdir(),'nova-model-controls-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const store=createModelProviderStore(home);
  let googleConnected=false;
  const oauth={connected:id=>id==='google'&&googleConnected,disconnectGoogle:()=>{googleConnected=false;},
    chatGPTConnection:async()=>({connected:false,accounts:[]})};
  const handle=createModelSettingsControls({store,oauth,exclusive:fn=>fn(),googleSettings:()=>({
    connected:googleConnected,hasClientSecret:googleConnected,projectId:'fixture-project',clientSecret:'google-secret',
  })});
  await assert.rejects(handle('/model-provider-save',{id:'google',active:true}),/model_authorization_required/);
  await assert.rejects(handle('/model-provider-activate',{id:'google'}),/model_authorization_required/);
  assert.equal(store.snapshot().activeProvider,'chatgpt');
  googleConnected=true;
  const connected=await handle('/model-settings',{});
  assert.ok(connected.providers.find(p=>p.id==='google').configured);
  assert.doesNotMatch(JSON.stringify(connected),/google-secret/);
  const selected=await handle('/model-provider-activate',{id:'google'});
  assert.equal(selected.activeProvider,'google');
  await assert.rejects(handle('/model-provider-remove',{id:'google'}),/active_provider_remove/);
  assert.equal(googleConnected,true);
  const api=await handle('/model-provider-save',{id:'deepseek',apiKey:'test-only-secret',active:true});
  assert.doesNotMatch(JSON.stringify(api),/test-only-secret/);
  const removed=await handle('/model-provider-remove',{id:'google'});
  assert.equal(removed.providers.find(p=>p.id==='google').configured,false);
  assert.equal(googleConnected,false);
  const reset=await handle('/model-provider-remove',{id:'deepseek',fallbackProvider:'chatgpt'});
  assert.equal(reset.activeProvider,'chatgpt');
  assert.equal(reset.providers.find(p=>p.id==='deepseek').hasApiKey,false);
});

test('a saved account selection returns updated ChatGPT settings without changing the default model provider',async t=>{
  const home=mkdtempSync(join(tmpdir(),'nova-account-select-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const store=createModelProviderStore(home);
  store.save({id:'deepseek',apiKey:'test-key',active:true});
  let selected='first';
  let switches=0;
  const oauth={
    selectChatGPTAccount:async id=>{selected=id;},
    chatGPTConnection:async()=>({connected:true,accountLabel:selected,accounts:[{id:'other',label:'Other'}]}),
    cancel:async()=>({status:'connected'}),
  };
  const handle=createModelSettingsControls({store,oauth,googleSettings:()=>({}),exclusive:fn=>{switches++;return fn();}});
  const result=await handle('/model-chatgpt-account-select',{profileId:'second'});
  assert.equal(switches,1);
  assert.equal(result.activeProvider,'deepseek');
  const chatgpt=result.providers.find(p=>p.id==='chatgpt');
  assert.equal(chatgpt.accountLabel,'second');
  assert.deepEqual(chatgpt.accounts,[{id:'other',label:'Other'}]);
  assert.deepEqual(await handle('/model-oauth-cancel',{flowId:'just-committed'}),{status:'connected',cancelled:false});
});

test('Antigravity availability comes from the local CLI and its selection leaves Vertex separate', async t => {
  const home = mkdtempSync(join(tmpdir(),'nova-antigravity-controls-'));
  t.after(() => rmSync(home,{recursive:true,force:true}));
  const store = createModelProviderStore(home);
  let executable = null;
  const handle = createModelSettingsControls({store, exclusive:fn => fn(), googleSettings:() => ({connected:true}),
    oauth:{chatGPTConnection:async () => ({connected:false,accounts:[]})}, antigravityExecutable:() => executable});
  const cli = snapshot => snapshot.providers.find(p => p.id === 'antigravity');
  const initial = await handle('/model-settings',{});
  assert.equal(cli(initial).installed,false);
  assert.equal(cli(initial).configured,false);
  await assert.rejects(handle('/model-provider-save',{id:'antigravity',active:true}),/antigravity_cli_missing/);
  assert.equal(store.active().id,'chatgpt');
  executable = '/fixture/private/path/agy';
  const saved = await handle('/model-provider-save',{id:'antigravity',active:true});
  assert.equal(saved.activeProvider,'antigravity');
  assert.equal(cli(saved).installed,true);
  assert.equal(cli(saved).connected,undefined);
  assert.equal(cli(saved).hasApiKey,false);
  assert.equal(JSON.stringify(saved).includes(executable),false);
  await assert.rejects(handle('/model-oauth-start',{id:'antigravity'}), /invalid_model_settings/);
  executable = null;
  const unavailable = await handle('/model-settings',{});
  assert.equal(unavailable.activeProvider,'antigravity');
  assert.equal(cli(unavailable).installed,false);
  await assert.rejects(handle('/model-provider-activate',{id:'antigravity'}),/antigravity_cli_missing/);
});

/** Per-launch module instances, local SIWC SDK, synthetic accounts and mock helpers only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync,existsSync,linkSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {ROOT} from '../../runtime/sources.mjs';

const profiles={
  main:['OpenNova Workbench Candidate','siwc-keychain','OpenNova.Spark.Funnel.v1'],
  beta:['OpenNova Beta','siwc-keychain-beta','OpenNova.Spark.FriendsBeta.Consent.v1'],
  test:['OpenNova Test','siwc-keychain-test','OpenNova.Spark.Test.Consent.v1'],
};
const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64');

async function accountFixture(t,profile,{oldMain=false}={}){
  const temp=realpathSync(mkdtempSync(join(tmpdir(),'nova-accounts-')));
  const previous=process.env;
  t.after(()=>{process.env=previous;rmSync(temp,{recursive:true,force:true});});
  t.mock.method(globalThis,'fetch',assert.fail);
  const [folder,helperName]=profiles[profile];
  const root=join(temp,'app'),data=join(temp,'Library/Application Support',folder);
  const home=join(data,'bot'),auth=join(data,'auth'),foreign=join(temp,'other');
  const helper=join(root,'output/bin',helperName),login=join(auth,'chatgpt-auth.json');
  for(const dir of [home,auth,foreign,dirname(helper)])mkdirSync(dir,{recursive:true});
  process.env={HOME:temp,OPENNOVA_PACKAGED:'1',OPENNOVA_DATA_PROFILE:profile,OPENNOVA_APP_DATA:data,
    OPENNOVA_SIWC_STORAGE:foreign,OPENNOVA_KEYCHAIN_HELPER:join(foreign,'helper'),OPENAI_API_KEY:'host-key',
    OPENNOVA_FRIENDS_BETA:'1',OPENNOVA_BOT_HOME:join(foreign,'bot')};
  for(const source of ['upstream.lock.json',...['runtime/sources','runtime/paths','agent/settings','agent/google-oauth',
    'agent/model','agent/model-capabilities','agent/model-oauth','agent/authorization-failure','agent/chatgpt','agent/authorize','agent/siwc','agent/antigravity','bot/model-providers',
    'bot/model-settings-controls','bot/tasks/agent-files','bot/spark-invite','bot/images/spark-funnel'].map(f=>'services/'+f+'.mjs')]){
    mkdirSync(dirname(join(root,source)),{recursive:true});
    copyFileSync(join(ROOT,source),join(root,source));
  }
  const sdk='engine/siwc/packages/local/dist';
  mkdirSync(dirname(join(root,sdk)),{recursive:true});
  symlinkSync(join(ROOT,sdk),join(root,sdk));
  // No executable elsewhere can satisfy a lookup. Treat fixture bytes as plaintext.
  writeFileSync(helper,`#!/bin/sh
[ -z "$OPENAI_API_KEY" ] || exit 1
case "$1" in
  check) echo available ;;
  encrypt|decrypt) /bin/cat ;;
  *) exit 1 ;;
esac
`,{mode:0o700});
  const registration=id=>({version:1,id,label:id,clientId:'mock-'+id,status:'connected',savedAt:'2026-01-01',
    scopes:['chatgpt.tokens.use.direct'],credentials:{accessToken:'fixture-only',expiresAt:Date.now()+86400000}});
  const register=()=>writeFileSync(login,JSON.stringify({version:3,provider:'macos-keychain-aes-gcm-v1',
    ciphertext:encode({version:2,activeProfileId:'first',profiles:['first','second'].map(registration),pendingRegistrations:[]})}),{mode:0o600});
  if(oldMain)register();
  const load=id=>import(pathToFileURL(join(root,'services',id+'.mjs')));
  const {loadSettings,accounts}=await load('agent/settings');
  assert.equal(accounts.unified,true);
  assert.equal(loadSettings().storageDir,auth);
  assert.equal(loadSettings().keychainPath,helper);
  const {createModelProviderStore,modelBindingRef}=await load('bot/model-providers');
  const {createModelSettingsControls}=await load('bot/model-settings-controls');
  const {createModelOAuth,googleOAuthSettings}=await load('agent/model-oauth');
  const oauth=createModelOAuth({home});
  t.after(()=>oauth.close());
  const store=createModelProviderStore(home);
  const controls=(client=oauth)=>createModelSettingsControls({store,oauth:client,
    googleSettings:()=>googleOAuthSettings(home),exclusive:fn=>fn(),antigravityExecutable:()=>null});
  return {root,load,home,auth,foreign,helper,register,createModelProviderStore,modelBindingRef,store,controls,oauth,googleOAuthSettings};
}

test('packaged workbench blocks ChatGPT login, chat and vision on a proxy warning and resumes after correction',async t=>{
  const {root,home,controls,load,store}=await accountFixture(t,'test');
  for(const file of readdirSync(join(ROOT,'services/agent')).filter(file=>file.endsWith('.mjs')))
    copyFileSync(join(ROOT,'services/agent',file),join(root,'services/agent',file));
  process.env.OPENNOVA_CONFIG=join(home,'voice.local.json');
  writeFileSync(join(root,'services/agent/harness-proxy.mjs'),`
    import {readFileSync} from 'node:fs';
    export const refreshProxy=()=>JSON.parse(readFileSync(process.env.OPENNOVA_CONFIG)).app.proxyMode==='direct';`);
  let attempts=0;
  const api=controls({start:async()=>{attempts++;return {flowId:'test'};},chatGPTConnection:async()=>({connected:false})});
  const {createNativeFileReader}=await load('agent/native-file-reader');
  const {createTextCompletion}=await load('agent/text-completion');
  const {createSubscriptionAdapter}=await load('agent/provider');
  const {NOVA_MODEL}=await load('agent/model');
  const {diagnosticHint}=await load('agent/errors');
  const calls=[];
  const client={
    async streamResponse({onDelta}){calls.push('text');onDelta('reply');return {text:'reply'};},
    async streamItems(){calls.push('vision');return {output:[{type:'message',role:'assistant',status:'completed',
      content:[{type:'output_text',text:JSON.stringify({status:'read',content:'picture',limitation:null})}]}]};},
  };
  const read=createNativeFileReader({clientFactory:()=>client});
  const complete=createTextCompletion({getProvider:()=>store.active(),clientFactory:()=>client});
  const adapter=createSubscriptionAdapter({LlmAdapter:class {},LlmError:{fromFailure:({code})=>Error(code)}},client,{modelProviderHome:home});
  const chat=()=>Array.fromAsync(adapter.stream({model:NOVA_MODEL,messages:[{role:'user',content:[{type:'text',text:'fixture'}]}]}));
  const image=()=>read({bytes:Buffer.from('fixture'),filename:'fixture.png',mime:'image/png',question:'picture?'});
  const text=()=>complete({system:'test',text:'question'});
  writeFileSync(process.env.OPENNOVA_CONFIG,JSON.stringify({app:{proxyMode:'manual',proxy:'invalid'}}));
  assert.equal((await api('/model-settings',{})).activeProvider,null);
  await assert.rejects(api('/model-oauth-start',{id:'chatgpt'}),/proxy_configuration_unavailable/);
  assert.equal(attempts,0);
  store.activate('chatgpt');
  for(const operation of [chat,text,image]){
    await assert.rejects(operation(),error=>{
      assert.equal(error.message,'proxy_configuration_unavailable');
      assert.match(diagnosticHint(error),/设置与诊断 → 测试连接/);
      return true;
    });
  }
  assert.deepEqual(calls,[]);
  writeFileSync(process.env.OPENNOVA_CONFIG,JSON.stringify({app:{proxyMode:'direct'}}));
  assert.deepEqual(await api('/model-oauth-start',{id:'chatgpt'}),{flowId:'test'});
  assert.equal(attempts,1);
  assert.equal((await chat()).at(-1).reason.kind,'stop');
  assert.equal(await text(),'reply');
  assert.equal((await image()).content,'picture');
  assert.deepEqual(calls,['text','text','vision']);
});

for(const [profile,[,,purpose]] of Object.entries(profiles)){
  test(profile+': first ChatGPT login, account switch, restart and removal never choose a fallback',async t=>{
    const {home,foreign,store,register,controls,createModelProviderStore,modelBindingRef,googleOAuthSettings,helper}=await accountFixture(t,profile);
    rmSync(home,{recursive:true});
    const api=controls();
    assert.equal(store.selected(),null);
    assert.throws(()=>store.activeRef(),/spark_beta_chat_model_required/);
    const initial=(await api('/model-settings',{})).providers.find(p=>p.id==='chatgpt');
    assert.deepEqual(initial.accounts,[]);
    assert.equal(initial.model,'gpt-6.3-astra');
    await assert.rejects(api('/model-provider-activate',{id:'chatgpt'}),/model_authorization_required/);
    assert.throws(()=>store.save({id:'openai',active:true}),/model_api_key_required/);
    const signIn=controls({start:async()=>register()});
    await signIn('/model-oauth-start',{id:'chatgpt'});
    assert.equal(store.selected(),null);
    assert.equal(createModelProviderStore(home).selected(),null);
    const chat=await api('/model-provider-activate',{id:'chatgpt'});
    assert.equal(chat.providers.find(p=>p.id==='chatgpt').accountLabel,'first');
    const restored=createModelProviderStore(home).active();
    assert.equal(restored.id,'chatgpt');
    assert.equal(restored.model,'gpt-6.3-astra');
    for(const accounts of [[],undefined]){
      const disconnected=controls({chatGPTConnection:async()=>({connected:false,accounts})});
      const state=await disconnected('/model-settings',{});
      assert.equal(state.activeProvider,null);
      assert.ok(state.providers.every(p=>!p.active));
    }
    const apiKey='fixture-'+profile;
    await api('/model-provider-save',{id:'openai',apiKey,active:true});
    const changed=await api('/model-chatgpt-account-select',{profileId:'second'});
    assert.equal(changed.activeProvider,'openai');
    assert.equal(changed.providers.find(p=>p.id==='chatgpt').accountLabel,'second');
    assert.ok(!JSON.stringify(changed).includes(apiKey));
    const disconnected=controls({chatGPTConnection:async()=>({connected:false})});
    assert.equal((await disconnected('/model-settings',{})).activeProvider,'openai');
    assert.equal(createModelProviderStore(home).active().apiKey,apiKey);
    const ref=store.activeRef(),other={...ref,dataProfile:profile==='main'?'beta':'main'};
    assert.equal(store.resolveRef(JSON.parse(JSON.stringify(ref))).apiKey,apiKey);
    assert.throws(()=>store.resolveRef(other),/model_provider_changed/);
    assert.throws(()=>modelBindingRef(other),/model_provider_changed/);
    const {dataProfile,...legacy}=ref;
    assert.equal(dataProfile,profile);
    if(profile!=='test'){
      assert.equal(JSON.stringify(modelBindingRef(ref)),JSON.stringify(legacy));
      assert.equal(store.resolveRef(legacy).apiKey,apiKey);
    }else assert.throws(()=>store.resolveRef(legacy),/model_provider_changed/);
    assert.throws(()=>createModelProviderStore(foreign).active(),/invalid_model_settings/);
    assert.throws(()=>googleOAuthSettings(foreign),/google_credentials_unavailable/);
    await api('/model-provider-remove',{id:'openai',fallbackProvider:null});
    assert.equal(createModelProviderStore(home).selected(),null);
    assert.throws(()=>store.resolveRef(ref),/model_provider_changed/);
    rmSync(helper);
    assert.equal((await api('/model-settings',{})).providers.find(p=>p.id==='chatgpt').connected,false);
    await assert.rejects(api('/model-provider-activate',{id:'chatgpt'}),/model_authorization_required/);
  });

  test(profile+': DeepSeek thinking and saved run bindings stay in the selected data space',async t=>{
    const {home,store,controls,createModelProviderStore,modelBindingRef,foreign}=await accountFixture(t,profile);
    const api=controls(),id='deepseek',apiKey='fixture-'+profile;
    assert.equal((await api('/model-provider-save',{id,apiKey,thinking:true})).activeProvider,null);
    await api('/model-provider-activate',{id});
    const restarted=createModelProviderStore(home);
    const ref=restarted.activeRef();
    const revision=store.visualRevision();
    assert.ok(revision);
    assert.equal(restarted.visualRevision(),revision);
    assert.throws(()=>createModelProviderStore(foreign).visualRevision(),/invalid_model_settings/);
    assert.equal(ref.dataProfile,profile);
    assert.equal(modelBindingRef(ref).thinking,true);
    assert.equal(restarted.resolveRef(ref).thinking,true);
    assert.equal(restarted.active().apiKey,apiKey);
    assert.throws(()=>createModelProviderStore(foreign).active(),/invalid_model_settings/);
    const other={...ref,dataProfile:profile==='main'?'test':'main'};
    assert.throws(()=>store.resolveRef(other),/model_provider_changed/);
    assert.throws(()=>modelBindingRef(other),/model_provider_changed/);
    await api('/model-provider-save',{id,thinking:false});
    const off=restarted.activeRef();
    assert.notEqual(restarted.visualRevision(),revision);
    assert.equal(Object.hasOwn(off,'thinking'),false);
    assert.equal(restarted.resolveRef(ref).thinking,true);
    const {dataProfile,...legacy}=off;
    await api('/model-provider-save',{id,thinking:true});
    if(profile==='test')assert.throws(()=>store.resolveRef(legacy),/model_provider_changed/);
    else {
      assert.equal(store.resolveRef(legacy).thinking,false);
      assert.equal(JSON.stringify(modelBindingRef(off)),JSON.stringify(legacy));
    }
  });

  test(profile+': Spark guest grants and interrupted invitations use only the matching helper and consent',async t=>{
    const {load,helper}=await accountFixture(t,profile);
    const {unsealGuest,activateGuest}=await load('bot/images/spark-funnel');
    const endpoint='https://fixture.example.ts.net:8443',instanceId='1'.repeat(32),token='2'.repeat(64);
    const userId='guest_'+'3'.repeat(32),guest={endpoint,instanceId,token,userId};
    const sealedGuest=encode([purpose,guest]);
    assert.deepEqual(unsealGuest({sealedGuest}),guest);
    for(const [,,other] of Object.values(profiles))if(other!==purpose)
      assert.throws(()=>unsealGuest({sealedGuest:encode([other,guest])}),/spark_api_keychain/);
    const invite='ON6.fixture.example.ts.net.'+instanceId+'.'+'4'.repeat(64);
    let stored,attempts=0;
    const deps={read:()=>stored&&unsealGuest(stored),save:value=>{stored=value;},
      activate:async()=>{attempts++;throw Error('reply lost');},
      probe:async()=>({role:'guest',userId,instanceId})};
    await assert.rejects(activateGuest(invite,deps),/spark_api_invite_uncertain/);
    const pending=deps.read();
    assert.ok(pending.pending);
    await activateGuest(invite,deps);
    assert.equal(attempts,1);
    assert.deepEqual(deps.read(),{...guest,token:pending.token});
    rmSync(helper);
    assert.throws(deps.read,/spark_api_keychain/);
  });
}

test('main keeps saved ChatGPT models and the selected provider across sign-in and restart',async t=>{
  const {home,store,createModelProviderStore,controls}=await accountFixture(t,'main',{oldMain:true});
  const file=join(home,'model-providers.json');
  for(const [model,activeProvider] of [
    ['gpt-6.2-sol',null],['gpt-6.2-sol','chatgpt'],['custom-chat-model','chatgpt'],['custom-chat-model','openai'],
  ]){
    const entries={chatgpt:{model},openai:{model:'gpt-4.1',apiKey:'fixture-key'}};
    const selection=activeProvider ? {activeProvider} : {activeProvider:'chatgpt',chatGPTSelected:false};
    const original=JSON.stringify({...selection,entries});
    writeFileSync(file,original,{mode:0o600});
    store.prepareChatGPTLogin();
    const state=await controls()('/model-settings',{});
    assert.equal(state.providers.find(p=>p.id==='chatgpt').model,model);
    assert.equal(state.activeProvider,activeProvider);
    const restored=createModelProviderStore(home).selected();
    assert.equal(restored?.id ?? null,activeProvider);
    assert.equal(restored?.model,entries[activeProvider]?.model);
    assert.equal(readFileSync(file,'utf8'),original);
  }
});

test('main preserves a pre-existing implicit ChatGPT default without rewriting the model file',async t=>{
  const {home,store,controls}=await accountFixture(t,'main',{oldMain:true});
  assert.equal(store.active().id,'chatgpt');
  assert.equal(store.active().model,'gpt-6.2-sol');
  assert.equal((await controls()('/model-settings',{})).activeProvider,'chatgpt');
  assert.equal(existsSync(join(home,'model-providers.json')),false);
});

test('native first login also keeps main unselected across a relaunch',async t=>{
  const {load,register,home,createModelProviderStore}=await accountFixture(t,'main');
  const {authorizeAccount}=await load('agent/authorize');
  const clientFactory=()=>({getSession:async()=>({status:'disconnected'}),signIn:async()=>{
    register();
    return {status:'connected',sharing:true};
  }});
  await authorizeAccount([],{port:0,clientFactory,log:()=>{}});
  const restored=createModelProviderStore(home);
  assert.equal(restored.selected(),null);
  assert.equal(restored.snapshot().providers.find(p=>p.id==='chatgpt').model,'gpt-6.3-astra');
});

test('Beta reads old choices without rewriting, and rejects model and Google credential aliases',async t=>{
  const {home,store,foreign,googleOAuthSettings}=await accountFixture(t,'beta');
  const file=join(home,'model-providers.json');
  const entries={chatgpt:{model:'sample'},deepseek:{model:'deepseek-flash',apiKey:'fixture-key'}};
  for(const [activeProvider,betaChatGPTSelected,expected] of [
    ['chatgpt',undefined,null],['chatgpt',true,'chatgpt'],['deepseek',false,'deepseek'],[null,false,null],
  ]){
    const original=JSON.stringify({activeProvider,betaChatGPTSelected,entries});
    writeFileSync(file,original,{mode:0o600});
    const state=store.snapshot();
    assert.equal(state.activeProvider,expected);
    assert.equal(state.providers.find(p=>p.id==='chatgpt').model,entries.chatgpt.model);
    assert.equal(readFileSync(file,'utf8'),original);
  }
  const external=join(foreign,'other.json');
  copyFileSync(file,external);
  rmSync(file);
  symlinkSync(external,file);
  assert.throws(()=>store.active(),/invalid_model_settings/);
  linkSync(external,join(home,'google-model-oauth.json'));
  assert.throws(()=>googleOAuthSettings(home),/google_credentials_unavailable/);
});

/** Local fixture only. No network, login SDK, installed app or real account. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {Readable} from 'node:stream';
import {pathToFileURL} from 'node:url';
import {ROOT,runtimeSources} from '../../runtime/sources.mjs';
import {buildArtifacts} from '../../../scripts/build-record.mjs';
import {buildWeb} from '../web/build.mjs';

function bundle(t,beta=true){
  const temp=mkdtempSync(join(tmpdir(),'nova friends bundle '));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root=join(temp,'app'),home=join(temp,'home');
  mkdirSync(home);
  for(const name of ['runtime/paths','agent/settings','agent/authorization-failure',
    'runtime/sources','agent/antigravity','agent/model','agent/model-capabilities','agent/google-oauth','bot/model-providers','bot/web-http','bot/model-settings-controls',
    'bot/friends-beta','bot/tasks/agent-files','bot/tasks/feature-release','bot/images/ark-credentials',
    'bot/spark-invite','bot/aesthetic-video-models','bot/images/h3-native','bot/images/providers',
    'bot/images/spark-api','bot/images/spark-access','bot/images/spark-funnel']){
    const file='services/'+name+'.mjs';
    mkdirSync(dirname(join(root,file)),{recursive:true});
    copyFileSync(join(ROOT,file),join(root,file));
  }
  if(beta){
    mkdirSync(join(root,'packaging/macos'),{recursive:true});
    writeFileSync(join(root,'packaging/macos/friends-beta.json'),'{}');
  }
  return {root,home,load:name=>import(pathToFileURL(join(root,'services/bot/'+name+'.mjs')))};
}

test('both editions require SIWC and encryption but only advertise their own version',async t=>{
  for(const beta of [false,true]){
    const {root,load}=bundle(t,beta);
    assert.equal((await load('friends-beta')).friendsBeta,beta);
    const files=buildArtifacts(root);
    for(const module of ['index','items'])assert.ok(files.includes('engine/siwc/packages/local/dist/'+module+'.js'));
    assert.equal(files.includes('output/bin/siwc-keychain'),process.platform==='darwin');
    const {publicVersion}=await load('tasks/feature-release');
    const release={releaseDate:'2026-12-28',version:'26.1228.108',build:'108'};
    for(const channel of ['friends-beta','workbench-candidate']){
      const display=publicVersion({...release,channel,bundleIdentifier:'local.opennova.'+channel});
      assert.equal(display?.version,(channel==='friends-beta')===beta?release.version:undefined);
    }
  }
});

test('separate production bundles keep guest generation and omit owner controls only in Beta',async t=>{
  const root=mkdtempSync(join(tmpdir(),'nova web bundles '));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const plugin=runtimeSources().botRoot;
  for(const friendsBeta of [true,false]){
    const outdir=join(root,friendsBeta?'guest':'owner'),assets=join(outdir,'assets');
    await buildWeb({plugin,outdir,friendsBeta});
    const source=readdirSync(assets).filter(file=>file.endsWith('.js'))
      .map(file=>readFileSync(join(assets,file),'utf8')).join('\n');
    assert.equal(source.includes('关于 OpenNova Beta'),friendsBeta);
    for(const value of ['spark-access','批量创建邀请码','高级连接设置',
      'voice-devices-select','voice-control','应用并升级正式版…']){
      assert.equal(source.includes(value),!friendsBeta,value);
    }
    for(const value of ['打开本地项目','media-credential-save','model-provider-save','spark-quick','short-video-state',
      'music-action','social-image-action','打开 Google 授权页','model-chatgpt-account-select','打开 ChatGPT 授权页']){
      assert.ok(source.includes(value),value);
    }
  }
});

test('Beta requires explicit selection after OAuth, preserves a saved key and clears removed defaults',async t=>{
  const {home,load}=bundle(t);
  const {createModelSettingsControls}=await load('model-settings-controls');
  const {createModelProviderStore}=await load('model-providers');
  const store=createModelProviderStore(home);
  let connected=false,user='test-1';
  const oauth={
    chatGPTConnection:async()=>({connected,accounts:[],...(connected?{accountLabel:user}:{})}),
    connected:async id=>id==='chatgpt'&&connected,
    selectChatGPTAccount:async id=>{user=id;},
  };
  const handle=createModelSettingsControls({store,oauth,exclusive:fn=>fn(),googleSettings:()=>({}),antigravityExecutable:()=>null});
  const chat=s=>s.providers.find(p=>p.id==='chatgpt');
  const fresh=await handle('/model-settings',{});
  assert.equal(fresh.activeProvider,null);
  assert.equal(chat(fresh).connected,false);
  assert.equal(chat(fresh).active,false);
  assert.throws(()=>store.activeRef(),/spark_beta_chat_model_required/);
  for(const route of ['model-provider-save','model-provider-activate'])
    await assert.rejects(handle('/'+route,{id:'chatgpt',active:true}),/model_authorization_required/);
  const selected=await handle('/model-provider-save',{id:'deepseek',apiKey:'temporary-test-key',active:true});
  assert.equal(selected.activeProvider,'deepseek');
  assert.ok(!JSON.stringify(selected).includes('temporary-test-key'));
  connected=true;
  const switched=await handle('/model-chatgpt-account-select',{profileId:'test-2'});
  assert.equal(switched.activeProvider,'deepseek');
  assert.equal(chat(switched).accountLabel,'test-2');
  assert.equal(createModelProviderStore(home).active().apiKey,'temporary-test-key');
  await assert.rejects(handle('/model-provider-remove',{id:'deepseek',fallbackProvider:'chatgpt'}),/active_provider_remove/);
  const empty=await handle('/model-provider-remove',{id:'deepseek',fallbackProvider:null});
  assert.equal(empty.activeProvider,null);
  assert.equal(createModelProviderStore(home).selected(),null);
  assert.equal(chat(empty).connected,true);
  await handle('/model-provider-save',{id:'chatgpt',model:'test-model',active:false});
  assert.equal(store.snapshot().activeProvider,null);
  assert.equal((await handle('/model-provider-activate',{id:'chatgpt'})).activeProvider,'chatgpt');
  assert.equal(createModelProviderStore(home).active().model,'test-model');
  connected=false;
  const disconnected=await handle('/model-settings',{});
  assert.equal(disconnected.activeProvider,null);
  assert.ok(disconnected.providers.every(p=>!p.active));
  await assert.rejects(handle('/model-provider-activate',{id:'chatgpt'}),/model_authorization_required/);
});

test('pre-OAuth Beta defaults are inert and do not rewrite an existing key on read',async t=>{
  const {home,load}=bundle(t);
  const {createModelProviderStore}=await load('model-providers');
  const file=join(home,'model-providers.json');
  const entries={chatgpt:{model:'gpt-test'},openai:{model:'saved-model',apiKey:'fixture-only'}};
  for(const activeProvider of ['chatgpt','openai',null]){
    const previous=JSON.stringify({activeProvider,entries});
    writeFileSync(file,previous,{mode:0o600});
    const store=createModelProviderStore(home);
    assert.equal(store.snapshot().activeProvider,activeProvider==='openai'?'openai':null);
    if(activeProvider==='openai')assert.equal(store.active().apiKey,'fixture-only');
    else assert.throws(()=>store.active(),/spark_beta_chat_model_required/);
    assert.equal(readFileSync(file,'utf8'),previous);
  }
  writeFileSync(file,JSON.stringify({activeProvider:'openai',entries:{chatgpt:entries.chatgpt}}));
  assert.throws(()=>createModelProviderStore(home).active(),/invalid_model_settings/);
});

test('authenticated browser rejects owner operations before dispatch and preserves creation routes',async t=>{
  const {root,load}=bundle(t);
  const {browserHandler}=await load('web-http');
  const {betaRestricted}=await load('friends-beta');
  const calls=[];
  const handle=browserHandler({assets:root},async path=>{calls.push(path);return {ok:true};});
  const host='127.0.0.1:18599';
  const headers={host,origin:'http://'+host,'content-type':'application/json','x-opennova-web':'1'};
  async function post(url,body={}){
    const req=Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]),{headers,method:'POST',url,socket:{localPort:18599}});
    const res={setHeader(name,value){if(name==='Set-Cookie')headers.cookie=value.split(';')[0];if(name==='Cache-Control')this.cache=value;},
      writeHead(status){this.status=status;},end(text){this.body=JSON.parse(text);}};
    assert.equal(await handle(req,res),true);
    return res;
  }
  const login=await post('/web/session');
  assert.equal(login.status,200);
  headers['x-opennova-csrf']=login.body.csrf;
  for(const [name,body] of [['spark-access'],['browser-access',{action:'enableRead'}],['browser-access',{action:'disableRead'}],['desktop-open'],['computer-use'],['computer-retry'],['computer-summary'],
    ['voice-devices'],['voice-devices-select'],['voice-control'],
    ['background-task-feature-upgrade'],['project-development-open',{kind:'opennova'}],
    ['background-task-start',{selfDevelopment:true}],['short-video-state',{pairVideo:true}]]){
    assert.equal(betaRestricted('/'+name,body),true,name);
    assert.equal((await post('/web/api/'+name,body)).status,403,name);
  }
  assert.equal((await post('/web/api/voice-device-settings')).status,403);
  assert.equal(betaRestricted('/voice-device-settings'),false);
  assert.deepEqual(calls,[]);
  for(const name of ['projects','spark-quick','media-credential-save','short-video-state','short-video-action',
    'music-action','social-image-action','project-development-open','model-settings','model-oauth-start',
    'model-oauth-status','model-oauth-cancel','model-chatgpt-account-select']){
    const result=await post('/web/api/'+name,name.startsWith('model-')?{id:'chatgpt'}:{kind:'local'});
    assert.equal(result.status,200,name);
    if(name.startsWith('model-'))assert.equal(result.cache,'no-store');
    assert.equal(calls.at(-1),'/'+name);
  }
});

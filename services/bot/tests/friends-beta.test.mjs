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
import {createModelProviderStore} from '../model-providers.mjs';
import {buildWeb} from '../web/build.mjs';

function bundle(t,beta=true){
  const temp=mkdtempSync(join(tmpdir(),'nova friends bundle '));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root=join(temp,'app'),home=join(temp,'home');
  mkdirSync(home);
  for(const name of ['runtime/sources','agent/antigravity','agent/model','bot/web-http','bot/model-settings-controls',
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

test('only the marked build excludes SIWC, retains encryption and advertises its own version',async t=>{
  for(const beta of [false,true]){
    const {root,load}=bundle(t,beta);
    assert.equal((await load('friends-beta')).friendsBeta,beta);
    const files=buildArtifacts(root);
    assert.equal(files.some(f=>f.startsWith('engine/siwc/')),!beta);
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
    for(const value of ['spark-access','批量创建邀请码','model-chatgpt-account-select','打开 ChatGPT 授权页',
      'voice-devices-select','voice-control','应用并升级正式版…']){
      assert.equal(source.includes(value),!friendsBeta,value);
    }
    for(const value of ['打开本地项目','media-credential-save','model-provider-save','spark-quick','short-video-state',
      'music-action','social-image-action','打开 Google 授权页']){
      assert.ok(source.includes(value),value);
    }
  }
});

test('model settings skip the login SDK, prevent account control and retain guest API selection',async t=>{
  const {home,load}=bundle(t);
  const {createModelSettingsControls}=await load('model-settings-controls');
  const store=createModelProviderStore(home);
  const handle=createModelSettingsControls({store,oauth:{},exclusive:fn=>fn(),googleSettings:()=>({}),antigravityExecutable:()=>null});
  const fresh=await handle('/model-settings',{});
  assert.equal(fresh.activeProvider,null);
  assert.ok(!fresh.providers.some(p=>p.id==='chatgpt'));
  for(const route of ['model-provider-save','model-provider-activate','model-oauth-start','model-chatgpt-account-select']){
    await assert.rejects(handle('/'+route,{id:'chatgpt'}),/unknown_model_provider/);
  }
  const selected=await handle('/model-provider-save',{id:'deepseek',apiKey:'temporary-test-key',active:true});
  assert.equal(selected.activeProvider,'deepseek');
  assert.ok(!JSON.stringify(selected).includes('temporary-test-key'));
  const empty=await handle('/model-provider-remove',{id:'deepseek',fallbackProvider:'chatgpt'});
  assert.equal(empty.activeProvider,null);
  assert.ok(!empty.providers.some(p=>p.id==='chatgpt'));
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
    const res={setHeader(name,value){if(name==='Set-Cookie')headers.cookie=value.split(';')[0];},
      writeHead(status){this.status=status;},end(text){this.body=JSON.parse(text);}};
    assert.equal(await handle(req,res),true);
    return res;
  }
  const login=await post('/web/session');
  assert.equal(login.status,200);
  headers['x-opennova-csrf']=login.body.csrf;
  for(const [name,body] of [['spark-access'],['desktop-open'],['computer-use'],['computer-retry'],['computer-summary'],
    ['voice-devices'],['voice-devices-select'],['voice-control'],['model-chatgpt-account-select'],
    ['model-oauth-start',{id:'chatgpt'}],['background-task-feature-upgrade'],['project-development-open',{kind:'opennova'}],
    ['background-task-start',{selfDevelopment:true}],['short-video-state',{pairVideo:true}]]){
    assert.equal(betaRestricted('/'+name,body),true,name);
    assert.equal((await post('/web/api/'+name,body)).status,403,name);
  }
  assert.equal((await post('/web/api/voice-device-settings')).status,403);
  assert.equal(betaRestricted('/voice-device-settings'),false);
  assert.deepEqual(calls,[]);
  for(const name of ['projects','spark-quick','media-credential-save','short-video-state','short-video-action',
    'music-action','social-image-action','project-development-open','model-settings']){
    const result=await post('/web/api/'+name,{kind:'local'});
    assert.equal(result.status,200,name);
    assert.equal(calls.at(-1),'/'+name);
  }
});

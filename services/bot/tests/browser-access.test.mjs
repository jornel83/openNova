import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createControls} from '../controls.mjs';
import {createBridge} from '../http.mjs';
import {WebApi} from '../web/api.mjs';
import {betaRestricted} from '../friends-beta.mjs';
import {canObserveVideo} from '../../../extensions/browser/video-site.mjs';
import {browserAccessRequest} from '../browser-access.mjs';
import {lifecycleHost} from './fixtures/lifecycle-host.mjs';

const site='www.xiaohongshu.com',short='xhslink.com',route='/web/api/browser-access';
const invalid=[
  {}, {action:'enableRead',enabled:true},{action:'disableRead',enabled:false},{action:'install'},{action:'connect'},
  {action:'status',url:'https://'+site+'/explore/123?token=private'},
  ...[null,0,'',{},[site],'www.example.org','https://'+site,site+':443',site+'/explore',
    site+'?token=private',site+'#private','user@'+site,site.toUpperCase(),site+'.invalid',site+'.',site+'\n','m.'+short]
    .map(site=>({action:'enableRead',site})),
];

function mock(t){
  let read=false;
  const calls=[],writes=[];
  const bridge={async browserAccess(request){
    calls.push(request);
    return {state:'ready',site:request.site,base:'fixture',ticket:'private',profile:'test'};
  }};
  const browserAccess={access:()=>({read,search:false}),setRead:enabled=>{writes.push(enabled);read=enabled;},desktop:()=>bridge};
  const handle=createControls({browserAccess,trash:{}});
  return {handle,call:body=>handle('/browser-access',body,true),bridge,calls,writes,browserAccess};
}

async function session(origin){
  const post=(path,body,headers)=>fetch(origin+path,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
  const base={Origin:origin,'X-OpenNova-Web':'1'};
  const res=await post('/web/session',{},base);
  const cookie={...base,Cookie:res.headers.get('set-cookie').split(';')[0]};
  const headers={...cookie,'X-OpenNova-CSRF':(await res.json()).csrf};
  return {post,base,cookie,headers,call:async(name,body)=>{
    const response=await post('/web/api/'+name,body,headers);
    const data=await response.json();
    assert.equal(response.status,200,JSON.stringify(data));
    return data;
  }};
}

test('only authenticated workbench calls can change link access or contact the extension',async t=>{
  const {handle,calls,writes}=mock(t);
  const server=createBridge({handle,token:'test-only',web:{assets:tmpdir()}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const origin='http://127.0.0.1:'+server.address().port;
  const {post,base,cookie,headers,call}=await session(origin);
  const enable={action:'enableRead',site};
  for(const action of ['status','enableRead','disableRead','connect','install']){
    const body={action,site,webClient:true,interactiveWeb:true};
    await assert.rejects(handle('/browser-access',body),/browser_access_forbidden/);
    const bearer=await post('/browser-access',body,{Authorization:'Bearer test-only'});
    assert.deepEqual(await bearer.json(),{error:'browser_access_forbidden'});
    assert.equal(betaRestricted('/browser-access',body),true);
  }
  assert.equal((await post(route,enable,base)).status,401);
  assert.equal((await post(route,enable,cookie)).status,403);
  assert.equal((await post(route,{action:'disableRead'},cookie)).status,403);
  assert.equal((await post(route,enable,{...headers,Origin:'https://untrusted.invalid'})).status,403);
  assert.equal((await post(route,enable,{...headers,'Sec-Fetch-Site':'cross-site'})).status,403);
  assert.equal((await post(route+'?url=private',enable,headers)).status,400);
  assert.equal((await post('/web/api/desktop/native',{},headers)).status,404);
  assert.equal((await post('/desktop/native',{},headers)).status,403);
  for(const body of invalid){
    const r=await post(route,body,headers);
    assert.equal(r.status,400);
    assert.deepEqual(await r.json(),{error:'invalid_browser_access'});
  }
  const request=body=>call('browser-access',body);
  const disabled={state:'disabled',read:false,search:false};
  assert.deepEqual(await request({action:'status'}),disabled);
  for(const action of ['status','connect','install'])assert.deepEqual(await request({action,site}),{...disabled,site});
  assert.equal(calls.length+writes.length,0);
  assert.deepEqual(await request(enable),{site,read:true,search:false,state:'ready'});
  assert.deepEqual(calls,[{action:'status',site}]);
  assert.deepEqual(await request({action:'status'}),{read:true,search:false,state:'readable'});
  for(const action of ['status','connect','install']){
    assert.deepEqual(await request({action,site:short}),{site:short,read:true,search:false,state:'ready'});
  }
  assert.deepEqual(calls,[{action:'status',site},...['status','connect','install'].map(action=>({action,site:short}))]);
  assert.deepEqual(await request({action:'disableRead',site}),{...disabled,site});
  assert.deepEqual(await request({action:'status',site}),{...disabled,site});
  assert.deepEqual(await request({action:'enableRead'}),{read:true,search:false,state:'readable'});
  assert.deepEqual(await request({action:'disableRead'}),disabled);
  assert.equal(calls.length,4);
  assert.deepEqual(writes,[true,false,true,false]);
});

test('only a matching site and recognized connection state return to the workbench',async t=>{
  const {call,bridge,browserAccess,calls}=mock(t);
  browserAccess.setRead=()=>{throw Error('private');};
  await assert.rejects(call({action:'enableRead',site}),{message:'browser_read_save_failed'});
  await assert.rejects(call({action:'disableRead'}),{message:'browser_read_save_failed'});
  assert.deepEqual(calls,[]);
  let read=true;
  browserAccess.access=()=>({read,search:true});
  const status=()=>call({action:'status',site});
  for(const state of ['not_installed','disconnected','connecting','permission','denied','ready','legacy','offline','unavailable']){
    bridge.browserAccess=async()=>({state,token:'private'});
    assert.deepEqual(await status(),{read:true,search:true,state,site});
  }
  for(const fn of [undefined,async()=>{throw Error('private');},async()=>({state:'private'}),
                  async()=>({state:'ready',site:short})]){
    bridge.browserAccess=fn;
    assert.deepEqual(await status(),{read:true,search:true,state:'unavailable',site});
  }
  bridge.browserAccess=async()=>{read=false;return {state:'ready'};};
  assert.deepEqual(await status(),{read:false,search:true,state:'disabled',site});
  read=true;
  browserAccess.desktop=()=>undefined;
  assert.equal((await status()).state,'unavailable');
});

test('disabling reads leaves search and the paired browser alone, including a late status reply',async()=>{
  let read=true,calls=0;
  const probe=Promise.withResolvers();
  const desktop=()=>{calls++;return {browserAccess:()=>probe.promise};};
  const browserAccess={access:()=>({read,search:true}),setRead:value=>{read=value;},desktop};
  const handle=createControls({browserAccess,trash:{}});
  const request=action=>handle('/browser-access',{action,site},true);
  const pending=request('status');
  const disabled={read:false,search:true,site,state:'disabled'};
  assert.deepEqual(await request('disableRead'),disabled);
  assert.deepEqual(await request('connect'),disabled);
  probe.resolve({site,state:'ready'});
  assert.deepEqual(await pending,disabled);
  assert.equal(calls,1);
});

test('host preflight matches the exact supported video domains including short links',()=>{
  for(const [host,path,alias] of [
    ['xiaohongshu.com','/explore/abc',short],['douyin.com','/video/123','v.douyin.com'],
    ['bilibili.com','/video/BV123','b23.tv'],['kuaishou.com','/short-video/abc','v.kuaishou.com'],
    ['youtube.com','/shorts/abc','youtu.be'],
  ]){
    for(const prefix of ['','m.','www.']){
      for(const [site,suffix] of [[prefix+host,path],[prefix+alias,'/abc']]){
        const req={action:'status',site};
        if(canObserveVideo('https://'+site+suffix))assert.deepEqual(browserAccessRequest(req),req);
        else assert.throws(()=>browserAccessRequest(req),/invalid_browser_access/);
      }
    }
  }
});

test('WebApi checks the local request before even creating a session and keeps edits out of the wire body',async t=>{
  const seen=[],api=new WebApi();
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    seen.push([url,JSON.parse(options.body)]);
    return Response.json(url==='/web/session'?{csrf:'fixture'}:{state:'permission'});
  });
  for(const body of invalid)await assert.rejects(api.call('browser-access',body),{code:'invalid_browser_access'});
  const previous=Object.getOwnPropertyDescriptor(globalThis,'document');
  t.after(()=>{if(previous)Object.defineProperty(globalThis,'document',previous);else delete globalThis.document;});
  globalThis.document={hidden:true};
  for(const action of ['enableRead','disableRead','connect','install'])
    await assert.rejects(api.call('browser-access',{action,site}),{code:'browser_access_forbidden'});
  assert.deepEqual(seen,[]);
  globalThis.document.hidden=false;
  const oldNavigator=Object.getOwnPropertyDescriptor(globalThis,'navigator');
  const userActivation={isActive:false};
  Object.defineProperty(globalThis,'navigator',{configurable:true,value:{userActivation}});
  t.after(()=>{if(oldNavigator)Object.defineProperty(globalThis,'navigator',oldNavigator);else delete globalThis.navigator;});
  await assert.rejects(api.call('browser-access',{action:'disableRead'}),{code:'browser_access_forbidden'});
  await assert.rejects(api.call('browser-access',{action:'install',site}),{code:'browser_access_forbidden'});
  assert.deepEqual(seen,[]);
  userActivation.isActive=true;
  const draft={action:'connect',site};
  const work=api.call('browser-access',draft);
  draft.url='private';draft.site='https://'+site+'/explore/abc';
  await work;
  await api.call('browser-access',{action:'disableRead'});
  assert.deepEqual(seen,[['/web/session',{}],[route,{action:'connect',site}],[route,{action:'disableRead'}]]);
});

test('running offline host reads opt-in immediately, across restart and after explicit opt-out',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nova-links-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const config=join(dir,'voice.local.json');
  const before={web:{enabled:false,provider:'deepseek'},app:{proxyMode:'direct'},other:9};
  writeFileSync(config,JSON.stringify(before));
  const host=await lifecycleHost(t,{hostEnv:{HOME:dir,OPENNOVA_CONFIG:config,OPENNOVA_SECRETS_FILE:join(dir,'unused.json')}});
  const boot=async()=>session(new URL((await host.start()).webUrl).origin);
  let web=await boot();
  async function check(read){
    const result=await web.call('browser-access',{action:'status'});
    const {webAccess}=await web.call('short-video-state',{researchOnly:true});
    assert.deepEqual(result,{read,search:false,state:read?'readable':'disabled'});
    assert.equal(webAccess.read,read);
    assert.equal(webAccess.search,false);
  }
  await check(false);
  assert.equal(readFileSync(config,'utf8'),JSON.stringify(before));
  assert.deepEqual(await web.call('browser-access',{action:'enableRead'}),{read:true,search:false,state:'readable'});
  await check(true);
  assert.deepEqual(JSON.parse(readFileSync(config,'utf8')),{...before,web:{...before.web,readUserLinks:true}});
  await host.stop();
  web=await boot();
  await check(true);
  assert.deepEqual(await web.call('browser-access',{action:'disableRead',site}),
    {site,state:'disabled',read:false,search:false});
  assert.deepEqual(JSON.parse(readFileSync(config,'utf8')),{...before,web:{...before.web,readUserLinks:false}});
  await check(false);
  await web.call('browser-access',{action:'enableRead'});
  await check(true);
});

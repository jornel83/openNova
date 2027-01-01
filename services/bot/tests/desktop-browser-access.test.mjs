// Standalone integration entry: real loopback HTTP + WebSockets, in-memory
// Chrome and native messaging, simulated documents. No installed components.
import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as wait} from 'node:timers/promises';
import {WebSocket} from '../desktop/node_modules/ws/wrapper.mjs';
import {createBridge} from '../http.mjs';
import {createDesktop} from '../desktop/controller.mjs';
import {startBridgeWorker} from '../../../extensions/browser/bridge-worker.mjs';
import {createVideoSession} from '../../../extensions/browser/video-session.mjs';

const extensionId='a'.repeat(32),origin='chrome-extension://'+extensionId;
const site='www.xiaohongshu.com',short='xhslink.com',other='www.douyin.com';
const pattern='https://'+site+'/*',clip='https://'+site+'/explore/video?share=private';
const identity={EXTENSION_ID:extensionId,NATIVE_HOST:'local.opennova.browser'};
async function until(check){
  for(let i=0;i<200;i++){if(await check())return;await wait(10);}
  assert.fail('Timed out waiting for '+check);
}
async function host(t,profile='test',prepare=async()=>({ok:true})){
  const home=mkdtempSync(join(tmpdir(),'nova-access-')),token=randomUUID(),calls=[],frames=[];
  let desktop,time=Date.now();
  const server=createBridge({token,handle:(path,body)=>{
    assert.equal(path,'/desktop/native');
    frames.push(body);
    return desktop.handle(path,body);
  },extension:(req,res)=>desktop.handleHttp(req,res)});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port;
  const browserNative={profile,extensionId,prepareBrowserNative:data=>{calls.push(data);return prepare(data);}};
  desktop=createDesktop({server,home,browserNative,now:()=>time});
  t.after(async()=>{
    await desktop.close();server.closeAllConnections();await new Promise(r=>server.close(r));
    rmSync(home,{recursive:true,force:true});
  });
  const post=(path,body,headers)=>fetch(base+path,{method:'POST',headers,body:JSON.stringify(body),redirect:'error'});
  const pair=(body,from=origin)=>post('/browser/pair',body,{Origin:from});
  const discover=(extra={},headers={})=>post('/desktop/native',{version:1,action:'discover',profile,extensionId,...extra},
    {Authorization:'Bearer '+token,...headers});
  const native=async()=>(await discover()).json();
  const access=(action='status',target=site)=>desktop.browserAccess({action,site:target});
  const video=async(session,op,url)=>desktop.execute({id:randomUUID(),method:'video.observe',args:{session,op,url}});
  return {desktop,profile,home,base,token,calls,frames,pair,native,discover,access,video,tick:n=>time+=n};
}

test('read-only status, strict native identity, prepare race, expiry and a single origin-bound redemption',async t=>{
  let gate=Promise.withResolvers();
  const f=await host(t,'test',()=>gate.promise);
  assert.deepEqual(await f.access(),{state:'not_installed',site});
  for(const input of [{site,action:'connect',url:clip},{action:'connect'},{site,action:'open'},
    ...[site+':443',site.toUpperCase(),site+'/explore/',site+'?key=1',clip,'example.org'].map(site=>({action:'install',site}))]){
    await assert.rejects(f.desktop.browserAccess(input),/invalid_browser_access/);
  }
  assert.equal(f.calls.length,0);
  for(const body of [{profile:'beta'},{url:clip},{extensionId:'b'.repeat(32)},{version:2},{action:'prepare'}])
    assert.equal((await f.discover(body)).status,400);
  for(const headers of [{Origin:origin},{Authorization:'Bearer wrong'}])assert.equal((await f.discover({},headers)).status,403);
  assert.deepEqual(await f.native(),{version:1,profile:f.profile,base:f.base});
  const failed=f.access('install');
  await until(()=>f.calls.length===1);
  const early=f.native();gate.resolve({ok:false});
  assert.equal((await failed).state,'unavailable');assert.equal((await early).ticket,undefined);
  gate=Promise.withResolvers();
  const opening=f.access('connect');
  await until(()=>f.calls.length===2);
  const count=f.frames.length;
  let fulfilled=0;
  const replies=Promise.all([f.native(),f.native()].map(p=>p.then(r=>{fulfilled++;return r;})));
  await until(()=>f.frames.length>=count+2);
  await f.access('connect');await f.access('connect',other);
  assert.equal(f.calls.length,2);assert.equal(fulfilled,0);
  gate.resolve({ok:true});
  await opening;
  const tickets=(await replies).filter(r=>r.ticket);
  assert.equal(tickets.length,1);
  const [{ticket}]=tickets;
  assert.deepEqual(tickets[0],{ticket,site,profile:f.profile,base:f.base,version:1});
  assert.notEqual(ticket,f.token);
  const body={profile:f.profile,ticket};
  for(const invalid of [{...body,profile:'main'},{...body,site},{ticket}]){
    assert.equal((await f.pair(invalid)).status,403);
  }
  assert.equal((await f.pair(body,'chrome-extension://'+'c'.repeat(32))).status,403);
  f.tick(31000);assert.equal((await f.pair(body)).status,403);
  await f.access('connect');
  const next=await f.native();
  const redeem=()=>f.pair({ticket:next.ticket,profile:f.profile});
  const pair=await (await redeem()).json();
  assert.equal(pair.profile,f.profile);assert.notEqual(pair.token,f.token);
  assert.equal((await redeem()).status,403);
  assert.ok(!readFileSync(join(f.home,'browser-credential.json'),'utf8').includes(pair.token));
  await f.access('connect');
  assert.equal((await f.native()).ticket,undefined);
});

function event(){
  const callbacks=[];
  return {addListener:fn=>callbacks.push(fn),fire:(...args)=>Promise.all(callbacks.map(fn=>fn(...args)))};
}
function area(data={}){
  return {data,setAccessLevel:async()=>{},get:async keys=>structuredClone(Object.fromEntries([keys].flat().map(k=>[k,data[k]]))),
    set:async values=>Object.assign(data,structuredClone(values)),
    remove:async keys=>{for(const k of [keys].flat())delete data[k];}};
}
async function browser(t,hosts,{initial={},offline=false}={}){
  const session=area(),local=area(initial),sockets=[],pairs=[],controls=[],grants=new Set(),documents=new Map(),scripts=[];
  let selected=hosts[0],missing=offline,tabId=100;
  const allowed=new Set(hosts.map(f=>f.base));
  const events=names=>Object.fromEntries(names.split(' ').map(k=>[k,event()]));
  const api={
    storage:{local,session},
    runtime:{id:extensionId,getURL:p=>origin+'/'+p,...events('onMessage onStartup onInstalled'),
      openOptionsPage:async()=>controls.push('options'),
      sendNativeMessage:async(name,message)=>{
        assert.equal(name,identity.NATIVE_HOST);assert.deepEqual(message,{version:1,action:'discover'});
        if(missing)throw Error('fixture offline');
        return selected.native();
      }},
    alarms:{create:async()=>{},onAlarm:event()},action:{onClicked:event(),setBadgeText:async()=>{}},
    permissions:{...events('onAdded onRemoved'),contains:async({origins})=>origins.every(o=>grants.has(o)),
      request:()=>assert.fail('no permission requests from the worker')},
    webNavigation:{...events('onCommitted onCreatedNavigationTarget onBeforeNavigate onDOMContentLoaded onCompleted onHistoryStateUpdated onReferenceFragmentUpdated onErrorOccurred'),
      getFrame:async()=>({documentId:'doc'})},
    windows:{...events('onRemoved onFocusChanged'),getLastFocused:async()=>({id:7})},
    tabs:{...events('onActivated onRemoved onUpdated'),get:async id=>structuredClone(documents.get(id)),
      create:async args=>{
        const tab={id:++tabId,...args,status:'complete'};
        documents.set(tab.id,tab);return tab;
      },update:async(id,data)=>Object.assign(documents.get(id),data),remove:async id=>documents.delete(id)},
    scripting:{executeScript:async spec=>{
      scripts.push(spec);
      return [{frameId:0,documentId:'doc',result:{state:'ready',key:'player'}}];
    }},
  };
  class Socket extends WebSocket{
    constructor(url){
      assert.ok(allowed.has(new URL(url).origin.replace('ws:','http:')));
      super(url,{origin});sockets.push(this);
    }
  }
  const request=(url,opts)=>{
    assert.ok(allowed.has(new URL(url).origin));assert.equal(opts.redirect,'error');
    pairs.push(JSON.parse(opts.body));
    return fetch(url,{...opts,headers:{...opts.headers,Origin:origin}});
  };
  const send=(message,sender={})=>new Promise(resolve=>{
    void api.runtime.onMessage.fire(message,{id:extensionId,url:origin+'/options.html',...sender},resolve)
      .then(handlers=>{if(!handlers.includes(true))resolve();});
  });
  const status=()=>send({type:'status'});
  const tick=()=>api.alarms.onAlarm.fire({name:'reconnect'});
  const decide=(data,allow)=>send({type:'site-decision',profile:data.profile,id:data.prompt.id,site:data.prompt.target,allow});
  await startBridgeWorker(api,{identity,createVideoSession,Socket,request});
  t.after(()=>send({type:'unpair'}));
  return {api,session:session.data,local:local.data,controls,grants,documents,scripts,sockets,pairs,send,status,tick,decide,
    select:f=>{selected=f;missing=false;},offline:()=>{missing=true;}};
}

test('short links need only the final HTTPS origin, consent is revocable and a busy caller cannot close another tab',async t=>{
  const f=await host(t);
  await f.access('connect',short);
  const w=await browser(t,[f]);
  await until(()=>w.controls.length===1);
  assert.equal(w.documents.size,0);assert.deepEqual(w.scripts,[]);
  const first=await w.status();
  assert.equal(first.prompt.target,site);assert.equal(first.prompt.site,short);
  assert.equal(await w.send({type:'status'},{url:origin+'/other.html'}),undefined);
  await f.access('connect',short);await until(()=>w.controls.length===2);
  await f.access('connect',other);await until(()=>w.controls.length===3);
  assert.equal((await w.status()).prompt.target,other);
  assert.ok((await w.decide(first,true)).error);
  await f.access('connect',short);await until(()=>w.controls.length===4);
  await w.decide(await w.status(),false);
  await until(async()=>(await f.access()).state==='denied');
  const a=randomUUID(),b=randomUUID();
  assert.equal((await f.video(a,'open',clip)).video.state,'permission');
  assert.equal(w.documents.size,0);
  await f.access('connect',short);await until(()=>w.controls.length===5);
  w.grants.add(pattern);
  await w.decide(await w.status(),true);
  await until(async()=>(await f.access('status',short)).state==='ready');
  assert.equal((await f.access('status',other)).state,'permission');
  const input='http://xhslink.com/a/demo?share=private';
  assert.equal((await f.video(a,'open',input)).video.state,'opened');
  const [tab]=w.documents.values();
  assert.equal(tab.url,input.replace('http:','https:'));
  assert.equal((await f.video(a,'inspect')).video.state,'loading');
  assert.equal(w.scripts.length,0);
  assert.equal((await f.video(b,'open',clip)).video.state,'busy');
  await f.video(b,'close');assert.equal(w.documents.size,1);
  tab.url=clip.replace('www.','m.');
  assert.equal((await f.video(a,'inspect')).video.state,'permission');assert.equal(w.scripts.length,0);
  tab.url=clip;
  assert.equal((await f.video(a,'inspect')).video.state,'ready');
  assert.equal((await f.video(a,'close')).video.state,'closed');assert.equal(w.documents.size,0);
  assert.equal((await f.video(b,'open',clip.replace('https:','http:'))).video.state,'opened');
  assert.equal([...w.documents.values()][0].url,clip);
  const block=Promise.withResolvers();
  w.api.scripting.executeScript=async()=>{w.scripts.push('paused');return block.promise;};
  const inspect=f.video(b,'inspect');
  await until(()=>w.scripts.includes('paused'));
  w.grants.clear();
  await w.api.permissions.onRemoved.fire({origins:[pattern]});
  assert.equal((await inspect).video.state,'permission');
  block.resolve([{frameId:0,documentId:'doc',result:{state:'ready',key:'private'}}]);
  await until(()=>!w.documents.size);
  assert.equal((await f.access()).state,'permission');
  assert.equal((await f.video(b,'inspect')).video.state,'permission');
  assert.ok(!JSON.stringify([w.session,w.local,f.frames,await w.status()]).includes('private'));
});

test('a 30 second alarm still sees connecting, explicit install is available early, no ticket survives 60 seconds',async t=>{
  const f=await host(t);
  await f.native();
  await f.access('connect');f.tick(12000);
  assert.equal((await f.access()).state,'connecting');
  f.tick(21000);assert.equal((await f.access()).state,'connecting');
  const {ticket}=await f.native();assert.ok(ticket);
  f.tick(2100);assert.equal((await f.access()).state,'offline');
  f.tick(24900);assert.equal((await f.pair({ticket,profile:f.profile})).status,403);
  assert.equal((await f.native()).ticket,undefined);
  await f.access('connect');f.tick(3000);await f.access('install');
  assert.deepEqual(f.calls.map(x=>x.action),['connect','connect','install']);
});

test('old and incomplete handshakes are not ready, and late proof recovers after prepare failure',async t=>{
  const f=await host(t,'main',async()=>({ok:false}));
  const code=f.desktop.pairing().code;
  const {token}=await (await f.pair({code})).json();
  const login=async fields=>{
    const ws=new WebSocket(f.base.replace('http:','ws:')+'/browser/bridge',{origin});
    await once(ws,'open');
    ws.send(JSON.stringify({type:'auth',videoObserve:1,token,...fields}));
    await once(ws,'message');return ws;
  };
  const legacy=await login({});
  assert.equal((await f.access()).state,'legacy');
  assert.equal(f.desktop.status().videoObserve,undefined);
  assert.equal((await f.video(randomUUID(),'open',clip)).error,'browser_video_unsupported');
  legacy.terminate();await until(()=>!f.desktop.status().connected);
  assert.equal((await f.access('connect')).state,'unavailable');
  const modern=await login({access:1,profile:f.profile});
  assert.equal((await f.access()).state,'connecting');
  assert.equal((await f.access('connect')).state,'unavailable');
  modern.send(JSON.stringify({type:'site-status',granted:[site],denied:[]}));
  await until(async()=>(await f.access()).state==='ready');
  modern.terminate();await until(()=>!f.desktop.status().connected);
});

test('manual pairing survives a missing native host only while live. Other profiles cannot mint replacement credentials',async t=>{
  const first=await host(t,'main',async()=>({ok:false})),other=await host(t,'test');
  const w=await browser(t,[first,other],{offline:true});
  assert.equal(w.sockets.length,0);
  const code=first.desktop.pairing().code;
  assert.equal((await w.send({type:'pair',base:first.base,code})).paired,true);
  await until(async()=>(await first.access()).state==='permission');
  await w.tick();await w.send({type:'reconnect'});
  assert.ok(first.desktop.status().connected);assert.equal(w.sockets.length,1);
  assert.equal((await first.access('connect')).state,'unavailable');
  assert.ok((await w.send({type:'manual-site',profile:'main',site:clip})).error);
  assert.equal((await w.send({type:'manual-site',profile:'main',site})).prompt.target,site);
  await until(()=>w.controls.length===1);
  w.grants.add(pattern);await w.decide(await w.status(),true);
  await until(async()=>(await first.access()).state==='ready');
  await w.send({type:'revoke',profile:'main',site});
  await until(async()=>(await first.access()).state==='permission');
  w.select(other);await w.tick();
  await until(()=>!first.desktop.status().connected);
  assert.equal(w.sockets.length,1);assert.equal(w.pairs.length,1);
  await first.access('connect');assert.equal((await first.native()).ticket,undefined);
  const outsider=await browser(t,[first]);
  assert.equal(outsider.sockets.length,0);assert.equal(outsider.pairs.length,0);
  w.select(first);await w.tick();await until(()=>first.desktop.status().connected);
  assert.equal(w.pairs.length,1);
  w.offline();await w.tick();
  await until(()=>!first.desktop.status().connected);
  await w.tick();assert.equal(w.sockets.length,2);
});

test('switch during a pending read isolates work page, selection, approval, journal and stale replies on real sockets',async t=>{
  const a=await host(t,'main'),b=await host(t,'beta');
  await a.access('connect');
  const w=await browser(t,[a,b]);
  await until(()=>w.controls.length===1);
  const old=await w.status(),scope=w.session.activeScope;
  const tab={id:72,windowId:3,status:'complete',url:'https://example.test/private-A',title:'private-A'};
  w.documents.set(tab.id,tab);
  await w.api.action.onClicked.fire(tab);
  await w.send({type:'page-selection',text:'private-A-selection'},{url:tab.url,tab,frameId:0,documentId:'doc'});
  await until(()=>a.desktop.context.snapshot().selection?.text==='private-A-selection');
  const delayed=Promise.withResolvers(),started=Promise.withResolvers();
  w.api.scripting.executeScript=async spec=>{
    if(spec.files)return [];
    started.resolve();
    return delayed.promise;
  };
  const command={id:'same-read-id',method:'read'};
  const reading=a.desktop.execute(command);
  await started.promise;
  const queued=w.api.tabs.onUpdated.fire(tab.id,{title:'private-A'});
  Object.assign(w.session,{binding:{workTabId:72,workWindowId:3},pageContext:{page:tab},commands:{'same-read-id':{}}});
  await b.access('connect');w.select(b);await w.tick();
  await until(()=>w.controls.length===2);
  const fresh=await w.status();
  assert.equal(fresh.profile,'beta');
  assert.notEqual(w.session.activeScope,scope);
  assert.equal(w.session[scope+'binding'],undefined);assert.equal(w.session[scope+'pageContext'],undefined);
  assert.notEqual(w.local['connection:main'].token,w.local['connection:beta'].token);
  assert.ok((await w.decide(old,true)).error);
  assert.equal((await reading).status,'unknown');
  delayed.resolve([{result:{text:'private-A-read',contentType:'text/plain'}}]);
  await queued;
  await w.api.tabs.onActivated.fire({tabId:72,windowId:3});
  await w.api.windows.onFocusChanged.fire(3);
  const reply=await b.desktop.execute(command);
  assert.equal(reply.error,'work_page_unavailable');
  assert.equal(b.desktop.context.snapshot().kind,'none');
  assert.equal(a.desktop.context.snapshot().kind,'none');
  assert.doesNotMatch(JSON.stringify([reply,await w.status(),b.desktop.context.snapshot()]),/private-A/);
  w.grants.add(pattern);await w.decide(fresh,true);
  await until(async()=>(await b.access()).state==='ready');
  w.select(a);await w.tick();await until(async()=>(await a.access()).state==='permission');
  w.select(b);await w.tick();await until(async()=>(await b.access()).state==='ready');
  assert.equal(w.pairs.length,2);
  await w.send({type:'unpair'});await until(()=>!b.desktop.status().connected);
  await w.tick();assert.equal(w.pairs.length,2);assert.equal(b.desktop.status().paired,false);
});

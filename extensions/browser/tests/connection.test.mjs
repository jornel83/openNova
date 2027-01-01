import test from 'node:test';import assert from 'node:assert/strict';
import {createCommandRunner,reconnectDelay} from '../connection.mjs';
test('duplicate IDs share execution; persisted in-flight IDs are unknown after worker restart',async()=>{
 let saved={},calls=0,finish;const storage={get:async()=>structuredClone(saved),set:async x=>{saved=structuredClone(x);}};
 const run=createCommandRunner({storage,execute:async()=>{calls++;return new Promise(r=>finish=r);}});
 const command={id:'c',method:'open',args:{url:'https://example.com'},deadlineAt:Date.now()+10000};
 const first=run(command),second=run(command);await new Promise(r=>setImmediate(r));assert.equal(calls,1);
 const restarted=createCommandRunner({storage,execute:async()=>{throw Error('must not replay');}});
 assert.equal((await restarted(command)).status,'unknown');
 finish({status:'completed'});assert.deepEqual(await first,await second);assert.equal((await run(command)).status,'completed');assert.equal(calls,1);
 assert.equal((await run({...command,args:{}})).error,'command_id_conflict');
});
test('expired and unsupported commands do not execute; reconnect backs off and caps',async()=>{
 const run=createCommandRunner({storage:{get:async()=>({}),set:async()=>{}},execute:()=>{throw Error('not called');}});
 assert.equal((await run({id:'c',method:'read',deadlineAt:1})).status,'cancelled');
 assert.equal((await run({id:'d',method:'shell',deadlineAt:Date.now()+1000})).error,'unsupported_method');
 assert.equal(reconnectDelay(0),1000);assert.equal(reconnectDelay(10),30000);
});
test('large DOM snapshots stay within the 128 KiB wire limit with visible truncation',async()=>{
 const {boundedResult}=await import('../connection.mjs');
 const r=boundedResult({id:'large',status:'completed',snapshot:{text:'中文'.repeat(6000),truncated:false,targets:Array.from({length:100},(_,i)=>({ref:'t'+i,name:'long',href:'https://example.test/'+('x'.repeat(8000))}))}});
 assert.equal(r.status,'completed');assert.ok(new TextEncoder().encode(JSON.stringify({type:'result',result:r})).length<=131072);assert.equal(r.snapshot.targetsTruncated,true);
});
test('chat.show crosses command runner without replaying an already completed call',async()=>{
 let saved={},called=0;const run=createCommandRunner({storage:{get:async()=>saved,set:async v=>{saved=v;}},execute:async c=>{assert.equal(c.method,'chat.show');called++;return {status:'completed',windows:{chatWindowId:8}};}});
 const cmd={id:'show-nova',method:'chat.show',args:{},deadlineAt:Date.now()+10000};
 assert.equal((await run(cmd)).status,'completed');assert.equal((await run(cmd)).status,'completed');assert.equal(called,1);
});

test('expired confirmed commands release journal capacity without forgetting uncertain actions',async()=>{
 const start=Date.now();let time=start,saved={},calls=0;const storage={get:async()=>structuredClone(saved),set:async v=>{saved=structuredClone(v);}};
 const run=createCommandRunner({storage,now:()=>time,execute:async()=>{calls++;return {status:'completed'};}});
 for(let i=0;i<2048;i++)assert.equal((await run({id:'old-'+i,method:'read',deadlineAt:start+10000})).status,'completed');
 saved.uncertain={fingerprint:JSON.stringify({method:'click',args:{},page:null})};
 time=start+20000;
 const restarted=createCommandRunner({storage,now:()=>time,execute:async()=>{calls++;return {status:'completed'};}});
 assert.equal((await restarted({id:'fresh',method:'read',deadlineAt:start+30000})).status,'completed');
 assert.equal((await restarted({id:'old-0',method:'read',deadlineAt:start+10000})).status,'cancelled');
 assert.equal((await restarted({id:'uncertain',method:'click',deadlineAt:start+30000})).status,'unknown');
 assert.equal(calls,2049);assert.ok(Object.keys(saved).length<10);
});
test('a storage failure does not poison the command queue',async()=>{
 let fail=true,saved={};const run=createCommandRunner({storage:{get:async()=>{if(fail){fail=false;throw Error('temporary');}return saved;},set:async v=>{saved=v;}},execute:async()=>({status:'completed'})});
 const cmd={id:'retry',method:'read',deadlineAt:Date.now()+10000};
 await assert.rejects(run(cmd),/temporary/);
 assert.equal((await run({...cmd,id:'new'})).status,'completed');
});

test('video commands stay outside page tools, journal storage and command replay',async()=>{
 const {createVideoRunner,boundedResult}=await import('../connection.mjs');
 const secret='https://example.test/video?share=fixture';
 const command={id:'one',method:'video.observe',args:{op:'open',url:secret},deadlineAt:2000};
 let calls=0;
 const runner=createCommandRunner({storage:{get:()=>assert.fail('no journal reads'),set:()=>assert.fail('no journal writes')},
  execute:()=>assert.fail('not an ordinary browser command')});
 assert.equal((await runner(command)).error,'unsupported_method');
 const video={async execute(args,stop){
   calls++;assert.equal(stop(),false);
   if(args.op==='chunk')return {state:'ready',data:'a'.repeat(131072)};
   if(args.op==='frame')throw Error(secret);
   return {state:'ready'};
 }};
 const run=createVideoRunner({video,active:()=>true,now:()=>1000});
 const notCancelled=()=>false;
 assert.deepEqual(await run(command,notCancelled),{id:'one',status:'completed',video:{state:'ready'}});
 assert.equal((await run(command,notCancelled)).error,'command_id_conflict');
 assert.equal((await run({...command,id:'old',deadlineAt:900},notCancelled)).status,'cancelled');
 assert.equal((await run({...command,id:'unknown',args:{op:'read'}},notCancelled)).error,'invalid_command');
 assert.equal(calls,1);
 const large=boundedResult(await run({...command,id:'two',args:{op:'chunk'}},notCancelled));
 assert.equal(large.error,'result_too_large');
 const failed=await run({...command,id:'three',args:{op:'frame'}},notCancelled);
 assert.equal(failed.status,'failed');assert.doesNotMatch(JSON.stringify(failed),/share|example/);
});

test('a cancelled or detached video session cannot deliver a late frame',async()=>{
 const {createVideoRunner}=await import('../connection.mjs');
 let active=true,stopped=false,time=1000;
 const command={id:'one',method:'video.observe',args:{op:'frame'},deadlineAt:1200};
 for(const mode of ['cancel','detach','timeout']){
  const gate=Promise.withResolvers();
  const video={async execute(args,stop){
    await gate.promise;
    assert.equal(stop(),true);
    return {state:'ready',data:'late image'};
  }};
  active=true;stopped=false;time=1000;
  const run=createVideoRunner({video,active:()=>active,now:()=>time});
  const pending=run(command,()=>stopped);
  if(mode==='cancel')stopped=true;
  if(mode==='detach')active=false;
  if(mode==='timeout')time=1300;
  gate.resolve();
  const result=await pending;
  assert.equal(result.status,'cancelled');assert.equal(result.video,undefined);
 }
});

test('worker accepts video only on its negotiated socket, ignores observation tabs and releases the session on reconnect',async t=>{
 // Only fake Chrome, transport and the capture provider. Load the actual MV3
 // listener code and its regular page, window and command runners.
 const {registerHooks}=await import('node:module');
 const worker=new URL('../service-worker.mjs',import.meta.url);
 const base='http://127.0.0.1:19000',profile='test',site='www.xiaohongshu.com';
 const session={},sockets=[],events={},videoOps=[],local={connection:{base,token:'a'.repeat(64)},
   'siteAccess:test':{granted:[site]}};
 let closed=0;
 const event=name=>({addListener:fn=>{events[name]=fn;}});
 const video={ownsTab:id=>id===71,async execute(args,cancel){
   assert.equal(cancel(),false);videoOps.push(args.op);return {state:'ready',data:'private-frame'};
 },async close(){closed++;}};
 const chrome={
  storage:{
   local:{setAccessLevel:async()=>{},get:async()=>structuredClone(local),set:async data=>Object.assign(local,data)},
   session:{get:async()=>structuredClone(session),set:async value=>Object.assign(session,structuredClone(value))},
  },
  runtime:{id:'mock',getURL:name=>'mock://'+name,onMessage:event('message'),onStartup:event('startup'),onInstalled:event('installed'),
    sendNativeMessage:async()=>({version:1,profile,base})},
  permissions:{contains:async()=>true,onAdded:event('add'),onRemoved:event('remove')},
  alarms:{create:async()=>{},onAlarm:event('alarm')},action:{onClicked:event('action')},
  tabs:{onActivated:event('activate'),onRemoved:event('removed'),onUpdated:event('updated')},
  windows:{onFocusChanged:event('focus'),onRemoved:event('winremoved')},
  webNavigation:Object.fromEntries(['onCreatedNavigationTarget','onBeforeNavigate','onCommitted','onDOMContentLoaded','onCompleted',
   'onHistoryStateUpdated','onReferenceFragmentUpdated','onErrorOccurred'].map(k=>[k,event(k)])),
 };
 class MockSocket{
  static OPEN=1;static CONNECTING=0;
  constructor(){this.readyState=1;this.frames=[];sockets.push(this);}
  send(value){this.frames.push(JSON.parse(value));}
  receive(value){return this.onmessage({data:JSON.stringify(value)});}
  close(){this.readyState=3;this.onclose();}
 }
 const before=globalThis.WebSocket;
 globalThis.WebSocket=MockSocket;globalThis.chrome=chrome;globalThis.mockVideoProvider=video;
 t.after(()=>{globalThis.WebSocket=before;delete globalThis.chrome;delete globalThis.mockVideoProvider;});
 const hook=registerHooks({resolve(specifier,context,next){
  if(context.parentURL===worker.href&&specifier==='./native-id.mjs'){
   return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent('export const EXTENSION_ID="mock", NATIVE_HOST="mock";')};
  }
  if(context.parentURL===worker.href&&specifier==='./video-session.mjs'){
   const source='export function createVideoSession(){return globalThis.mockVideoProvider;}';
   return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(source)};
  }
  return next(specifier,context);
 }});
 try{await import(worker);}finally{hook.deregister();}
 await new Promise(resolve=>setImmediate(resolve));
 const [socket]=sockets;
 socket.onopen();assert.equal(socket.frames[0].videoObserve,1);
 await socket.receive({type:'ready',videoObserve:1,access:1,profile});
 const args={op:'open',url:'https://www.xiaohongshu.com/explore/clip?share=private'};
 const command={id:'open',method:'video.observe',args,deadlineAt:Date.now()+12000};
 await socket.receive({type:'command',command});
 assert.equal(socket.frames.at(-1).result.video.data,'private-frame');
 const call=message=>new Promise(resolve=>events.message(message,{id:'mock',url:'mock://options.html'},resolve));
 const control=await call({type:'local-command',method:'video.observe',args});
 assert.equal(control.error,'unsupported_method');
 const tab={id:71,windowId:7,url:args.url};
 events.activate({tabId:tab.id,windowId:7});
 events.onCommitted({tabId:tab.id,frameId:0});
 await events.action(tab);
 assert.equal(session.commands,undefined);assert.equal(session.binding,undefined);
 assert.doesNotMatch(JSON.stringify(session),/private|example/);
 await call({type:'reconnect'});
 assert.equal(closed,1);
 await socket.receive({type:'command',command:{...command,id:'stale'}});
 assert.deepEqual(videoOps,['open']);
 const next=sockets.at(-1);
 next.onopen();await next.receive({type:'ready'});
 await call({type:'reconnect'});
 assert.equal(closed,2);
 const count=sockets.length;
 assert.equal(events.message({type:'unpair'},{id:'mock',url:'https://example.test/'},()=>assert.fail('unexpected reply')),undefined);
 assert.ok(local['connection:test']);
 const unpaired=await call({type:'unpair'});
 assert.equal(unpaired.paired,false);assert.equal(unpaired.base,'');
 assert.equal(local.connection,null);assert.equal(local['connection:test'],null);assert.equal(closed,3);
 await events.startup();events.alarm({name:'reconnect'});await call({type:'reconnect'});
 assert.equal(sockets.length,count);
});

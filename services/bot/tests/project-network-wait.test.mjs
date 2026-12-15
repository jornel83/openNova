import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Operations} from '../operations.mjs';
import {Requests} from '../requests.mjs';
import {modelEndpointReachable,networkTarget} from '../projects/network-wait.mjs';

const flush=()=>new Promise(resolve=>setImmediate(resolve));
const offline=()=>Object.assign(Error('model_network_unavailable'),{modelStep:2});

test('reachability checks the pinned provider endpoint using HEAD without request data or credentials',async t=>{
  const chatgpt=networkTarget({id:'chatgpt',baseUrl:'https://ignored.invalid',model:'a',apiKey:'secret'});
  const google=networkTarget({id:'google',model:'b'},'original-project');
  const custom=networkTarget({id:'compatible',model:'c',baseUrl:'http://localhost:8081/v1'});
  assert.equal(chatgpt.url,'https://api.openai.com/v1/responses');
  assert.equal(google.url,'https://aiplatform.googleapis.com/v1/projects/original-project/locations/global/endpoints/openapi/chat/completions');
  assert.equal(custom.url,'http://localhost:8081/v1/chat/completions');
  assert.notEqual(chatgpt.key,networkTarget({id:'chatgpt',model:'other-model'}).key);
  assert.notEqual(google.key,networkTarget({id:'google',model:'b'},'other-project').key);
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{calls.push(url);
    assert.equal(init.method,'HEAD');assert.equal(init.body,undefined);assert.equal(init.headers,undefined);
    assert.equal(init.credentials,'omit');assert.equal(init.redirect,'manual');
    return new Response(null,{status:401});
  });
  for(const target of [chatgpt,google,custom])assert.equal(await modelEndpointReachable(target,new AbortController().signal),true);
  assert.deepEqual(calls,[chatgpt.url,google.url,custom.url]);
});

function fixture(t){
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1000});
  const home=mkdtempSync(join(tmpdir(),'opennova-wait-'));
  const ops=new Operations({home,workspace:join(home,'work')});
  const target=networkTarget({id:'compatible',model:'local',baseUrl:'http://localhost:8080',apiKey:'KEY_MUST_NOT_LEAVE_PROCESS'});
  const state={online:false,currentTarget:target,calls:[],probes:0,reason:null,desktopCaptures:0};
  const create=()=>{
    const requests=new Requests(ops,async(record,active)=>{
      state.calls.push(record.id);
      if(record.id!=='main')return {text:'another project'};
      if(active.networkResume){
        assert.equal(active.objectReads.get('test-file').size,3);
        state.resumedDesktop=await active.entryOpenDocument;
        await state.beforeResume?.(active);
        active.markNetworkResumeAdmitted();
        return {text:'recovered'};
      }
      active.started=true;
      active.objectReads=new Map([['test-file',{size:3}]]);
      active.binding={focus:'work',projectId:'original',cwd:home};
      active.sessionId='original-session';
      ops.finish(record.id,{binding:active.binding,sessionId:active.sessionId,projectId:'original'});
      throw offline();
    },{openDocuments:{capture:()=>({path:'/private/desktop-pin-'+ ++state.desktopCaptures})},networkRecovery:{
      target:()=>state.currentTarget,reason:()=>state.reason,
      probe:async(target,signal)=>{assert.ok(!signal.aborted);state.probes++;return state.onProbe?state.onProbe(target,signal):state.online;},
    }});
    requests.network.start();
    return requests;
  };
  let requests=create();
  t.after(async()=>{await requests.close();ops.db.close();rmSync(home,{recursive:true,force:true});});
  return {ops,state,get requests(){return requests;},async start(){
    requests.submit('main','read');await requests.active.work;assert.equal(ops.request('main').status,'waiting_network');
    assert.equal(requests.active,undefined);
  },async next(){t.mock.timers.tick(Math.max(0,ops.request('main').networkWait.nextRetryAt-Date.now()));await flush();},
  async restart(){await requests.close();requests=create();}};
}

test('an offline project releases admission, probes for 15 minutes, and resumes from durable state after restart',async t=>{
  const h=fixture(t);
  await h.start();
  assert.equal(h.ops.request('main').networkWait.step,2);
  assert.doesNotMatch(JSON.stringify(h.ops.request('main')),/KEY_MUST_NOT_LEAVE_PROCESS|desktop-pin/);
  h.requests.submit('second','other project');await h.requests.active.work;
  assert.deepEqual(h.state.calls,['main','second']);
  const intervals=[];
  while(Date.now()<901_000){
    intervals.push(h.ops.request('main').networkWait.nextRetryAt-Date.now());
    await h.next();
  }
  assert.deepEqual(intervals.slice(0,6),[5000,10_000,20_000,40_000,60_000,60_000]);
  assert.ok(intervals.every(delay=>delay<=60_000));
  await h.restart();h.state.online=true;await h.next();
  assert.equal(h.ops.request('main').status,'completed');
  assert.equal(h.ops.request('main').networkWait,undefined);
  assert.equal(h.state.resumedDesktop,undefined);
  assert.equal(h.state.desktopCaptures,2);
  assert.deepEqual(h.state.calls,['main','second','main']);
  assert.equal(h.requests.submit('main','read').duplicate,true);
});

test('same-process reconnect retains the originally captured desktop and never captures the new window',async t=>{
  const h=fixture(t);await h.start();h.state.online=true;await h.next();
  assert.deepEqual(h.state.resumedDesktop,{path:'/private/desktop-pin-1'});assert.equal(h.state.desktopCaptures,1);
  assert.doesNotMatch(JSON.stringify(h.ops.request('main')),/desktop-pin/);
});

test('graceful shutdown before reconnect dispatch preserves the safe checkpoint',async t=>{
  const h=fixture(t);await h.start();h.state.online=true;
  h.state.beforeResume=active=>new Promise(resolve=>active.signal.addEventListener('abort',resolve,{once:true}));
  await h.next();assert.equal(h.ops.request('main').networkResumePhase,'claiming');
  await h.restart();assert.equal(h.ops.request('main').status,'waiting_network');
  delete h.state.beforeResume;await h.next();assert.equal(h.ops.request('main').status,'completed');
});

test('cancellation during a reachability probe invalidates its result and survives restart',async t=>{
  const h=fixture(t);await h.start();
  const probe=Promise.withResolvers();let probeSignal;
  h.state.onProbe=(_target,signal)=>{probeSignal=signal;return probe.promise;};
  await h.next();assert.ok(probeSignal);
  await h.requests.cancel('main');assert.ok(probeSignal.aborted);
  probe.resolve(true);await flush();await h.restart();t.mock.timers.tick(100_000);await flush();
  assert.equal(h.ops.request('main').status,'cancelled');
  assert.deepEqual(h.state.calls,['main']);
});

test('a changed provider never receives the probe or continuation, and superseded work stops',async t=>{
  const h=fixture(t);await h.start();h.state.currentTarget={key:'different',url:'http://example.invalid'};
  await h.next();assert.equal(h.state.probes,0);assert.equal(h.ops.request('main').networkWait.reason,'model_changed');
  h.state.reason='stale';await h.next();
  assert.equal(h.ops.request('main').status,'interrupted');assert.deepEqual(h.state.calls,['main']);
});

test('restart restores an unadmitted reconnect claim, while a dispatched attempt with unknown outcome stays interrupted',async t=>{
  const h=fixture(t);
  await h.start();
  h.ops.finish('main',{status:'running',networkResumePhase:'claiming'});
  await h.restart();
  assert.equal(h.ops.request('main').status,'waiting_network');
  // The runner drops this claim marker just before native admission.
  h.ops.finish('main',{status:'running',networkWait:undefined,networkResumePhase:undefined});
  await h.restart();h.state.online=true;
  t.mock.timers.tick(60_000);await flush();
  assert.equal(h.ops.request('main').status,'interrupted');
  assert.deepEqual(h.state.calls,['main']);
});

test('a foreground request admitted while a probe is pending wins the lease',async t=>{
  const h=fixture(t);await h.start();
  const probe=Promise.withResolvers(),mutation=Promise.withResolvers();
  h.state.onProbe=()=>probe.promise;
  await h.next();
  const busy=h.requests.exclusive(()=>mutation.promise);
  probe.resolve(true);await flush();
  assert.equal(h.ops.request('main').status,'waiting_network');
  assert.deepEqual(h.state.calls,['main']);
  mutation.resolve();await busy;await h.next();
  assert.equal(h.ops.request('main').status,'completed');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';
import {createComputerUse} from '../desktop/computer-use.mjs';
import {nativeLayout,permissionBundle} from '../desktop/computer-native.mjs';

function fixture(t,opts={}){
  let time=1000,serial=0;
  const calls=[],mutations=[];
  const selected={id:opts.model??'chatgpt',model:'fixture-model'}, endpoint={endpointKey:'fixture-endpoint'};
  const controller=new AbortController();
  const project={focus:'work',projectId:'alpha',revision:2};
  const owner={id:'request-one',signal:controller.signal,interactiveWeb:true,sessionId:'main',binding:{...project}};
  const requests={active:null,cancel:async id=>{assert.equal(id,owner.id);owner.cancelled=true;controller.abort();}};
  const app={name:'OpenNova Practice',pid:1001,bundleId:'local.opennova.computer-practice',appHandle:'handle',
    authorization:{id:'a'.repeat(64),executablePath:'/Apps/OpenNova Practice.app/Contents/MacOS/OpenNovaPractice'},running:true};
  const window={windowId:'42',isOnScreen:true,onCurrentSpace:true,bounds:{x:10,y:10,width:400,height:220},title:'OpenNova Practice'};
  const input={role:'AXTextField',identifier:'practice.input',elementId:'3',enabled:true,value:'',valueWritable:true};
  const button={role:'AXButton',identifier:'practice.preview',elementId:'5',enabled:true,actions:['AXPress']};
  const caps={sessionLocked:false,permissions:{accessibility:true,screenRecording:true}};
  const data=Buffer.from('synthetic-image');
  const models={active:()=>({...selected}),activeRef:()=>({...selected,...endpoint})};
  let snapshot=0,preview='';
  const client={
    close:async()=>{calls.push('closed');},
    permissions:async()=>({permission:'accessibility',message:'授权引导已打开'}),
    reveal:async()=>{calls.push('reveal');return '已定位';},
    async request(name,params,signal){
      signal.throwIfAborted();calls.push(name);
      if(opts.before)await opts.before(name,signal);
      if(name==='getCapabilities')return structuredClone(caps);
      if(name==='getApp')return structuredClone(app);
      assert.equal(params.appHandle,app.appHandle);
      if(name==='listWindows')return [structuredClone(window)];
      assert.equal(params.windowId,'42');
      if(name==='getState')return {appHandle:'handle',windowId:'42',snapshotId:'snapshot'+(++snapshot),
        elements:structuredClone([input,button]),windows:[structuredClone(window)],tree:'Preview '+preview};
      if(name==='screenshot')return {mediaType:'image/png',data};
      assert.ok(['setValue','invoke'].includes(name));
      assert.equal(params.snapshotId,'snapshot'+snapshot);
      assert.equal(params.elementId,name==='setValue'?'3':'5');
      mutations.push(name);
      if(name==='setValue')input.value=params.value;
      else preview=input.value;
      return {dispatched:true};
    },
  };
  const native={available:true,isPractice:()=>opts.practice!==false,async connect(){calls.push('connect');return client;}};
  const service=createComputerUse({native,requests,project:()=>project,models,session:()=>'main',now:()=>time});
  t.after(()=>service.close());
  const exec={agent:{session:{id:'main'}},signal:owner.signal};
  const control=(action,args)=>service.control({action,...args});
  const arm=(record={})=>{requests.active=owner;service.arm(owner,{source:'web',...record});};
  const setup=async()=>{await control('enable');arm();};
  const execute=(action,args={})=>service.execute({action,...args},{...exec,callId:'call'+(++serial)});
  const question=async kind=>{
    await tick();
    const s=await control('status');
    assert.equal(s.question?.kind,kind);
    return {runId:s.runId,questionId:s.question.questionId,decision:'allow'};
  };
  const approved=async(kind,action,args)=>{
    const result=execute(action,args);
    await control('answer',await question(kind));
    return JSON.parse(await result);
  };
  const read=()=>approved('read','read',{app:app.name});
  return {service,control,arm,setup,execute,question,approved,read,calls,mutations,app,owner,controller,requests,
    project,selected,endpoint,window,caps,exec,input,button,data,advance:ms=>{time+=ms;}};
}

test('a native accessibility denial overrides reported capabilities and ends the grant',async t=>{
  const f=fixture(t,{before:name=>{
    if(name==='getState')throw Object.assign(Error('PERMISSION_DENIED: private-window -25211'),{code:'PERMISSION_DENIED'});
  }});
  await f.setup();
  await assert.rejects(f.read(),/macOS.*辅助功能/);
  const status=await f.control('status');
  assert.equal(status.active,false);
  assert.doesNotMatch(status.notice,/private-window/);
  assert.equal(f.service.permits(f.exec.agent),false);
  assert.deepEqual(f.mutations,[]);
  assert.equal(f.calls.includes('screenshot'),false);
});

for(const action of ['read','fill','click_preview'])test('a window-title grant cannot be upgraded to '+action+' after capture',async t=>{
  const f=fixture(t);
  await f.setup();
  const list=await f.approved('read','windows',{app:f.app.name});
  assert.equal(list.canInput,false);
  assert.equal(list.tree,'');
  assert.equal(list.windows[0].windowId,f.window.windowId);
  const shot=await f.approved('screenshot','screenshot',{observation:list.observation});
  const args=action==='read'?{app:f.app.name}:{observation:shot.observation,...(action==='fill'?{text:'春天'}:{})};
  await assert.rejects(f.execute(action,args),/仅授权查看窗口标题/);
  assert.equal(f.calls.includes('getState'),false);
  assert.deepEqual(f.mutations,[]);
  assert.ok(f.data.every(n=>n===0));
});

test('title-only screenshot requests require screen permission before app lookup',async t=>{
  const f=fixture(t);
  await f.setup();
  f.caps.permissions.screenRecording=false;
  await assert.rejects(f.execute('windows',{app:f.app.name}),/系统授权/);
  assert.equal(f.calls.includes('getApp'),false);
});

test('off by default; only a live user-initiated web request for the selected work session can arm tools',async t=>{
  const f=fixture(t);
  const permitted=()=>f.service.permits(f.exec.agent);
  assert.equal((await f.control('status')).enabled,false);
  f.arm();assert.equal(permitted(),false);
  await assert.rejects(f.control('enable'),/bot_busy/);f.requests.active=null;
  await f.control('enable');
  for(const record of [{source:'voice'},{source:'text'},{continuationOf:'old'},{filmShot:{}},{deliveryRef:{}}]){
    f.arm(record);assert.equal(permitted(),false);
  }
  for(const [key,value] of Object.entries({interactiveWeb:false,networkResume:true,projectChanged:true,execution:{detached:true},restoringSelection:true})){
    const saved=f.owner[key];f.owner[key]=value;f.arm();assert.equal(permitted(),false,key);f.owner[key]=saved;
  }
  f.arm();assert.equal(permitted(),true);
  assert.equal(f.service.permits({session:{id:'other'}}),false);
  f.project.focus='daily';assert.equal(permitted(),false);
  await assert.rejects(f.execute('read',{app:'Example'}),/unavailable/);
  assert.deepEqual(f.calls,[]);
});

test('one approval answers only its own active question; a competing window and an old run cannot reuse it',async t=>{
  const f=fixture(t);await f.setup();
  const task=f.execute('read',{app:f.app.name});
  const answer=await f.question('read');
  assert.deepEqual(f.calls,['connect','getCapabilities','getApp']);
  await assert.rejects(f.control('answer',{...answer,runId:'stale'}),/expired/);
  await assert.rejects(f.control('answer',{...answer,questionId:'old'}),/expired/);
  const both=await Promise.allSettled([f.control('answer',answer),f.control('answer',answer)]);
  assert.deepEqual(both.map(r=>r.status),['fulfilled','rejected']);
  assert.ok(JSON.parse(await task).observation);
  assert.equal(f.calls.filter(x=>x==='getState').length,1);
  await f.service.end(f.owner);assert.equal((await f.control('status')).active,false);
  assert.equal(f.calls.at(-1),'closed');
});

test('practice input and local preview require separate approvals, fresh AX observations and post-action verification',async t=>{
  const f=fixture(t);await f.setup();const first=await f.read();
  const filled=await f.approved('input','fill',{observation:first.observation,text:'春天'});
  assert.equal(filled.dispatched,true);assert.notEqual(filled.observation,first.observation);
  const result=await f.approved('input','click_preview',{observation:filled.observation});
  assert.match(result.tree,/春天/);
  assert.deepEqual(f.mutations,['setValue','invoke']);
  assert.equal(f.calls.filter(x=>x==='getState').length,5);
  assert.ok(!f.calls.some(x=>['typeText','click','paste','pressKey'].includes(x)));
});

for(const action of ['stop','disable','revoke'])test(action+' during input approval invalidates stale answers and sends no input',async t=>{
  const f=fixture(t);await f.setup();const {observation}=await f.read();
  const pending=assert.rejects(f.execute('fill',{observation,text:'test'}));
  const answer=await f.question('input');
  await f.control(action);await pending;
  assert.deepEqual(f.mutations,[]);
  assert.equal(f.owner.cancelled,true);
  await assert.rejects(f.control('answer',answer));
  assert.equal(f.calls.at(-1),'closed');
  await f.control('enable');assert.equal(f.service.permits(f.exec.agent),false);
});

for(const [scenario,change] of [
  ['project switched',f=>{f.project.projectId='other';}],
  ['project switched back',f=>{f.project.revision+=2;}],
  ['session changed',f=>{f.owner.sessionId='other';}],
  ['model changed',f=>{f.selected.model='other';}],
  ['endpoint changed',f=>{f.endpoint.endpointKey='other';}],
  ['both controllers disconnected',f=>f.advance(7000)],
  ['question expired',async f=>{for(let i=0;i<19;i++){f.advance(5000);await f.control('status');}}],
  ['foreground cancelled',f=>f.controller.abort()],
])test(scenario+' invalidates the pending one-time grant',async t=>{
  const f=fixture(t);await f.setup();const {observation}=await f.read();
  const pending=assert.rejects(f.execute('click_preview',{observation}));
  const old=await f.question('input');await change(f);
  await assert.rejects(f.control('answer',old));await pending;
  assert.deepEqual(f.mutations,[]);assert.equal((await f.control('status')).active,false);
});

for(const [name,mutate] of [
  ['window document replaced',f=>{f.window.title='Other document';}],['window resized',f=>{f.window.bounds.width++;}],['hidden window',f=>{f.window.isOnScreen=false;}],
  ['button changed',f=>{f.button.identifier='other';}],['app identity changed',f=>{f.app.authorization.id='b'.repeat(64);}],
  ['unknown lock state',f=>{f.caps.sessionLocked=null;}],['screen locked',f=>{f.caps.sessionLocked=true;}],
  ['permission lost',f=>{f.caps.permissions.accessibility=false;}],
])test(name+' cannot dispatch through an old handle',async t=>{
  const f=fixture(t);await f.setup();const {observation}=await f.read();mutate(f);
  const result=assert.rejects(f.execute('click_preview',{observation}));
  await tick();const s=await f.control('status');
  if(s.question)await f.control('answer',{runId:s.runId,questionId:s.question.questionId,decision:'allow'});
  await result;assert.deepEqual(f.mutations,[]);
});

test('a late native read after a stop cannot reach the following action',async t=>{
  const gate=Promise.withResolvers();let reads=0;
  const f=fixture(t,{before:async name=>{if(name==='getState'&&++reads===2)await gate.promise;}});
  await f.setup();const {observation}=await f.read();
  const result=assert.rejects(f.execute('click_preview',{observation}));
  await f.control('answer',await f.question('input'));await tick();
  assert.equal(reads,2);await f.control('stop');gate.resolve();await result;assert.deepEqual(f.mutations,[]);
});

test('ordinary apps cannot receive any input or caller-selected AX coordinates',async t=>{
  const f=fixture(t,{practice:false});await f.setup();const {observation}=await f.read();
  await assert.rejects(f.execute('fill',{text:'no',observation}),/仅支持读取/);
  assert.deepEqual(f.mutations,[]);
  const other=fixture(t);await other.setup();
  await assert.rejects(other.execute('read',{app:'Fake',x:45,useSystemInput:true}));
  assert.deepEqual(other.calls,['connect','closed']);
});

test('screenshots are opt-in, limited to one receipt and route, never in controller status, and cleared at end',async t=>{
  const f=fixture(t);await f.setup();const {observation}=await f.read();
  const capture=f.execute('screenshot',{observation});
  const approval=await f.question('screenshot');
  assert.match((await f.control('status')).question.summary,/OpenNova Practice.*42/);
  await f.control('answer',approval);
  const frame=JSON.parse(await capture);
  const s=await f.control('status');assert.equal(s.previewId,frame.imageRef);
  assert.ok(!JSON.stringify(s).includes(f.data.toString('base64')));
  const request={sessionId:'main',requestId:f.owner.id,callId:'call2',selected:f.selected,receipt:JSON.stringify(frame)};
  for(const key of ['sessionId','requestId','callId','receipt','selected']){
    assert.equal(f.service.readImage({...request,[key]:'other'}),null,key);
  }
  assert.equal(f.service.readImage(request).data,f.data);
  await assert.rejects(f.control('preview',{runId:'wrong',previewId:frame.imageRef}));
  const preview=await f.control('preview',{runId:s.runId,previewId:s.previewId});
  assert.equal(preview.url,'data:image/png;base64,'+f.data.toString('base64'));
  await f.service.end(f.owner);assert.ok(f.data.every(byte=>byte===0));
  assert.equal(f.service.readImage(request),null);
  await assert.rejects(f.control('preview',{runId:s.runId,previewId:s.previewId}));
});

test('a text-only route keeps AX text available and refuses screenshot requests before capture',async t=>{
  const f=fixture(t,{model:'deepseek'});await f.setup();const read=await f.read();
  assert.equal(read.canCapture,false);assert.ok(read.tree);
  await assert.rejects(f.execute('screenshot',{observation:read.observation}),/不支持窗口截图/);
  assert.ok(!f.calls.includes('screenshot'));
});

test('bundled and developer lookup use separate, fixed application locations',()=>{
  const pkg=nativeLayout('/Applications/OpenNova.app/Contents/Resources/app/engine/harness',true);
  assert.equal(pkg.practice,'/Applications/OpenNova.app/Contents/Helpers/OpenNova Practice.app');
  assert.match(pkg.directory,/cua-macos\/native\/bin\/darwin-/);
  assert.match(nativeLayout('/nova/engine/harness',false).practice,/^\/nova\/output\/macos\/computer-use\//);
});

test('Finder targets the verified running helper, including a standalone copy outside the package',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'opennova-permission-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const source=join(root,'embedded');
  const path=join(root,'Application Support/DeepSeek Harness/Computer Use/generation/DSH Computer Use.app');
  const binary=join(path,'Contents/MacOS/dsh-cua-native');
  mkdirSync(join(path,'Contents/MacOS'),{recursive:true});
  writeFileSync(source,'fixture');
  writeFileSync(binary,'fixture');
  const status={launchApplication:{path},helper:{path:binary}};
  assert.equal(permissionBundle(status,source),path);
  assert.throws(()=>permissionBundle({...status,helper:{path:source}},source),/invalid_computer_helper/);
  writeFileSync(binary,'other');
  assert.throws(()=>permissionBundle(status,source),/invalid_computer_helper/);
});

test('locating a helper cannot close the guide, read the desktop or take a path from the caller',async t=>{
  const f=fixture(t);
  await assert.rejects(f.control('reveal'),/computer_disabled/);
  await f.control('enable');
  await f.control('permissions');
  const result=await f.control('reveal',{path:'/arbitrary'});
  assert.equal(result.notice,'已定位');
  assert.deepEqual(f.calls,['connect','connect','reveal','closed']);
  await f.control('disable');
  assert.deepEqual(f.calls,['connect','connect','reveal','closed','closed']);
});

test('OS permission guide outlives its HTTP call and closes on disable without reading any window',async t=>{
  const f=fixture(t);await f.control('enable');
  const s=await f.control('permissions');
  assert.equal(s.notice,'授权引导已打开');
  await tick();assert.deepEqual(f.calls,['connect']);
  await f.control('disable');assert.deepEqual(f.calls,['connect','closed']);
});

test('a stale controller heartbeat disables dispatch and keeps the desktop turn isolated',async t=>{
  const f=fixture(t);await f.control('enable');f.advance(8000);f.arm();
  assert.equal(f.owner.computerOnly,true);
  assert.equal(f.service.permits(f.exec.agent),false);
  await assert.rejects(f.execute('read',{app:'Example'}),/unavailable/);
  assert.deepEqual(f.calls,[]);
});

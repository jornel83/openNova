import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {setImmediate as tick} from 'node:timers/promises';
import {createComputerUse} from '../desktop/computer-use.mjs';
import {nativeLayout,permissionBundle} from '../desktop/computer-native.mjs';

function fixture(t,opts={}){
  const db=new DatabaseSync(opts.database??':memory:');
  t.after(()=>db.close());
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
  const input={role:'AXTextField',identifier:'practice.input',elementId:'3',guardId:'practice-field',enabled:true,value:'',valueWritable:true};
  const button={role:'AXButton',identifier:'practice.preview',elementId:'5',guardId:'practice-button',enabled:true,actions:['AXPress']};
  const state={truncated:false},extra=[];
  if(opts.ordinary){
    Object.assign(app,{name:'Example',bundleId:'org.example'});
    app.authorization.executablePath='/Applications/Example.app/Contents/MacOS/Example';
    Object.assign(window,{appName:'Example',title:'Untitled'});
    Object.assign(input,{title:'名称',guardId:'native-field',subrole:null,bounds:[30,50,180,22],identifier:'name'});
    Object.assign(button,{title:'预览',guardId:'native-button',subrole:null,bounds:[240,50,48,22],identifier:'preview'});
  }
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
      if(name==='getState'){
        assert.equal(params.opennova,true);
        return {appHandle:'handle',windowId:'42',snapshotId:'snapshot'+(++snapshot),
          elements:structuredClone([input,button,...extra]),windows:[structuredClone(window)],tree:'Preview '+preview,...state};
      }
      if(name==='screenshot')return {mediaType:'image/png',data};
      assert.ok(['setValue','invoke'].includes(name));
      assert.equal(params.snapshotId,'snapshot'+snapshot);
      assert.equal(params.elementId,name==='setValue'?'3':'5');
      assert.equal(params.guardId,name==='setValue'?input.guardId:button.guardId);
      mutations.push(name);
      if(name==='setValue')input.value=params.value;
      else preview=input.value;
      return {dispatched:true};
    },
  };
  const native={available:true,isPractice:()=>!opts.ordinary&&opts.practice!==false,async connect(){calls.push('connect');return client;}};
  const service=createComputerUse({db,native,requests,project:()=>project,models,session:()=>'main',now:()=>time,logDirectory:opts.logDirectory,
    waitForPoll:opts.waitForPoll??(async()=>{})});
  t.after(()=>service.close());
  const exec={agent:{session:{id:'main'}},signal:owner.signal};
  const control=(action,args)=>service.control({action,...args});
  const arm=(record={})=>{
    requests.active=owner;
    const entry={source:'web',entryProject:{...project},...record};
    owner.computerOnly=owner.interactiveWeb&&service.admit(entry.source,entry);
    service.arm(owner,{...entry,computerOnly:owner.computerOnly});
  };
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
  const read=(args={})=>approved('read','read',{app:app.name,...args});
  return {db,service,control,arm,setup,execute,question,approved,read,calls,mutations,app,owner,controller,requests,
    project,selected,endpoint,window,caps,exec,input,button,data,extra,state,advance:ms=>{time+=ms;}};
}

test('a missing process permits just the exact same-turn error code after revoking all desktop access',async t=>{
  const f=fixture(t,{before:method=>{
    if(method==='getApp')throw Object.assign(Error('private executable and title'),{code:'APP_UNAVAILABLE'});
  }});
  await f.setup();
  let receipt;
  await assert.rejects(f.execute('read',{app:f.app.name}),error=>{
    receipt=String(error);
    return /未找到目标应用/.test(receipt)&&!receipt.includes('private');
  });
  const scope={sessionId:f.owner.sessionId,requestId:f.owner.id,selected:f.selected,callId:'call1',receipt,signal:f.owner.signal};
  assert.equal(f.service.readFailure(scope),'app_unavailable');
  assert.equal(f.service.allowsReceipt(scope),false);
  assert.equal(f.service.readImage(scope),null);
  assert.equal(f.service.permits(f.exec.agent),false);
  for(const override of [{sessionId:'another'}, {requestId:'another'}, {callId:'call2'}, {receipt:receipt+'!'},
    {selected:{...f.selected,model:'changed'}},{selected:{...f.selected,baseUrl:'https://other.invalid'}},
    {signal:AbortSignal.abort()}])assert.equal(f.service.readFailure({...scope,...override}),undefined);
  f.project.revision++;
  assert.equal(f.service.readFailure(scope),undefined);
  f.project.revision--;
  await f.service.end(f.owner);
  assert.equal(f.service.readFailure(scope),undefined);
  assert.deepEqual(f.mutations,[]);
});

test('a stopped app, unclear process identity, ambiguous target and missing window have different safe hints',async t=>{
  for(const [code,change,pattern] of [
    ['app_not_running',f=>{f.app.running=false;},/尚未运行/],
    ['app_identity',f=>{f.app.authorization.id='invalid';},/核验目标应用的身份/],
    ['app_ambiguous',()=>{},/多个匹配/],
    ['window_unavailable',f=>{f.window.isOnScreen=false;},/最小化/],
  ]){
    const f=fixture(t,{before:method=>{
      if(method==='getApp'&&code==='app_ambiguous')throw Object.assign(Error('private'),{code:'AMBIGUOUS_APP'});
    }});
    change(f);await f.setup();
    let receipt;
    const promise=code==='window_unavailable'?f.read():f.execute('read',{app:f.app.name});
    await assert.rejects(promise,error=>{receipt=String(error);return pattern.test(receipt);});
    const scope={sessionId:'main',requestId:f.owner.id,selected:f.selected,callId:'call1',receipt};
    assert.equal(f.service.readFailure(scope),code);
    await f.control('disable');
    assert.equal(f.service.readFailure(scope),undefined);
    assert.deepEqual(f.mutations,[]);
  }
});

function loggedFixture(t){
  const logDirectory=mkdtempSync(join(tmpdir(),'nova-approval-'));
  const f=fixture(t,{logDirectory});
  t.after(()=>rmSync(logDirectory,{recursive:true,force:true}));
  const file=join(logDirectory,'computer-approvals.log');
  const events=()=>readFileSync(file,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  return {...f,file,events};
}

test('local approval events correlate the two views without recording grants, targets, or content',async t=>{
  const f=loggedFixture(t);
  await f.setup();
  const reading=f.execute('read',{app:f.app.name});
  const before=await f.question('read'),initial=await f.control('status');
  const report=(event,fields)=>f.control('diagnostic',{runId:before.runId,questionId:before.questionId,
    surface:'workbench',event,...fields});
  for(const bad of [{surface:'host'},{event:'allow'},{event:['shown']},{decision:'allow'},{details:'private'}])
    await assert.rejects(report('received',bad),/computer_invalid_request/);
  for(const bad of [{questionId:'other'},{runId:'old'}])
    await assert.rejects(report('shown',bad),/computer_expired/);
  for(const event of ['received','received','shown','dismissed','reopened','closed','show_failed','inline_shown','hidden','visible'])
    assert.deepEqual(await report(event),{ok:true});
  await report('received',{surface:'chat'});
  assert.deepEqual(await f.control('status'),initial);
  assert.ok(!f.calls.includes('listWindows'));
  await f.control('answer',before);
  const {observation}=JSON.parse(await reading);
  const writing=assert.rejects(f.execute('fill',{observation,text:'private-payload'}));
  const after=await f.question('input');
  await assert.rejects(report('shown'),/computer_expired/);
  await f.control('answer',{...after,decision:'deny'});
  await writing;
  await f.service.close();
  const entries=f.events(),first=entries.slice(0,-2),last=entries.slice(-2);
  for(const row of entries){
    assert.deepEqual(Object.keys(row).sort(),['at','event','kind','prompt','surface']);
    assert.match(row.prompt,/^[0-9a-f]{16}$/);
    assert.ok(Number.isFinite(Date.parse(row.at)));
  }
  assert.deepEqual(first.map(r=>r.surface+'/'+r.event),['host/created','workbench/received','workbench/shown',
    'workbench/dismissed','workbench/reopened','workbench/closed','workbench/show_failed','workbench/inline_shown',
    'workbench/hidden','workbench/visible','chat/received','host/allow']);
  assert.ok(first.every(r=>r.prompt===first[0].prompt&&r.kind==='read'));
  assert.ok(last.every(r=>r.prompt===last[0].prompt&&r.kind==='input'));
  assert.notEqual(first[0].prompt,last[0].prompt);
  assert.deepEqual(last.map(r=>r.event),['created','deny']);
  for(const value of [f.app.name,f.app.authorization.executablePath,before.runId,before.questionId,after.questionId,
    initial.instanceId,'private-payload',f.input.identifier])assert.ok(!JSON.stringify(entries).includes(value));
  assert.deepEqual(f.mutations,[]);
});

for(const expired of ['heartbeat','timeout'])test('diagnostics cannot refresh or expire a '+expired+' deadline',async t=>{
  const f=loggedFixture(t);
  await f.setup();
  const reading=assert.rejects(f.execute('windows',{app:f.app.name}));
  const {runId,questionId}=await f.question('read');
  const report=event=>f.control('diagnostic',{runId,questionId,surface:'chat',event});
  for(let i=0;i<35;i++)await report(i%2?'hidden':'visible');
  if(expired==='timeout')for(let i=0;i<17;i++){f.advance(5000);await f.control('status');}
  f.advance(4000);await report('received');
  f.advance(expired==='timeout'?1000:3000);
  await assert.rejects(report('shown'),/computer_expired/);
  assert.equal(f.owner.cancelled,undefined);
  await f.control('status');
  await reading;
  await f.service.close();
  assert.equal(f.owner.cancelled,true);
  assert.ok(!f.calls.includes('listWindows'));
  const entries=f.events();
  assert.equal(entries.length,26);
  assert.equal(entries.at(-1).event,expired==='timeout'?'timeout':'stopped');
});

test('shutdown cancels a pending turn before yielding to the diagnostic flush',async t=>{
  const f=loggedFixture(t);
  await f.setup();
  const reading=assert.rejects(f.execute('windows',{app:f.app.name}));
  await f.question('read');
  const shutdown=f.service.close();
  assert.equal(f.owner.cancelled,true);
  await Promise.all([reading,shutdown]);
  assert.ok(!f.calls.includes('listWindows'));
  assert.deepEqual(f.events().map(r=>r.event),['created','stopped']);
});

test('approval log rotates privately and an unavailable log cannot change a decision',async t=>{
  for(const mode of ['rotate','redirect']){
    const f=loggedFixture(t);
    const data='x'.repeat(128*1024);
    const prior=mode==='rotate'?f.file+'.1':f.file+'.private';
    writeFileSync(mode==='rotate'?f.file:prior,data,{mode:0o600});
    if(mode==='redirect')symlinkSync(prior,f.file);
    await f.setup();await f.read();
    await f.service.close();
    assert.equal(readFileSync(prior,'utf8'),data);
    if(mode==='rotate'){
      assert.equal(statSync(f.file).mode&0o777,0o600);
      assert.deepEqual(f.events().map(r=>r.event),['created','allow']);
    }
  }
});

test('only a matching recent decision can explain an expired approval to the other window',async t=>{
  const f=fixture(t);
  await f.setup();
  const reading=f.execute('read',{app:f.app.name});
  const choice=await f.question('read');
  await f.control('answer',choice);
  await reading;
  const rejected=async(fields,expected)=>assert.rejects(f.control('answer',{...choice,...fields}),error=>
    error.message==='computer_expired'&&error.acceptedDecision===expected);
  await rejected({},'allow');
  await rejected({decision:'deny'},'allow');
  await rejected({runId:'other'});
  await rejected({questionId:'other'});
  await rejected({decision:'invalid'});
  await f.control('revoke');
  await rejected({});
  assert.deepEqual(f.mutations,[]);
});

test('a denial can be identified after the run ends but cannot approve or outlive its deadline',async t=>{
  const f=fixture(t);
  await f.setup();
  const reading=f.execute('read',{app:f.app.name});
  const choice=await f.question('read');
  await f.control('answer',{...choice,decision:'deny'});
  await assert.rejects(reading);
  await assert.rejects(f.control('answer',choice),{message:'computer_expired',acceptedDecision:'deny'});
  f.advance(91000);
  await assert.rejects(f.control('answer',choice),e=>e.message==='computer_expired'&&!e.acceptedDecision);
  assert.ok(!f.calls.includes('getState'));
});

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

test('a different build with the practice name cannot receive input or caller-selected coordinates',async t=>{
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
  assert.equal(nativeLayout('/nova/engine/harness',false).practice,'/nova/output/macos/computer-use/bundles.noindex/OpenNova Practice.app');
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

function regularStep(receipt,action='click'){
  const target=receipt.targets.find(t=>t.action===action);
  assert.ok(target);
  return {observation:receipt.observation,targetId:target.targetId,...(action==='fill'?{text:'新内容'}:{})};
}

test('ordinary actions bind the exact replacement and require a new control reference after every action',async t=>{
  const f=fixture(t,{ordinary:true});
  f.input.value='旧文🍀';
  f.input.role='AXTextArea';
  await f.setup();
  const first=await f.read();
  assert.equal(first.canInput,true);
  assert.doesNotMatch(JSON.stringify(first),/native-field|native-button/);
  const update={...regularStep(first,'fill'),text:'  临时修改  '};
  const waiting=f.execute('fill',update);
  const approval=await f.question('input');
  const {question}=await f.control('status');
  assert.deepEqual(question.target,{action:'fill',windowId:'42',title:'Untitled',role:'AXTextArea',label:'名称',
    previousLength:3,text:update.text});
  await f.control('answer',{...approval,text:'must not be used',targetId:'native-button'});
  const result=JSON.parse(await waiting);
  assert.equal(f.input.value,update.text);
  assert.notEqual(result.observation,first.observation);
  await assert.rejects(f.execute('click',{...regularStep(first),observation:result.observation}),/控件/);
  assert.deepEqual(f.mutations,['setValue']);
});

for(const role of ['AXButton','AXCheckBox','AXRadioButton'])test(role+' can be pressed only with an observed target',async t=>{
  const f=fixture(t,{ordinary:true});
  f.button.role=role;
  await f.setup();
  const first=await f.read();
  const result=await f.approved('input','click',regularStep(first));
  assert.equal(result.dispatched,true);
  assert.deepEqual(f.mutations,['invoke']);
  assert.notEqual(regularStep(first).targetId,regularStep(result).targetId);
});

for(const [name,mutate,action='click'] of [
  ['incomplete tree',f=>f.state.truncated=true],
  ['unreadable child',f=>f.state.hasUnreadableElements=true],
  ['an app with a different PID',f=>f.app.pid++],
  ['a renamed app',f=>f.app.name='Unexpected'],
  ['window changed',f=>f.window.title='Different'],
  ['window moved',f=>f.window.bounds.x++],
  ['inactive desktop',f=>f.window.onCurrentSpace=false],
  ['unknown desktop on re-observation',f=>f.state.windows=[{...f.window,onCurrentSpace:null}]],
  ['identity replaced at same index',f=>f.button.guardId='second-object'],
  ['different title',f=>f.button.title='New label'],
  ['changed bounds',f=>f.button.bounds[0]++],
  ['no AXPress',f=>f.button.actions=['AXPick']],
  ['button became disabled',f=>f.button.enabled=false],
  ['sensitive window',f=>f.state.hasSecureElements=true],
  ['ambiguity',f=>f.extra.push({...f.button,elementId:'9',guardId:'another'})],
  ['stale value',f=>f.input.value='concurrent edit','fill'],
  ['writability changed',f=>f.input.valueWritable=false,'fill'],
  ['protected field',f=>f.input.subrole='AXSecureTextField','fill'],
  ['changed owner',f=>f.app.authorization.executablePath='/Applications/Other.app/Contents/MacOS/Other','fill'],
  ['stale desktop connection',f=>f.advance(8000)],
])test('ordinary authorization cannot survive '+name,async t=>{
  const f=fixture(t,{ordinary:true});
  await f.setup();
  const first=await f.read();
  const denied=assert.rejects(f.execute(action,regularStep(first,action)));
  const answer=await f.question('input');
  mutate(f);
  if(name==='stale desktop connection')await assert.rejects(f.control('answer',answer));
  else await f.control('answer',answer);
  await denied;
  assert.deepEqual(f.mutations,[]);
  assert.equal(f.service.permits(f.exec.agent),false);
});

test('protected, ambiguous, missing and unsupported controls do not receive target IDs',async t=>{
  const f=fixture(t,{ordinary:true});
  await f.setup();
  f.input.subrole='AXSecureTextField';
  f.button.title='发送';
  for(const [i,attrs] of [
    {title:'Pay Now'},{title:'删除记录'},{title:'Drop',identifier:'deleteButton'},{title:'Approve'},
    {title:'普通操作',description:'授权应用访问'},{title:'确认'},{title:'普通操作',enabled:null},
    {title:'Change',actions:['AXPick']},{title:'Close',subrole:'AXCloseButton'},{title:null},
    {title:'Look',bounds:[-1,0,2,2]},{title:'Check',bounds:null},{title:'Read',guardId:undefined},
    {title:'Use',subrole:undefined},{title:'Go',role:'AXLink'},
    {...f.input,title:'Password',subrole:null},{...f.input,title:'手机号验证码',subrole:null},
    {...f.input,title:'新文本',subrole:null,value:null},
    {title:'重复'},{title:'重复'},
  ].entries())f.extra.push({...f.button,guardId:'native-'+i,...attrs,elementId:String(10+i)});
  const r=await f.read();
  assert.deepEqual(r.targets,[]);
  assert.equal(r.canInput,false);
  await assert.rejects(f.execute('click',{targetId:'5',observation:r.observation}));
  assert.deepEqual(f.mutations,[]);
});

for(const bundleId of ['com.apple.Terminal','com.apple.systempreferences','com.apple.Passwords','local.opennova.workbench-candidate'])
  test('no ordinary controls in '+bundleId,async t=>{
    const f=fixture(t,{ordinary:true});f.app.bundleId=bundleId;await f.setup();
    assert.deepEqual((await f.read()).targets,[]);
  });

for(const [name,action,change] of [
  ['missing target','fill',a=>delete a.targetId],
  ['native index','fill',a=>a.targetId='3'],
  ['native guard','fill',a=>a.targetId='native-field'],
  ['arbitrary coordinate','click',a=>a.x=100],
  ['other action','click',(a,r)=>a.targetId=regularStep(r,'fill').targetId],
  ['practice action','click_preview',a=>delete a.targetId],
  ['line break','fill',a=>a.text='a\nb'],
  ['bidi override','fill',a=>a.text='a\u202Eb'],
  ['too long','fill',a=>a.text='🍀'.repeat(257)],
])test('ordinary request rejects '+name+' before showing an input prompt',async t=>{
  const f=fixture(t,{ordinary:true});
  await f.setup();const first=await f.read();
  const args=regularStep(first,action==='fill'?'fill':'click');
  change(args,first);
  await assert.rejects(f.execute(action,args));
  assert.deepEqual(f.mutations,[]);
  assert.equal((await f.control('status')).question,null);
});

test('a screenshot invalidates ordinary target grants even when its observation is current',async t=>{
  const f=fixture(t,{ordinary:true});await f.setup();const first=await f.read();
  const shot=await f.approved('screenshot','screenshot',{observation:first.observation});
  await assert.rejects(f.execute('click',{...regularStep(first),observation:shot.observation}),/仅支持读取/);
  assert.deepEqual(f.mutations,[]);
});

test('lost post-action AX state never results in an automatic retry or a success report',async t=>{
  const f=fixture(t,{ordinary:true,before:name=>{
    if(name==='getState'&&f.mutations.length)throw Error('private');
  }});
  await f.setup();const first=await f.read();
  await assert.rejects(f.approved('input','click',regularStep(first)),/请手动核对/);
  assert.deepEqual(f.mutations,['invoke']);
  assert.equal(f.service.permits(f.exec.agent),false);
});

const reads=f=>f.calls.filter(name=>name==='getState').length;

for(const loaded of [true,false])test('Chrome toolbar alone cannot make a cold read ready, loaded='+loaded,async t=>{
  const delays=[];
  const f=fixture(t,{ordinary:true,waitForPoll:async ms=>{delays.push(ms);},before:name=>{
    if(loaded&&name==='getState'&&reads(f)===3){
      f.extra.push({role:'AXWebArea',actions:['AXShowMenu']},{...f.input,guardId:'page',elementId:'12',title:'正文'});
    }
  }});
  f.app.bundleId='com.google.Chrome';
  f.input.title='地址和搜索栏';
  await f.setup();
  const view=await f.read();
  assert.equal(view.wait.status,loaded?'ready':'timeout');
  assert.equal(view.canInput,loaded);
  assert.equal(view.wait.pageWaits,2);
  assert.deepEqual(delays.slice(0,2),[2400,2400]);
  assert.equal(f.calls.filter(name=>name==='connect').length,1);
  if(loaded){
    assert.equal(view.wait.attempts,4);
    assert(view.targets.some(target=>target.label==='正文'));
  }else{
    assert.equal(view.wait.reason,'chrome_page_pending');
    assert.equal(reads(f),3);
    assert.equal(delays.length,2);
    assert.deepEqual(view.targets,[]);
  }
  assert.deepEqual(f.mutations,[]);
});

test('Chrome for Testing needs a quiet interval before two stable reads of the requested page control',async t=>{
  let now=0,lastRead=0,loaded=false;
  const times=[];
  t.mock.method(performance,'now',()=>now);
  const f=fixture(t,{ordinary:true,waitForPoll:async ms=>{now+=ms;f.advance(ms);},before:name=>{
    if(name!=='getState')return;
    // Every early observation restarts the browser's two-second loading interval.
    if(!loaded&&now-lastRead>=2000){
      loaded=true;
      f.extra.push({role:'AXWebArea'},{...f.input,guardId:'page-field',elementId:'12',title:'正文'});
    }
    times.push(now);
    lastRead=now;
  }});
  f.app.bundleId='com.google.Chrome.for.testing';
  f.input.title='地址和搜索栏';
  await f.setup();
  const view=await f.read({waitFor:'正文'});
  assert.equal(view.wait.status,'ready');
  assert.equal(view.wait.pageWaits,1);
  assert.equal(view.wait.attempts,3);
  assert.deepEqual(times.slice(0,2),[0,2400]);
  assert.ok(times[2]>times[1]&&times[2]-times[1]<2000);
  assert.deepEqual(view.targets.map(t=>t.label),['正文']);
  assert.equal(f.calls.filter(name=>name==='connect').length,1);
  assert.deepEqual(f.mutations,[]);
});

for(const chrome of [true,false])test('ordinary stabilization skips the cold delay for '+(chrome?'loaded Chrome':'another app'),async t=>{
  const delays=[];
  const f=fixture(t,{ordinary:true,waitForPoll:async ms=>{delays.push(ms);}});
  if(chrome){
    f.app.bundleId='com.google.Chrome';
    f.state.tree='  - AXWebArea "Local page"';
  }
  await f.setup();
  const view=await f.read();
  assert.equal(view.wait.status,'ready');
  assert.equal(view.wait.pageWaits,undefined);
  assert.equal(delays.length,1);
  assert.ok(delays[0]<2000);
});

test('Chrome also exposes non-addressable web areas as unnumbered roles, not as control labels',async t=>{
  const f=fixture(t,{ordinary:true,before:name=>{
    if(name==='getState')f.state.tree=reads(f)<3?'  - AXStaticText "AXWebArea"':'  - AXWebArea "Local page"';
  }});
  f.app.bundleId='com.google.Chrome';
  await f.setup();
  const view=await f.read();
  assert.equal(view.wait.attempts,4);
  assert.equal(view.canInput,true);
});

test('Chrome cannot reuse a window or permission that changed during the quiet interval',async t=>{
  for(const change of [f=>f.window.bounds.x++,f=>f.caps.permissions.accessibility=false,f=>f.app.pid++]){
    const f=fixture(t,{ordinary:true,waitForPoll:async ms=>{
      assert.equal(ms,2400);
      change(f);
    }});
    f.app.bundleId='org.chromium.Chromium';
    await f.setup();
    await assert.rejects(f.read(),/窗口发生变化|系统授权|应用身份/);
    assert.equal(reads(f),1);
    assert.deepEqual(f.mutations,[]);
  }
});

test('the Chrome pause cannot reset a spent read budget or mask an incomplete snapshot',async t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const f=fixture(t,{ordinary:true,waitForPoll:async ms=>{now+=ms+2001;}});
  f.app.bundleId='com.google.Chrome';
  await f.setup();
  await assert.rejects(f.read(),/超时/);
  assert.equal(now,4401);
  assert.equal(reads(f),1);
  const partial=fixture(t,{ordinary:true});
  partial.app.bundleId='com.google.Chrome';
  partial.state.truncated=true;
  await partial.setup();
  const result=await partial.read();
  assert.equal(result.wait.pageWaits,undefined);
  assert.equal(result.canInput,false);
  assert.deepEqual(result.targets,[]);
});

test('a delayed timer cannot issue a target after the read deadline',async t=>{
  let elapsed=0;
  t.mock.method(performance,'now',()=>elapsed);
  const f=fixture(t,{ordinary:true,before:name=>{
    if(name==='getState'&&reads(f)===2)elapsed=5000;
  }});
  await f.setup();
  await assert.rejects(f.read({waitFor:'名称'}),/超时/);
  assert.equal(reads(f),2);
  assert.equal((await f.control('status')).active,false);
  assert.deepEqual(f.mutations,[]);
});

test('ordinary reads issue controls only after two consecutive stable observations',async t=>{
  const f=fixture(t,{ordinary:true,before:name=>{
    if(name==='getState'&&reads(f)===2){
      f.button.guardId='replacement';
      f.input.value='changed';
    }
  }});
  await f.setup();
  const view=await f.read();
  assert.equal(reads(f),3);
  assert.deepEqual(view.targets.map(t=>t.label).sort(),['名称','预览']);
  assert.equal(view.canInput,true);
  assert.deepEqual(f.mutations,[]);
});

test('read waits for an exact unique label on consecutive frames and issues only that target',async t=>{
  const f=fixture(t,{ordinary:true,before:name=>{
    if(name!=='getState')return;
    const n=reads(f);
    f.button.title=n===1?'预览文档':'预览';
    f.button.guardId=n<3?'original':'replacement';
    f.state.tree='frame '+n;
  }});
  f.caps.permissions.screenRecording=false;
  await f.setup();
  const view=await f.read({waitFor:'预览'});
  assert.equal(view.wait.status,'ready');
  assert.equal(view.wait.attempts,reads(f));
  assert.equal(reads(f),4);
  assert.equal(view.tree,'frame 4');
  assert.equal(view.canInput,true);
  assert.equal(view.targets.length,1);
  assert.equal(view.targets[0].label,'预览');
  assert.equal(view.targets[0].action,'click');
  assert.doesNotMatch(JSON.stringify(view),/replacement|native-field/);
  assert.deepEqual(f.mutations,[]);
  const next=await f.approved('input','click',regularStep(view));
  assert.equal(next.dispatched,true);
  assert.deepEqual(f.mutations,['invoke']);
  assert.ok(!f.calls.includes('screenshot'));
});

test('waitFor accepts a 160-character label and reports the initial two matching observations',async t=>{
  const f=fixture(t,{ordinary:true});
  const waitFor='名'.repeat(160);
  f.input.title=waitFor;
  await f.setup();
  const view=await f.read({waitFor});
  assert.equal(view.wait.status,'ready');
  assert.equal(view.wait.attempts,2);
  assert.equal(reads(f),2);
  assert.deepEqual(view.targets.map(t=>t.label),[waitFor]);
  assert.deepEqual(f.mutations,[]);
});

for(const [scenario,change,waitFor='预览'] of [
  ['a partial match',f=>f.button.title='预览内容'],
  ['a different case',f=>f.button.title='Preview','preview'],
  ['a duplicate visible label',f=>{f.extra[0]={...f.button,guardId:'second',elementId:'9'};}],
  ['two actions with the same label',f=>f.input.title=f.button.title],
  ['a changing native identity',f=>f.button.guardId='object-'+reads(f)],
  ['intermittent matches',f=>f.button.enabled=reads(f)%2===1],
  ['an incomplete window',f=>f.state.truncated=true],
  ['an unreadable child',f=>f.state.hasUnreadableElements=true],
])test('read wait timeout is read-only for '+scenario,async t=>{
  const f=fixture(t,{ordinary:true,before:name=>{if(name==='getState')change(f);}});
  await f.setup();
  const view=await f.read({waitFor});
  assert.equal(view.wait.status,'timeout');
  assert.ok(view.wait.attempts>=2);
  assert.equal(view.wait.attempts,reads(f));
  assert.ok(view.tree);
  assert.equal(view.canInput,false);
  assert.deepEqual(view.targets,[]);
  assert.deepEqual(f.mutations,[]);
  assert.equal((await f.control('status')).question,null);
});

for(const [scenario,change] of [
  ['process replaced',f=>f.app.pid++],
  ['application identity changed',f=>f.app.authorization.id='d'.repeat(64)],
  ['permission lost',f=>f.caps.permissions.accessibility=false],
  ['screen locked',f=>f.caps.sessionLocked=true],
  ['window changed',f=>f.window.title='Other window'],
  ['window moved to another desktop',f=>f.window.onCurrentSpace=false],
  ['secure field appeared',f=>f.state.hasSecureElements=true],
  ['project changed',f=>f.project.revision++],
])test('a pending read stops polling when '+scenario,async t=>{
  let polls=0;
  const f=fixture(t,{ordinary:true,waitForPoll:async()=>{polls++;change(f);}});
  await f.setup();
  await assert.rejects(f.read({waitFor:'尚未出现'}));
  assert.equal(polls,1);
  assert.ok(reads(f)<=2);
  assert.equal((await f.control('status')).active,false);
  assert.equal(f.service.permits(f.exec.agent),false);
  assert.deepEqual(f.mutations,[]);
});

for(const cold of [false,true])test('stop aborts a pending '+(cold?'Chrome page wait':'control wait')+' before another observation',async t=>{
  const waiting=Promise.withResolvers();
  const f=fixture(t,{ordinary:true,waitForPoll:(ms,signal)=>new Promise((resolve,reject)=>{
    waiting.resolve({ms,signal});
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  })});
  if(cold)f.app.bundleId='com.google.Chrome';
  await f.setup();
  const pending=assert.rejects(f.read({waitFor:'预览'}));
  const {ms,signal}=await Promise.race([waiting.promise,pending.then(()=>({}))]);
  assert.ok(signal,'the read must poll before granting a target');
  if(cold)assert.equal(ms,2400);
  assert.equal(signal.aborted,false);
  await f.control('stop');
  await pending;
  assert.equal(signal.aborted,true);
  assert.equal(reads(f),1);
  assert.equal((await f.control('status')).active,false);
  assert.deepEqual(f.mutations,[]);
});

async function refusedWithoutQuestion(f,action,args){
  const before=reads(f);
  const operation=f.execute(action,args);
  const outcome=operation.catch(()=>{});
  await tick();
  assert.equal((await f.control('status')).question,null);
  await outcome;
  await assert.rejects(operation);
  assert.equal(reads(f),before);
  assert.deepEqual(f.mutations,[]);
}

test('a timed-out read revokes all targets from the last successful observation',async t=>{
  const f=fixture(t,{ordinary:true});
  await f.setup();
  const first=await f.read();
  const view=JSON.parse(await f.execute('read',{app:f.app.name,waitFor:'未知控件'}));
  assert.equal(view.wait.status,'timeout');
  assert.equal(view.canInput,false);
  assert.notEqual(view.observation,first.observation);
  await refusedWithoutQuestion(f,'click',{...regularStep(first),observation:view.observation});
});

test('invalid wait labels and non-ordinary actions cannot start a wait',async t=>{
  for(const waitFor of [null,42,'',' ',' 预览','预览 ','预\n览','预\u202E览','名'.repeat(161)]){
    const f=fixture(t,{ordinary:true});
    await f.setup();
    await refusedWithoutQuestion(f,'read',{app:f.app.name,waitFor});
  }
  for(const action of ['windows','read','fill','click','screenshot','click_preview']){
    const f=fixture(t,{ordinary:!['read','click_preview'].includes(action)});
    await f.setup();
    let args={app:f.app.name};
    if(action!=='windows'&&action!=='read'){
      const first=await f.read();
      args=action==='fill'||action==='click'?regularStep(first,action):{observation:first.observation};
    }
    await refusedWithoutQuestion(f,action,{...args,waitFor:'预览'});
  }
});

for(const action of ['fill','click'])test('a read wait cannot retry an uncertain '+action,async t=>{
  let polls=0;
  const method=action==='fill'?'setValue':'invoke';
  const f=fixture(t,{ordinary:true,waitForPoll:async()=>{polls++;},before:name=>{
    if(name===method)throw Error('unconfirmed native dispatch');
  }});
  await f.setup();
  const first=await f.read({waitFor:action==='fill'?'名称':'预览'});
  const before=polls;
  await assert.rejects(f.approved('input',action,regularStep(first,action)),/请手动核对/);
  assert.equal(f.calls.filter(name=>name===method).length,1);
  assert.equal(polls,before);
  assert.equal(f.service.permits(f.exec.agent),false);
});

for(const action of ['stop','revoke','disable','disconnect'])test(action+' during routing cancels the admitted computer-only turn',async t=>{
  const f=fixture(t);
  await f.control('enable');
  const record={source:'web',entryProject:{...f.project}};
  record.computerOnly=f.service.admit(record.source,record);
  assert.equal(record.computerOnly,true);
  f.requests.active=Object.assign(f.owner,{computerOnly:true,computerPreparing:true});
  assert.equal((await f.control('status')).active,true);
  if(action==='disconnect'){f.advance(7000);await f.control('status');}
  else await f.control(action);
  assert.equal(f.owner.cancelled,true);
  assert.equal(f.owner.computerOnly,true);
  await f.control('enable');
  f.service.arm(f.owner,record);
  assert.equal(f.service.permits(f.exec.agent),false);
  assert.deepEqual(f.calls,[]);
});

test('a missed heartbeat permanently invalidates an armed request even before its first native call',async t=>{
  const f=fixture(t);
  await f.setup();
  assert.equal(f.service.permits(f.exec.agent),true);
  f.advance(7000);
  assert.equal((await f.control('status')).active,false);
  assert.equal(f.service.permits(f.exec.agent),false);
  assert.deepEqual(f.calls,[]);
});

test('a practice approval shows the actual replacement and cannot overwrite an intervening edit',async t=>{
  const f=fixture(t);
  f.input.value='原文🍀';
  await f.setup();
  const {observation}=await f.read();
  const pending=assert.rejects(f.execute('fill',{observation,text:'  完整字段  '}),/控件或内容/);
  const reply=await f.question('input');
  const {question}=await f.control('status');
  assert.deepEqual(question.target,{action:'fill',label:'练习短句',role:'AXTextField',title:f.window.title,
    windowId:'42',text:'  完整字段  ',previousLength:3});
  f.input.value='刚刚改过';
  await f.control('answer',reply);
  await pending;
  assert.deepEqual(f.mutations,[]);
  assert.equal((await f.control('status')).review,null);
});

for(const ordinary of [true,false])test('replacing the approved native object prevents dispatch, ordinary='+ordinary,async t=>{
  const f=fixture(t,{ordinary});
  await f.setup();
  const view=await f.read();
  const task=assert.rejects(f.execute(ordinary?'click':'click_preview',ordinary?regularStep(view):{observation:view.observation}));
  const answer=await f.question('input');
  f.button.guardId='replaced';
  await f.control('answer',answer);
  await task;
  assert.deepEqual(f.mutations,[]);
  assert.equal((await f.control('status')).review,null);
});

for(const when of ['before','after'])test('native stale snapshot '+when+' dispatch has a distinct recovery path',async t=>{
  const f=fixture(t,{ordinary:true,before:method=>{
    if(when==='before'?method==='invoke':method==='getState'&&f.mutations.length)
      throw Object.assign(Error('native snapshot changed'),{code:'STALE_SNAPSHOT'});
  }});
  await f.setup();
  const first=await f.read();
  await assert.rejects(f.approved('input','click',regularStep(first)),when==='before'?/控件或内容/:/请手动核对/);
  const {review}=await f.control('status');
  assert.equal(review?.action??null,when==='before'?null:'click');
  assert.deepEqual(f.mutations,when==='before'?[]:['invoke']);
});

for(const action of ['fill','click'])test('stop after '+action+' preserves the pending review across restart until acknowledged once',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'nova-review-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const database=join(dir,'bridge.sqlite'),gate=Promise.withResolvers(),entered=Promise.withResolvers();
  const f=fixture(t,{database,ordinary:true,before:async method=>{
    if(method==='getState'&&f.mutations.length){entered.resolve();await gate.promise;}
  }});
  await f.setup();
  const first=await f.read();
  const task=assert.rejects(f.approved('input',action,regularStep(first,action)),/请手动核对/);
  await entered.promise;
  const row=f.db.prepare('SELECT * FROM computer_review').get();
  assert.deepEqual(Object.keys(row).sort(),['action','id','slot']);
  assert.equal(row.action,action);
  const stopped=await f.control('stop');
  assert.deepEqual(stopped.review,{id:row.id,action});
  assert.equal(stopped.enabled,false);
  await assert.rejects(f.control('acknowledge',{id:row.id}),/busy/);
  gate.resolve();
  await task;
  await f.service.close();
  const g=fixture(t,{database});
  const resumed=await g.control('status');
  assert.notEqual(stopped.instanceId,resumed.instanceId);
  assert.deepEqual({...resumed.review},stopped.review);
  assert.equal(resumed.question,null);
  await assert.rejects(g.control('enable'),/unavailable/);
  for(const a of ['revoke','disable','stop'])assert.equal((await g.control(a)).review.id,row.id);
  await assert.rejects(g.control('acknowledge',{id:'older'}),/expired/);
  const reply=await g.control('acknowledge',{id:row.id});
  assert.equal(reply.enabled,false);
  assert.equal(reply.review,null);
  await assert.rejects(g.control('acknowledge',{id:row.id}),/expired/);
  assert.equal((await g.control('enable')).enabled,true);
  assert.deepEqual(g.calls,[]);
  assert.deepEqual(f.mutations,[action==='fill'?'setValue':'invoke']);
});

for(const flag of ['hasUnreadableElements','truncated'])test('incomplete post-click observation retains a review for '+flag,async t=>{
  const f=fixture(t,{ordinary:true,before:method=>{
    if(method==='getState'&&f.mutations.length)f.state[flag]=true;
  }});
  await f.setup();
  const first=await f.read();
  await assert.rejects(f.approved('input','click',regularStep(first)),/请手动核对/);
  assert.equal((await f.control('status')).review.action,'click');
  assert.deepEqual(f.mutations,['invoke']);
});

test('a non-durable journal blocks dispatch even after approval',async t=>{
  const f=fixture(t,{ordinary:true});
  await f.setup();
  const first=await f.read();
  f.db.exec('PRAGMA query_only=ON');
  await assert.rejects(f.approved('input','click',regularStep(first)),/未发送/);
  assert.equal(f.calls.includes('invoke'),false);
  assert.equal((await f.control('status')).review,null);
});

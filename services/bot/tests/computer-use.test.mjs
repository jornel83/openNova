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
      if(opts.ordinary)assert.equal(params.guardId,name==='setValue'?input.guardId:button.guardId);
      mutations.push(name);
      if(name==='setValue')input.value=params.value;
      else preview=input.value;
      return {dispatched:true};
    },
  };
  const native={available:true,isPractice:()=>!opts.ordinary&&opts.practice!==false,async connect(){calls.push('connect');return client;}};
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
    project,selected,endpoint,window,caps,exec,input,button,data,extra,state,advance:ms=>{time+=ms;}};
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
  let count=0;
  const f=fixture(t,{ordinary:true,before:name=>{if(name==='getState'&&++count===3)throw Error('private');}});
  await f.setup();const first=await f.read();
  await assert.rejects(f.approved('input','click',regularStep(first)),/请手动核对/);
  assert.deepEqual(f.mutations,['invoke']);
  assert.equal(f.service.permits(f.exec.agent),false);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:net';
import {createServer as createHttpServer} from 'node:http';
import {createInterface} from 'node:readline';
import {mkdtempSync,readFileSync,rmSync,existsSync,mkdirSync,writeFileSync,constants,openSync,closeSync,readdirSync,copyFileSync,symlinkSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

const runner=fileURLToPath(new URL('../runner.mjs',import.meta.url));
function controller(t,data,entry=runner,env={}){
  const process=spawn(globalThis.process.execPath,[entry],{env:{HOME:data,OPENNOVA_APP_DATA:data,...env},stdio:['pipe','pipe','pipe']});
  const events=[],waiters=[];let stderr='';
  const lines=createInterface({input:process.stdout});
  lines.on('line',line=>{const event=JSON.parse(line);events.push(event);for(const waiter of [...waiters])if(waiter.predicate(event)){clearTimeout(waiter.timer);waiters.splice(waiters.indexOf(waiter),1);waiter.resolve(event);}});
  process.stderr.on('data',chunk=>stderr+=chunk);
  const exited=new Promise(resolve=>process.once('close',(code,signal)=>resolve({code,signal})));
  t.after(()=>{process.kill('SIGKILL');lines.close();});
  return {process,events,exited,stderr:()=>stderr,send:message=>process.stdin.write(JSON.stringify(message)+'\n'),wait(predicate,from=0){
    const existing=events.slice(from).find(predicate);if(existing)return Promise.resolve(existing);
    return new Promise((resolve,reject)=>{const waiter={predicate,resolve,timer:setTimeout(()=>reject(Error('controller event timeout: '+JSON.stringify(events))),5000)};waiters.push(waiter);});
  }};
}
test('headless controller initializes isolated state, handles settings and exits cleanly',async t=>{
  const data=mkdtempSync(join(tmpdir(),'opennova-controller-test-'));
  t.after(()=>rmSync(data,{recursive:true,force:true}));
  const c=controller(t,data);
  await c.wait(event=>event.type==='status'&&event.state==='stopped');
  assert.ok(existsSync(join(data,'application.lock/owner.json')));
  c.send({action:'save-settings',asrKey:'fake-controller-asr-only',ttsKey:'fake-controller-tts-only',proxy:''});
  await c.wait(event=>event.type==='settings'&&event.hasAsrKey===true);
  c.send({action:'status'});
  c.send({action:'quit'});
  assert.deepEqual(await c.exited,{code:0,signal:null});
  assert.equal(existsSync(join(data,'application.lock')),false);
  assert.equal(JSON.parse(readFileSync(join(data,'config/secrets.local.json'))).doubao.api_key,'fake-controller-asr-only');
  assert.ok(!JSON.stringify(c.events).includes('fake-controller'));
  assert.ok(!c.stderr().includes('fake-controller'));
});
async function launchFixture(t,{startupMs}={}){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'opennova voice controller-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const app=join(home,'app'),data=join(home,'profile'),entry=join(app,'packaging/macos/runner.mjs');
  for(const dir of ['packaging/macos','tools/voice','tools/bot','../runtime/bin'])mkdirSync(join(app,dir),{recursive:true});
  copyFileSync(runner,entry);
  symlinkSync(fileURLToPath(new URL('../../../services',import.meta.url)),join(app,'services'),'dir');
  symlinkSync(process.execPath,join(home,'runtime/bin/node'));
  // Check the controller's handoff before running the real launcher. With a shared
  // descriptor, either reader might win the race for every command on a given run.
  writeFileSync(join(app,'tools/voice/start.mjs'),`
    import assert from 'node:assert/strict';
    import {launch as start} from ${JSON.stringify(new URL('../../../tools/voice/start.mjs',import.meta.url).href)};
    export function launch(options,context){
      assert.equal(context.input,null);
      return start(options,context);
    }
  `);
  const script=(name,body)=>writeFileSync(join(app,'tools',name),`#!/usr/bin/env node
    const fs=require('node:fs'),env=process.env;
    const record=event=>fs.appendFileSync(env.OPENNOVA_APP_DATA+'/calls',event+'\\n');
    setTimeout(()=>process.exit(1),15000).unref();
    ${body}
  `,{mode:0o700});
  const ports=[];
  const env={};
  try{
    for(const key of ['OPENNOVA_BOT_PORT','OPENNOVA_BOT_WEB_PORT']){
      const socket=createServer().listen(0,'127.0.0.1');
      ports.push(socket);await once(socket,'listening');
      env[key]=String(socket.address().port);
    }
  }finally{for(const socket of ports)socket.close();}
  const wrapped=join(app,'packaging/macos/test.mjs');
  if(startupMs)writeFileSync(wrapped,`import {main} from './runner.mjs';await main([],{startupMs:${startupMs}});`);
  return {data,entry:startupMs?wrapped:entry,env,script};
}

test('after enabling voice the controller handles save, stop, restart and quit exactly once',{timeout:20000},async t=>{
  const {data,entry,env,script}=await launchFixture(t);
  script('bot/run.command',`
    record('bot');
    fs.writeFileSync(env.OPENNOVA_BOT_HOME+'/client.token','fixture');
    const server=require('node:http').createServer(async(req,res)=>{
      let raw='';
      for await(const part of req)raw+=part;
      let result={};
      if(req.url==='/health')result={ready:true,workspace:env.OPENNOVA_WORKSPACE,runtimeId:String(process.pid)};
      if(req.url==='/voice-device-settings')result={revision:1,selection:{input:null,output:null}};
      if(req.url==='/voice/poll'){
        record('enable');
        result={commands:[{voiceInstanceId:JSON.parse(raw).voiceInstanceId,id:'enable',action:'start',generation:0}]};
      }
      if(req.url==='/shutdown'){record('shutdown');server.close();}
      res.end(JSON.stringify(result));
    });
    server.listen(+env.OPENNOVA_BOT_PORT,'127.0.0.1');
  `);
  script('voice/run-continuous.command',`
    process.stdin.on('data',()=>record('unexpected-input'));
    process.stdin.on('end',()=>record('unexpected-eof'));
    process.on('SIGINT',()=>{record('stop-voice');process.exit(0);});
    record('voice');
    console.log(JSON.stringify({type:'fixture-voice-ready'}));
  `);
  const c=controller(t,data,entry,env);
  await c.wait(event=>event.state==='stopped');
  const lock=join(data,'bot/voice-launch.lock');
  for(const action of ['stop','quit']){
    const from=c.events.length;
    c.send({action:'start'});
    const ready=await c.wait(event=>event.type==='fixture-voice-ready'||event.type==='error',from);
    assert.equal(ready.type,'fixture-voice-ready',JSON.stringify(c.events));
    assert.ok(existsSync(lock));
    const asrKey='fake-'+action;
    c.send({action:'save-settings',asrKey});
    await c.wait(event=>event.type==='notice',from);
    assert.equal(JSON.parse(readFileSync(join(data,'config/secrets.local.json'))).doubao.api_key,asrKey);
    c.send({action});
    if(action==='stop')await c.wait(event=>event.state==='stopped',from);
    else assert.deepEqual(await c.exited,{code:0,signal:null});
    assert.equal(existsSync(lock),false);
  }
  const cycle=['bot','enable','voice','stop-voice','shutdown'];
  assert.deepEqual(readFileSync(join(data,'calls'),'utf8').trim().split('\n'),[...cycle,...cycle]);
  assert.equal(c.events.filter(event=>event.type==='notice').length,2);
  assert.deepEqual(c.events.filter(event=>event.type==='error'),[]);
  assert.equal(existsSync(join(data,'application.lock')),false);
});
test('a stalled Bot is reaped before a queued retry and a healthy voice standby survives the deadline',{timeout:15000},async t=>{
  const startupMs=1600;
  const {data,entry,env,script}=await launchFixture(t,{startupMs});
  script('bot/run.command',`
    if(!fs.existsSync(env.OPENNOVA_APP_DATA+'/calls')){
      record('stalled');
      process.on('SIGTERM',()=>setTimeout(()=>{record('cleaned');process.exit(0);},200));
      setInterval(()=>{},1000);
    }else{
      record('retried');
      fs.writeFileSync(env.OPENNOVA_BOT_HOME+'/client.token','fixture');
      const server=require('node:http').createServer((req,res)=>{
        req.resume();
        let result={};
        if(req.url==='/health')result={ready:true,workspace:env.OPENNOVA_WORKSPACE,runtimeId:'retry'};
        if(req.url==='/voice-device-settings')result={revision:1,selection:{input:null,output:null}};
        if(req.url==='/shutdown'){record('shutdown');server.close();}
        res.end(JSON.stringify(result));
      });
      server.listen(+env.OPENNOVA_BOT_PORT,'127.0.0.1');
    }
  `);
  const c=controller(t,data,entry,env);
  await c.wait(e=>e.state==='stopped');
  c.send({action:'start'});
  const failure=await c.wait(e=>e.state==='failed');
  assert.match(failure.text,/启动超时.*重试.*设置与诊断.*bot\.log/);
  assert.ok(failure.text.includes(env.OPENNOVA_BOT_PORT));
  c.send({action:'start'});c.send({action:'start'});
  await c.wait(e=>e.state==='ready'&&e.runtimeId==='retry');
  await delay(startupMs+100);
  assert.deepEqual(c.events.filter(e=>e.type==='status').map(e=>e.state),['stopped','starting','failed','starting','ready']);
  assert.ok(existsSync(join(data,'bot/voice-launch.lock')));
  c.send({action:'quit'});
  assert.deepEqual(await c.exited,{code:0,signal:null});
  assert.equal(existsSync(join(data,'bot/voice-launch.lock')),false);
  assert.deepEqual(readFileSync(join(data,'calls'),'utf8').trim().split('\n'),['stalled','cleaned','retried','shutdown']);
});
test('a conflicting listener remains untouched on failed start, retry and quit',{timeout:10000},async t=>{
  const {data,entry,env}=await launchFixture(t);
  const paths=[];
  const other=createHttpServer((req,res)=>{
    req.resume();paths.push(req.url);
    res.end(JSON.stringify({ready:false,workspace:join(data,'Workspace'),runtimeId:'other'}));
  }).listen(0,'127.0.0.1');
  t.after(()=>{other.close();other.closeAllConnections();});
  await once(other,'listening');
  env.OPENNOVA_BOT_PORT=String(other.address().port);
  mkdirSync(join(data,'bot'),{recursive:true});
  writeFileSync(join(data,'bot/client.token'),'fixture');
  const c=controller(t,data,entry,env);
  await c.wait(e=>e.state==='stopped');
  for(let i=0;i<2;i++){
    const from=c.events.length;
    c.send({action:'start'});
    assert.match((await c.wait(e=>e.state==='failed',from)).text,/已占用.*重试/);
  }
  c.send({action:'quit'});
  assert.deepEqual(await c.exited,{code:0,signal:null});
  assert.ok(other.listening&&paths.length>=2&&paths.every(path=>path==='/health'));
});
test('controller coalesces probes, tolerates transient failures and distinguishes a persistent outage from stop',{timeout:18000},async t=>{
  const data=realpathSync(mkdtempSync(join(tmpdir(),'opennova-controller-health-')));
  t.after(()=>rmSync(data,{recursive:true,force:true}));
  mkdirSync(join(data,'bot'));
  writeFileSync(join(data,'bot/client.token'),'fixture');
  const app=join(data,'app'),entry=join(app,'packaging/macos/runner.mjs');
  for(const dir of ['packaging/macos','tools/voice'])mkdirSync(join(app,dir),{recursive:true});
  copyFileSync(runner,entry);
  symlinkSync(fileURLToPath(new URL('../../../services',import.meta.url)),join(app,'services'),'dir');
  writeFileSync(join(app,'tools/voice/start.mjs'),"export function launch(){throw Error('health_timeout')}");
  let id=null,pending=0,peak=0,misses=0,hold=false;
  const server=createHttpServer((req,res)=>{
    req.resume();
    peak=Math.max(peak,++pending);
    res.once('close',()=>pending--);
    if(hold)return;
    if(!id)misses++;
    res.end(JSON.stringify({ready:id!==null,runtimeId:id,workspace:join(data,'Workspace')}));
  }).listen(0,'127.0.0.1');
  t.after(()=>{server.close();server.closeAllConnections();});
  await once(server,'listening');
  const c=controller(t,data,entry,{OPENNOVA_BOT_PORT:String(server.address().port)});
  await c.wait(e=>e.state==='stopped');
  c.send({action:'start'});
  await c.wait(e=>e.state==='failed');
  assert.ok(c.events.some(e=>e.type==='log'&&e.text.includes('health_timeout')));
  const probe=async()=>{
    const request=once(server,'request');
    c.send({action:'status'});
    const [,res]=await request;
    if(!res.closed)await once(res,'close');
  };
  const ready=e=>e.state==='ready';
  id='first';
  await probe();
  assert.equal((await c.wait(ready)).runtimeId,id);
  const from=c.events.length;
  hold=true;
  const first=probe();
  await once(server,'request');
  for(let i=0;i<5;i++)c.send({action:'status'});
  await first; // The real 2.5 s request timeout overlaps a 2 s poll tick.
  hold=false;
  assert.equal(peak,1);
  await probe();
  id=''; // A response without an identity cannot replace the connected runtime.
  await probe();
  id='first';
  await probe();
  assert.deepEqual(c.events.slice(from).filter(e=>e.type==='status'),[]);
  id=null;misses=0;
  await probe();await probe();await probe();
  assert.equal((await c.wait(e=>e.state==='unavailable',from)).runtimeId,'first');
  assert.ok(misses>=3);
  assert.deepEqual(c.events.slice(from).filter(e=>e.type==='status').map(e=>e.state),['unavailable']);
  id='first';
  await probe();
  assert.equal((await c.wait(ready,from)).runtimeId,'first');
  id='second';
  await probe();
  await c.wait(e=>ready(e)&&e.runtimeId==='second',from);
  id=null;
  hold=true;
  const stale=once(server,'request');
  c.send({action:'status'});
  const [,old]=await stale;
  hold=false;
  c.send({action:'stop'});
  await c.wait(e=>e.state==='stopped',from);
  assert.ok(old.closed,'explicit stop aborts any outstanding status probe');
  c.send({action:'quit'});
  assert.deepEqual(await c.exited,{code:0,signal:null});
});
test('a duplicate controller leaves the original instance and lock intact',async t=>{
  const data=mkdtempSync(join(tmpdir(),'opennova-controller-lock-'));
  t.after(()=>rmSync(data,{recursive:true,force:true}));
  const first=controller(t,data);
  await first.wait(event=>event.type==='status');
  const second=controller(t,data);
  await second.wait(event=>event.type==='error');
  assert.deepEqual(await second.exited,{code:1,signal:null});
  assert.equal(JSON.parse(readFileSync(join(data,'application.lock/owner.json'))).pid,first.process.pid);
  first.send({action:'quit'});assert.equal((await first.exited).code,0);
});
test('a channel upgrade blocks startup and authorization before configuration writes',{skip:process.platform!=='darwin'},t=>{
  const home=mkdtempSync(join(tmpdir(),'opennova-upgrade-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const support=join(home,'Library/Application Support');
  const candidate=join(support,'OpenNova Workbench Candidate'),trial=join(support,'OpenNova Workbench Trial');
  for(const data of [candidate,trial]){
    mkdirSync(join(data,'config'),{recursive:true});
    // Stop even an unguarded launch at appEnvironment, before auth or any service.
    writeFileSync(join(data,'config/voice.local.json'),JSON.stringify({tts:{provider:'invalid'}}));
  }
  function invoke(channel,...args){
    const result=spawnSync(process.execPath,[runner,'--native-windows','--bundle-id=local.opennova.workbench-'+channel,...args],
      {env:{HOME:home},cwd:home,encoding:'utf8',timeout:3000});
    assert.ifError(result.error);
    return JSON.parse(result.stdout);
  }
  const directory=join(support,'OpenNova Upgrades.noindex/workbench-candidate');
  mkdirSync(directory,{recursive:true});
  const O_EXLOCK=0x20; // Darwin <sys/fcntl.h>, equivalent to the installer's exclusive flock.
  const fd=openSync(directory,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NONBLOCK|O_EXLOCK);
  try{
    for(const flags of [[],['--authorize']]){
      const failure=invoke('candidate',...flags);
      assert.equal(failure.type,'error');
      assert.match(failure.text,/正在安装或回退/);
    }
    assert.equal(invoke('candidate','--diagnose').type,'diagnostic');
    assert.deepEqual(readdirSync(candidate),['config']);
    assert.deepEqual(readdirSync(join(candidate,'config')),['voice.local.json']);
    assert.match(invoke('trial').text,/TTS 后端/);
    assert.ok(existsSync(join(trial,'config/secrets.local.json')));
  }finally{closeSync(fd);}
  assert.match(invoke('candidate').text,/TTS 后端/);
  assert.ok(existsSync(join(candidate,'config/secrets.local.json')));
});
test('closing the UI pipe performs cleanup without launching network services',async t=>{
  const data=mkdtempSync(join(tmpdir(),'opennova-controller-eof-'));
  t.after(()=>rmSync(data,{recursive:true,force:true}));
  const c=controller(t,data);await c.wait(event=>event.type==='status');
  c.process.stdin.end();assert.equal((await c.exited).code,0);
  assert.equal(existsSync(join(data,'application.lock')),false);
});

test('missing or corrupt lock ownership receives recovery guidance without removing the lock',async t=>{
  for(const raw of [null,'broken JSON',JSON.stringify({pid:0})]){
    const data=mkdtempSync(join(tmpdir(),'opennova-controller-bad-lock-'));
    t.after(()=>rmSync(data,{recursive:true,force:true}));
    const lock=join(data,'application.lock');mkdirSync(lock);
    if(raw!==null)writeFileSync(join(lock,'owner.json'),raw);
    const c=controller(t,data),event=await c.wait(event=>event.type==='error');
    assert.match(event.text,/未自动删除/);assert.ok(event.text.includes(lock));
    assert.equal((await c.exited).code,1);assert.equal(existsSync(lock),true);
    if(raw!==null)assert.equal(readFileSync(join(lock,'owner.json'),'utf8'),raw);
  }
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, utimesSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:net';
import {createServer as httpServer} from 'node:http';
import {spawn, spawnSync} from 'node:child_process';
import {launch, parseArgs, probeTts, ttsProvider,studioSettings} from '../start.mjs';
import {ROOT} from '../../../services/bot/settings.mjs';

async function freePort() {
  const server=createServer();
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const port=server.address().port;
  await new Promise(resolve=>server.close(resolve));
  return port;
}

// Real local child processes stand in for cloud-backed Bot, SSH and microphone input.
// This checks service reuse, ownership and argv without opening devices or using credentials.
async function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'opennova launch '));
  const home=join(root,'state');
  for(const dir of ['tools/bot','tools/voice','bin','state'])mkdirSync(join(root,dir),{recursive:true});
  const botPort=await freePort(),ttsPort=await freePort();
  const env={...process.env,OPENNOVA_BOT_HOME:home,OPENNOVA_BOT_PORT:String(botPort),
    OPENNOVA_BOT_WEB_PORT:String(await freePort()),FIXTURE_ROOT:root,FIXTURE_WORKSPACE:ROOT,FIXTURE_TTS_PORT:String(ttsPort),
    PATH:join(root,'bin')+':'+process.env.PATH};
  const script=(path,code)=>writeFileSync(join(root,path),`#!${process.execPath}\n${code}`,{mode:0o700});
  const serverCode=`
    const fs=require('node:fs'),http=require('node:http'),root=process.env.FIXTURE_ROOT;
    const tts=process.argv.includes('-N');
    fs.appendFileSync(root+'/starts', (tts?'tts':'bot')+'\\n');
    if(!tts)fs.writeFileSync(root+'/bot-args',JSON.stringify(process.argv.slice(2)));
    fs.appendFileSync(root+'/pids', process.pid+'\\n');
    if(!tts)fs.writeFileSync(root+'/state/client.token','fixture-token');
    const channel=tts?null:require(${JSON.stringify(fileURLToPath(new URL('../../../services/bot/desktop/voice.mjs',import.meta.url)))}).createVoiceChannel({pollMs:40});
    const server=http.createServer(async(req,res)=>{
      res.setHeader('Content-Type','application/json');
      if(tts&&req.url==='/fixture-disconnect')return res.end('{}',()=>process.exit(1));
      if(tts&&req.url==='/v1/audio/speech'){
        let text='';for await(const part of req)text+=part;
        fs.appendFileSync(root+'/spoken',text+'\\n');
        return res.end(JSON.stringify({host:process.argv.at(-1)}));
      }
      if(!tts && req.headers.authorization!=='Bearer fixture-token'){res.writeHead(401);return res.end('{}');}
      if(!tts){
        fs.appendFileSync(root+'/requests',req.url+'\\n');
        if(req.url==='/desktop/status')return res.end(JSON.stringify({paired:true,connected:process.env.EXTENSION_OFF!=='1'||fs.existsSync(root+'/browser-ready')}));
        if(req.url==='/desktop/chat'){fs.appendFileSync(root+'/window-ensures','ensure\\n');return res.end(JSON.stringify({status:'completed',windows:{chatWindowId:2}}));}
        if(req.url==='/snapshot')return res.end(JSON.stringify({desktop:{voice:process.env.EXISTING_VOICE==='1'?{connected:true}:channel.snapshot()}}));
        if(req.url==='/voice-device-settings'){
          if(process.env.LEGACY_DEVICE_SETTINGS==='1'){res.statusCode=404;return res.end(JSON.stringify({error:'not_found'}));}
          return res.end(fs.existsSync(root+'/device-settings.json')?fs.readFileSync(root+'/device-settings.json'):JSON.stringify({revision:0,selection:{input:null,output:null}}));
        }
        if(req.url.startsWith('/voice/')){
          let text='';for await(const chunk of req)text+=chunk;
          const body=JSON.parse(text||'{}');
          try{
            const methods={'/voice/publish':()=>channel.publish(body),'/voice/poll':()=>channel.poll(body.voiceInstanceId),'/voice/ack':()=>channel.ack(body),'/voice/control':()=>channel.enqueue(body)};
            const result=await methods[req.url]();
            if(req.url==='/voice/publish'&&body.connected&&process.env.HOLD_PUBLISH==='1')return;
            return res.end(JSON.stringify(result));
          }catch(e){res.statusCode=409;return res.end(JSON.stringify({error:e.message}));}
        }
      }
      const data=tts?{paths:{'/v1/audio/speech':{post:{}}}}:
        {ready:true,runtimeId:'fixture-boot',workspace:process.env.FIXTURE_WORKSPACE,model:'opennova-chatgpt/gpt-6.2-sol'};
      res.end(JSON.stringify(data));
    });
    const forward=tts&&process.argv[process.argv.indexOf('-L')+1];
    if(forward&&forward.startsWith('/')){
      const socket=forward.split(':')[0];
      fs.writeFileSync(root+'/socket',socket);
      server.listen(socket);
    }else server.listen(Number(tts?process.env.FIXTURE_TTS_PORT:process.env.OPENNOVA_BOT_PORT),'127.0.0.1');
  `;
  script('tools/bot/run.command',serverCode);
  script('bin/ssh',`
    const fs0=require('node:fs');
    if(!process.argv.includes('-N')){
      fs0.appendFileSync(process.env.FIXTURE_ROOT+'/remote','started\\n');
      process.stdin.resume();process.stdin.on('end',()=>process.exit(Number(process.env.SSH_FAIL||0)));
    }else{${serverCode}}
  `);
  script('tools/voice/run-continuous.command',`
    const fs=require('node:fs'),root=process.env.FIXTURE_ROOT;
    fs.appendFileSync(root+'/voice-starts','start\\n');
    fs.writeFileSync(root+'/voice.json',JSON.stringify({args:process.argv.slice(2),proxy:process.env.OPENNOVA_PROXY}));
    if(process.env.WAIT_VOICE){
      process.on('SIGINT',()=>{fs.writeFileSync(root+'/voice-closed','yes');process.exit(0);});
      setInterval(()=>{},1000);
    }else process.exit(Number(process.env.VOICE_EXIT||0));
  `);
  t.after(()=>{
    if(existsSync(join(root,'pids')))for(const pid of readFileSync(join(root,'pids'),'utf8').trim().split('\n')){
      try{process.kill(Number(pid),'SIGTERM');}catch{}
    }
    rmSync(root,{recursive:true,force:true});
  });
  return {root,env,options:{ttsPort,studioHost:'studio-test',studioTtsDir:'/tmp/Studio project/tts'},
    runtime:{root,env,waitMs:10000,pollMs:30,log:()=>{},input:null}};
}

test('cold launch starts dependencies, forwards devices and keeps Bot for the next launch',async t=>{
  const f=await fixture(t);
  const owned=[];f.runtime.onBotStarted=value=>owned.push(value);
  const options={...f.options,device:'Air 麦克风',outputDevice:'耳机 $(touch NEVER)',proxy:'http://127.0.0.1:7897'};
  assert.equal(await launch(options,f.runtime),0);
  assert.equal(owned.length,1);assert.ok(owned[0].child.pid>0);assert.equal(owned[0].health.runtimeId,'fixture-boot');
  const voice=JSON.parse(readFileSync(join(f.root,'voice.json'),'utf8'));
  assert.deepEqual(voice.args,['--bot','--tts-url',`http://127.0.0.1:${f.options.ttsPort}`,
    '--device','Air 麦克风','--output-device','耳机 $(touch NEVER)']);
  assert.equal(voice.proxy,'http://127.0.0.1:7897');
  assert.equal(await probeTts(`http://127.0.0.1:${f.options.ttsPort}`),false,'owned tunnel must close');
  assert.equal(await launch(options,f.runtime),0);
  assert.equal(owned.length,1,'reusing a Bot must not claim ownership');
  assert.equal(readFileSync(join(f.root,'starts'),'utf8').split('\n').filter(x=>x==='bot').length,1);
});

test('cloud TTS skips Studio and an occupied local TTS port, and forwards voice selection',async t=>{
  const f=await fixture(t);f.env.SSH_FAIL='255';
  const server=httpServer((req,res)=>res.end('{}'));
  await new Promise(resolve=>server.listen(f.options.ttsPort,'127.0.0.1',resolve));
  t.after(()=>server.close());
  assert.equal(await launch({...f.options,ttsProvider:'cloud',ttsVoice:'female-test',check:true},f.runtime),0);
  assert.equal(existsSync(join(f.root,'remote')),false);
  assert.equal(readFileSync(join(f.root,'starts'),'utf8'),'bot\n');
  const args=JSON.parse(readFileSync(join(f.root,'voice.json'),'utf8')).args;
  assert.deepEqual(args,['--bot','--tts-provider','doubao','--tts-voice','female-test','--check']);
});

async function packagedFixture(t){
  const f=await fixture(t),data=mkdtempSync(join(tmpdir(),'nova packaged data '));
  t.after(()=>rmSync(data,{recursive:true,force:true}));
  const workspace=join(data,'workspace');mkdirSync(workspace);
  const home=join(data,'bot-spike');mkdirSync(home);
  // The local fixture host writes its token under fixture-root/state.
  f.env.OPENNOVA_BOT_HOME=home;
  writeFileSync(join(home,'client.token'),'fixture-token');
  Object.assign(f.env,{OPENNOVA_PACKAGED:'1',OPENNOVA_APP_DATA:data,OPENNOVA_WORKSPACE:workspace,FIXTURE_WORKSPACE:workspace});
  return {...f,data};
}
test('packaged launch writes logs outside the application and checks the configured workspace',async t=>{
  const f=await packagedFixture(t),{data}=f;
  assert.equal(await launch({...f.options,ttsProvider:'doubao',check:true},f.runtime),0);
  assert.equal(existsSync(join(data,'logs/voice/bot.log')),true);
  assert.equal(existsSync(join(f.root,'output')),false);
});

test('packaged Studio never probes or adopts another listener even if its speech API is healthy',async t=>{
  const f=await packagedFixture(t);let calls=0;
  const server=httpServer((req,res)=>{calls++;res.end(JSON.stringify({paths:{'/v1/audio/speech':{post:{}}}}));});
  await new Promise(resolve=>server.listen(f.options.ttsPort,'127.0.0.1',resolve));
  t.after(()=>server.close());
  await assert.rejects(launch({...f.options,check:true},f.runtime),/端口.*占用/);
  assert.equal(calls,0);assert.ok(server.listening);
  assert.ok(!existsSync(join(f.root,'remote'))&&!existsSync(join(f.root,'voice.json')));
});

test('packaged Studio forwards stay with the selected host across concurrent use, shutdown and reconnect',async t=>{
  const stops=[];
  t.after(()=>Promise.all(stops.map(stop=>stop())));
  const a=await packagedFixture(t),b=await packagedFixture(t);
  async function start(f,studioHost){
    f.env.WAIT_VOICE='1';
    const controller=new AbortController(),reason=Error('test_cancel');
    const done=assert.rejects(launch({...f.options,studioHost},{...f.runtime,signal:controller.signal}),e=>e===reason);
    const stop=async()=>{controller.abort(reason);await done;};
    stops.push(stop);
    const url=await until(()=>{
      const args=JSON.parse(readFileSync(join(f.root,'voice.json'),'utf8')).args;
      return args[args.indexOf('--tts-url')+1];
    });
    assert.equal(url,'http://127.0.0.1:'+f.options.ttsPort);
    const socket=readFileSync(join(f.root,'socket'),'utf8');
    return {stop,socket,async say(text){
      const res=await fetch(url+'/v1/audio/speech',{method:'POST',body:text});
      assert.equal((await res.json()).host,studioHost);
    }};
  }
  const first=await start(a,'studio-a'),second=await start(b,'studio-b');
  assert.notEqual(first.socket,second.socket);
  await Promise.all([first.say('first'),second.say('second')]);
  await first.stop();assert.equal(existsSync(first.socket),false);
  await second.say('still b');
  rmSync(join(a.root,'voice.json'));
  const next=await start(a,'studio-c');assert.notEqual(next.socket,first.socket);
  await second.stop();await next.say('new selection');await next.stop();
  assert.equal(readFileSync(join(a.root,'spoken'),'utf8'),'first\nnew selection\n');
  assert.equal(readFileSync(join(b.root,'spoken'),'utf8'),'second\nstill b\n');
});

test('an interrupted packaged Studio tunnel stops its client and releases the port before retry',async t=>{
  const f=await packagedFixture(t),c=new AbortController();
  f.env.WAIT_VOICE='1';
  const done=assert.rejects(launch(f.options,{...f.runtime,signal:c.signal}),/test_cancel/);
  try{
    const url='http://127.0.0.1:'+f.options.ttsPort;
    await until(()=>existsSync(join(f.root,'voice.json')));
    const socket=readFileSync(join(f.root,'socket'),'utf8');
    await fetch(url+'/fixture-disconnect').catch(()=>{});
    await waitForStandby(f,v=>v.problem?.includes('转发已断开'));
    assert.equal(existsSync(socket),false);
    assert.equal(existsSync(join(f.root,'voice-closed')),true);
    assert.equal(await probeTts(url),false);
    await control(f,'start');
    await until(()=>readFileSync(join(f.root,'voice-starts'),'utf8')==='start\nstart\n');
    assert.equal(await probeTts(url),true);
    assert.notEqual(readFileSync(join(f.root,'socket'),'utf8'),socket);
  }finally{c.abort(Error('test_cancel'));await done;}
});

test('desktop commands stay on the controller pipe while CLI commands reach the voice client',async t=>{
  const f=await fixture(t);
  // Let the voice reader go first, so a shared descriptor fails deterministically
  // instead of depending on which process wins a race for the next command.
  writeFileSync(join(f.root,'tools/voice/run-continuous.command'),`#!${process.execPath}
    const fs=require('node:fs');
    let input='';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data',chunk=>input+=chunk);
    process.stdin.on('end',()=>finish(true));
    setTimeout(()=>finish(false),250);
    function finish(eof){
      fs.writeFileSync(process.env.FIXTURE_ROOT+'/voice-input.json',JSON.stringify({input,eof}));
      process.exit(0);
    }
  `);
  const controller=`
    import {launch} from ${JSON.stringify(new URL('../start.mjs',import.meta.url).href)};
    const runtime={root:process.env.FIXTURE_ROOT,log:()=>{},signal:AbortSignal.timeout(10000)};
    if(process.argv[1]==='desktop')runtime.input=null;
    await launch({ttsProvider:'doubao',ui:false,ttsPort:18000},runtime);
    for await(const chunk of process.stdin)process.stdout.write(chunk);
  `;
  const actions=['save-settings','stop','start','quit'].map(action=>JSON.stringify({action})+'\n').join('');
  for(const [mode,input] of [['desktop',actions],['cli','/stop\n/quit\n']]){
    const child=spawnSync(process.execPath,['--input-type=module','-e',controller,mode],
      {env:f.env,input,encoding:'utf8',timeout:15000});
    assert.equal(child.status,0,child.error?.message||child.stderr);
    const voice=JSON.parse(readFileSync(join(f.root,'voice-input.json'),'utf8'));
    assert.deepEqual(voice,mode==='desktop'?{input:'',eof:false}:{input,eof:true});
    assert.equal(child.stdout,mode==='desktop'?actions:'');
    assert.equal(existsSync(join(f.env.OPENNOVA_BOT_HOME,'voice-launch.lock')),false);
  }
});

test('desktop stop during an outstanding standby request preserves the cancellation reason',async t=>{
  const f=await fixture(t),controller=new AbortController(),reason=Error('controller_shutdown');
  f.env.HOLD_PUBLISH='1';
  const done=assert.rejects(launch({...f.options,voice:false},{...f.runtime,signal:controller.signal}),error=>error===reason);
  try{await until(async()=>(await fixtureApi(f,'/snapshot')).desktop.voice.connected);}
  finally{controller.abort(reason);await done;}
  assert.equal(existsSync(join(f.env.OPENNOVA_BOT_HOME,'voice-launch.lock')),false);
});

test('packaged voice command runs the supplied Python directly without uv',async t=>{
  const f=await fixture(t),runner=join(f.root,'tools/voice/run-continuous.command'),python=join(f.root,'bin/packaged-python');
  writeFileSync(runner,readFileSync(new URL('../run-continuous.command',import.meta.url)),{mode:0o700});
  writeFileSync(python,`#!${process.execPath}\nconsole.log(JSON.stringify({args:process.argv.slice(2),dontWrite:process.env.PYTHONDONTWRITEBYTECODE}));\n`,{mode:0o700});
  const env={...f.env,OPENNOVA_PACKAGED:'1',OPENNOVA_PYTHON:python};
  const result=spawnSync(runner,['--check'],{env,encoding:'utf8',timeout:5000});
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(result.stdout),{args:['-B','tools/voice/conversation.py','--continuous','--check'],dontWrite:'1'});
  const missing=spawnSync(runner,['--check'],{env:{...env,OPENNOVA_PYTHON:''},encoding:'utf8',timeout:5000});
  assert.equal(missing.status,1);assert.match(missing.stderr,/缺少 Python/);
});

test('muted startup is explicitly forwarded without changing device or TTS choices',async t=>{
  const f=await fixture(t),options=parseArgs(['--tts-provider','doubao','--device','Mac microphone','--output-device','Mac speaker','--mic-muted','--no-ui']);
  assert.equal(options.micMuted,true);
  assert.equal(await launch({...f.options,...options},f.runtime),0);
  assert.deepEqual(JSON.parse(readFileSync(join(f.root,'voice.json'),'utf8')).args,
    ['--bot','--tts-provider','doubao','--device','Mac microphone','--output-device','Mac speaker','--mic-muted']);
});

test('TTS provider precedence is CLI then environment then config, preserving the Studio default',async t=>{
  const f=await fixture(t);
  assert.equal(ttsProvider({}, {}, f.root),'studio');
  mkdirSync(join(f.root,'config'));
  writeFileSync(join(f.root,'config/voice.local.json'),JSON.stringify({tts:{provider:'doubao'}}));
  assert.equal(ttsProvider({}, {}, f.root),'doubao');
  assert.equal(ttsProvider({}, {OPENNOVA_TTS_PROVIDER:'studio'}, f.root),'studio');
  assert.equal(ttsProvider({ttsProvider:'cloud'}, {OPENNOVA_TTS_PROVIDER:'studio'}, f.root),'doubao');
  assert.throws(()=>parseArgs(['--tts-provider','invalid']),/TTS/);
});

test('existing TTS connection is reused and survives client exit',async t=>{
  const f=await fixture(t);
  const server=httpServer((req,res)=>res.end(JSON.stringify({paths:{'/v1/audio/speech':{post:{}}}})));
  await new Promise(resolve=>server.listen(f.options.ttsPort,'127.0.0.1',resolve));
  t.after(()=>server.close());
  await launch(f.options,f.runtime);
  assert.equal(existsSync(join(f.root,'remote')),false);
  assert.equal(await probeTts(`http://127.0.0.1:${f.options.ttsPort}`),true);
});

test('an unrelated occupied TTS port fails before SSH or microphone launch',async t=>{
  const f=await fixture(t);
  const server=httpServer((req,res)=>res.end('{}'));
  await new Promise(resolve=>server.listen(f.options.ttsPort,'127.0.0.1',resolve));
  t.after(()=>server.close());
  await assert.rejects(launch({...f.options,check:true},f.runtime),/端口.*占用/);
  assert.equal(existsSync(join(f.root,'remote')),false);
  assert.equal(existsSync(join(f.root,'voice.json')),false);
});

test('SSH failure stops before voice; list-devices skips every service',async t=>{
  const f=await fixture(t);f.env.SSH_FAIL='255';
  await assert.rejects(launch({...f.options,check:true},f.runtime),/SSH|Studio/);
  assert.equal(existsSync(join(f.root,'voice.json')),false);
  await launch({...f.options,listDevices:true},f.runtime);
  assert.deepEqual(JSON.parse(readFileSync(join(f.root,'voice.json'),'utf8')).args,['--list-devices']);
});

test('check mode passes --check and preserves failure exit status',async t=>{
  const f=await fixture(t);f.env.VOICE_EXIT='7';
  assert.equal(await launch({...f.options,check:true},f.runtime),7);
  assert.ok(JSON.parse(readFileSync(join(f.root,'voice.json'),'utf8')).args.includes('--check'));
  assert.equal(await probeTts(`http://127.0.0.1:${f.options.ttsPort}`),false);
});

test('cancellation lets voice clean up, closes owned tunnel and releases concurrent launch lock',async t=>{
  const f=await fixture(t);f.env.WAIT_VOICE='1';
  const controller=new AbortController();
  const running=launch(f.options,{...f.runtime,signal:controller.signal});
  const cancelled=assert.rejects(running,/test_cancel/);
  for(let i=0;i<100&&!existsSync(join(f.root,'voice.json'));i++)await new Promise(resolve=>setTimeout(resolve,40));
  assert.equal(existsSync(join(f.root,'voice.json')),true);
  await assert.rejects(launch(f.options,f.runtime),/已有.*运行/);
  controller.abort(Error('test_cancel'));
  await cancelled;
  assert.equal(existsSync(join(f.root,'voice-closed')),true,'voice must receive a graceful interrupt');
  assert.equal(await probeTts(`http://127.0.0.1:${f.options.ttsPort}`),false);
  delete f.env.WAIT_VOICE;
  assert.equal(await launch(f.options,f.runtime),0,'lock must be released after cancellation');
});

test('interrupt reaches the Python child of real uv',async t=>{
  const f=await fixture(t);
  writeFileSync(join(f.root,'tools/voice/interrupt_probe.py'),`
import os, signal, time
from pathlib import Path
root = Path(os.environ['FIXTURE_ROOT'])
with (root / 'pids').open('a') as pids: pids.write(str(os.getpid()) + '\\n')
def stopped(*_):
    (root / 'voice-closed').write_text('yes')
    raise SystemExit(0)
signal.signal(signal.SIGINT, stopped)
(root / 'voice.json').write_text('ready')
while True: time.sleep(0.1)
`);
  writeFileSync(join(f.root,'tools/voice/run-continuous.command'),
    '#!/bin/sh\nexec uv run --offline /usr/bin/python3 "$(dirname "$0")/interrupt_probe.py"\n',{mode:0o700});
  const controller=new AbortController();
  const cancelled=assert.rejects(launch(f.options,{...f.runtime,signal:controller.signal}),/test_cancel/);
  for(let i=0;i<125&&!existsSync(join(f.root,'voice.json'));i++)await new Promise(resolve=>setTimeout(resolve,40));
  controller.abort(Error('test_cancel'));
  await cancelled;
  assert.equal(existsSync(join(f.root,'voice-closed')),true,'uv must deliver SIGINT to Python cleanup');
});

test('an old incomplete lock is recoverable while a fresh incomplete lock remains protected',async t=>{
  const f=await fixture(t),lock=join(f.env.OPENNOVA_BOT_HOME,'voice-launch.lock');
  mkdirSync(lock);writeFileSync(join(lock,'pid'),'');
  await assert.rejects(launch(f.options,f.runtime),/已有.*运行/);
  const old=new Date(Date.now()-180000);utimesSync(lock,old,old);
  assert.equal(await launch(f.options,f.runtime),0);
});

test('Studio bootstrap starts the installed service once and recovers an old empty lock',async t=>{
  const reservation=createServer();
  try {await new Promise((resolve,reject)=>{reservation.once('error',reject);reservation.listen(8000,'127.0.0.1',resolve);});}
  catch {t.skip('Local port 8000 is occupied; do not touch its existing service.');return;}
  await new Promise(resolve=>reservation.close(resolve));
  const f=await fixture(t),ttsDir=join(f.root,'services/tts'),lock=join(f.root,'output/tts/launcher.lock');
  mkdirSync(ttsDir,{recursive:true});mkdirSync(lock,{recursive:true});
  writeFileSync(join(lock,'pid'),'');const old=new Date(Date.now()-180000);utimesSync(lock,old,old);
  writeFileSync(join(ttsDir,'server.cjs'),`
    const fs=require('node:fs');fs.appendFileSync(process.env.FIXTURE_ROOT+'/pids',process.pid+'\\n');
    fs.appendFileSync(process.env.FIXTURE_ROOT+'/remote-starts','start\\n');
    require('node:http').createServer((req,res)=>res.end(JSON.stringify({paths:{'/v1/audio/speech':{post:{}}}}))).listen(8000,'127.0.0.1');
  `);
  writeFileSync(join(ttsDir,'serve.sh'),`#!/bin/sh\nexec '${process.execPath}' server.cjs\n`);
  const bootstrap=()=>new Promise((resolve,reject)=>{
    const child=spawn('/bin/sh',[fileURLToPath(new URL('../ensure-studio-tts.sh',import.meta.url)),ttsDir],
      {env:f.env,stdio:['ignore','pipe','pipe']});
    let output='';child.stdout.on('data',x=>output+=x);child.stderr.on('data',x=>output+=x);
    child.on('error',reject);child.on('exit',code=>{if(code)reject(Error(output));else resolve(output);});
  });
  await bootstrap();assert.equal(await probeTts('http://127.0.0.1:8000'),true);
  await bootstrap();assert.equal(readFileSync(join(f.root,'remote-starts'),'utf8'),'start\n');
  assert.equal(existsSync(lock),false);
});

test('CLI validates mode and parameters before causing side effects',()=>{
  const args=parseArgs(['--device','MacBook Air麦克风','--output-device','SRS-XB100','--check']);
  assert.equal(args.device,'MacBook Air麦克风');assert.equal(args.check,true);
  for(const argv of [['--web'],['--device'],['--tts-port','0'],['--studio-host','-evil']])
    assert.throws(()=>parseArgs(argv));
});

test('root command works outside the project and help needs no services',()=>{
  const result=spawnSync(fileURLToPath(new URL('../../../start.command',import.meta.url)),['--help'],
    {cwd:tmpdir(),encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  assert.match(result.stdout,/--device/);assert.match(result.stdout,/--check/);
});


test('UI startup opens only Nova before TTS and voice, enables desktop on a cold Bot',async t=>{
 const f=await fixture(t);f.env.SSH_FAIL='255';const logs=[];
 const c=new AbortController();
 const done=assert.rejects(launch({...f.options,ui:true},{...f.runtime,signal:c.signal,log:s=>logs.push(s)}),/test_cancel/);
 try{await waitForStandby(f);}
 finally{c.abort(Error('test_cancel'));await done;}
 assert.deepEqual(JSON.parse(readFileSync(join(f.root,'bot-args'),'utf8')),['--no-ui']);
 assert.equal(readFileSync(join(f.root,'window-ensures'),'utf8'),'ensure\n');
 assert.ok(!readFileSync(join(f.root,'requests'),'utf8').includes('/desktop/open'));
 assert.equal(existsSync(join(f.root,'voice.json')),false);
 assert.ok(logs.some(x=>x.includes('文字')&&x.includes('http://127.0.0.1:')));
 assert.equal(existsSync(join(f.env.OPENNOVA_BOT_HOME,'voice-launch.lock')),false);
});
test('UI reconnect reuses an active launcher without another microphone or SSH connection',async t=>{
 const f=await fixture(t);f.env.WAIT_VOICE='1';const c=new AbortController();
 const first=assert.rejects(launch({...f.options,ui:true},{...f.runtime,signal:c.signal}),/test_cancel/);
 try{
  for(let i=0;i<100&&!existsSync(join(f.root,'voice.json'));i++)await new Promise(r=>setTimeout(r,40));
  assert.equal(await launch({...f.options,ui:true},f.runtime),0);
  assert.equal(readFileSync(join(f.root,'voice-starts'),'utf8'),'start\n');
  assert.equal(readFileSync(join(f.root,'remote'),'utf8'),'started\n');
  assert.equal(readFileSync(join(f.root,'window-ensures'),'utf8'),'ensure\nensure\n');
  assert.equal(existsSync(join(f.env.OPENNOVA_BOT_HOME,'voice-launch.lock')),true);
 }finally{c.abort(Error('test_cancel'));await first;}
});
test('a voice client started directly is reused without taking its microphone ownership',async t=>{
 const f=await fixture(t);f.env.EXISTING_VOICE='1';
 assert.equal(await launch({...f.options,ui:true},f.runtime),0);
 assert.equal(existsSync(join(f.root,'voice.json')),false);
 assert.equal(existsSync(join(f.root,'remote')),false);
});
test('missing extension keeps text and voice, opens fallback once per Bot boot without credentials',async t=>{
 const f=await fixture(t);f.env.EXTENSION_OFF='1';const opened=[],logs=[];
 const runtime={...f.runtime,uiWaitMs:10,openBrowser:async url=>opened.push(url),log:s=>logs.push(s)};
 assert.equal(await launch({...f.options,ui:true,ttsProvider:'doubao'},runtime),0);
 assert.equal(await launch({...f.options,ui:true,ttsProvider:'doubao'},runtime),0);
 assert.equal(opened.filter(Boolean).length,1);
 assert.equal(opened.filter(Boolean)[0],`http://127.0.0.1:${f.env.OPENNOVA_BOT_PORT}/`);
 assert.equal(existsSync(join(f.root,'window-ensures')),false);
 assert.ok(logs.some(x=>x.includes('扩展')));
 assert.equal(existsSync(join(f.root,'voice.json')),true);
});
test('UI launch reconnects the configured paired browser before opening Nova and voice',async t=>{
 const f=await fixture(t);f.env.EXTENSION_OFF='1';
 f.env.OPENNOVA_BROWSER_EXECUTABLE=join(f.root,'bin/paired-chrome');
 f.env.OPENNOVA_BROWSER_USER_DATA_DIR=mkdtempSync(join(tmpdir(),'nova launch profile '));
 t.after(()=>rmSync(f.env.OPENNOVA_BROWSER_USER_DATA_DIR,{recursive:true,force:true}));
 writeFileSync(f.env.OPENNOVA_BROWSER_EXECUTABLE,`#!${process.execPath}\nconst fs=require('node:fs');fs.writeFileSync(${JSON.stringify(join(f.root,'browser-args'))},JSON.stringify(process.argv.slice(2)));fs.writeFileSync(${JSON.stringify(join(f.root,'browser-ready'))},'ready');`,{mode:0o700});
 assert.equal(await launch({...f.options,ui:true,ttsProvider:'doubao'},f.runtime),0);
 const args=JSON.parse(readFileSync(join(f.root,'browser-args'),'utf8'));
 assert.ok(args.includes('--user-data-dir='+f.env.OPENNOVA_BROWSER_USER_DATA_DIR));
 assert.ok(args.includes('--load-extension='+join(f.root,'extensions/browser')));
 assert.equal(readFileSync(join(f.root,'window-ensures'),'utf8'),'ensure\n');
 assert.ok(!readFileSync(join(f.root,'requests'),'utf8').includes('/desktop/open'));
 assert.equal(existsSync(join(f.env.OPENNOVA_BOT_HOME,'ui-fallback.json')),false);
 assert.equal(existsSync(join(f.root,'voice.json')),true);
});
test('UI preflight and list-devices never open windows; explicit no-ui overrides UI',async t=>{
 const f=await fixture(t);const openBrowser=async()=>assert.fail('must not open a browser');
 assert.equal(parseArgs(['--ui','--no-ui']).ui,false);
 await launch({...f.options,ui:true,check:true},{...f.runtime,openBrowser});
 assert.equal(existsSync(join(f.root,'window-ensures')),false);
 await launch({...f.options,ui:true,listDevices:true},{...f.runtime,openBrowser});
 assert.equal(existsSync(join(f.root,'window-ensures')),false);
});
test('microphone failure stays in text mode and retries without another Bot',async t=>{
 const f=await fixture(t);f.env.VOICE_EXIT='7';const logs=[],c=new AbortController();
 const running=launch({...f.options,ui:true,ttsProvider:'doubao'},{...f.runtime,signal:c.signal,log:s=>logs.push(s)});
 const done=assert.rejects(running,/test_cancel/);
 try{
  await waitForStandby(f,v=>v.problem);
  assert.equal(existsSync(join(f.env.OPENNOVA_BOT_HOME,'voice-launch.lock')),true);
  await control(f,'start');
  await until(()=>readFileSync(join(f.root,'voice-starts'),'utf8').trim().split('\n').length===2);
  await waitForStandby(f);
  assert.equal(readFileSync(join(f.root,'starts'),'utf8'),'bot\n');
  assert.ok(logs.some(s=>s.includes('文字对话仍可使用')));
  assert.ok(logs.every(s=>!s.includes('连接设备后')&&!s.includes('请连接音频设备')));
 }finally{c.abort(Error('test_cancel'));await done;}
 assert.equal(existsSync(join(f.env.OPENNOVA_BOT_HOME,'voice-launch.lock')),false);
});

 test('Studio deployment path comes from explicit configuration instead of a personal checkout',async t=>{
  const f=await fixture(t);
  assert.equal(parseArgs([]).studioTtsDir,undefined);
  assert.equal(studioSettings({}, {}, f.root).studioTtsDir,'');
  mkdirSync(join(f.root,'config'));
  writeFileSync(join(f.root,'config/voice.local.json'),JSON.stringify({tts:{studio_host:'configured',studio_tts_dir:'/deployment/config/tts'}}));
  assert.equal(studioSettings({}, {}, f.root).studioTtsDir,'/deployment/config/tts');
  const env={OPENNOVA_STUDIO_TTS_DIR:'/deployment/env/tts'};
  assert.equal(studioSettings({},env,f.root).studioTtsDir,'/deployment/env/tts');
  assert.equal(studioSettings({studioTtsDir:'/deployment/cli/tts'},env,f.root).studioTtsDir,'/deployment/cli/tts');
  assert.throws(()=>studioSettings({}, {OPENNOVA_STUDIO_TTS_DIR:'relative'},f.root),/绝对路径/);
});

test('missing Studio deployment path never starts SSH',async t=>{
  const f=await fixture(t);
  const options={...f.options};delete options.studioTtsDir;
  await assert.rejects(launch({...options,check:true},f.runtime),/studio_tts_dir/);
  assert.equal(existsSync(join(f.root,'remote')),false);
});

async function fixtureApi(f,path,body={}){
 const res=await fetch('http://127.0.0.1:'+f.env.OPENNOVA_BOT_PORT+path,{method:'POST',headers:{Authorization:'Bearer fixture-token','Content-Type':'application/json'},body:JSON.stringify(body)});
 const data=await res.json();if(!res.ok)throw Error(data.error);return data;
}
async function until(check){
 for(let i=0;i<150;i++){try{const v=await check();if(v)return v;}catch{}await new Promise(r=>setTimeout(r,40));}
 assert.fail('fixture state did not arrive');
}
function waitForStandby(f,check=()=>true){
 // The previous voice client can also report standby while releasing its lease.
 return until(async()=>{
  const v=(await fixtureApi(f,'/snapshot')).desktop.voice;
  return v.connected&&v.phase==='standby'&&check(v)&&v;
 });
}
async function control(f,action){
 const v=(await fixtureApi(f,'/snapshot')).desktop.voice;
 return fixtureApi(f,'/voice/control',{id:crypto.randomUUID(),action,voiceInstanceId:v.voiceInstanceId,generation:v.generation,requestId:v.requestId});
}
test('text-only starts no speech dependencies until explicitly enabled',async t=>{
 const f=await fixture(t);
 const running=launch({...f.options,voice:false,ui:true},f.runtime);
 await waitForStandby(f);
 assert.equal(existsSync(join(f.root,'voice.json')),false);
 assert.equal(existsSync(join(f.root,'remote')),false);
 assert.equal(readFileSync(join(f.root,'starts'),'utf8'),'bot\n');
 await control(f,'start');
 assert.equal(await running,0);
 assert.equal(existsSync(join(f.root,'voice.json')),true);
 assert.equal(readFileSync(join(f.root,'voice-starts'),'utf8'),'start\n');
});
test('CLI defaults to voice and accepts explicit text-only with later re-enable',()=>{
 assert.equal(parseArgs([]).voice,true);
 assert.equal(parseArgs(['--no-voice']).voice,false);
 assert.equal(parseArgs(['--no-voice','--voice']).voice,true);
 assert.throws(()=>parseArgs(['--no-voice','--check']),/不能/);
});
test('disable exit releases owned speech tunnel and returns to reusable standby',async t=>{
 const f=await fixture(t);f.env.VOICE_EXIT='20';const c=new AbortController();
 const done=assert.rejects(launch(f.options,{...f.runtime,signal:c.signal}),/test_cancel/);
 try{
  await waitForStandby(f);
  assert.equal(await probeTts('http://127.0.0.1:'+f.options.ttsPort),false);
  assert.equal(readFileSync(join(f.root,'voice-starts'),'utf8'),'start\n');
  await control(f,'start');
  await until(()=>readFileSync(join(f.root,'voice-starts'),'utf8').trim().split('\n').length===2);
  assert.equal(readFileSync(join(f.root,'starts'),'utf8').split('\n').filter(x=>x==='bot').length,1);
 }finally{c.abort(Error('test_cancel'));await done;}
});

test('saved audio choices are loaded without inventory and explicit CLI overrides only its side',async t=>{
 const f=await fixture(t);
 writeFileSync(join(f.root,'device-settings.json'),JSON.stringify({revision:3,selection:{input:'uid:stored-mic',output:'uid:stored-speaker'}}));
 await launch({...f.options,ttsProvider:'doubao'},f.runtime);
 assert.deepEqual(JSON.parse(readFileSync(join(f.root,'voice.json'),'utf8')).args,
   ['--bot','--tts-provider','doubao','--device','uid:stored-mic','--output-device','uid:stored-speaker']);
 await launch({...f.options,ttsProvider:'doubao',device:'CLI microphone'},f.runtime);
 assert.deepEqual(JSON.parse(readFileSync(join(f.root,'voice.json'),'utf8')).args,
   ['--bot','--tts-provider','doubao','--device','CLI microphone','--output-device','uid:stored-speaker']);
 assert.ok(!readFileSync(join(f.root,'requests'),'utf8').split('\n').includes('/voice-devices'));
});

test('standby UI selections override CLI, including defaults, and survive disable/re-enable',async t=>{
 const f=await fixture(t);f.env.VOICE_EXIT='20';const c=new AbortController();
 writeFileSync(join(f.root,'device-settings.json'),JSON.stringify({revision:4,selection:{input:'uid:saved-mic',output:'uid:saved-speaker'}}));
 const done=assert.rejects(launch({...f.options,voice:false,ttsProvider:'doubao',device:'CLI microphone'},
   {...f.runtime,signal:c.signal}),/test_cancel/);
 try{
   const initial=await waitForStandby(f);
   assert.equal(initial.devices.input,'CLI microphone');
   assert.equal(existsSync(join(f.root,'voice.json')),false);
   writeFileSync(join(f.root,'device-settings.json'),JSON.stringify({revision:5,selection:{input:null,output:'uid:bluetooth-speaker'}}));
   await until(async()=>{const v=(await fixtureApi(f,'/snapshot')).desktop.voice;return v.deviceRevision===5&&v.devices.input===null;});
   await control(f,'start');
   await waitForStandby(f,()=>existsSync(join(f.root,'voice.json')));
   const expected=['--bot','--tts-provider','doubao','--output-device','uid:bluetooth-speaker'];
   assert.deepEqual(JSON.parse(readFileSync(join(f.root,'voice.json'),'utf8')).args,expected);
   await control(f,'start');
   await until(()=>readFileSync(join(f.root,'voice-starts'),'utf8').trim().split('\n').length===2);
   assert.deepEqual(JSON.parse(readFileSync(join(f.root,'voice.json'),'utf8')).args,expected);
 }finally{c.abort(Error('test_cancel'));await done;}
});

test('old hosts without the settings endpoint retain CLI behavior; corrupt settings do not start audio',async t=>{
 const f=await fixture(t);f.env.LEGACY_DEVICE_SETTINGS='1';
 await launch({...f.options,ttsProvider:'doubao',device:'legacy mic'},f.runtime);
 assert.ok(JSON.parse(readFileSync(join(f.root,'voice.json'),'utf8')).args.includes('legacy mic'));
 const bad=await fixture(t);
 writeFileSync(join(bad.root,'device-settings.json'),JSON.stringify({revision:1,selection:{input:22,output:null}}));
 await assert.rejects(launch({...bad.options,check:true,ttsProvider:'doubao'},bad.runtime),/音频设备设置无效/);
 assert.equal(existsSync(join(bad.root,'voice.json')),false);
});

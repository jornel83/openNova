import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {chmodSync,existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,renameSync,rmSync,statSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {controllerLayout} from '../runner.mjs';
import {prepareBrowserNative} from '../../../services/runtime/browser-native.mjs';
import {EXTENSION_ID,NATIVE_HOST} from '../../../extensions/browser/native-id.mjs';
import {fixture,origin,token,appSpaces} from './fixtures/browser-native.mjs';

const discover={version:1,action:'discover'};
const unavailable={error:'unavailable'};
const ticket='b'.repeat(64);
function temporary(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'native home ')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  return home;
}
async function mock(t,home){
  const calls=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString());
    calls.push({body,url:req.url,method:req.method,authorization:req.headers.authorization,origin:req.headers.origin});
    const port=appSpaces[body.profile][1];
    const value={version:1,profile:body.profile,base:'http://127.0.0.1:'+port,site:'xhslink.com',ticket};
    const selected=server.reply?server.reply(value):value;
    res.writeHead(server.code??200,{'content-type':'application/json',location:'http://127.0.0.1:1/'});res.end(JSON.stringify(selected));
  });
  server.on('connection',s=>writeFileSync(join(home,'peer'),String(s.remotePort)));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  return {server,calls,port:server.address().port};
}
async function start(t,profile='main'){
  const home=temporary(t),network=await mock(t,home);
  const f=fixture(home,profile,network.port);f.setup();
  assert.deepEqual(await f.make().prepare(f.args),{ok:true});
  return {...f,...network};
}

test('registration is explicit, private, single-origin, idempotent and points to a stable executable',async t=>{
  const f=fixture(temporary(t));f.setup();
  assert.deepEqual(await prepareBrowserNative(f.args),{ok:false}); // checkout cannot self-register
  for(const extra of [{action:'status'},{action:'enableRead'},{profile:'beta'},{user:'x'},...[
    '','https://www.xiaohongshu.com','www.xiaohongshu.com:443','xhslink.com?a=1','xhslink.com/a','XHSLink.com'
  ].map(site=>({site}))]){
    assert.deepEqual(await f.make().prepare({...f.args,...extra}),{ok:false});
  }
  assert.equal(f.opens.length,0);assert.ok(!existsSync(f.registration));
  assert.deepEqual(await f.make().prepare(f.args),{ok:true});
  const meta=statSync(f.registration),doc=JSON.parse(readFileSync(f.registration));
  assert.equal(meta.mode&0o777,0o600);assert.equal(meta.nlink,1);
  assert.equal(statSync(dirname(f.registration)).mode&0o777,0o700);
  assert.deepEqual(doc,{name:NATIVE_HOST,description:'OpenNova Browser Bridge',type:'stdio',path:f.helper,allowed_origins:[origin]});
  assert.deepEqual(await f.make().prepare({...f.args,action:'install'}),{ok:true});
  assert.equal(statSync(f.registration).ino,meta.ino);
  assert.deepEqual(f.opens,[['-b','com.google.Chrome'],['-R',join(f.code,'extensions/browser')],
    ['-b','com.apple.TextEdit',join(f.code,'packaging/macos/浏览器扩展安装说明.txt')]]);
  assert.ok(!JSON.stringify([doc,f.opens]).includes(f.args.site));
});

test('aliases, unsafe permissions and foreign files fail without replacing them or starting a browser',async t=>{
  for(const kind of ['foreign','link','alias','hard','perms','directory','lock','bundle']){
    const f=fixture(temporary(t));f.setup();
    const path=f.registration,foreign=join(f.home,'foreign');
    writeFileSync(foreign,'other',{mode:0o600});mkdirSync(dirname(path),{recursive:true,mode:0o700});
    if(kind==='foreign')writeFileSync(path,'foreign',{mode:0o600});
    if(kind==='link')symlinkSync(foreign,path);
    if(kind==='hard')linkSync(foreign,path);
    if(kind==='perms')chmodSync(dirname(path),0o777);
    if(kind==='directory')mkdirSync(path);
    if(kind==='bundle')writeFileSync(join(f.code,'extensions/browser/manifest.json'),'{}');
    if(['alias','lock'].includes(kind)){
      const dir=kind==='alias'?dirname(path):dirname(f.owner);
      renameSync(dir,dir+'2');symlinkSync(dir+'2',dir);
    }
    assert.deepEqual(await f.make().prepare(f.args),{ok:false},kind);
    if(kind==='foreign')assert.equal(readFileSync(path,'utf8'),'foreign');
    assert.equal(readFileSync(foreign,'utf8'),'other');assert.equal(f.opens.length,0);
  }
});

test('controller, listener, launcher and data identities are required before any registration',async t=>{
  const f=fixture(temporary(t));f.setup();
  for(const key of Object.keys(f.env))
    assert.deepEqual(await f.make({env:{...f.env,[key]:'wrong'}}).prepare(f.args),{ok:false},key);
  for(const options of [{pid:999},{isAlive:()=>false},{run:async()=>{throw Error('no permission');}}])
    assert.deepEqual(await f.make(options).prepare(f.args),{ok:false});
  for(const list of [f.images,f.processes]){
    for(const key of Object.keys(list)){
      if(key==='105')continue;
      const original=list[key];list[key]+=' wrong';
      assert.deepEqual(await f.make().prepare(f.args),{ok:false},key);
      list[key]=original;
    }
  }
  writeFileSync(join(f.launch,'pid'),'999');
  assert.deepEqual(await f.make().prepare(f.args),{ok:false});
  assert.ok(!existsSync(f.registration));
});

test('a live second space, an untrusted parent, changed registration or wrong socket receives no credential',async t=>{
  const f=await start(t);
  const bridge=f.make();
  for(const args of [[],[origin.slice(0,-1)],['chrome-extension://'+'p'.repeat(32)+'/'],[origin,'--profile=test']])
    assert.deepEqual(await bridge.discover(args),unavailable);
  assert.deepEqual(await f.make({ppid:999}).discover([origin]),unavailable);
  assert.deepEqual(await f.make({run:async(file,args)=>args.includes('-sTCP:ESTABLISHED')?
    'p104\nn127.0.0.1:19760->127.0.0.1:0\n':f.run(file,args)}).discover([origin]),unavailable);
  f.images[104]='/bad/executable';
  assert.deepEqual(await bridge.discover([origin]),unavailable);
  f.images[104]=join(f.app,'Contents/Resources/runtime/bin/node');
  chmodSync(f.secret,0o644);
  assert.deepEqual(await bridge.discover([origin]),unavailable);
  chmodSync(f.secret,0o600);
  linkSync(f.secret,f.secret+'.alias');
  assert.deepEqual(await bridge.discover([origin]),unavailable);
  unlinkSync(f.secret+'.alias');
  fixture(f.home,'beta').setup();
  assert.deepEqual(await bridge.discover([origin]),unavailable);
  assert.deepEqual(await bridge.prepare(f.args),{ok:false});
  const beta=fixture(f.home,'beta');
  rmSync(dirname(beta.owner),{recursive:true});
  writeFileSync(f.registration,'{}');
  assert.deepEqual(await bridge.discover([origin]),unavailable);
  assert.equal(f.calls.length,0);
});

test('only bounded, exact, space-matched replies leave the native host and no redirects are followed',async t=>{
  const f=await start(t,'beta');
  const bridge=f.make();
  for(const patch of [{ticket:token},{ticket:'bad'},{ticket:'a'.repeat(63)},{base:'http://127.0.0.1:19760'},
    {profile:'main'},{site:'https://xhslink.com/path'},{site:undefined},{url:'secret'},{version:2},{extra:'x'.repeat(8192)}]){
    f.server.reply=value=>({...value,...patch});
    const count=f.calls.length;
    assert.deepEqual(await bridge.discover([origin]),unavailable);
    assert.equal(f.calls.length,count+1);
  }
  f.server.reply=()=>({error:'secret'});assert.deepEqual(await bridge.discover([origin]),unavailable);
  f.server.reply=()=>({error:'invalid_browser_identity'});f.server.code=400;
  assert.deepEqual(await bridge.discover([origin]),{error:'invalid_browser_identity'});
  f.server.reply=null;f.server.code=302;
  assert.deepEqual(await bridge.discover([origin]),unavailable);
  f.server.code=200;
  f.server.reply=({version,base,profile})=>({version,base,profile});
  assert.deepEqual(await bridge.discover([origin]),{version:1,profile:'beta',base:f.base});
  f.server.reply=value=>{
    writeFileSync(f.owner,JSON.stringify({pid:101,id:'ef9d2a7e-0992-4c49-a058-063ca9f47977'}));
    return value;
  };
  assert.deepEqual(await bridge.discover([origin]),unavailable);
});

async function childFrame(f,message,source=origin){
  const script=fileURLToPath(new URL('./fixtures/browser-native.mjs',import.meta.url));
  const child=spawn(process.execPath,[script,f.home,f.profile,String(f.port),source],{
    cwd:'/',env:{HOME:f.home,OPENNOVA_DATA_PROFILE:'foreign',OPENNOVA_BOT_PORT:'1',
      HTTP_PROXY:'http://127.0.0.1:1',NODE_USE_ENV_PROXY:'1'},timeout:6500});
  const bytes=Buffer.from(JSON.stringify(message)),length=Buffer.alloc(4);length.writeUInt32LE(bytes.length);
  const chunks=[],errors=[];
  child.stdout.on('data',chunk=>chunks.push(chunk));child.stderr.on('data',chunk=>errors.push(chunk));
  child.stdin.on('error',()=>{});child.stdin.write(length);child.stdin.write(bytes);
  const [status]=await once(child,'close');
  assert.equal(status,0);assert.equal(Buffer.concat(errors).length,0);
  const result=Buffer.concat(chunks);assert.equal(result.readUInt32LE(),result.length-4);
  assert.ok(!result.includes(token));return JSON.parse(result.subarray(4));
}

test('real child processes with open pipes follow the live lock across three spaces, not inherited selectors',async t=>{
  const home=temporary(t),network=await mock(t,home);
  for(const profile of Object.keys(appSpaces)){
    const f=fixture(home,profile,network.port);f.setup();
    const layout=controllerLayout(['--native-windows','--bundle-id=local.opennova.workbench-candidate','--data-profile='+profile],f.code,home,{});
    assert.equal(f.data,layout.data);assert.equal(f.base,layout.url);
    assert.deepEqual(await f.make().prepare(f.args),{ok:true});
    const input={...f,port:network.port};
    const count=network.calls.length;
    assert.deepEqual(await childFrame(input,{...discover,profile}),unavailable);
    assert.deepEqual(await childFrame(input,discover,origin+'bad'),unavailable);
    assert.equal(network.calls.length,count);
    assert.deepEqual(await childFrame(input,discover),{version:1,profile,base:f.base,site:'xhslink.com',ticket});
    assert.deepEqual(network.calls.at(-1),{method:'POST',url:'/desktop/native',origin:undefined,
      authorization:'Bearer '+token,body:{...discover,profile,extensionId:EXTENSION_ID}});
    assert.equal(network.calls.length,count+1);
    rmSync(dirname(f.owner),{recursive:true});
  }
});

/** Chrome Native Messaging for the installed unified macOS app. No launch state is persisted here. */
import {execFile} from 'node:child_process';
import {promisify,isDeepStrictEqual} from 'node:util';
import {randomUUID,createHash} from 'node:crypto';
import {constants,closeSync,fstatSync,linkSync,lstatSync,mkdirSync,openSync,readFileSync,realpathSync,unlinkSync,writeFileSync} from 'node:fs';
import {request} from 'node:http';
import {createConnection} from 'node:net';
import {once} from 'node:events';
import {userInfo} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {NATIVE_HOST,EXTENSION_ID} from '../../extensions/browser/native-id.mjs';
import * as video from '../../extensions/browser/video-site.mjs';
import {serveNativeMessage} from './browser-native-wire.mjs';

const APP='/Applications/OpenNova.app';
const origin='chrome-extension://'+EXTENSION_ID+'/';
const local='127.0.0.1';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const spaces=[
  ['main','OpenNova Workbench Candidate',19760],
  ['beta','OpenNova Beta',19960],
  ['test','OpenNova Test',20060],
];
const guard=valid=>{if(!valid)throw Error('browser_unavailable');};
const pidValue=pid=>Number.isInteger(pid)&&pid>1&&pid<2**31;
const isSite=site=>typeof site==='string'&&!!video.observationSite?.(site);
const isNonce=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const notAvailable={error:'unavailable'};

const execute=promisify(execFile);
async function runTool(file,args){
  const {stdout}=await execute(file,args,{env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LC_ALL:'en_US.UTF-8'},
    cwd:'/',timeout:1800,killSignal:'SIGKILL',maxBuffer:2*1024*1024});
  return stdout;
}

// Walk every component, including parents of missing files. Never repair a
// symlink, inherited permissions, a foreign registration or an existing token.
function directory(path,uid,create=false){
  const entry=lstatSync(path,{throwIfNoEntry:false});
  if(!entry&&create)mkdirSync(path,{mode:0o700});
  else if(!entry)return false;
  const info=entry??lstatSync(path);
  guard(info.isDirectory()&&info.uid===uid&&!(info.mode&0o022)&&realpathSync(path)===path);
  return true;
}
function descend(base,parts,uid,create=false){
  let path=base;
  for(const part of parts){
    path=join(path,part);
    if(!directory(path,uid,create))return;
  }
  return path;
}
function readPrivate(path,uid,limit=4096){
  const before=lstatSync(path);
  guard(before.isFile()&&before.nlink===1&&before.uid===uid&&!(before.mode&0o077)&&before.size<=limit);
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const after=fstatSync(fd);
    guard(after.dev===before.dev&&after.ino===before.ino&&after.nlink===1&&after.size<=limit);
    return readFileSync(fd,'utf8');
  }finally{closeSync(fd);}
}
function fileAt(path,executable=false){
  const info=lstatSync(path);
  guard(info.isFile()&&info.nlink===1&&!(info.mode&0o022)&&[0,process.getuid()].includes(info.uid)&&
    realpathSync(path)===path&&(!executable||(info.mode&0o111)));
}
function extensionAt(path){
  const file=join(path,'manifest.json');
  fileAt(file);
  const data=JSON.parse(readFileSync(file,'utf8'));
  const hash=createHash('sha256').update(Buffer.from(data.key,'base64')).digest('hex');
  guard(hash.slice(0,32).replace(/./g,c=>String.fromCharCode(97+parseInt(c,16)))===EXTENSION_ID&&
    data.permissions.includes('nativeMessaging'));
}

function registration({support,uid,helper},create){
  const dir=descend(support,['Google','Chrome','NativeMessagingHosts'],uid,create);
  guard(dir);
  const manifest={name:NATIVE_HOST,description:'OpenNova Browser Bridge',path:helper,type:'stdio',allowed_origins:[origin]};
  const serialized=JSON.stringify(manifest,null,2)+'\n';
  const target=join(dir,NATIVE_HOST+'.json');
  if(create&&!lstatSync(target,{throwIfNoEntry:false})){
    const tmp=join(dir,'.opennova-'+randomUUID());
    writeFileSync(tmp,serialized,{mode:0o600,flag:'wx'});
    try{
      guard(realpathSync(dir)===dir);
      // Unlike rename(), link cannot clobber a concurrent creator.
      linkSync(tmp,target);
    }finally{unlinkSync(tmp);}
  }
  // Accept only the canonical record we wrote, including on subsequent starts.
  // Parsing alone would also accept duplicate path or allowed_origins fields.
  guard(readPrivate(target,uid)===serialized);
}

function activeSpace({support,uid,alive}){
  let result;
  for(const [profile,name,port] of spaces){
    const lock=descend(support,[name,'application.lock'],uid);
    if(!lock)continue;
    const {pid,id}=JSON.parse(readPrivate(join(lock,'owner.json'),uid));
    guard(pidValue(pid)&&typeof id==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id));
    if(!alive(pid))continue;
    guard(!result);
    const data=dirname(lock),bot=join(data,'bot');
    const voice=descend(data,['bot','voice-launch.lock'],uid);
    guard(voice&&readPrivate(join(voice,'pid'),uid,32)===String(pid));
    result={profile,data,bot,pid,id,port,base:'http://'+local+':'+port};
  }
  guard(result);
  return result;
}

// Restrict process inspection to the exact listener and its parents. Never
// query environments. Only the installed app's runner can own the space.
async function verifyHost(ctx,space,pid){
  const {node,code,app,run,uid}=ctx;
  const images=new Map();
  async function parent(id,args){
    guard(pidValue(id)&&!images.has(id));
    const line=await run('/bin/ps',['-ww','-p',String(id),'-o','uid=,ppid=,command=']);
    const fields=/^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line.trim());
    guard(fields&&Number(fields[1])===uid&&fields[3]===node+' '+args);
    images.set(id,node);
    return Number(fields[2]);
  }
  let owner=await parent(pid,join(code,'engine/harness/apps/cli/lib/bin.js')+' --profile web --patch '+
    join(space.bot,'experiment.patch.yml')+' --host 127.0.0.1 --port '+(space.port+1)+' --no-open');
  owner=await parent(owner,join(code,'services/bot/launch.mjs')+' --no-ui');
  owner=await parent(owner,join(code,'scripts/project.mjs')+' start --no-ui');
  guard(owner===space.pid);
  const launcher=await parent(owner,join(code,'packaging/macos/runner.mjs')+
    ' --native-windows --bundle-id=local.opennova.workbench-candidate --data-profile='+space.profile);
  guard(pidValue(launcher)&&!images.has(launcher));
  images.set(launcher,join(app,'Contents/MacOS/OpenNova'));
  await verifyImages(run,images);
}
async function verifyImages(run,images){
  const rows=await run('/usr/sbin/lsof',['-nP','-a','-p',[...images.keys()].join(','),'-d','txt','-Fpn']);
  let pid;
  for(const row of rows.split('\n')){
    if(row.startsWith('p'))pid=Number(row.slice(1));
    if(row.startsWith('n')&&images.get(pid)===row.slice(1))images.delete(pid);
  }
  guard(!images.size);
}

async function endpointPid({run},port,peerPort,listener){
  const state=peerPort?'ESTABLISHED':'LISTEN';
  const endpoint=local+':'+port+(peerPort?'->'+local+':'+peerPort:'');
  const rows=await run('/usr/sbin/lsof',['-nP','-a',...(listener?['-p',String(listener)]:[]),
    '-iTCP:'+port,'-sTCP:'+state,'-Fpn']);
  const ids=new Set();
  let pid;
  for(const line of rows.split('\n')){
    if(line.startsWith('p'))pid=Number(line.slice(1));
    if(line==='n'+endpoint||line==='n'+endpoint+' ('+state+')')ids.add(pid);
  }
  const [owner]=ids;
  guard(ids.size===1&&pidValue(owner));
  return owner;
}

function callNative(socket,space,token,signal){
  return new Promise((done,reject)=>{
    // Reuse this exact accepted connection. No global Agent, proxy, redirect,
    // DNS lookup, retries or second opportunity to take over the port.
    const req=request({host:local,port:space.port,path:'/desktop/native',method:'POST',
      createConnection:()=>socket,signal,maxHeaderSize:8192,
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Connection:'close'}},res=>{
      const chunks=[];
      let bytes=0;
      res.on('error',reject);
      res.on('data',chunk=>{
        bytes+=chunk.length;
        if(bytes>4096)res.destroy(Error('response_too_large'));
        else chunks.push(chunk);
      });
      res.on('end',()=>{
        try{
          const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
          if(res.statusCode!==200&&!value?.error)return reject(Error('browser_unavailable'));
          done(value);
        }catch{reject(Error('browser_unavailable'));}
      });
    });
    req.on('error',reject);
    req.end(JSON.stringify({version:1,action:'discover',profile:space.profile,extensionId:EXTENSION_ID}));
  });
}

function checkedReply(value,space,token,validSite){
  if(value&&Object.keys(value).length===1&&['invalid_browser_identity','browser_unavailable','unavailable','offline'].includes(value.error))
    return {error:value.error};
  guard(value?.version===1&&value.profile===space.profile&&value.base===space.base);
  const reply={version:1,profile:space.profile,base:space.base};
  if(Object.hasOwn(value,'site')){guard(validSite(value.site));reply.site=value.site;}
  if(Object.hasOwn(value,'ticket')){
    guard(reply.site&&isNonce(value.ticket)&&value.ticket!==token);
    reply.ticket=value.ticket;
  }
  guard(isDeepStrictEqual(reply,value));
  return reply;
}

function alive(pid){
  try{process.kill(pid,0);return true;}catch(error){if(error.code==='ESRCH')return false;throw error;}
}
async function acceptedPeer(ctx,port,peerPort){
  // A completed TCP handshake can briefly precede accept() in the Bot.
  for(let i=0;;i++){
    try{return await endpointPid(ctx,port,peerPort);}
    catch(error){if(i>=2)throw error;await delay(35);}
  }
}

// In-process dependency injection for isolated fixtures. Neither argv, an
// environment override nor any native message can select these dependencies.
export function createBrowserNative({app,home,uid,run=runTool,isAlive=alive,validSite=isSite,
  pid=process.pid,ppid=process.ppid,env=process.env,portFor=space=>space.port}){
  const resources=join(app,'Contents/Resources'),code=join(resources,'app');
  const node=join(resources,'runtime/bin/node'),helper=join(resources,'runtime/bin/opennova-browser-native');
  const extensions=join(code,'extensions/browser'),guide=join(code,'packaging/macos/浏览器扩展安装说明.txt');
  function context(){
    const support=descend(home,['Library','Application Support'],uid);
    guard(support&&uid>0&&realpathSync(home)===home);
    fileAt(node,true);fileAt(helper,true);extensionAt(extensions);
    return {app,code,node,helper,uid,run,support,alive:isAlive};
  }

  async function prepare(input){
    try{
      guard(input&&typeof input==='object'&&!Array.isArray(input)&&Object.keys(input).length===3&&
        ['profile','action','site'].every(key=>Object.hasOwn(input,key)));
      const {profile,action,site}=input;
      guard(['connect','install'].includes(action)&&validSite(site)&&env.OPENNOVA_PACKAGED==='1');
      const ctx=context(),space=activeSpace(ctx);
      guard(profile===space.profile&&profile===env.OPENNOVA_DATA_PROFILE&&env.OPENNOVA_APP_DATA===space.data&&
        env.OPENNOVA_BOT_HOME===space.bot&&env.OPENNOVA_BOT_PORT===String(space.port)&&
        env.OPENNOVA_BOT_WEB_PORT===String(space.port+1)&&env.OPENNOVA_WORKSPACE===join(space.data,'Workspace'));
      if(action==='install')fileAt(guide);
      guard(await endpointPid(ctx,portFor(space),undefined,pid)===pid);
      await verifyHost(ctx,space,pid);
      guard(isDeepStrictEqual(space,activeSpace(ctx)));
      registration(ctx,true);
      if(action==='install'){
        await run('/usr/bin/open',['-R',extensions]);
        await run('/usr/bin/open',['-b','com.apple.TextEdit',guide]);
      }else{
        // The extension initiates discovery on startup / alarm. Launch only
        // Chrome, never a user URL or an externally addressable extension page.
        await run('/usr/bin/open',['-b','com.google.Chrome']);
      }
      guard(isDeepStrictEqual(space,activeSpace(ctx)));
      return {ok:true};
    }catch{return {ok:false};}
  }

  async function discover(args){
    let socket;
    try{
      guard(args.length===1&&args[0]===origin&&pidValue(ppid));
      const ctx=context();
      await verifyImages(run,new Map([[ppid,helper]]));
      registration(ctx,false);
      const space=activeSpace(ctx);
      const signal=AbortSignal.timeout(5000);
      const port=portFor(space);
      socket=createConnection({host:local,port,family:4,signal});
      socket.on('error',()=>{});
      await once(socket,'connect',{signal});
      guard(socket.remoteAddress===local&&socket.localAddress===local&&socket.remotePort===port);
      const listener=await acceptedPeer(ctx,port,socket.localPort);
      await verifyHost(ctx,space,listener);
      guard(isDeepStrictEqual(space,activeSpace(ctx))&&!socket.destroyed&&!signal.aborted);
      const token=readPrivate(join(space.bot,'client.token'),uid,64);
      guard(isNonce(token));
      const result=await callNative(socket,space,token,signal);
      guard(isDeepStrictEqual(space,activeSpace(ctx)));
      return checkedReply(result,space,token,validSite);
    }catch{return notAvailable;}
    finally{socket?.destroy();}
  }
  return {prepare,discover};
}

function installed(){
  const resources=join(APP,'Contents/Resources');
  guard(process.platform==='darwin'&&root===join(resources,'app')&&process.execPath===join(resources,'runtime/bin/node'));
  const {homedir,uid}=userInfo();
  guard(uid===process.geteuid());
  return createBrowserNative({app:APP,home:homedir,uid});
}

export async function prepareBrowserNative(input){
  try{return await installed().prepare(input);}catch{return {ok:false};}
}

if(import.meta.main){
  process.umask(0o077);
  await serveNativeMessage({discover:()=>installed().discover(process.argv.slice(2))});
}

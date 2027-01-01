/** Internal macOS application controller. stdout is a JSON-lines protocol for Launcher.swift. */
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {createInterface} from 'node:readline';
import {request} from 'node:http';
import {createServer} from 'node:net';
import {existsSync,lstatSync,readFileSync,writeFileSync,mkdirSync,renameSync,rmSync,appendFileSync,chmodSync,constants,openSync,closeSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {writableRuntimePath} from '../../services/runtime/paths.mjs';
import {withoutInheritedGit} from '../../services/runtime/git-environment.mjs';

const HERE=dirname(fileURLToPath(import.meta.url));
export function runtimeLayout(root=resolve(HERE,'../..'),env=process.env,home=homedir()){
  const runtime=resolve(root,'../runtime');
  const data=resolve(env.OPENNOVA_APP_DATA||join(home,'Library/Application Support/OpenNova'));
  const config=join(data,'config'),bin=join(runtime,'bin');
  const port=Number(env.OPENNOVA_BOT_PORT||19560),webPort=Number(env.OPENNOVA_BOT_WEB_PORT||19561);
  if(![port,webPort].every(n=>Number.isInteger(n)&&n>1024&&n<65536)||port===webPort)throw Error('应用端口配置无效。');
  return {root,runtime,data,config,bin,port,webPort,logs:join(data,'logs'),workspace:resolve(env.OPENNOVA_WORKSPACE||join(data,'Workspace')),
    botHome:resolve(env.OPENNOVA_BOT_HOME||join(data,'bot')),settings:join(config,'voice.local.json'),secrets:join(config,'secrets.local.json'),
    node:join(bin,'node'),python:join(runtime,'python/bin/python3.11'),url:`http://127.0.0.1:${port}`};
}
const betaID='local.opennova.friends-beta';
const candidateID='local.opennova.workbench-candidate';
const spaces=new Map([
  ['main',['OpenNova Workbench Candidate',19760,19761,19762]],
  ['beta',['OpenNova Beta',19960,19961,19962]],
  ['test',['OpenNova Test',20060,20061,20062]],
]);
const profiles=new Map([
  ['local.opennova.workbench-trial',['OpenNova Workbench Trial',19860,19861,19862]],
  [betaID,spaces.get('beta')],
]);
// The signed launcher passes a closed set of selectors. Never take paths,
// keychain names or a profile from inherited variables or a renderer.
export function controllerLayout(args,root=resolve(HERE,'../..'),home=homedir(),env=process.env){
  const ids=args.filter(arg=>arg.startsWith('--bundle-id=')).map(arg=>arg.slice('--bundle-id='.length));
  // Do not allow a Beta bundle to run with an owner profile (or vice versa).
  // The marker is part of the signed app, never a preference or environment override.
  const marker=lstatSync(join(root,'packaging/macos/friends-beta.json'),{throwIfNoEntry:false});
  if(marker||ids.includes(betaID)){
    const allowed=['--native-windows','--bundle-id='+betaID,'--diagnose'];
    if(!marker?.isFile()||ids.length!==1||ids[0]!==betaID||!args.includes('--native-windows')||
        args.some(arg=>!allowed.includes(arg))||new Set(args).size!==args.length)
      throw Error('OpenNova Beta 的应用标识或启动参数无效，已停止启动。');
  }
  const selected=args.filter(arg=>arg.startsWith('--data-profile'));
  const unified=ids.length===1&&ids[0]===candidateID;
  const dataProfile=selected.length?selected[0].slice('--data-profile='.length):'main';
  if(selected.length&&(!unified||selected.length!==1||!spaces.has(dataProfile)||
    selected[0]!=='--data-profile='+dataProfile))throw Error('无法确认 OpenNova 数据空间。');
  if(!args.includes('--native-windows')&&!ids.length)return runtimeLayout(root,env,home);
  const profile=unified?spaces.get(dataProfile):ids.length===1&&profiles.get(ids[0]);
  if(!profile||!args.includes('--native-windows'))throw Error('无法确认 OpenNova 的数据目录，已停止启动。');
  if(unified){
    const allowed=['--native-windows','--bundle-id='+candidateID,'--diagnose','--authorize','--data-profile='+dataProfile];
    if(new Set(args).size!==args.length||args.some(arg=>!allowed.includes(arg))||
       args.includes('--diagnose')&&args.includes('--authorize'))throw Error('OpenNova 启动参数无效。');
  }
  const [folder,port,webPort,ttsPort]=profile;
  const layout=runtimeLayout(root,{OPENNOVA_APP_DATA:join(home,'Library/Application Support',folder),
    OPENNOVA_BOT_PORT:String(port),OPENNOVA_BOT_WEB_PORT:String(webPort)},home);
  layout.ttsPort=ttsPort;
  if(marker)return {...layout,friendsBeta:true,userHome:home};
  if(unified){
    layout.dataProfile=dataProfile;
    layout.mainData=join(dirname(layout.data),spaces.get('main')[0]);
    layout.userHome=home;
    layout.keychain=join(root,'output/bin/siwc-keychain'+(dataProfile==='main'?'':'-'+dataProfile));
  }
  layout.upgradeDirectory=join(dirname(layout.data),'OpenNova Upgrades.noindex',ids[0].slice('local.opennova.'.length));
  return layout;
}
const readJSON=(path,fallback={})=>{try{return JSON.parse(readFileSync(path,'utf8'));}catch(error){if(error.code==='ENOENT')return fallback;throw Error('配置文件无法读取，请查看配置目录。');}};
function atomicJSON(path,value){
  const tmp=path+'.'+randomUUID()+'.tmp';
  try{writeFileSync(tmp,JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx'});renameSync(tmp,path);chmodSync(path,0o600);}
  finally{rmSync(tmp,{force:true});}
}
export function validateWritableLayout(layout){
  const paths=[layout.data,layout.config,layout.logs,layout.botHome,layout.workspace,layout.settings,layout.secrets,
    join(layout.data,'auth'),join(layout.data,'application.lock'),join(layout.logs,'application.log')];
  const isolated=layout.friendsBeta||layout.dataProfile;
  if(isolated)paths.push(...['application.lock/owner.json','config/veda.json','config/ark.key',
    'config/github.token','bot/credentials','bot/client.token','bot/bridge.sqlite','bot/model-providers.json',
    'bot/bridge.sqlite-shm','bot/bridge.sqlite-wal','bot/google-model-oauth.json','bot/harness',
    'bot/experiment.patch.yml','bot/credentials/spark-api.json','bot/credentials/minimax-image.key',
    'bot/credentials/bailian.key','bot/spark-quick','logs/voice','accounts','auth/google-model-oauth.json',
    'auth/chatgpt-auth.json','auth/chatgpt-host.json','auth/.chatgpt-auth.lock'].map(p=>join(layout.data,p)));
  // Validate every destination before the first write, including existing symlinks.
  for(const path of paths){
    if(isolated){
      // A preexisting alias to Workbench would defeat the independent profile.
      const info=lstatSync(path,{throwIfNoEntry:false});
      if(info&&(info.isSymbolicLink()||!info.isDirectory()&&(!info.isFile()||info.nlink!==1)))
        throw Error('OpenNova 数据目录包含不安全的链接或文件，已停止启动。');
    }
    try{writableRuntimePath(path,{OPENNOVA_PACKAGED:'1'},layout.root);}
    catch(error){if(error.message==='packaged_state_must_be_outside_application')throw Error('用户数据、配置和工作目录必须位于 OpenNova.app 之外，请检查 OPENNOVA_APP_DATA / OPENNOVA_WORKSPACE / OPENNOVA_BOT_HOME。');throw error;}
  }
}
export function ensureConfiguration(layout){
  validateWritableLayout(layout);
  for(const path of [layout.data,layout.config,layout.logs,layout.botHome,layout.workspace,join(layout.data,'auth')])mkdirSync(path,{recursive:true,mode:0o700});
  if(!existsSync(layout.settings))atomicJSON(layout.settings,{agent:{},web:{enabled:false,provider:'deepseek'},tts:{provider:'doubao',doubao_voice:'zh_female_vv_uranus_bigtts'},desktop:{},app:{proxy:''}});
  if(!existsSync(layout.secrets))atomicJSON(layout.secrets,{doubao:{api_key:'',tts_api_key:''}});
  const veda=join(layout.config,'veda.json');
  if(!existsSync(veda))atomicJSON(veda,{memoryGiB:64});
}
export function saveSettings(layout,input){
  if(layout.friendsBeta)throw Error('OpenNova Beta 请在工作台使用邀请码连接 Spark。');
  validateWritableLayout(layout);
  if(!input||typeof input!=='object')throw Error('设置内容无效。');
  const proxy=typeof input.proxy==='string'?input.proxy.trim():'';
  if(proxy){let url;try{url=new URL(proxy);}catch{throw Error('代理地址需要以 http:// 或 https:// 开头。');}
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw Error('代理需要 HTTP/HTTPS 地址，且不包含用户名或密码。');}
  for(const key of ['asrKey','ttsKey'])if(input[key]!==undefined&&(typeof input[key]!=='string'||input[key].length>8192||/[\r\n\0]/.test(input[key])))throw Error('语音密钥格式无效。');
  const config=readJSON(layout.settings),secrets=readJSON(layout.secrets);
  config.app={...config.app,proxy};config.tts={provider:'doubao',...config.tts};
  secrets.doubao={...secrets.doubao};
  if(input.asrKey?.trim())secrets.doubao.api_key=input.asrKey.trim();
  if(input.ttsKey?.trim())secrets.doubao.tts_api_key=input.ttsKey.trim();
  atomicJSON(layout.secrets,secrets);atomicJSON(layout.settings,config);
  return settingsSummary(layout);
}
export function settingsSummary(layout){
  if(layout.friendsBeta)return {proxy:'',hasAsrKey:false,hasTtsKey:false};
  const config=readJSON(layout.settings),secrets=readJSON(layout.secrets);
  return {proxy:config.app?.proxy||'',hasAsrKey:!!secrets.doubao?.api_key,hasTtsKey:!!secrets.doubao?.tts_api_key};
}
export function appEnvironment(layout,source=process.env){
  if(layout.friendsBeta||layout.dataProfile)validateWritableLayout(layout);
  const settings=layout.friendsBeta?{}:readJSON(layout.settings);
  const configuredProvider=settings.tts?.provider||'doubao';
  const provider=configuredProvider==='cloud'?'doubao':configuredProvider;
  if(!['studio','doubao'].includes(provider))throw Error('TTS 后端必须为 studio 或 doubao（cloud 为 doubao 别名）。');
  // A Finder launch must not inherit developer-side account, model, or proxy credentials.
  const env=layout.userHome?{HOME:layout.userHome}:withoutInheritedGit(source);
  if(layout.userHome){
    if(layout.friendsBeta)Object.assign(env,{OPENNOVA_FRIENDS_BETA:'1',OPENNOVA_SPARK_API_ONLY:'1'});
    if(layout.dataProfile)Object.assign(env,{OPENNOVA_DATA_PROFILE:layout.dataProfile,OPENNOVA_KEYCHAIN_HELPER:layout.keychain});
    for(const name of ['USER','LOGNAME','TMPDIR','LANG','LC_CTYPE','LC_ALL','TZ'])
      if(source[name])env[name]=source[name];
  }else{
    for(const key of Object.keys(env))if(/^(OPENNOVA_|DSH_|NODE_OPTIONS$|PYTHONHOME$|PYTHONPATH$|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|http_proxy$|https_proxy$|all_proxy$|DOUBAO_)/.test(key)||/(KEY|TOKEN|SECRET|PASSWORD)/.test(key))delete env[key];
  }
  Object.assign(env,{OPENNOVA_PACKAGED:'1',OPENNOVA_APP_DATA:layout.data,OPENNOVA_CONFIG:layout.settings,
    OPENNOVA_SECRETS_FILE:layout.secrets,OPENNOVA_SECRETS:layout.secrets,OPENNOVA_BOT_HOME:layout.botHome,
    OPENNOVA_ARK_KEY_FILE:join(layout.config,'ark.key'),OPENNOVA_IMAGE_ARK_KEY_FILE:join(layout.config,'ark.key'),OPENNOVA_GITHUB_TOKEN_FILE:join(layout.config,'github.token'),
    OPENNOVA_BOT_PORT:String(layout.port),OPENNOVA_BOT_WEB_PORT:String(layout.webPort),OPENNOVA_WORKSPACE:layout.workspace,
    OPENNOVA_SIWC_STORAGE:join(layout.data,'auth'),OPENNOVA_NODE:layout.node,OPENNOVA_PYTHON:layout.python,
    OPENNOVA_IMAGE_PYTHON:layout.python,OPENNOVA_BIN_DIR:layout.bin,OPENNOVA_VAD_MODEL:join(layout.runtime,'models/silero_vad.onnx'),
    OPENNOVA_TTS_PROVIDER:provider,PYTHONDONTWRITEBYTECODE:'1',PYTHONNOUSERSITE:'1',
    GIT_EXEC_PATH:join(layout.runtime,'libexec/git-core'),FONTCONFIG_FILE:join(layout.runtime,'share/fonts.conf'),
    PATH:[layout.bin,join(layout.runtime,'python/bin'),'/usr/bin','/bin','/usr/sbin','/sbin'].join(':'),NO_PROXY:'localhost,127.0.0.1'});
  const certificate=join(layout.runtime,'python/lib/python3.11/site-packages/certifi/cacert.pem');
  if(existsSync(certificate))env.SSL_CERT_FILE=certificate;
  const proxy=settings.app?.proxy;
  if(proxy){env.OPENNOVA_PROXY=proxy;env.HTTPS_PROXY=proxy;env.HTTP_PROXY=proxy;env.NODE_USE_ENV_PROXY='1';}
  return env;
}
function query(layout,path,body={},signal){
  return new Promise((done,reject)=>{
    let token;try{token=readFileSync(join(layout.botHome,'client.token'),'utf8').trim();}catch(error){reject(error);return;}
    const req=request(layout.url+path,{agent:false,signal,method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'}},res=>{
      let text='';res.setEncoding('utf8');res.on('data',chunk=>{text+=chunk;if(text.length>2000000)req.destroy(Error('响应过大。'));});
      res.on('error',reject);res.on('end',()=>{try{const value=JSON.parse(text);if(res.statusCode!==200)throw Error(value.error||'服务请求失败。');done(value);}catch(error){reject(error);}});
    });
    // A partial response can keep a socket inactivity timeout alive indefinitely.
    const timer=setTimeout(()=>req.destroy(Error('服务响应超时。')),2500);
    req.once('close',()=>clearTimeout(timer));req.on('error',reject);req.end(JSON.stringify(body));
  });
}
async function health(layout,signal){
  try{
    const value=await query(layout,'/health',{},signal);
    return value.ready===true&&value.workspace===layout.workspace&&typeof value.runtimeId==='string'&&value.runtimeId?value:null;
  }catch{return null;}
}
function guardAgainstUpgrade(layout){
  const directory=layout.upgradeDirectory;
  if(!directory)return;
  if(process.platform!=='darwin')throw Error('工作台安装锁需要 macOS。');
  writableRuntimePath(directory,{OPENNOVA_PACKAGED:'1'},layout.root);
  mkdirSync(directory,{recursive:true,mode:0o700});
  // Darwin <sys/fcntl.h>. O_SHLOCK interoperates with install.py's flock(LOCK_EX).
  // Never wait here: a rollback could replace the code this process already loaded.
  const O_SHLOCK=0x10;
  const flags=constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW|constants.O_NONBLOCK|O_SHLOCK;
  try{
    const fd=openSync(directory,flags);
    // Both the controller and its authorization child hold shared locks until exit.
    process.once('exit',()=>closeSync(fd));
    // The in-app driver takes its own lock before the installer starts.
    // Probe only: the running controller must be able to initiate an upgrade.
    if(layout.mainData){
      try{closeSync(openSync(join(layout.mainData,'feature-upgrades','.launch-lock'),flags));}
      catch(error){
        if(error.code==='EAGAIN'||error.code==='EWOULDBLOCK')throw Error('正在升级 OpenNova，请在升级进度窗口查看进度。');
        if(error.code!=='ENOENT')throw error;
      }
    }
  }catch(error){
    if(error.code==='EAGAIN'||error.code==='EWOULDBLOCK')throw Error('此版本正在安装或回退，请在安装结束后重新打开。');
    throw error;
  }
}
function acquireInstance(layout){
  const directory=join(layout.data,'application.lock');
  try{mkdirSync(directory,{mode:0o700});}
  catch(error){
    if(error.code!=='EEXIST')throw error;
    let stale=false;
    try{const owner=readJSON(join(directory,'owner.json'));if(!Number.isInteger(owner.pid)||owner.pid<2)throw Error('应用锁无效，请检查日志目录。');
      try{process.kill(owner.pid,0);}catch(error){if(error.code==='ESRCH')stale=true;else throw error;}
    }catch(error){throw Error('应用锁缺失或损坏，未自动删除。请先完全退出 OpenNova；确认没有实例运行后，将此目录移到备份位置再重新打开：'+directory);}
    if(!stale)throw Error(layout.dataProfile==='beta'
      ?'旧 Beta 空间正在使用。请先完全退出 OpenNova Beta 或其他使用此空间的窗口，再重试。'
      :'OpenNova 已在运行，请切换到已打开的应用。');
    rmSync(directory,{recursive:true});mkdirSync(directory,{mode:0o700});
  }
  const id=randomUUID();writeFileSync(join(directory,'owner.json'),JSON.stringify({pid:process.pid,id}),{mode:0o600,flag:'wx'});
  return ()=>{try{if(readJSON(join(directory,'owner.json')).id===id)rmSync(directory,{recursive:true});}catch{}};
}

// A previous controller may have crashed while its detached host survived.
// Do not send that host a client token, adopt its session, or shut it down.
async function checkColdPorts(layout){
  const sockets=[];
  try{
    for(const port of [layout.port,layout.webPort]){
      const server=createServer(socket=>socket.destroy());
      sockets.push(server);
      await new Promise((resolve,reject)=>{
        server.once('error',reject);
        server.listen({host:'127.0.0.1',port,exclusive:true},resolve);
      });
    }
  }catch{
    throw Error(`本地端口 ${layout.port} 或 ${layout.webPort} 不可用。请完全退出使用此数据空间的旧程序，再重试。`);
  }finally{
    await Promise.all(sockets.filter(server=>server.listening).map(server=>new Promise(resolve=>server.close(resolve))));
  }
}

export async function openSpace(layout,authorize=false){
  validateWritableLayout(layout);
  if(authorize&&layout.dataProfile){
    // Only the matching controller can ask its authorization child to enter.
    const owner=readJSON(join(layout.data,'application.lock/owner.json'));
    if(owner.pid!==process.ppid)throw Error('请从当前数据空间打开账号授权。');
  }
  let unlock;
  try{
    if(!authorize){
      mkdirSync(layout.data,{recursive:true,mode:0o700});
      unlock=acquireInstance(layout);
    }
    // If a detached host survived its controller, do not repair or add
    // anything to its existing profile before checking both listeners.
    const cold = layout.dataProfile && !authorize;
    const existingHost = cold && existsSync(layout.botHome);
    if(existingHost)await checkColdPorts(layout);
    ensureConfiguration(layout);
    const env=appEnvironment(layout);
    if(cold&&!existingHost)await checkColdPorts(layout);
    return {env,unlock};
  }catch(error){unlock?.();throw error;}
}

export async function main(args=process.argv.slice(2),{startupMs=args.includes('--native-windows')?45000:120000}={}){
  process.umask(0o077);
  const nativeWindows=args.includes('--native-windows');
  const layout=controllerLayout(args);
  if(args.includes('--diagnose')){
    const required={node:layout.node,python:layout.python,keychain:layout.keychain??join(layout.root,'output/bin/siwc-keychain'),web:join(layout.root,'output/bot/web/index.html'),harness:join(layout.root,'engine/harness/apps/cli/lib/bin.js'),vad:join(layout.runtime,'models/silero_vad.onnx')};
    if(nativeWindows)required.workbench=join(layout.root,'output/bot/web/workbench.html');
    if(layout.friendsBeta)delete required.vad;
    const files=Object.fromEntries(Object.entries(required).map(([key,path])=>[key,{path,exists:existsSync(path)}]));
    console.log(JSON.stringify({type:'diagnostic',platform:process.platform,arch:process.arch,node:process.versions.node,
      data:layout.data,dataProfile:layout.dataProfile,port:layout.port,webPort:layout.webPort,ttsPort:layout.ttsPort,files},null,2));
    process.exitCode=Object.values(files).every(item=>item.exists)?0:1;return;
  }
  guardAgainstUpgrade(layout);
  const {env,unlock}=await openSpace(layout,args.includes('--authorize'));
  for(const key of Object.keys(process.env))if(!(key in env))delete process.env[key];Object.assign(process.env,env);
  if(args.includes('--authorize')){
    const {authorizeAccount}=await import('../../services/agent/authorize.mjs');
    const abort=new AbortController();for(const sig of ['SIGINT','SIGTERM'])process.once(sig,()=>abort.abort());
    try{await authorizeAccount([],{port:0,signal:abort.signal});}catch(error){console.error('授权未完成：'+String(error.code||error.message||'authorization_failed').slice(0,200));process.exitCode=1;}
    return;
  }
  const logFile=join(layout.logs,'application.log');
  let closing=false,launchTask=null,stopTask=null,abort=null,ownRuntime=null,ownedBot=null,login=null,lastStatus='',poll=null;
  const redact=value=>{
    let text=String(value).slice(0,4000);
    try{const secret=readJSON(layout.secrets).doubao||{};for(const key of [secret.api_key,secret.tts_api_key])if(key)text=text.replaceAll(key,'[已隐藏]');}catch{}
    return text.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi,'$1[已隐藏]');
  };
  const emit=(type,value={})=>{if(!process.stdout.destroyed)process.stdout.write(JSON.stringify({type,...value})+'\n');};
  const log=value=>{const text=redact(value);appendFileSync(logFile,new Date().toISOString()+' '+text+'\n',{mode:0o600});emit('log',{text});};
  // Imported launch code may write console messages. Keep the controller wire valid JSON.
  console.log=(...values)=>log(values.join(' '));console.error=(...values)=>log(values.join(' '));console.warn=(...values)=>log(values.join(' '));
  process.stdout.on('error',()=>void quit());
  let launchError='',probe=null,misses=0,connectedRuntime=null,startupTimer;
  const setStatus=(state,text,runtimeId)=>{const value=state+text+(runtimeId||'');if(lastStatus===value)return;lastStatus=value;emit('status',{state,text,url:layout.url,runtimeId});};
  const cancelProbe=()=>{probe?.abort();probe=null;misses=0;launchError='';};
  const ready=(h,text=layout.friendsBeta?'服务已就绪，请在工作台使用邀请码连接 Spark。':'服务已就绪；可在对话窗口控制语音。')=>{
    clearTimeout(startupTimer);
    connectedRuntime=h.runtimeId;misses=0;launchError='';
    setStatus('ready',text,connectedRuntime);
  };
  const checkStatus=async()=>{
    // Launch messages, explicit refreshes and the periodic timer share a single probe.
    if(closing||stopTask||probe)return;
    const controller=new AbortController();probe=controller;
    const h=await health(layout,controller.signal);
    if(probe!==controller)return;
    probe=null;
    if(h)ready(h);
    else if(connectedRuntime){
      // Keep the last runtime identity through transient stalls. Only a deliberate
      // stop clears it, so a slow response cannot turn into a fresh window load.
      if(++misses===3)setStatus('unavailable','服务暂时无响应，正在重新连接…',connectedRuntime);
    }
    else if(launchError)setStatus('failed',launchError);
    else if(launchTask)setStatus('starting','正在启动 OpenNova…');
    else setStatus('stopped','服务未启动。');
  };
  async function start(){
    // A retry can arrive before the failed attempt releases voice-launch.lock.
    // Recheck the guards after cleanup so concurrent retries start just one Bot.
    if(stopTask&&launchError){await stopTask;if(connectedRuntime)return;}
    if(launchTask||stopTask||closing)return;
    // Refresh non-secret network preferences only when starting a fresh launch.
    const next=appEnvironment(layout);for(const key of ['OPENNOVA_PROXY','HTTPS_PROXY','HTTP_PROXY','NODE_USE_ENV_PROXY'])delete process.env[key];Object.assign(process.env,next);
    cancelProbe();
    const controller=new AbortController();abort=controller;
    if(!connectedRuntime){
      setStatus('starting','正在启动 OpenNova…');
      // launch() normally stays alive for voice standby. Only the first authenticated
      // /health with this workspace and a runtime ID ends the startup deadline.
      startupTimer=setTimeout(()=>{
        if(abort!==controller||closing||stopTask||connectedRuntime)return;
        void stop(`本地服务启动超时，端口 ${layout.port} 在 ${Math.ceil(startupMs/1000)} 秒内未就绪。请确认升级或备份已结束后重试，或在「设置与诊断」中打开日志，查看 voice/bot.log。`);
      },startupMs);
    }
    launchTask=(async()=>{
      if(nativeWindows&&!['index','workbench'].every(name=>existsSync(join(layout.root,'output/bot/web',name+'.html'))))
        throw Error('安装包缺少工作台或对话页面。');
      const {launch}=await import('../../tools/voice/start.mjs');
      controller.signal.throwIfAborted();
      return launch({voice:false,ui:false,ttsPort:layout.ttsPort??18000},{root:layout.root,env:process.env,signal:controller.signal,input:null,
        onBotStarted:({child,health:startedHealth})=>{ownedBot=child;ownRuntime=startedHealth.runtimeId;},
        log:message=>{log(message);void checkStatus();}});
    })().catch(error=>{
      if(closing||controller.signal.aborted)return;
      if(error.code==='launch_busy')launchError='已有启动或语音会话正在运行，请确认原会话已退出后重试。';
      else if(error.message?.startsWith('Bot 端口已占用'))launchError=`本地端口 ${layout.port} 或 ${layout.webPort} 已占用，服务未就绪。请检查其他实例后重试。`;
      else if(error.message?.startsWith('Bot 启动失败'))launchError=`本地服务未能启动（端口 ${layout.port}）。请重试，或在「设置与诊断」中打开日志，查看 voice/bot.log。`;
      else launchError='启动未完成，请打开设置与诊断查看日志。';
      log('启动未完成：'+error.message);emit('error',{text:launchError});
      lastStatus=''; // The error replaced the native status text. Republish on recovery.
    })
      .finally(()=>{clearTimeout(startupTimer);launchTask=null;void checkStatus();});
  }
  async function stop(startupFailure=''){
    if(stopTask)return stopTask;
    clearTimeout(startupTimer);
    cancelProbe();connectedRuntime=null;
    if(startupFailure){
      launchError=startupFailure;
      setStatus('failed',launchError);log(launchError);
    }
    stopTask=(async()=>{
      if(!startupFailure&&login?.exitCode===null)login.kill('SIGTERM');
      // The voice launcher stops its own not-yet-ready detached group on abort.
      abort?.abort(Error('应用请求停止。'));
      if(launchTask)await Promise.race([launchTask,delay(24000)]);
      // Never send /shutdown to a port that failed the startup health check.
      const h=!startupFailure&&ownedBot&&await health(layout);
      if(ownedBot&&h&&ownRuntime===h.runtimeId){
        await query(layout,'/shutdown').catch(error=>log('服务退出请求未完成：'+error.message));
        for(let i=0;i<40&&await health(layout);i++)await delay(250);
      }
      // The detached process group comes from our own child handle, never a PID file.
      if(ownedBot&&ownedBot.exitCode===null&&ownedBot.signalCode===null&&!ownedBot.spawnError){
        const child=ownedBot;
        try{process.kill(-child.pid,'SIGTERM');}catch(error){if(error.code!=='ESRCH')log('服务进程退出未完成。');}
        for(let i=0;i<20&&child.exitCode===null&&child.signalCode===null;i++)await delay(100);
        if(child.exitCode===null&&child.signalCode===null)try{process.kill(-child.pid,'SIGKILL');}catch{}
      }
      ownedBot=null;ownRuntime=null;
      if(!closing){
        const remaining=await health(layout);
        if(closing)return;
        if(remaining){log('已有实例仍在运行，本窗口没有停止其他实例。');ready(remaining,'已有实例仍在运行。');}
        else if(!startupFailure)setStatus('stopped','本次启动的服务已停止。');
      }
    })();
    try{return await stopTask;}finally{stopTask=null;}
  }
  async function quit(){
    if(closing)return;closing=true;clearInterval(poll);
    try{await stop();}catch(error){log('退出清理：'+error.message);}finally{unlock();process.exit(0);}
  }
  async function open(){
    await start();
    if(nativeWindows){await checkStatus();return;}
    for(let i=0;i<120;i++){
      const h=await health(layout);if(h){
        const {prepareDesktop}=await import('../../tools/desktop/start.mjs');
        const {botSettings}=await import('../../services/bot/settings.mjs');
        await prepareDesktop({config:botSettings(),root:layout.root,health:h,log,env:process.env});return;
      }
      if(!launchTask)throw Error('服务尚未就绪，请查看日志。');await delay(500);
    }
    throw Error('等待服务超时，请查看日志。');
  }
  async function pair(){
    if(!await health(layout))throw Error('请先启动服务，再连接浏览器扩展。');
    const pairing=await query(layout,'/desktop/pair');
    emit('pairing',{url:layout.url,code:pairing.code,expiresAt:pairing.expiresAt,extensionPath:join(layout.root,'extensions/browser')});
  }
  function authorize(){
    if(login?.exitCode===null){emit('error',{text:'登录窗口已打开，请先完成当前授权。'});return;}
    const child=spawn(layout.node,[fileURLToPath(import.meta.url),...args,'--authorize'],{env:process.env,cwd:layout.workspace,stdio:['ignore','pipe','pipe']});login=child;
    for(const stream of [child.stdout,child.stderr]){
      const lines=createInterface({input:stream});lines.on('line',line=>{
        log(line);const match=line.match(/http:\/\/127\.0\.0\.1:\d+\/login\b/);
        if(match)emit('open-url',{url:match[0]});
      });
    }
    child.on('error',()=>emit('error',{text:'无法启动登录程序，请查看应用日志。'}));
    child.on('exit',code=>{if(login===child)login=null;if(!closing)emit(code===0?'notice':'error',{text:code===0?'ChatGPT 授权已就绪，可以开始对话。':'授权未完成；可再次点击登录 ChatGPT。'});});
  }
  const lines=createInterface({input:process.stdin});
  lines.on('line',line=>{void(async()=>{
    if(line.length>20000)throw Error('请求过大。');const message=JSON.parse(line);
    if(layout.friendsBeta&&!['start','open','status','stop','quit'].includes(message.action))
      throw Error('OpenNova Beta 不支持此操作。');
    switch(message.action){
      case 'start':await start();break;
      case 'open':await open();break;
      case 'authorize':authorize();break;
      case 'pair':await pair();break;
      case 'save-settings':emit('settings',saveSettings(layout,message));emit('notice',{text:'设置已保存。已有语音请关闭后再开启；更换代理需停止服务后重新启动。'});break;
      case 'status':emit('settings',settingsSummary(layout));await checkStatus();break;
      case 'stop':await stop();break;
      case 'quit':await quit();break;
      default:throw Error('未知的应用操作。');
    }
  })().catch(error=>emit('error',{text:redact(error.message||'应用操作失败。')}));});
  lines.on('close',()=>void quit());
  for(const sig of ['SIGINT','SIGTERM'])process.once(sig,()=>void quit());
  poll=setInterval(()=>void checkStatus(),2000);poll.unref();
  emit('settings',settingsSummary(layout));emit('paths',{data:layout.data,logs:layout.logs,workspace:layout.workspace});
  if(nativeWindows)await start();
  else setStatus('stopped','准备就绪。先登录 ChatGPT，再启动对话；语音可稍后配置。');
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{
  process.stdout.write(JSON.stringify({type:'error',text:String(error.message||'应用控制器启动失败。').slice(0,500)})+'\n');process.exitCode=1;
});

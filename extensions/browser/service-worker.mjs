import {createCommandRunner,createVideoRunner,reconnectDelay,boundedResult} from './connection.mjs';
import {createWindowManager} from './windows.mjs';
import {createPageAdapter} from './pages.mjs';
import {createVideoSession} from './video-session.mjs';
const defaultBase='http://127.0.0.1:19760';
let socket=null,timer=null,attempt=0,base=defaultBase,state='未配对',connecting=null,generation=0,unpaired=false;
const storage={get:async()=>(await chrome.storage.session.get('commands')).commands||{},set:commands=>chrome.storage.session.set({commands})};
const video=createVideoSession(chrome);
const windows=createWindowManager(chrome,id=>video.ownsTab(id));
let retired=Promise.resolve();
function release(ws){
 if(socket!==ws)return;
 socket=null;
 retired=retired.then(()=>video.close()).catch(()=>{});
}
function disconnect(){
 ++generation;clearTimeout(timer);attempt=0;
 const ws=socket;
 if(ws){release(ws);ws.close();}
}
const pages=createPageAdapter({chrome,windows,publish:(context,activate)=>send({type:'context',context,activate})});
const cancelled=new Set();
async function execute(command){if(cancelled.delete(command.id))return {status:'cancelled'};try{return await pages.execute(command,base,()=>cancelled.has(command.id));}finally{cancelled.delete(command.id);}}
const run=createCommandRunner({storage,execute});
const send=m=>{if(socket?.readyState===WebSocket.OPEN)socket.send(JSON.stringify(m));};
async function connect(){
 if(unpaired||connecting===generation||socket&&[WebSocket.CONNECTING,WebSocket.OPEN].includes(socket.readyState))return;
 const current=connecting=generation;
 try{
  await retired;
  const config=(await chrome.storage.local.get('connection')).connection;
  if(current!==generation||unpaired)return;
  if(!config){state='未配对';return;}base=config.base;state='连接中';
  const ws=new WebSocket(base.replace('http:','ws:')+'/browser/bridge');socket=ws;
  let ready=false,canObserve=false;
  const active=()=>socket===ws&&ws.readyState===WebSocket.OPEN;
  const runVideo=createVideoRunner({video,active:()=>active()&&canObserve});
  ws.onopen=()=>{if(active())ws.send(JSON.stringify({type:'auth',token:config.token,videoObserve:1}));};
  ws.onmessage=async event=>{try{
   if(!active())return;
   if(new TextEncoder().encode(event.data).length>131072)throw Error('packet_too_large');const m=JSON.parse(event.data);
   if(m.type==='ready'&&!ready){ready=true;canObserve=m.videoObserve===1;state='已连接';attempt=0;await pages.refresh();return;}
   if(!ready)throw Error('handshake_required');
   if(m.type==='ping'){send({type:'pong'});return;}
   if(m.type==='cancel'){cancelled.add(m.id);setTimeout(()=>cancelled.delete(m.id),30000);return;}
   if(m.type==='command'){
    const command=m.command;
    let output;
    if(command.method==='video.observe'){
     if(!canObserve)throw Error('video_not_negotiated');
     try{output=await runVideo(command,()=>cancelled.has(command.id));}
     finally{cancelled.delete(command.id);}
    }else output=await run(command);
    if(active())ws.send(JSON.stringify({type:'result',result:boundedResult(output)}));
   }
  }catch{ws.close(1008,'invalid_message');}};
  ws.onerror=()=>{if(socket===ws)state='连接失败，等待重连';};
  ws.onclose=()=>{if(socket!==ws)return;release(ws);state='连接断开，等待重连';clearTimeout(timer);timer=setTimeout(connect,reconnectDelay(attempt++));};
 }finally{if(connecting===current)connecting=null;}
}
function localBase(value){const u=new URL(value);if(u.protocol!=='http:'||u.hostname!=='127.0.0.1'||u.username||u.password||u.pathname!=='/'||u.search||u.hash)throw Error('仅支持本机 127.0.0.1 HTTP 地址');return u.origin;}
chrome.runtime.onMessage.addListener((message,sender,reply)=>{
 if(sender.id===chrome.runtime.id&&message.type==='page-selection'){if(video.ownsTab(sender.tab?.id))return;pages.selection(message,sender).then(()=>reply({ok:true}),()=>reply({ok:false}));return true;}
 // Credentials and local controls are available only to our settings page.
 if(sender.id!==chrome.runtime.id||sender.url!==chrome.runtime.getURL('options.html'))return;
 (async()=>{
  if(message.type==='pair'){
   const started=generation,target=localBase(message.base),response=await fetch(target+'/browser/pair',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:message.code})});
   const r=await response.json();if(!response.ok)throw Error(r.error);
   if(started!==generation)throw Error('pairing_cancelled');
   await chrome.storage.local.set({connection:{base:target,token:r.token}});
   if(started!==generation)throw Error('pairing_cancelled');
   disconnect();unpaired=false;await connect();return {paired:true};
  }
  if(message.type==='unpair'){
   unpaired=true;disconnect();base=defaultBase;state='未配对';
   await chrome.storage.local.set({connection:null});
   await retired;return {paired:false,base,state};
  }
  if(message.type==='reconnect'){disconnect();await connect();}
  if(message.type==='local-command')return run({id:crypto.randomUUID(),method:message.method,args:message.args,deadlineAt:Date.now()+15000});
  return {base,state,binding:await windows.binding(),context:(await chrome.storage.session.get('pageContext')).pageContext};
 })().then(reply,e=>reply({error:e.message}));return true;
});
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(async()=>{await chrome.alarms.create('reconnect',{periodInMinutes:0.5});await connect();});
chrome.alarms.onAlarm.addListener(alarm=>{if(alarm.name==='reconnect')void connect();});
// Observation tabs are scoped to the video session. A toolbar click grants
// activeTab without making that page or its signed URL a normal work reference.
chrome.action.onClicked.addListener(async tab=>{if(video.ownsTab(tab.id))return;try{await windows.bind(tab);await pages.refresh({activate:true});await chrome.action.setBadgeText({text:'ON',tabId:tab.id});}catch{await chrome.runtime.openOptionsPage();}});
chrome.tabs.onActivated.addListener(info=>{if(video.ownsTab(info.tabId))return;void windows.activated(info).then(active=>active&&pages.refresh({activate:true})).catch(()=>{});});
chrome.webNavigation.onCreatedNavigationTarget.addListener(details=>{if(video.ownsTab(details.tabId)||video.ownsTab(details.sourceTabId))return;void windows.createdTarget(details).then(active=>active&&pages.refresh({activate:true})).catch(()=>{});});
chrome.windows.onFocusChanged.addListener(id=>{void windows.focused(id).then(active=>active&&pages.refresh({activate:true})).catch(()=>{});});
chrome.tabs.onRemoved.addListener(tabId=>{if(video.ownsTab(tabId))return;void windows.removed({tabId}).then(changed=>changed&&pages.refresh({activate:true})).catch(()=>{});});
chrome.windows.onRemoved.addListener(windowId=>{void windows.removed({windowId}).then(changed=>changed&&pages.refresh({activate:true})).catch(()=>{});});
chrome.tabs.onUpdated.addListener((tabId,change)=>{if(video.ownsTab(tabId))return;if(change.status==='complete'||change.title)void windows.binding().then(b=>b.workTabId===tabId&&pages.refresh()).catch(()=>{});});
chrome.webNavigation.onBeforeNavigate.addListener(d=>{if(video.ownsTab(d.tabId))return;void pages.navigation({...d,loading:true}).catch(()=>{});});
for(const event of [chrome.webNavigation.onCommitted,chrome.webNavigation.onDOMContentLoaded,chrome.webNavigation.onCompleted])event.addListener(d=>{if(video.ownsTab(d.tabId))return;void pages.navigation({...d,loading:false}).catch(()=>{});});
for(const event of [chrome.webNavigation.onHistoryStateUpdated,chrome.webNavigation.onReferenceFragmentUpdated])event.addListener(d=>{if(video.ownsTab(d.tabId))return;void pages.navigation({...d,loading:false,sameDocument:true}).catch(()=>{});});
chrome.webNavigation.onErrorOccurred.addListener(d=>{if(video.ownsTab(d.tabId))return;void pages.navigation({...d,loading:false,error:true}).catch(()=>{});});
// Extension service workers must register listeners synchronously; no top-level await.
void chrome.storage.local.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'}).then(()=>chrome.alarms.create('reconnect',{periodInMinutes:0.5})).then(connect);

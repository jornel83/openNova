import {connectionKey,permissionKey,discover,localBase,profiles,removeGrants} from './access.mjs';
import {bridgeSession} from './bridge-session.mjs';
import {reconnectDelay} from './connection.mjs';
import {observationSite} from './video-site.mjs';

export function startBridgeWorker(api,{identity,createVideoSession,Socket=WebSocket,request=fetch}){
  const {runtime,storage}=api;
  const rejectedScopes=new Set();
  let current=null,route=null,state='正在查找 OpenNova',retry,attempts=0,epoch=0;
  let queue=Promise.resolve(),retiring=Promise.resolve(),lookup=null;
  const serial=fn=>{
    const task=queue.then(fn);
    queue=task.catch(()=>{});
    return task;
  };
  const validToken=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
  const status=()=>({state,base:route?.base||'',profile:route?.profile,manual:!!(current?.manual&&current.modern),
    ...(current?.ready?current.session.sites?.status():{})});
  function release(){
    clearTimeout(retry);
    const old=current;
    if(!old)return;
    current=null;
    clearTimeout(old.timeout);
    retiring=old.session.end();
    old.ws.close();
  }
  function later(limit=5){
    clearTimeout(retry);
    if(attempts>=limit)return;
    retry=setTimeout(()=>void refresh(),reconnectDelay(attempts++));
    retry.unref?.();
  }
  function attach(config,manual=false){
    const {profile,base,token}=config;
    const ws=new Socket(base.replace('http:','ws:')+'/browser/bridge');
    const link=current={ws,config,ready:false,manual};
    state='连接中';
    const active=()=>current===link&&ws.readyState===Socket.OPEN;
    const send=m=>{if(active())ws.send(JSON.stringify(m));};
    const session=link.session=bridgeSession(api,{config,active,send,createVideoSession});
    link.timeout=setTimeout(()=>{if(current===link)ws.close();},7000);
    link.timeout.unref?.();
    ws.onopen=()=>send({type:'auth',token,videoObserve:1,...(profile?{access:1,profile}:{})});
    ws.onmessage=async event=>{
      if(!active())return;
      try{
        if(typeof event.data!=='string'||new TextEncoder().encode(event.data).length>131072)throw Error();
        const m=JSON.parse(event.data);
        if(m.type==='ready'&&!link.ready){
          clearTimeout(link.timeout);
          link.modern=!!profile&&m.access===1&&m.profile===profile&&m.videoObserve===1;
          link.canObserve=m.videoObserve===1&&(!profile||link.modern);
          link.ready=true;
          state=profile&&!link.modern?'请更新浏览器扩展或重新手动配对':'已连接';
          attempts=0;
          if(!profile||link.modern)await session.start();
          return;
        }
        if(!link.ready)throw Error();
        if(m.type==='ping'){
          send({type:'pong'});
          if(link.modern)await session.sites.report();
        }else if(m.type==='site-request'&&link.modern){
          session.sites.ask(m.site);
        }else if(m.type==='cancel'){
          session.cancel(m.id);
        }else if(m.type==='command'){
          if(profile&&m.command?.method==='video.observe'&&m.command.args?.op==='open'){
            await refresh();
            if(!active())return;
          }
          await session.command(m.command,link.canObserve);
        }else throw Error();
      }catch{if(active())ws.close(4000,'invalid_message');}
    };
    ws.onerror=()=>{if(current===link)state='连接失败';};
    ws.onclose=event=>{
      if(current!==link)return;
      release();
      const rejected=event?.code===1008||['replaced','paired_again','unpaired'].includes(event?.reason);
      if(rejected)rejectedScopes.add(config.scope);
      state=rejected?'配对已失效，请重新手动配对':'连接中断，请确认工作台已启动';
      if(!rejected)later();
    };
  }

  async function pair(base,body){
    const response=await request(base+'/browser/pair',{method:'POST',credentials:'omit',redirect:'error',
      headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(5000)});
    if(!response.ok)throw Error();
    const data=await response.json();
    if(data.version!==1||!validToken(data.token)||data.profile!==undefined&&!profiles.includes(data.profile)||
       body.ticket&&data.profile!==body.profile)throw Error();
    return {base,profile:data.profile,token:data.token,scope:crypto.randomUUID()};
  }
  async function sync(start){
    let found;
    try{found=await discover(api,identity);}
    catch(error){
      // A live, user-paired socket already proved the code. Missing native
      // messaging never justifies replaying that token to a new listener.
      if(current?.manual&&[Socket.CONNECTING,Socket.OPEN].includes(current.ws.readyState))return;
      throw error;
    }
    if(start!==epoch)return;
    const {profile,base,ticket}=found;
    if(route?.profile!==profile||route.base!==base)attempts=0;
    route={profile,base};
    if(current?.config.profile===profile&&current.config.base===base&&!ticket)return;
    release();
    const key=connectionKey(profile);
    const saved=await storage.local.get([key,'connection']);
    if(start!==epoch)return;
    let config=saved[key];
    if(ticket){
      config=await pair(base,{ticket,profile});
      if(start!==epoch)return;
      await storage.local.set({[key]:config,[permissionKey(profile)]:null,
        ...(saved.connection?.base===base?{connection:null}:{})});
    }else if(config===undefined&&saved.connection?.base===base&&validToken(saved.connection.token)){
      // Old unscoped records are never tried at a different listener.
      config={base,profile,token:saved.connection.token,scope:crypto.randomUUID()};
      await storage.local.set({[key]:config,connection:null});
    }
    if(!config||config.profile!==profile||config.base!==base||!validToken(config.token)||!config.scope){
      state='未配对，请在当前工作台点击连接';
      later(2);
      return;
    }
    if(rejectedScopes.has(config.scope)){
      state='配对已失效，请重新手动配对';
      return;
    }
    await retiring;
    if(start===epoch)attach(config);
  }
  function refresh(){
    if(lookup)return lookup;
    const started=epoch;
    lookup=serial(async()=>{
      if(started!==epoch)return;
      try{await sync(started);}
      catch{
        if(started!==epoch)return;
        release();route=null;
        state='未找到当前工作台，请启动 OpenNova 并点击连接';
        later();
      }
    }).finally(()=>{lookup=null;});
    return lookup;
  }
  async function manual(message){
    const start=epoch;
    const base=localBase(message.base);
    if(typeof message.code!=='string'||!/^[a-f0-9]{48}$/.test(message.code))throw Error();
    const found=await discover(api,identity).catch(()=>null);
    if(start!==epoch||found&&found.base!==base)throw Error();
    const config=await pair(base,{code:message.code});
    if(start!==epoch||found&&found.profile!==config.profile)throw Error();
    release();
    const {profile}=config;
    route={profile,base};
    const legacy=(await storage.local.get('connection')).connection;
    if(start!==epoch)throw Error();
    await storage.local.set({[connectionKey(profile)]:config,...(profile?{[permissionKey(profile)]:null}:{}),
      ...(profile&&legacy?.base===base?{connection:null}:{})});
    await retiring;
    if(start!==epoch)throw Error();
    attach(config,true);
    return {paired:true};
  }
  async function control(message){
    if(message.type==='status')return status();
    if(message.type==='pair')return serial(()=>manual(message));
    if(message.type==='unpair'){
      if(message.profile!==undefined&&message.profile!==route?.profile)throw Error();
      ++epoch;
      const profile=route?.profile;
      if(current?.ready&&current.modern&&current.ws.readyState===Socket.OPEN)
        current.ws.send(JSON.stringify({type:'unpair'}));
      release();route=null;state='未配对';
      return serial(async()=>{
        await storage.local.set({[connectionKey(profile)]:null,...(profile?{[permissionKey(profile)]:null}:{})});
        await retiring;
        return {...status(),paired:false};
      });
    }
    if(message.type==='reconnect'){
      if(!current?.manual)release();
      attempts=0;
      await refresh();return status();
    }
    const link=current;
    if(!link?.ready)throw Error();
    if(message.type==='local-command'){
      const result=await link.session.run({id:crypto.randomUUID(),method:message.method,args:message.args,deadlineAt:Date.now()+15000});
      if(current!==link)throw Error();
      return result;
    }
    if(!link.modern)throw Error();
    if(['site-decision','revoke','manual-site'].includes(message.type)){
      await refresh();
      return serial(()=>{
        if(current!==link||message.profile!==link.config.profile)throw Error();
        if(message.type==='manual-site'){
          if(!link.manual||!observationSite(message.site))throw Error();
          link.session.sites.ask(message.site);
          return status();
        }
        return message.type==='revoke'?link.session.sites.revoke(message.site):link.session.sites.decide(message);
      });
    }
    throw Error();
  }

  runtime.onMessage.addListener((message,sender,reply)=>{
    if(sender.id!==runtime.id)return;
    const link=current;
    if(message?.type==='page-selection'){
      if(!link?.ready||link.session.video.ownsTab(sender.tab?.id))return;
      link.session.pages.selection(message,sender).then(()=>reply({ok:current===link}),()=>reply({ok:false}));
      return true;
    }
    if(sender.url!==runtime.getURL('options.html'))return;
    control(message).then(reply,()=>reply({error:'操作未完成，请核对当前空间、配对码或授权请求后重试。'}));
    return true;
  });
  const report=()=>current?.modern&&current.session.sites.report();
  api.permissions?.onRemoved.addListener(({origins})=>serial(async()=>{
    await removeGrants(api,origins);
    await report();
  }));
  api.permissions?.onAdded.addListener(()=>serial(report));
  runtime.onStartup.addListener(refresh);
  runtime.onInstalled.addListener(refresh);
  api.alarms.onAlarm.addListener(alarm=>{if(alarm.name==='reconnect')return refresh();});
  bindEvents(api,()=>current);
  return storage.local.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'}).then(async()=>{
    await storage.session.set({activeScope:null});
    await api.alarms.create('reconnect',{periodInMinutes:0.5});
    await refresh();
  });
}

function bindEvents(api,current){
  // Capture the adapter before any await. A late event cannot target the
  // next socket, even if both profiles happened to use the same tab id.
  const listen=(event,handler)=>event.addListener((...args)=>{
    const link=current();
    if(!link?.ready)return;
    const {video}=link.session;
    const eventData=args[0];
    if(video.ownsTab(eventData?.tabId)||video.ownsTab(eventData?.sourceTabId))return;
    return handler(link.session,...args).catch(()=>{});
  });
  api.action.onClicked.addListener(async tab=>{
    const link=current();
    if(!link?.ready)return api.runtime.openOptionsPage();
    const {video,windows,pages}=link.session;
    if(video.ownsTab(tab.id))return;
    try{
      await windows.bind(tab);
      await pages.refresh({activate:true});
      await api.action.setBadgeText({text:'ON',tabId:tab.id});
    }catch{if(current()===link)await api.runtime.openOptionsPage();}
  });
  const update=fn=>async(session,data)=>{
    if(await fn(session.windows,data,session.video))await session.pages.refresh({activate:true});
  };
  listen(api.tabs.onActivated,update((win,info)=>win.activated(info)));
  listen(api.webNavigation.onCreatedNavigationTarget,update((win,d)=>win.createdTarget(d)));
  listen(api.windows.onFocusChanged,update((win,id)=>win.focused(id)));
  listen(api.tabs.onRemoved,update((win,tabId,v)=>!v.ownsTab(tabId)&&win.removed({tabId})));
  listen(api.windows.onRemoved,update((win,windowId)=>win.removed({windowId})));
  listen(api.tabs.onUpdated,async({video,windows,pages},id,change)=>{
    if(!video.ownsTab(id)&&(change.status==='complete'||change.title)&&(await windows.binding()).workTabId===id)
      await pages.refresh();
  });
  const nav=api.webNavigation;
  const navigate=(event,flags={})=>listen(event,({pages},d)=>pages.navigation({...d,loading:false,...flags}));
  navigate(nav.onBeforeNavigate,{loading:true});
  for(const event of [nav.onCommitted,nav.onDOMContentLoaded,nav.onCompleted])navigate(event);
  for(const event of [nav.onHistoryStateUpdated,nav.onReferenceFragmentUpdated])navigate(event,{sameDocument:true});
  navigate(nav.onErrorOccurred,{error:true});
}

import {createCommandRunner,createVideoRunner,boundedResult} from './connection.mjs';
import {createWindowManager} from './windows.mjs';
import {createPageAdapter} from './pages.mjs';
import {createSiteAccess} from './access.mjs';
import {observationSite,videoHost} from './video-site.mjs';

// Page/window ownership ends with this socket. Only the idempotency journal
// survives a reconnect, and only for the same data space and credential.
export function bridgeSession(api,{config,active,send,createVideoSession}){
  const {profile,base,scope}=config;
  const journal=[profile||'manual',scope,'commands'].join(':');
  const prefix=(profile||'manual')+':'+crypto.randomUUID()+':';
  const check=()=>{if(!active())throw Error('browser_disconnected');};
  const session=api.storage.session;
  const load=async key=>{check();const data=await session.get(key);check();return data[key];};
  const save=async data=>{check();await session.set(data);check();};
  const storage={get:async()=>await load(journal)||{},set:commands=>save({[journal]:commands})};
  const scoped={
    get:async key=>({[key]:await load(prefix+key)}),
    set:data=>save(Object.fromEntries(Object.entries(data).map(([key,value])=>[prefix+key,value]))),
  };
  // Guard delayed operations too, e.g. a read waiting on an old frame lookup.
  const guarded=source=>new Proxy(source,{get(obj,key){
    const value=obj[key];
    return typeof value!=='function'?value:async(...args)=>{check();const result=await value.apply(obj,args);check();return result;};
  }});
  const chrome={tabs:guarded(api.tabs),windows:guarded(api.windows),webNavigation:guarded(api.webNavigation),
    scripting:guarded(api.scripting||{}),storage:{session:scoped},system:api.system};
  let target;
  const video=createVideoSession(api,async host=>active()&&(!profile||host===target&&await sites.allowed(host)));
  const sites=profile?createSiteAccess(api,profile,{active,send,revoked(site){
    if(target===site){target=null;void video.close().catch(()=>{});}
  }}):null;
  const windows=createWindowManager(chrome,id=>video.ownsTab(id));
  const pages=createPageAdapter({chrome,windows,publish:(context,activate)=>send({type:'context',context,activate})});
  const cancelled=new Set();
  const run=createCommandRunner({storage,execute:async command=>{
    if(cancelled.has(command.id))return {status:'cancelled'};
    try{return await pages.execute(command,base,()=>!active()||cancelled.has(command.id));}
    finally{cancelled.delete(command.id);}
  }});
  const runVideo=createVideoRunner({video,active});
  async function observe(command){
    const {args,id}=command;
    if(sites){
      const site=args?.op==='open'?observationSite(videoHost(args.url)):target;
      if(!await sites.allowed(site))return {id,status:'completed',video:{state:'permission'}};
      if(args.op==='open')target=site;
    }
    try{return await runVideo(command,()=>cancelled.has(id));}
    finally{cancelled.delete(id);}
  }
  return {video,pages,windows,sites,run,
    async start(){
      await save({activeScope:prefix});
      if(sites)await sites.report();
    },
    cancel(id){cancelled.add(id);setTimeout(()=>cancelled.delete(id),30000).unref?.();},
    async command(command,canObserve){
      const observing=command.method==='video.observe';
      if(observing&&!canObserve)throw Error('video_not_negotiated');
      const result=observing?await observe(command):await run(command);
      if(active())send({type:'result',result:boundedResult(result)});
    },
    async end(){
      await Promise.allSettled([session.set({activeScope:null}),video.close(),
        session.remove?.([prefix+'binding',prefix+'pageContext'])]);
    }};
}

import {randomBytes} from 'node:crypto';
import {join,resolve} from 'node:path';
import {observationSite} from '../../../extensions/browser/video-site.mjs';

const profiles=new Set(['main','beta','test']);
const fields=(value,keys)=>!!value&&typeof value==='object'&&!Array.isArray(value)&&
  Object.keys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key));
const nonce=()=>randomBytes(32).toString('hex');
const isOpen=ws=>ws?.readyState===1;
// A running Chrome profile may only wake on its next 30-second MV3 alarm.
const wakeWindow=35000;

// Only the launcher's profile and home select an identity. The browser cannot
// choose the listener or a filesystem path. Tests supply a private loopback peer.
function launcher(home){
  const {OPENNOVA_PACKAGED,OPENNOVA_DATA_PROFILE:profile,OPENNOVA_APP_DATA:data,OPENNOVA_BOT_PORT:port}=process.env;
  if(OPENNOVA_PACKAGED!=='1'||!profiles.has(profile))return;
  const valid=!!data&&resolve(home)===join(data,'bot')&&Number(port)==={main:19760,beta:19960,test:20060}[profile];
  return {profile,port:Number(port),valid,
    async identity(){return (await import('../../../extensions/browser/native-id.mjs')).EXTENSION_ID;},
    async prepareBrowserNative(input){return (await import('../../runtime/browser-native.mjs')).prepareBrowserNative(input);}};
}

export function createAccessBroker({home,server,now,native=launcher(home),active,credential,onRevoked}){
  const profile=native?.profile;
  let origin,intent,closed=false,seen=false,unavailable=false;
  const current=()=>intent&&intent.expires>now()?intent:null;
  const connected=()=>isOpen(active())?active():null;
  function base(){
    const address=server.address();
    if(closed||!profiles.has(profile)||native.valid===false||address?.address!=='127.0.0.1'||
       (native.port!==undefined&&address.port!==native.port))throw Error('browser_unavailable');
    return 'http://127.0.0.1:'+address.port;
  }
  async function identity(){
    base();
    const extensionId=native.extensionId??await native.identity();
    if(typeof extensionId!=='string'||!/^[a-p]{32}$/.test(extensionId))throw Error('browser_unavailable');
    origin='chrome-extension://'+extensionId;
    return extensionId;
  }
  function state(site){
    const ws=connected(),request=current();
    if(!profiles.has(profile)||closed||native.valid===false)return 'unavailable';
    if(request?.preparing)return 'connecting';
    if(ws?.sites?.has(observationSite(site)))return 'ready';
    if(unavailable)return 'unavailable';
    if(ws?.access){
      if(!ws.sites)return 'connecting';
      return ws.denied.has(observationSite(site))?'denied':'permission';
    }
    if(ws)return 'legacy';
    if(request&&now()<request.waitUntil)return 'connecting';
    if(credential())return 'disconnected';
    return seen?'offline':'not_installed';
  }
  function prompt(ws){
    const request=current();
    if(!request||request.preparing||!ws?.access||!ws.sites||!isOpen(ws))return;
    intent=null;
    if(!ws.sites.has(observationSite(request.site)))
      ws.send(JSON.stringify({type:'site-request',site:request.site}));
  }
  async function browserAccess(input){
    if(!fields(input,['action','site'])||!['status','connect','install'].includes(input.action)||!observationSite(input.site))
      throw Error('invalid_browser_access');
    const {action,site}=input;
    const result=()=>({state:state(site),site});
    if(action==='status')return result();
    if(action==='connect'&&state(site)==='ready')return result();
    const previous=current();
    if(previous?.preparing)return result();
    if(previous?.ticket&&now()<previous.ticketUntil){
      // Keep a ticket already in flight bound to the original click.
      if(action==='install'&&previous.action!=='install'){
        previous.action='install';
        try{
          const prepared=await native.prepareBrowserNative({profile,action,site});
          if(prepared?.ok!==true)throw Error();
        }catch{return {state:'unavailable',site};}
      }
      return result();
    }
    if(previous?.action===action&&previous.site===site&&now()<previous.waitUntil&&
       !(previous.ticket&&previous.ticketUntil<=now()))return result();
    unavailable=false;
    const request=intent={site,action,preparing:true,expires:now()+60000,
      gate:Promise.withResolvers()};
    try{
      await identity();
      if(current()!==request)return result();
      const prepared=await native.prepareBrowserNative({profile,action,site});
      if(current()!==request)return result();
      if(prepared?.ok!==true)throw Error('browser_unavailable');
      request.preparing=false;
      request.waitUntil=now()+wakeWindow;
      prompt(connected());
    }catch{
      if(intent===request){intent=null;unavailable=true;return {state:'unavailable',site};}
    }finally{request.gate.resolve();}
    return result();
  }
  async function discover(body){
    if(!fields(body,['version','action','profile','extensionId'])||body.version!==1||body.action!=='discover'||
       body.profile!==profile||body.extensionId!==await identity())throw Error('invalid_browser_identity');
    const reply={version:1,profile,base:base()};
    seen=true;
    const request=current();
    if(request?.preparing){
      // Chrome can wake before /usr/bin/open exits. Stay inside the native
      // host's timeout, and recheck ownership after both success and failure.
      let timer;
      try{await Promise.race([request.gate.promise,new Promise(done=>{timer=setTimeout(done,1400);})]);}
      finally{clearTimeout(timer);}
    }
    if(!request||current()!==request||request.preparing)return reply;
    // All Chrome profiles have the same extension id. Only the holder of an
    // existing credential can resume. A different profile needs a manual code.
    if(!credential()&&!connected()&&!request.issued){
      request.issued=true;
      request.ticket=nonce();
      request.ticketUntil=Math.min(request.expires,now()+30000);
      reply.ticket=request.ticket;
    }
    return {...reply,site:request.site};
  }
  function redeem(body,from){
    const request=current();
    if(credential()||connected()||!fields(body,['ticket','profile'])||!request?.ticket||request.ticketUntil<=now()||body.profile!==profile||
       from!==origin||body.ticket!==request.ticket)return false;
    request.ticket=null;
    return true;
  }
  function authenticate(ws,message,from){
    ws.access=!!(profile&&message.access===1&&message.profile===profile&&ws.videoObserve&&
      credential()?.profile===profile&&credential().origin===from);
    if(ws.access){seen=true;unavailable=false;}
  }
  function report(ws,message){
    const valid=list=>Array.isArray(list)&&list.length<=32&&list.every(site=>observationSite(site)===site);
    if(!ws.access||ws!==connected()||!fields(message,['type','granted','denied'])||
       !valid(message.granted)||!valid(message.denied)||message.denied.some(site=>message.granted.includes(site)))
      throw Error('invalid_site_status');
    const old=ws.sites;
    ws.sites=new Set(message.granted);
    ws.denied=new Set(message.denied);
    if(ws.sites.size)unavailable=false;
    if(old)for(const site of old)if(!ws.sites.has(site))onRevoked(site);
    prompt(ws);
  }
  return {profile,browserAccess,discover,redeem,authenticate,report,
    canUpgrade:from=>seen&&origin===from,
    async manualProfile(from){
      if(!profile)return;
      try{await identity();if(origin===from)return profile;}catch{}
    },
    reset(){intent?.gate.resolve();intent=null;},
    close(){closed=true;intent?.gate.resolve();intent=null;}};
}

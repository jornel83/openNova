import {observationSite} from './video-site.mjs';

export const profiles=['main','beta','test'];
export const connectionKey=profile=>profile?'connection:'+profile:'connection';
export const permissionKey=profile=>'siteAccess:'+profile;
export function localBase(value){
  if(typeof value!=='string'||!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(value))throw Error('invalid_base');
  const url=new URL(value);
  if(!url.port||Number(url.port)<1024)throw Error('invalid_base');
  return url.origin;
}
export async function discover(api,{EXTENSION_ID,NATIVE_HOST}){
  if(api.runtime.id!==EXTENSION_ID)throw Error('extension_identity');
  const reply=await api.runtime.sendNativeMessage(NATIVE_HOST,{version:1,action:'discover'});
  if(reply?.version!==1||!profiles.includes(reply.profile)||Object.keys(reply).some(k=>!['version','profile','base','site','ticket'].includes(k))||
    reply.base!==localBase(reply.base)||'site' in reply&&!observationSite(reply.site)||
    'ticket' in reply&&(!reply.site||typeof reply.ticket!=='string'||!/^[a-f0-9]{64}$/.test(reply.ticket)))
    throw Error('invalid_discovery');
  return reply;
}

// The browser permission itself is global to Chrome. A separate local grant
// is required for each OpenNova data space, even if Chrome already has access.
export function createSiteAccess(api,profile,{active,send,revoked}){
  const key=permissionKey(profile);
  let granted=new Set(),denied=new Set(),prompt=null,revision=0;
  const contains=async site=>await api.permissions.contains({origins:['https://'+site+'/*']}).catch(()=>false);
  async function report(){
    const request=++revision;
    const saved=(await api.storage.local.get(key))[key]||{};
    const valid=sites=>Array.isArray(sites)?sites.filter(site=>observationSite(site)===site):[];
    const checked=await Promise.all(valid(saved.granted).map(async site=>await contains(site)?site:null));
    if(!active()||revision!==request)return;
    const previous=granted;
    granted=new Set(checked.filter(Boolean));
    denied=new Set(valid(saved.denied).filter(site=>!granted.has(site)));
    for(const site of previous)if(!granted.has(site))revoked(site);
    send({type:'site-status',granted:[...granted],denied:[...denied]});
  }
  function ask(site){
    const target=observationSite(site);
    if(!target||!active()||granted.has(target))return;
    prompt={site,target,id:crypto.randomUUID(),until:Date.now()+60000};
    void api.storage.session.set({approvalRevision:prompt.id}).catch(()=>{});
    void api.runtime.openOptionsPage().catch(()=>{});
  }
  const pending=()=>active()&&prompt?.until>Date.now()?prompt:null;
  async function decide({id,site,allow}){
    const request=pending();
    if(!request||id!==request.id||site!==request.target||typeof allow!=='boolean')throw Error('expired_request');
    const approved=allow&&await contains(site);
    if(pending()!==request)throw Error('expired_request');
    prompt=null;
    const yes=new Set(granted),no=new Set(denied);
    if(approved){yes.add(site);no.delete(site);}
    else{no.add(site);yes.delete(site);}
    await api.storage.local.set({[key]:{granted:[...yes],denied:[...no]}});
    await report();
    return {approved};
  }
  async function revoke(site){
    if(!active()||!granted.delete(site))throw Error('expired_request');
    revoked(site);
    await api.storage.local.set({[key]:{granted:[...granted],denied:[...denied]}});
    await report();
    return {approved:false};
  }
  return {report,ask,decide,revoke,status:()=>({prompt:pending(),granted:[...granted]}),
    async allowed(site){
      if(!site||!granted.has(site)||!active())return false;
      if(!await contains(site)){await report();return false;}
      return active()&&granted.has(site);
    }};
}

// Serialize permission removals across all spaces. A later grant in another
// space must not reactivate a revoked consent when the first one reconnects.
export async function removeGrants(api,origins){
  if(!Array.isArray(origins)||!origins.length)return;
  const removed=new Set(origins);
  for(const profile of profiles){
    const key=permissionKey(profile),saved=(await api.storage.local.get(key))[key];
    if(!saved?.granted?.length)continue;
    const keep=[];
    for(const site of saved.granted){
      const origin='https://'+site+'/*';
      if(!removed.has(origin)&&await api.permissions.contains({origins:[origin]}).catch(()=>false))keep.push(site);
    }
    if(keep.length!==saved.granted.length)await api.storage.local.set({[key]:{...saved,granted:keep}});
  }
}

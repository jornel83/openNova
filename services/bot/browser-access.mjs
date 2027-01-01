// Shared by WebApi and the host. These are the exact hosts supported by
// extensions/browser/video-site.mjs, never a URL, a wildcard or a suffix match.
const sites=new Set([
  ...['xiaohongshu.com','douyin.com','bilibili.com','kuaishou.com','youtube.com']
    .flatMap(host=>[host,'www.'+host,'m.'+host]),
  ...['xhslink.com','v.douyin.com','b23.tv','v.kuaishou.com','youtu.be']
    .flatMap(host=>[host,'www.'+host]),
]);
const actions=new Set(['status','enableRead','disableRead','connect','install']);
const states=new Set(['not_installed','disconnected','connecting','permission','denied','ready','legacy','offline','unavailable']);

export function browserAccessRequest(body){
  if(!body||typeof body!=='object'||Array.isArray(body)||!Object.hasOwn(body,'action')||
     Reflect.ownKeys(body).some(k=>k!=='action'&&k!=='site'))throw Error('invalid_browser_access');
  const action=body.action,site=Object.hasOwn(body,'site')?body.site:undefined;
  const needsSite=action==='connect'||action==='install';
  if(!actions.has(action)||(site===undefined?needsSite:!sites.has(site)))
    throw Error('invalid_browser_access');
  return site===undefined?{action}:{action,site};
}

export async function browserAccessControl(body,{access,setRead,desktop}){
  const {action,site}=browserAccessRequest(body);
  const change=action==='enableRead'||action==='disableRead';
  if(change){
    try{setRead(action==='enableRead');}catch{throw Error('browser_read_save_failed');}
  }
  const {read,search}=access();
  if(change&&read!==(action==='enableRead'))throw Error('browser_read_save_failed');
  if(!read||!site)return {read,search,state:read?'readable':'disabled',...(site?{site}:{})};
  // A status probe never opens Chrome. Granting link reads does not grant
  // extension access, even if a video link is already in the draft.
  let state='unavailable';
  try{
    const reply=await desktop()?.browserAccess?.({action:action==='enableRead'?'status':action,site});
    if(states.has(reply?.state)&&(reply.site===undefined||reply.site===site))state=reply.state;
  }catch{ /* Do not relay extension errors or native binding details. */ }
  if(!access().read)return {read:false,search,site,state:'disabled'};
  return {read,search,site,state};
}

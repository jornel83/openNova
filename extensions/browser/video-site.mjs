// Keep the list narrow: ordinary articles, profiles, feeds and search-result
// grids are never a reason to open Chrome or sample an unrelated player.
const sites=[
  ['xiaohongshu.com','xhslink.com',/^\/(?:explore|discovery\/item|search_result)\/([\w-]+)\/?$/u],
  ['douyin.com','v.douyin.com',/^\/(?:share\/)?video\/(\d+)\/?$/u],
  ['bilibili.com','b23.tv',/^\/video\/((?:BV|av)[\w]+)\/?$/iu],
  ['kuaishou.com','v.kuaishou.com',/^\/(?:short-video|photo)\/([\w-]+)\/?$/u],
  ['youtube.com','youtu.be',/^\/shorts\/([\w-]+)\/?$/u],
];
// Short links are only navigated. The isolated player script runs on the
// destination, so request that exact HTTPS origin, never a wildcard.
const targets=new Map();
for(const [site,short] of sites){
  for(const host of [site,'www.'+site,'m.'+site])targets.set(host,host);
  for(const host of [short,'www.'+short])targets.set(host,'www.'+site);
}
export const observationSite=host=>targets.get(host);
export function secureVideoUrl(input){
  if(typeof input!=='string'||!/^https?:\/\//iu.test(input)||!canObserveVideo(input))return;
  const url=new URL(input);
  if(observationSite(url.hostname))return input.replace(/^http:/iu,'https:');
}
export function videoHost(input){
  const url=secureVideoUrl(input);
  if(url)return new URL(url).hostname;
}
function route(input){
  if(typeof input!=='string'||!URL.canParse(input))return;
  const url=new URL(input);
  if(!['https:','http:'].includes(url.protocol)||url.port||url.username||url.password)return;
  const {hostname:host,pathname:path}=url;
  for(const [site,short,pattern] of sites){
    if([short,'www.'+short].includes(host)&&/^\/(?:[\w-]+\/)*[\w-]+\/?$/u.test(path)){
      if(short==='youtu.be')return {site,id:path.split('/')[1]};
      return {site,short:true};
    }
    if(![site,'www.'+site,'m.'+site].includes(host))continue;
    let id=pattern.exec(path)?.[1];
    if(site==='youtube.com'&&path==='/watch')id=url.searchParams.get('v');
    if(id&&/^[\w-]+$/u.test(id))return {site,id};
  }
}
export const canObserveVideo=input=>!!route(input);

export function browserPolicy(input){
  const start=route(input);
  if(!start)throw Error('unsupported');
  let id=start.id;
  function classify(value,top=true){
    if(!URL.canParse(value))return;
    const url=new URL(value);
    if(url.protocol!=='https:'||url.username||url.password||url.port)return;
    const same=url.hostname===start.site||url.hostname.endsWith('.'+start.site);
    if(!top)return same?'child':undefined;
    if(same&&/^\/(?:website-login|login|signin|captcha|challenge|verify)(?:\/|$)/iu.test(url.pathname))return 'login';
    const next=route(value);
    if(next?.site!==start.site)return;
    if(next.short&&!id)return 'short';
    if(!next.id||id&&next.id!==id)return;
    if(!id)id=next.id;
    return 'target';
  }
  return classify;
}

import ipaddr from 'ipaddr.js';
import {canObserveVideo} from '../../../extensions/browser/video-site.mjs';

// Separate a sharing link from an idea before it can become a title or search query.
// Keep it byte-for-byte intact for the verified reader. Never expand a short URL here.
const address=/https?:\/\/[^\s<>"'，。；！？）】]+/giu;
// Rich-text shares may include a Markdown destination with escaped ampersands.
const markdown=/\[([^\]\n\r]*)\]\((https?:\/\/(?:\\[&()]|[^\s<>"'\\()])+)\)/iu;
export function linkedIdea(value){
  const match=markdown.exec(value);
  const raw=match?match[2].replace(/\\([&()])/gu,'$1'):value.match(address)?.[0]?.replace(/[),.;!]+$/u,'');
  if(!raw||raw.length>2048)return;
  let ref;
  try{ref=new URL(raw);}catch{return;}
  if(ref.username||ref.password)return;
  const topic=match?value.replace(match[0],()=>ideaTitle(match[1])):value.replace(raw,'');
  return {url:raw,host:ref.hostname,topic:topic.trim()};
}
export function ideaTitle(value){
  return value.replace(address,' ').replace(/\s+/gu,' ').trim();
}

// Only the host's explicit reader gets the complete link. Do not resolve
// short links or let URL normalization turn credentials or a port into a grant.
export function researchLink(input){
  const raw=input.trim();
  if(!raw)return {};
  const authority=/^https?:\/\/([^/?#]+)/iu.exec(raw)?.[1];
  if(!authority||raw.length>2048||/[\s\\\u0000-\u001f\u007f]/u.test(raw)||/[@%]/u.test(authority))
    return {invalid:true};
  try{
    const url=new URL(raw),host=url.hostname,ip=host.replace(/^\[|\]$/gu,'');
    if(url.href.length>2048||url.username||url.password||url.port||
      /(?:^|\.)(?:localhost|local|lan|internal|home\.arpa)\.?$/iu.test(host)||
      (!host.includes('.')&&!host.includes(':'))||ipaddr.isValid(ip)&&ipaddr.process(ip).range()!=='unicast')
      return {invalid:true};
    if(canObserveVideo(raw)){
      // The extension opens shared HTTP links as HTTPS. Permissions are
      // scoped to that exact hostname, including the short-link host.
      if(authority.toLowerCase()!==host)return {invalid:true};
      return {site:host};
    }
    return {};
  }catch{return {invalid:true};}
}

// No second URL or detached share token may be sent as a topic or project name.
export function extraLink(value){
  return /https?:[\/\\]|\b(?:xsec_token|access_token|api[_-]?key|signature|token)\s*=/iu.test(value);
}

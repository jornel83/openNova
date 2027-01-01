/** Shared packaged-app policy. Never read shell proxy variables or mutate process.env here. */
import {execFileSync} from 'node:child_process';
import {isIP} from 'node:net';

// http(s).request accepts IPv4 ranges, fetch only literal IPs. The dynamic
// dispatch layer must handle literal private IPs independently for fetch.
const local=['localhost','127.0.0.1','[::1]','::1','.localhost','.local','agent-gpu','ts.net','.ts.net',
  '127.0.0.0-127.255.255.255','100.64.0.0-100.127.255.255','10.0.0.0-10.255.255.255',
  '172.16.0.0-172.31.255.255','192.168.0.0-192.168.255.255','169.254.0.0-169.254.255.255'];
const invalid='代理需要有效的 HTTP/HTTPS 地址，不能包含账号、密码、路径、查询或片段。';
const unavailable='无法读取 macOS 系统代理，请检查系统网络设置，或选择直接连接或手动配置。';
const modes=new Set(['system','direct','manual']);
export function proxyMode(app={}){
  if(app?.proxyMode===undefined)return typeof app?.proxy==='string'&&app.proxy.trim()?'manual':'system';
  if(!modes.has(app.proxyMode))throw Error('请选择有效的网络代理模式。');
  return app.proxyMode;
}

function validHost(name){
  return !!isIP(name)||name.length<=253&&name.replace(/\.$/,'').split('.').every(
    part=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part));
}

export function manualProxy(value){
  if(typeof value!=='string'||!value.trim())throw Error('手动配置需要填写 HTTP/HTTPS 代理地址。');
  if(value.length>2048||/[\x00-\x1f\x7f]/.test(value))throw Error(invalid);
  const text=value.trim();
  if(!/^https?:\/\/(?:\[[\da-f:._]+\]|[a-z\d.-]+)(?::[1-9]\d{0,4})?\/?$/i.test(text))throw Error(invalid);
  let url;
  try{url=new URL(text);}catch{throw Error(invalid);}
  if(!validHost(url.hostname.replace(/^\[|\]$/g,'')))throw Error(invalid);
  return url.origin;
}

function readMacProxy(){
  if(process.platform!=='darwin')return '<dictionary> {\n}';
  return execFileSync('/usr/sbin/scutil',['--proxy'],{
    env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LC_ALL:'C'},encoding:'utf8',
    stdio:['ignore','pipe','ignore'],timeout:1500,maxBuffer:256*1024,
  });
}

// Ignore per-interface dictionaries (__SCOPED__) and values like PAC URLs.
// Only top-level selectors and individual entries in ExceptionsList are relevant.
function systemOptions(raw){
  const config=Object.create(null),exceptions=[],stack=[];
  if(raw&&typeof raw==='object'&&!Array.isArray(raw)){
    const {ExceptionsList=[],...values}=raw;
    for(const [key,value] of Object.entries(values))config[key]=String(value);
    if(!Array.isArray(ExceptionsList))throw Error(unavailable);
    return {config,exceptions:ExceptionsList};
  }
  let root=false;
  for(const row of raw.split(/\r?\n/)){
    const line=row.trim();
    if(!line)continue;
    if(line==='}'){
      if(!stack.length)throw Error(unavailable);
      stack.pop();continue;
    }
    if(!stack.length){
      if(root||line!=='<dictionary> {')throw Error(unavailable);
      stack.push('root');root=true;continue;
    }
    const match=/^([^\s]+)\s+:\s*(.*)$/.exec(line);
    if(!match)throw Error(unavailable);
    const [,key,value]=match;
    if(/^<(?:dictionary|array)> \{$/.test(value)){stack.push(key);continue;}
    if(stack.length===1&&/^(?:(?:HTTP|HTTPS)(?:Enable|Proxy|Port|User|Password)|SOCKSEnable|ProxyAuto(?:Config|Discovery)Enable)$/.test(key)){
      if(key in config)throw Error(unavailable);
      config[key]=value;
    }else if(stack.length===2&&stack[1]==='ExceptionsList'&&/^\d+$/.test(key))exceptions.push(value);
  }
  if(!root||stack.length)throw Error(unavailable);
  return {config,exceptions};
}

function systemAddress(config,prefix){
  const enabled=config[prefix+'Enable'];
  if(enabled===undefined||enabled==='0')return;
  if(enabled!=='1'||config[prefix+'User']||config[prefix+'Password'])throw Error(invalid);
  const host=config[prefix+'Proxy'],port=config[prefix+'Port'];
  if(!host||!port||!/^[1-9]\d{0,4}$/.test(port)||!validHost(host.replace(/^\[|\]$/g,'')))throw Error(invalid);
  // macOS HTTPSProxy is the HTTP CONNECT proxy for HTTPS destinations.
  return manualProxy('http://'+(isIP(host)===6?'['+host+']':host)+':'+port);
}

// macOS may shorten a subnet to e.g. 169.254/16. Translate to the range
// notation understood by Node's agents and the packaged fetch dispatcher.
function ipv4Range(value){
  const parts=value.split('/');
  if(parts.length!==2||!/^(?:[0-9]|[12][0-9]|3[0-2])$/.test(parts[1]))return;
  const fields=parts[0].split('.');
  if(fields.length>4||fields.length*8<Number(parts[1]))return;
  while(fields.length<4)fields.push('0');
  if(isIP(fields.join('.'))!==4)return;
  const count=2**(32-Number(parts[1]));
  const network=Math.floor(fields.reduce((n,x)=>n*256+Number(x),0)/count)*count;
  const ip=n=>[24,16,8,0].map(shift=>(n>>>shift)&255).join('.');
  return count===1?ip(network):ip(network)+'-'+ip(network+count-1);
}
function exceptionEntry(input){
  const value=input.toLowerCase();
  if(value==='*')return value;
  if(value.includes('/'))return ipv4Range(value);
  if(/^[a-f0-9:.]+$/.test(value)&&isIP(value)===6)return [value,'['+value+']'];
  const match=/^(\*?\.|)([a-z0-9.-]+|\[[0-9a-f:.]+\])(?::([1-9]\d{0,4}))?$/.exec(value);
  if(!match||Number(match[3])>65535||!validHost(match[2].replace(/^\[|\]$/g,'')))return;
  return (match[1]?'.':'')+match[2]+(match[3]?':'+match[3]:'');
}

function bypassesLogin(entry){
  const host=entry.replace(/:443$/,'').replace(/^\./,'');
  return host==='*'||host==='auth.openai.com'||'auth.openai.com'.endsWith('.'+host);
}

export function resolveProxy(settings,{readSystem=readMacProxy}={}){
  const env={NO_PROXY:local.join(',')};
  const app=settings?.app;
  let mode,proxy,http,https,exceptions=[];
  try{
    mode=proxyMode(app);
    if(mode==='direct')return {env,route:'直接连接'};
    if(mode==='manual'){
      proxy=manualProxy(app.proxy);
      http=https=proxy;
    }else{
      const parsed=systemOptions(readSystem()),options=parsed.config;
      http=systemAddress(options,'HTTP');
      https=systemAddress(options,'HTTPS');
      if(!http&&!https){
        if(options.ProxyAutoConfigEnable==='1'||options.ProxyAutoDiscoveryEnable==='1')
          return {env,warning:'暂不支持系统 PAC 或自动发现代理，请手动配置 HTTP/HTTPS 代理或选择直接连接。'};
        if(options.SOCKSEnable==='1')return {env,warning:'暂不支持系统 SOCKS 代理，请手动配置 HTTP/HTTPS 代理或选择直接连接。'};
        return {env,route:'系统未启用代理，直接连接'};
      }
      exceptions=parsed.exceptions.flatMap(exceptionEntry).filter(Boolean);
    }
  }catch{
    return {env,warning:mode==='manual'?invalid:mode==='system'?unavailable:'网络代理模式无效，请重新选择。'};
  }
  if(exceptions.includes('*'))return {env,route:'系统例外规则，直接连接'};
  env.NO_PROXY=[...new Set([...local,...exceptions])].join(',');
  if(http)env.HTTP_PROXY=http;
  if(https)env.HTTPS_PROXY=https;
  if(proxy)env.OPENNOVA_PROXY=proxy;
  env.NODE_USE_ENV_PROXY='1';
  // Node's fetch uses HTTP_PROXY for both protocols when HTTPS_PROXY is absent.
  const route=proxy?'手动代理':exceptions.some(bypassesLogin)?'系统例外规则，直接连接':
    https?'系统 HTTPS 代理':'系统 HTTP 代理';
  return {env,route};
}

export function proxyEnvironment(settings,options){
  return resolveProxy(settings,options).env;
}

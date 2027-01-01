import {closeSync,constants,existsSync,fstatSync,lstatSync,openSync,readFileSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {basename,dirname,isAbsolute,join} from 'node:path';
import {fileURLToPath} from 'node:url';
export const WEB_LIMITS=Object.freeze({searchCalls:2,fetchCalls:3,modelCalls:6,searchMs:15000,fetchMs:10000,webMs:45000,requestMs:90000});
const read=file=>existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{};
function checkWebFlags(web){
  if(!web||typeof web!=='object'||Array.isArray(web))throw Error();
  for(const key of ['enabled','readUserLinks']){
    if(web[key]!==undefined&&typeof web[key]!=='boolean')throw Error();
  }
}

// Mirror the signed launcher's folders without loading the account configuration.
const profileFolders=new Map([
  ['main','OpenNova Workbench Candidate'],['beta','OpenNova Beta'],['test','OpenNova Test'],
]);

// Only the explicitly submitted link workflow consumes this preference. Never
// derive Agent tools, search eligibility or credentials from it.
function userLinkSettings({env=process.env,configFile=env.OPENNOVA_CONFIG}={}){
  if(!isAbsolute(configFile))throw Error();
  if(env.OPENNOVA_PACKAGED==='1'||env.OPENNOVA_DATA_PROFILE!==undefined){
    const root=env.OPENNOVA_APP_DATA,profile=env.OPENNOVA_DATA_PROFILE;
    if(!profileFolders.has(profile)||!isAbsolute(root)||
       configFile!==join(root,'config','voice.local.json')||!lstatSync(root).isDirectory())throw Error();
    for(const [id,folder] of profileFolders){
      if(id!==profile&&basename(root).toLowerCase()===folder.toLowerCase())throw Error();
    }
  }
  if(!lstatSync(dirname(configFile)).isDirectory())throw Error();
  const fd=openSync(configFile,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=fstatSync(fd);
    if(!stat.isFile()||stat.nlink!==1)throw Error();
    const config=JSON.parse(readFileSync(fd,'utf8'));
    if(!config||typeof config!=='object'||Array.isArray(config))throw Error();
    if(config.web===undefined)config.web={};
    checkWebFlags(config.web);
    return {configFile,config,stat};
  }finally{closeSync(fd);}
}

export function loadUserLinkRead(options){
  try{
    const {config:{web}}=userLinkSettings(options);
    // A legacy false might represent a deliberate opt-out.
    return web.readUserLinks??web.enabled??true;
  }catch{return false;}
}

export function saveUserLinkRead(enabled,options){
  try{
    if(typeof enabled!=='boolean')throw Error();
    const {configFile,config,stat}=userLinkSettings(options);
    if(config.web.readUserLinks===enabled)return enabled;
    config.web.readUserLinks=enabled;
    const temp=configFile+'.'+randomUUID()+'.tmp';
    try{
      writeFileSync(temp,JSON.stringify(config,null,2)+'\n',{flag:'wx',mode:0o600});
      // A concurrent native settings save replaces the file. Do not overwrite it.
      const current=lstatSync(configFile);
      if(current.ino!==stat.ino||current.dev!==stat.dev||current.mtimeMs!==stat.mtimeMs)throw Error();
      renameSync(temp,configFile);
    }finally{rmSync(temp,{force:true});}
    return enabled;
  }catch{throw Error('invalid_web_configuration');}
}

export function loadWebConfig({env=process.env,enabled,configFile=env.OPENNOVA_CONFIG||fileURLToPath(new URL('../../config/voice.local.json',import.meta.url)),secretsFile=env.OPENNOVA_SECRETS_FILE||fileURLToPath(new URL('../../config/secrets.local.json',import.meta.url))}={}) {
  let web,secret,limits,provider;
  try {
    web=read(configFile).web??{};
    checkWebFlags(web);
    if(Object.keys(web).some(k=>!['enabled','provider','limits','readUserLinks'].includes(k)))throw Error();
    provider=web.provider??'exa';
    if(!['exa','deepseek'].includes(provider))throw Error();
    limits={...WEB_LIMITS};
    if(web.limits!==undefined) {
      if(!web.limits||Array.isArray(web.limits)||typeof web.limits!=='object')throw Error();
      for(const [k,v] of Object.entries(web.limits)) {
        if(!(k in limits)||!Number.isInteger(v)||v<1||v>WEB_LIMITS[k])throw Error();limits[k]=v;
      }
    }
    enabled=enabled??web.enabled??false;
    // The disabled mode never needs to parse the secrets file.
    secret=enabled?(env[provider==='deepseek'?'DEEPSEEK_API_KEY':'EXA_API_KEY'] || read(secretsFile).web?.[`${provider}_api_key`] || ''):'';
    if(typeof secret!=='string')throw Error();
  }catch {throw Error('invalid_web_configuration');}
  if(enabled&&!secret.trim())throw Error(provider==='deepseek'?'deepseek_api_key_missing':'web_api_key_missing');
  return {enabled,provider,apiKey:secret.trim(),limits};
}
export function childEnvironment(env,web) {
  const result=Object.fromEntries(Object.entries(env).filter(([key])=>!/KEY|TOKEN|SECRET|PASSWORD/i.test(key)));
  if(web?.enabled) {
    result[web.provider==='deepseek'?'DEEPSEEK_API_KEY':'EXA_API_KEY']=web.apiKey;
    result.OPENNOVA_WEB_PROVIDER=web.provider==='deepseek'?'deepseek-official':'exa';
  }
  return result;
}

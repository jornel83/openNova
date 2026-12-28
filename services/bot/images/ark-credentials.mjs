import {createHash,randomUUID} from 'node:crypto';
import {constants,closeSync,fsyncSync,fstatSync,lstatSync,mkdirSync,openSync,readSync,realpathSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename,dirname,join,resolve,sep} from 'node:path';
import {ROOT} from '../../runtime/sources.mjs';
import {sparkApiControl} from './spark-api.mjs';

export const mediaCredentialRoutes=['media-credentials','media-credential-save','media-credential-clear','media-credential-check'];

const maxBytes=16_384;
const result=status=>({configured:status==='configured',status});
const tokenIsValid=key=>typeof key==='string'&&key.length>0&&Buffer.byteLength(key)<=maxBytes&&!/[\s\u0000-\u001f\u007f]/u.test(key);

export function absoluteArkPath(path,home){
  return path.startsWith('~/')?join(home,path.slice(2)):resolve(path);
}

function existingEntry(path){
  return lstatSync(path,{throwIfNoEntry:false});
}

function canonicalPath(path){
  if(existingEntry(path))return realpathSync(path);
  return join(canonicalPath(dirname(path)),basename(path));
}

function checkLocation(file){
  const path=canonicalPath(file);
  if(path===ROOT||path.startsWith(ROOT+sep))throw Error('invalid_location');
}

function fileStatus(file,includeKey=false){
  const info=existingEntry(file);
  if(!info)return result('missing');
  if(!info.isFile())return result('invalid');
  checkLocation(file);
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=fstatSync(fd);
    if(!stat.isFile()||stat.uid!==process.getuid()||(stat.mode&0o077)||stat.size>maxBytes)return result('invalid');
    const bytes=Buffer.alloc(maxBytes+1);
    const length=readSync(fd,bytes,0,bytes.length,0);
    if(length>maxBytes)return result('invalid');
    const key=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,length)).trim();
    if(!tokenIsValid(key))return result('invalid');
    return includeKey?{key}:result('configured');
  }finally{closeSync(fd);}
}

// Only server-side consumers can read the key. Each workbench has its own files.
function workbenchCredentials(home,filename,env,variable){
  const file=join(realpathSync(home),'credentials',filename);
  function inspect(includeKey){
    const key=env[variable]?.trim();
    if(key){
      if(!tokenIsValid(key))return result('invalid');
      return includeKey?{key}:result('configured');
    }
    try{
      if(canonicalPath(dirname(file))!==dirname(file))return result('invalid');
      return fileStatus(file,includeKey);
    }catch{return result('invalid');}
  }
  function control(body={}){
    const {action,apiKey}=body;
    const managed=Boolean(env[variable]?.trim());
    if(!Object.keys(body).length)return {...inspect(false),managed};
    if(managed||!['set','clear'].includes(action)||Object.keys(body).some(k=>!['action','apiKey'].includes(k)))
      throw Error('invalid_media_credential');
    const key=typeof apiKey==='string'?apiKey.trim():'';
    if(action==='set'&&!tokenIsValid(key))throw Error('invalid_media_credential');
    try{
      if(canonicalPath(dirname(file))!==dirname(file))throw Error('invalid_location');
      if(action==='set')saveFile(file,key);
      else if(existingEntry(file)){
        checkLocation(dirname(file));
        unlinkSync(file);
      }
    }catch{throw Error('media_credential_save_failed');}
    return {...inspect(false),managed};
  }
  return {read:()=>inspect(true).key,control};
}

export function minimaxCredentials(home,env=process.env){
  const {read,control}=workbenchCredentials(home,'minimax-image.key',env,'MINIMAX_API_KEY');
  return {read,control(body){
    const {configured,managed}=control(body);
    return {cloud:configured,managed};
  }};
}

export function bailianCredentials(home,env=process.env){
  try{return workbenchCredentials(home,'bailian.key',env,'DASHSCOPE_API_KEY');}
  catch{throw Error('bailian_credentials_unavailable');}
}

// This is a read-only workspace permission lookup, never a generation probe.
async function checkBailian(credentials,fetchImpl){
  const key=credentials.read();
  if(!key)return {...credentials.control(),check:'missing'};
  const url='https://dashscope.aliyuncs.com/api/v1/models/permissions?name=happywan&authorization_scope=AUTHORIZED&action=INFERENCE';
  let outcome={check:'unavailable'};
  try{
    const response=await fetchImpl(url,{
      method:'GET',redirect:'error',signal:AbortSignal.timeout(10_000),
      headers:{Authorization:'Bearer '+key},
    });
    if(!response.ok){
      if(response.status===401)outcome={check:'unauthorized'};
      else if(response.status===403)outcome={check:'forbidden'};
      await response.body?.cancel();
    }else{
      const data=await response.json();
      const rows=data?.output?.permissions;
      if(!data?.code&&data?.success!==false&&Array.isArray(rows)){
        const permitted=model=>rows.some(row=>row?.model===model&&row.permissions?.inference===true);
        outcome={check:'ok',permissions:{happywan:permitted('happywan'),'happywan-prime':permitted('happywan-prime')}};
      }
    }
  }catch{
    // Transport errors and provider messages can include private request data.
  }
  if(credentials.read()!==key)outcome={check:'changed'};
  return {...credentials.control(),...outcome};
}

function saveFile(file,key){
  const directory=dirname(file);
  checkLocation(file);
  mkdirSync(directory,{recursive:true,mode:0o700});
  const existing=existingEntry(file);
  if(existing&&(!existing.isFile()||existing.uid!==process.getuid()))throw Error('invalid_location');
  const temp=join(directory,'.ark-key-'+randomUUID()+'.tmp');
  const fd=openSync(temp,'wx',0o600);
  try{
    try{
      writeFileSync(fd,key);
      fsyncSync(fd);
    }finally{closeSync(fd);}
    renameSync(temp,file);
  }finally{
    try{unlinkSync(temp);}catch(error){if(error.code!=='ENOENT')throw error;}
  }
}

// Keep the executor's explicit-file precedence even if an override is invalid.
function imageCredential(env,includeKey=false){
  const config=join(env.HOME||homedir(),'.config','opennova');
  const imageFile=env.OPENNOVA_IMAGE_ARK_KEY_FILE?absoluteArkPath(env.OPENNOVA_IMAGE_ARK_KEY_FILE,env.HOME||homedir()):join(config,'ark-image-gif.key');
  try{
    if(env.OPENNOVA_IMAGE_ARK_KEY_FILE||existingEntry(imageFile))return fileStatus(imageFile,includeKey);
    if(env.OPENNOVA_ARK_KEY_FILE)return fileStatus(absoluteArkPath(env.OPENNOVA_ARK_KEY_FILE,env.HOME||homedir()),includeKey);
    const key=env.ARK_API_KEY?.trim();
    if(key)return tokenIsValid(key)?(includeKey?{key}:result('configured')):result('invalid');
    return fileStatus(join(config,'ark.key'),includeKey);
  }catch{return result('invalid');}
}

export function arkImageIdentity(env=process.env){
  const {key}=imageCredential(env,true);
  return key?createHash('sha256').update('opennova-image-ark\0').update(key).digest('hex'):null;
}

export function mediaCredentialControl(path,body={},env=process.env,workbenchHome=env.OPENNOVA_BOT_HOME,fetchImpl=fetch){
  if(body?.provider==='spark')return sparkApiControl(path,body,workbenchHome);
  if(body?.provider==='bailian'){
    const saving=path==='/media-credential-save';
    if(Object.keys(body).some(k=>k!=='provider'&&!(saving&&k==='apiKey')))throw Error('invalid_media_credential');
    const credentials=bailianCredentials(workbenchHome,env);
    if(path==='/media-credentials')return credentials.control();
    if(saving)return credentials.control({action:'set',apiKey:body.apiKey});
    if(path==='/media-credential-clear')return credentials.control({action:'clear'});
    if(path==='/media-credential-check')return checkBailian(credentials,fetchImpl);
    throw Error('unknown_route');
  }
  const home=env.HOME||homedir();
  const config=join(home,'.config','opennova');
  const imageFile=env.OPENNOVA_IMAGE_ARK_KEY_FILE?absoluteArkPath(env.OPENNOVA_IMAGE_ARK_KEY_FILE,home):join(config,'ark-image-gif.key');
  if(path==='/media-credential-save'){
    const key=typeof body?.apiKey==='string'?body.apiKey.trim():'';
    if(!tokenIsValid(key)||Object.keys(body).some(field=>field!=='apiKey'))throw Error('invalid_media_credential');
    try{saveFile(imageFile,key);}catch{throw Error('media_credential_save_failed');}
    return result('configured');
  }
  if(path!=='/media-credentials')throw Error('unknown_route');
  if(Object.keys(body).length)throw Error('invalid_request');
  return imageCredential(env);
}

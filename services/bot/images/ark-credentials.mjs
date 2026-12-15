import {randomUUID} from 'node:crypto';
import {constants,closeSync,fsyncSync,fstatSync,lstatSync,mkdirSync,openSync,readSync,realpathSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename,dirname,join,resolve,sep} from 'node:path';
import {ROOT} from '../../runtime/sources.mjs';

export const mediaCredentialRoutes=['media-credentials','media-credential-save'];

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

function fileStatus(file){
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
    return result(tokenIsValid(key)?'configured':'invalid');
  }finally{closeSync(fd);}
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

export function mediaCredentialControl(path,body={},env=process.env){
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
  try{
    // Match the image executor's precedence, including invalid explicit files.
    if(env.OPENNOVA_IMAGE_ARK_KEY_FILE||existingEntry(imageFile))return fileStatus(imageFile);
    if(env.OPENNOVA_ARK_KEY_FILE)return fileStatus(absoluteArkPath(env.OPENNOVA_ARK_KEY_FILE,home));
    const envKey=env.ARK_API_KEY?.trim();
    if(envKey)return result(tokenIsValid(envKey)?'configured':'invalid');
    return fileStatus(join(config,'ark.key'));
  }catch{return result('invalid');}
}

import {CHAT_IMAGE_MAX_COUNT} from '../chat-image-spec.mjs';
import {sensitiveBrief} from '../images/social-image-spec.mjs';
import {isChatImage} from './workbench-attachments.mjs';

// An interrupted browser upload has no assistant message yet. Store only
// encrypted text and a verified prefix of already staged image IDs for a day.
// No bytes, filenames, paths, server scopes or credentials are persisted.
const prefix='opennova:interrupted-photo:v1:';
const lifetime=24*3600*1000;
const safeText=t=>typeof t==='string'&&t.length<=4000&&!sensitiveBrief.test(t)&&
  !/(?:密码|口令|密钥|验证码|私钥|cookie|access[_-]?token|-----BEGIN |\beyJ[a-z0-9_-]{10,}\.)/iu.test(t);
const sha=s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const valid=r=>r&&/^img-[a-f0-9]{64}$/.test(r.imageId)&&sha(r.sha256);
const encode=bytes=>btoa(String.fromCharCode(...new Uint8Array(bytes)));
const decode=value=>Uint8Array.from(atob(value),c=>c.charCodeAt(0));
const hex=bytes=>Array.from(new Uint8Array(bytes),v=>v.toString(16).padStart(2,'0')).join('');
const keyFor=scope=>crypto.subtle.importKey('raw',Uint8Array.from(scope.match(/../g),h=>parseInt(h,16)),'AES-GCM',false,['encrypt','decrypt']);
const params=(id,expires,iv)=>({name:'AES-GCM',iv,additionalData:new TextEncoder().encode(JSON.stringify([id,expires]))});

export async function getUploadScope(api,id){
  try{
    const {uploadScope}=await api.call('project-detail',{projectId:id,uploadDraft:true});
    if(sha(uploadScope))return uploadScope;
  }catch{}
}
export function clearUploadDraft(id){
  try{window.localStorage.removeItem(prefix+id);}catch{}
}
export function pendingUploadDraft(id){
  try{
    const storage=window.localStorage,now=Date.now();
    let result;
    for(let i=storage.length-1;i>=0;i--){
      const key=storage.key(i);
      if(!key?.startsWith(prefix))continue;
      let v;
      try{v=JSON.parse(storage.getItem(key));}catch{}
      if(!Number.isSafeInteger(v?.expires)||v.expires<=now||v.expires>now+lifetime||
          typeof v.data!=='string'||v.data.length>40000||typeof v.iv!=='string'||v.iv.length!==16)storage.removeItem(key);
      else if(key===prefix+id)result=v;
    }
    return result;
  }catch{}
}
export async function saveUploadDraft(id,scope,{text,images,uploaded},live){
  if(!sha(scope)||!safeText(text)||!images?.length||images.length>CHAT_IMAGE_MAX_COUNT||!images.every(isChatImage))return;
  try{
    const refs=[];
    for(const file of images){
      const ref=uploaded?.get(file);
      if(ref?.projectId!==id||!valid(ref))break;
      refs.push({imageId:ref.imageId,sha256:ref.sha256});
    }
    const payload=JSON.stringify({text,count:images.length,refs});
    const expires=Date.now()+lifetime,iv=crypto.getRandomValues(new Uint8Array(12));
    const data=await crypto.subtle.encrypt(params(id,expires,iv),await keyFor(scope),new TextEncoder().encode(payload));
    if(live())window.localStorage.setItem(prefix+id,JSON.stringify({expires,iv:encode(iv),data:encode(data)}));
  }catch{}
}
export async function readUploadDraft(id,scope){
  const saved=pendingUploadDraft(id);
  if(!saved||!sha(scope))return;
  try{
    const {iv,data,expires}=saved;
    const plain=await crypto.subtle.decrypt(params(id,expires,decode(iv)),await keyFor(scope),decode(data));
    const v=JSON.parse(new TextDecoder().decode(plain));
    if(safeText(v.text)&&Number.isInteger(v.count)&&v.count>=1&&v.count<=CHAT_IMAGE_MAX_COUNT&&
       Array.isArray(v.refs)&&v.refs.length<=v.count&&v.refs.every(valid))return {...v,scope,expires};
  }catch{}
}
export async function restoreUploadDraft(api,id,live){
  const scope=await getUploadScope(api,id);
  const v=await readUploadDraft(id,scope);
  if(!v||!live())return;
  const images=[],uploaded=new WeakMap();
  for(const ref of v.refs){
    if(!live())return;
    try{
      const blob=await api.call('project-chat-image-preview',{projectId:id,id:ref.imageId});
      if(!isChatImage(blob)||hex(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer()))!==ref.sha256)break;
      const file=new File([blob],'已上传图片'+(images.length+1)+'.'+blob.type.split('/')[1],{type:blob.type});
      images.push(file);
      uploaded.set(file,{projectId:id,...ref});
    }catch{break;}
  }
  if(live()&&v.expires>Date.now()&&scope===await getUploadScope(api,id)&&live())
    return {text:v.text,images,uploaded,requiredImages:v.count,uploadScope:scope};
}

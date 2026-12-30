/** The workbench host owns Spark credentials. Never put them in a tool envelope. */
import {randomUUID} from 'node:crypto';
import {closeSync,constants,fstatSync,fsyncSync,lstatSync,mkdirSync,openSync,readFileSync,realpathSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {request as httpsRequest} from 'node:https';
import {join,sep} from 'node:path';
import {ROOT} from '../../runtime/sources.mjs';
import {sparkImageModel} from './providers.mjs';
import {h3Advertised} from './h3-native.mjs';
import {sparkVeda} from '../aesthetic-video-models.mjs';
import {accessProfile,accessRequest,accessResult,ownerBinding} from './spark-access.mjs';
import {activateGuest,unsealGuest} from './spark-funnel.mjs';
import {sparkPrivateHost,sparkFunnelHost,sparkBetaConsentVersion} from '../spark-invite.mjs';
import {friendsBeta} from '../friends-beta.mjs';

export const sparkMusicModel='ace-music-v1-flash';
const supported=[sparkImageModel,sparkVeda.id,sparkMusicModel];

function endpointOf(value){
  if(typeof value!=='string'||!sparkPrivateHost.test(value.trim()))throw Error('spark_api_invalid_endpoint');
  return value.trim().toLowerCase().replace(/\/$/,'');
}
function validToken(value){return typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);}
function identity({instanceId,userId}){
  if(typeof instanceId!=='string'||!/^[a-f0-9]{32}$/.test(instanceId)||
      typeof userId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(userId))throw Error('spark_api_invalid_response');
  return {instanceId,userId};
}
const entry=path=>lstatSync(path,{throwIfNoEntry:false});
function location(home){
  const dir=join(realpathSync(home),'credentials'),file=join(dir,'spark-api.json');
  const parent=entry(dir);
  if(dir.startsWith(ROOT+sep)||parent&&(!parent.isDirectory()||parent.uid!==process.getuid()||(parent.mode&0o022)))
    throw Error('spark_api_config_invalid');
  return {dir,file};
}
function load(home,crypt){
  const {file}=location(home),info=entry(file);
  // Only a never-configured owner profile uses the legacy transport by default.
  if(!info)return null;
  if(!info.isFile())throw Error('spark_api_config_invalid');
  const fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=fstatSync(fd);
    if(!stat.isFile()||stat.uid!==process.getuid()||stat.mode&0o077||stat.size>4096||stat.nlink!==1)
      throw Error('spark_api_config_invalid');
    const value=JSON.parse(readFileSync(fd,'utf8'));
    if(value?.sealedGuest!==undefined)return unsealGuest(value,crypt);
    if(value?.disabled===true){
      if(Object.keys(value).length===1)return {disabled:true};
      if(Object.keys(value).length===2&&value.guest===true)return {disabled:true,guest:true};
      throw Error('spark_api_config_invalid');
    }
    if(friendsBeta||!validToken(value?.token)||value.userId===value.token||Object.keys(value).length!==4)
      throw Error('spark_api_config_invalid');
    return {endpoint:endpointOf(value.endpoint),token:value.token,...identity(value)};
  }finally{closeSync(fd);}
}
function store(home,value){
  try{
    const {dir,file}=location(home);
    mkdirSync(dir,{recursive:true,mode:0o700});
    const previous=entry(file);
    if(previous&&(!previous.isFile()||previous.uid!==process.getuid()))throw Error();
    const temp=join(dir,'.spark-api-'+randomUUID());
    const fd=openSync(temp,'wx',0o600);
    try{
      try{writeFileSync(fd,JSON.stringify(value)+'\n');fsyncSync(fd);}finally{closeSync(fd);}
      renameSync(temp,file);
    }catch(error){try{unlinkSync(temp);}catch{}throw error;}
  }catch{throw Error('media_credential_save_failed');}
}

function sparkConnectionRecord(home,crypt){
  try{return load(home,crypt);}catch(error){
    if(error.message==='spark_api_keychain')throw error;
    throw Error('spark_api_config_invalid');
  }
}
export function sparkConnection(home,crypt){
  const value=sparkConnectionRecord(home,crypt);
  if(value?.pending)throw Error('spark_api_invite_uncertain');
  if(value?.disabled||friendsBeta&&!value)throw Error('spark_api_disconnected');
  return value;
}
export {sparkConnection as sparkImageConnection};

// Disconnection must not let a guest resume historical jobs over SSH.
export function sparkGuestOnly(home,crypt){
  if(friendsBeta)return true;
  if(!home)return false;
  try{
    const value=load(home,crypt);
    // Unknown legacy account IDs have no authority over owner SSH receipts.
    return value?.guest===true||Boolean(value?.pending||value?.userId&&value.userId!=='owner');
  }catch{return true;}
}

// An explicit disconnect or a damaged profile must not re-enable SSH options.
// Model pickers do not need to read a credential.
export function hasSparkApiProfile(home){
  if(friendsBeta)return true;
  if(!home)return false;
  try{return !!entry(location(home).file);}catch{return true;}
}

const limited=new Set(['quota_daily','quota_video_daily','duration_limit','queue_full','upload_limit','upload_rate']);
const knownFailures=new Set(['spark_api_unauthorized','spark_api_forbidden','spark_api_rate_limited',
  'unsupported_spark_image_size',
  ...Array.from(limited,code=>'spark_api_'+code),'spark_api_access_conflict','spark_api_access_invalid',
  'spark_api_invalid_response','spark_api_unavailable','spark_api_certificate_error','spark_api_missing','spark_api_invite_invalid',
  'spark_api_conflict','spark_api_expired','spark_api_storage_full','spark_music_output_invalid']);
async function readReply(response,limit){
  const chunks=[];
  let bytes=0;
  for await(const chunk of response){
    bytes+=chunk.length;
    if(bytes>limit)throw Error('spark_api_invalid_response');
    chunks.push(chunk);
  }
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw Error('spark_api_invalid_response');}
}
export async function exchangeSpark(connection,path,{signal,request=httpsRequest,payload,offset,consume,accept='audio/wav'}){
  const body=payload===undefined?undefined:Buffer.from(JSON.stringify(payload));
  const managing=path==='/v1/access',activating=path==='/v1/activate';
  const funnel=sparkFunnelHost.test(connection.endpoint);
  if(friendsBeta&&!funnel)throw Error('spark_api_forbidden');
  if(activating&&(!funnel||connection.token||!body)||funnel&&managing)throw Error('spark_api_forbidden');
  if(!activating&&!validToken(connection.token))throw Error('spark_api_invalid_token');
  const headers={Accept:consume?accept:'application/json'};
  if(!activating)headers.Authorization='Bearer '+connection.token;
  if(body)Object.assign(headers,{'Content-Type':'application/json','Content-Length':body.length});
  if(offset)headers.Range='bytes='+offset+'-';
  let response;
  try{
    // One direct TLS connection. Never follow redirects, use global proxy settings or forward error bodies.
    response=await new Promise((resolve,reject)=>{
      const method=body?(managing||activating?'POST':'PUT'):'GET';
      const req=request(connection.endpoint+path,{method,agent:false,rejectUnauthorized:true,signal,headers},resolve);
      req.on('error',reject);
      req.end(body);
    });
    const expected=body&&!managing&&!activating?202:offset?206:200;
    if(activating&&[400,401,403,409,410].includes(response.statusCode))throw Error('spark_api_invite_invalid');
    if(response.statusCode===422&&payload?.model===sparkImageModel&&payload.size&&path.startsWith('/v1/jobs/h3-image-')){
      const detail=await readReply(response,1024).catch(()=>null);
      if(detail?.error==='unsupported_h3_size')throw Error('unsupported_spark_image_size');
    }
    if(response.statusCode===429){
      // Only locally defined codes qualify. Never include raw provider messages.
      const detail=await readReply(response,1024).catch(()=>null);
      throw Error(limited.has(detail?.error)?'spark_api_'+detail.error:'spark_api_rate_limited');
    }
    if(managing&&response.statusCode===409)throw Error('spark_api_access_conflict');
    if(managing&&response.statusCode===400)throw Error('spark_api_access_invalid');
    if(response.statusCode!==expected)throw Error(({401:'spark_api_unauthorized',403:'spark_api_forbidden',
      404:'spark_api_missing',409:'spark_api_conflict',410:'spark_api_expired',
      507:'spark_api_storage_full'})[response.statusCode]||'spark_api_unavailable');
    if(consume)return await consume(response);
    return await readReply(response,managing?256*1024:65536);
  }catch(error){
    if(knownFailures.has(error.message))throw Error(error.message);
    if(/CERT|SELF_SIGNED|VERIFY_LEAF|ERR_TLS/.test(error.code))throw Error('spark_api_certificate_error');
    throw Error('spark_api_unavailable');
  }finally{response?.destroy();}
}
const readSpark=(connection,path,signal,request)=>exchangeSpark(connection,path,{signal,request});
function queue(data){
  const {queued,running}=data??{};
  if(!Number.isSafeInteger(queued)||queued<0||![0,1].includes(running))throw Error('spark_api_invalid_response');
  return {queued,running};
}

export async function sparkReadiness(connection,signal,request=httpsRequest){
  const data=await readSpark(connection,'/v1/readiness',signal,request);
  const {availableKiB,someAvg10,fullAvg10}=data??{};
  if(!Number.isSafeInteger(availableKiB)||availableKiB<0||![someAvg10,fullAvg10].every(Number.isFinite)||
      fullAvg10<0||someAvg10<fullAvg10||someAvg10>100)throw Error('spark_api_invalid_response');
  return {availableKiB,someAvg10,fullAvg10};
}

function profileSummary(value){
  if(value?.invalid)return {configured:false,status:'invalid'};
  if(!value||value.disabled)return {configured:false,status:value?'disconnected':'missing'};
  if(value.pending)return {configured:false,status:'pending',channel:'funnel',endpoint:value.endpoint};
  return {configured:true,status:'configured',endpoint:value.endpoint,...(sparkFunnelHost.test(value.endpoint)?{channel:'funnel'}:{})};
}
function summary(value){
  const result=profileSummary(value);
  return friendsBeta?{...result,friendsBeta:true}:result;
}
function checkBetaModels(data){
  if(!friendsBeta)return;
  if(data?.role!=='guest')throw Error('spark_api_identity_changed');
  if(!Array.isArray(data.models))throw Error('spark_api_invalid_response');
  if(!data.models.includes(sparkImageModel))throw Error('spark_api_beta_image_missing');
  if(!data.models.includes(sparkVeda.id))throw Error('spark_api_beta_video_missing');
  if(!data.models.includes(sparkMusicModel))throw Error('spark_api_beta_music_missing');
}
function capabilities(data,connection){
  if(data?.version!==1||!Array.isArray(data.models))throw Error('spark_api_invalid_response');
  const models=supported.filter(id=>data.models.includes(id));
  if(!models.length)throw Error('spark_api_forbidden');
  const result={...queue(data),models,...accessProfile(data,connection)};
  const h3Image=models.includes(sparkImageModel)&&h3Advertised(data);
  if(h3Image)result.h3Image=h3Image;
  if(models.includes(sparkVeda.id)){
    if(data.vedaMemoryGiB!==64)throw Error('spark_api_invalid_response');
    result.vedaMemoryGiB=data.vedaMemoryGiB;
  }
  return result;
}
// Never cache admission across accounts, deployments or separate candidates.
export async function sparkH3Image(home,{signal,request=httpsRequest,crypt}={}){
  const connection=sparkConnection(home,crypt);
  if(!connection)throw Error('spark_api_disconnected');
  const timeout=AbortSignal.timeout(10000);
  const data=await readSpark(connection,'/v1/capabilities',signal?AbortSignal.any([signal,timeout]):timeout,request);
  signal?.throwIfAborted();
  if(JSON.stringify(sparkConnection(home,crypt))!==JSON.stringify(connection))throw Error('spark_api_settings_changed');
  if(data?.instanceId!==connection.instanceId||data.userId!==connection.userId)throw Error('spark_api_identity_changed');
  const profile=capabilities(data,connection);
  if(!profile.models.includes(sparkImageModel))throw Error('spark_api_forbidden');
  if(!profile.h3Image)throw Error('spark_image_capabilities_unavailable');
  return profile.h3Image;
}
const activations=new Set();
async function activateProfile(home,inviteCode,request,crypt){
  const {file}=location(home);
  if(activations.has(file))throw Error('spark_api_settings_changed');
  activations.add(file);
  try{
    const result=await activateGuest(inviteCode,{
      crypt,read:()=>sparkConnectionRecord(home,crypt),save:value=>store(home,value),
      activate:(endpoint,payload)=>exchangeSpark({endpoint},'/v1/activate',{request,signal:AbortSignal.timeout(15000),payload}),
      probe:async connection=>{
        const data=await readSpark(connection,'/v1/capabilities',AbortSignal.timeout(15000),request);
        const binding=identity(data??{});
        checkBetaModels(data);
        return {...capabilities(data,{...binding,endpoint:connection.endpoint}),...binding,...summary(connection)};
      },
    });
    const {instanceId,userId,...profile}=result;
    return {...profile,check:'ok'};
  }finally{activations.delete(file);}
}
export async function sparkApiControl(path,body,home,request=httpsRequest,crypt){
  const save=path==='/media-credential-save',check=path==='/media-credential-check';
  if(save&&body?.provider==='spark'&&Object.hasOwn(body,'inviteCode')){
    if(friendsBeta&&body.consentVersion!==sparkBetaConsentVersion)throw Error('spark_api_consent_required');
    if(Object.keys(body).length!==(friendsBeta?3:2))throw Error('invalid_media_credential');
    return activateProfile(home,body.inviteCode,request,crypt);
  }
  if(friendsBeta&&(save||body?.endpoint!==undefined||body?.token!==undefined))throw Error('spark_api_forbidden');
  if(body?.provider!=='spark'||Object.keys(body).some(k=>k!=='provider'&&
      !((save||check)&&['endpoint','token'].includes(k))))throw Error('invalid_media_credential');
  if(path==='/media-credential-clear'){
    // Remember an explicit disconnect even across restart. Never silently switch back to SSH.
    const value=sparkGuestOnly(home,crypt)?{disabled:true,guest:true}:{disabled:true};
    store(home,value);
    return summary(value);
  }
  let previous;
  try{previous=load(home,crypt);}catch{previous={invalid:true};}
  if(path==='/media-credentials')return summary(previous);
  if(!save&&!check)throw Error('unknown_route');
  if(previous?.pending)throw Error('spark_api_invite_uncertain');
  const funnel=sparkFunnelHost.test(previous?.endpoint);
  if(friendsBeta&&!funnel)throw Error('spark_api_disconnected');
  if(funnel&&(!check||body.token!==undefined||body.endpoint!==undefined&&body.endpoint!==previous.endpoint))
    throw Error('spark_api_invite_disconnect');
  const endpoint=funnel?previous.endpoint:endpointOf(body.endpoint??previous?.endpoint);
  const reuse=body.token===undefined&&previous?.endpoint===endpoint;
  const token=reuse?previous.token:typeof body.token==='string'?body.token.trim():'';
  if(!validToken(token))throw Error('spark_api_invalid_token');
  const next={endpoint,token};
  const data=await readSpark(next,'/v1/capabilities',AbortSignal.timeout(10000),request);
  Object.assign(next,identity(data??{}));
  if(next.userId===token)throw Error('spark_api_invalid_response');
  if(reuse&&(previous.userId!==next.userId||previous.instanceId!==next.instanceId))throw Error('spark_api_identity_changed');
  checkBetaModels(data);
  const result=capabilities(data,next);
  // A stale probe must not bring a disconnected profile back online.
  let current;
  try{current=load(home,crypt);}catch{current={invalid:true};}
  if(JSON.stringify(previous)!==JSON.stringify(current))throw Error('spark_api_settings_changed');
  if(save)store(home,next);
  if(result.role==='owner'&&(save||reuse))result.binding=ownerBinding(next);
  return {...summary(save?next:previous?.invalid?null:previous),...result,check:'ok'};
}

export async function sparkAccessControl(body,home,request=httpsRequest){
  if(friendsBeta)throw Error('spark_api_owner_required');
  const owner=sparkConnection(home);
  if(owner?.userId!=='owner')throw Error('spark_api_owner_required');
  if(body?.binding!==ownerBinding(owner))throw Error('spark_api_settings_changed');
  const operation=accessRequest(body,supported);
  const signal=AbortSignal.timeout(15000);
  const data=await readSpark(owner,'/v1/capabilities',signal,request);
  if(data?.instanceId!==owner.instanceId||data.userId!==owner.userId)throw Error('spark_api_identity_changed');
  const profile=capabilities(data,owner);
  if(profile.role!=='owner')throw Error('spark_api_owner_required');
  if(operation.payload?.action==='batchCodes'&&
     (profile.models.length!==supported.length||data.models.length!==supported.length))throw Error('spark_api_forbidden');
  if(operation.payload?.models?.some(id=>!profile.models.includes(id)))throw Error('spark_api_forbidden');
  function unchanged(){
    if(JSON.stringify(sparkConnection(home))!==JSON.stringify(owner))throw Error('spark_api_settings_changed');
  }
  unchanged();
  if(operation.payload?.quota?.daily===null){
    // Only an existing beta grant can be switched back to unlimited. Never trust
    // a caller-supplied flag. Spark checks the same revision inside its transaction.
    const current=await readSpark(owner,'/v1/access',signal,request);
    unchanged();
    const {members}=accessResult(current,{},supported,owner);
    const member=members.find(m=>m.id===operation.payload.id);
    if(member?.revision!==operation.payload.revision)throw Error('spark_api_access_conflict');
    if(!member.beta)throw Error('spark_api_access_invalid');
  }
  try{
    const result=await exchangeSpark(owner,'/v1/access',{signal,request,payload:operation.payload});
    unchanged();
    return accessResult(result,operation,supported,owner);
  }catch(error){
    // A lost reply may have granted access. Never retry a privileged change.
    if(operation.payload&&['spark_api_unavailable','spark_api_invalid_response','spark_api_settings_changed',
      'spark_api_disconnected','spark_api_config_invalid'].includes(error.message))throw Error('spark_api_access_uncertain');
    throw error;
  }
}

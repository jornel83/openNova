/** Wire boundary for invited Spark users. Only fresh guest credentials leave this module. */
import {createHash,randomBytes} from 'node:crypto';
import {parseSparkInvite,sparkFunnelHost,sparkPrivateHost} from '../spark-invite.mjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const randomId=()=>randomBytes(16).toString('hex');
const guestId=id=>typeof id==='string'&&/^guest_[a-f0-9]{32}$/.test(id);
const deviceId=id=>typeof id==='string'&&/^[a-f0-9]{32}$/.test(id);
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const fields=(value,keys)=>object(value)&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
const integer=(n,low=0,high=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(n)&&n>=low&&n<=high;
const revision=n=>integer(n,1,2147483647);
const timestamp=n=>integer(n,1,253402300799);
function validExpiry(value){
  const now=Math.floor(Date.now()/1000);
  return integer(value,now+1,now+366*86400);
}
const label=value=>typeof value==='string'&&value!==''&&value===value.trim()&&[...value].length<=40&&
  !/[\p{C}\p{Z}]/u.test(value.replaceAll(' ',''));
const models=(values,supported)=>Array.isArray(values)&&values.length>0&&values.length<=supported.length&&
  new Set(values).size===values.length&&values.every(id=>supported.includes(id));
const limits=['daily','active','storageMiB','uploadMiBPerMinute'];
const betaQuota={daily:null,active:1,storageMiB:256,uploadMiBPerMinute:60};
const validQuota=(q,beta)=>object(q)&&(integer(q.daily,1,1000)||beta===true&&q.daily===null)&&integer(q.active,1,16)&&
  integer(q.storageMiB,32,2048)&&integer(q.uploadMiBPerMinute,1,1024);

function expect(value){
  if(!value)throw Error('spark_api_invalid_response');
}
function input(value){
  if(!value)throw Error('spark_api_access_invalid');
}
function allowances({quota,usage,expiresAt,beta},funnel){
  expect(beta===undefined||beta===true&&funnel);
  // A reduced limit may temporarily be below actual usage.
  expect(validQuota(quota,beta)&&timestamp(expiresAt)&&object(usage)&&
    integer(usage.daily)&&integer(usage.active)&&integer(usage.storageMiB));
  return {...(beta?{beta:true}:{}),quota:Object.fromEntries(limits.map(k=>[k,quota[k]])),
    usage:{daily:usage.daily,active:usage.active,storageMiB:usage.storageMiB},expiresAt};
}

// This is a stale-form guard based on public identity, never a token fingerprint.
export const ownerBinding=({endpoint,instanceId,userId})=>hash(JSON.stringify([endpoint,instanceId,userId]));
export function accessProfile(data,connection){
  if(data.role===undefined){
    expect(!connection.userId.startsWith('guest_'));
    return {}; // Earlier servers cannot manage invitations.
  }
  if(data.role==='owner'){
    expect(connection.userId==='owner');
    return {role:'owner'};
  }
  expect(data.role==='guest'&&guestId(connection.userId));
  return {role:'guest',...allowances(data,sparkFunnelHost.test(connection.endpoint))};
}

const invitation=['label','login','models','expiresAt','quota','deviceLabel','confirmed'];
const deviceGrant=['id','revision','deviceLabel','confirmed'];
const actions={
  list:[],
  batchCodes:['count','expiresAt'],
  invite:invitation,inviteCode:invitation,
  update:['id','revision','models','expiresAt','quota','confirmed'],
  addDevice:deviceGrant,addCode:deviceGrant,
  revokeDevice:['id','revision','deviceId'],
  revoke:['id','revision'],
};
export function accessRequest(body,supported){
  const action=body?.action;
  input(typeof action==='string'&&Object.hasOwn(actions,action)&&fields(body,['binding','action',...actions[action]]));
  if(action==='list')return {};
  if(action==='batchCodes'){
    input(integer(body.count,1,24)&&validExpiry(body.expiresAt));
    // Keep one-use secrets outside the only object that can reach the owner API.
    const codes=Array.from({length:body.count},()=>randomBytes(32).toString('hex'));
    const items=codes.map(code=>({id:'guest_'+randomId(),deviceId:randomId(),codeSha256:hash(code)}));
    return {payload:{action,expiresAt:body.expiresAt,batchId:randomId(),items},codes};
  }
  const payload={action};
  const issuing=action==='invite'||action==='inviteCode';
  if(issuing){
    input(label(body.label)&&typeof body.login==='string');
    const login=body.login.trim();
    input(login.length<=254&&/^[!-?A-~]+@[!-?A-~]+$/.test(login));
    // NUL is outside the P5 login alphabet, including in its local part.
    const account=(action==='inviteCode'?'funnel:\0':'')+login.toLowerCase();
    Object.assign(payload,{id:'guest_'+randomId(),label:body.label,loginSha256:hash(account)});
  }else{
    input(guestId(body.id)&&revision(body.revision));
    Object.assign(payload,{id:body.id,revision:body.revision});
  }
  if(action==='revokeDevice'){
    input(deviceId(body.deviceId));
    payload.deviceId=body.deviceId;
  }
  if(issuing||action==='update'){
    input(models(body.models,supported)&&validExpiry(body.expiresAt)&&
      fields(body.quota,limits)&&validQuota(body.quota,action==='update'));
    Object.assign(payload,{models:[...body.models],expiresAt:body.expiresAt,quota:{...body.quota}});
  }
  if(actions[action].includes('confirmed')){
    input(body.confirmed===true);
    payload.confirmed=true;
  }
  if(issuing||action==='addDevice'||action==='addCode'){
    input(label(body.deviceLabel));
    const token=randomBytes(32).toString('hex');
    payload.device={id:randomId(),label:body.deviceLabel,tokenSha256:hash(token)};
    return {payload,token};
  }
  return {payload};
}

function invitationCode(owner,token){
  expect(owner?.userId==='owner'&&sparkPrivateHost.test(owner.endpoint));
  const inviteCode=['ON6',new URL(owner.endpoint).hostname,owner.instanceId,token].join('.');
  expect(parseSparkInvite(inviteCode));
  return inviteCode;
}

function batchResult(members,payload,codes,supported,owner){
  // A partial or reordered reply must never assign a code to the wrong recipient.
  const inviteCodes=payload.items.map(({id,deviceId},index)=>{
    const entry=members.find(m=>m.id===id);
    const label='内测 '+payload.batchId.slice(0,8)+'-'+String(index+1).padStart(2,'0');
    expect(entry?.beta&&entry.label===label&&entry.revision===1&&entry.expiresAt===payload.expiresAt&&
      entry.models.length===supported.length&&limits.every(k=>entry.quota[k]===betaQuota[k])&&
      Object.values(entry.usage).every(n=>n===0)&&entry.devices.length===1);
    const [device]=entry.devices;
    expect(device.id===deviceId&&device.label==='设备 1'&&device.pending&&device.codeExpiresAt===payload.expiresAt);
    return {id,label,inviteCode:invitationCode(owner,codes[index])};
  });
  return {members,inviteCodes};
}

export function accessResult(data,{payload,token,codes},supported,owner){
  expect(Array.isArray(data?.members)&&data.members.length<=24);
  const ids=new Set(),devices=new Set();
  const members=data.members.map(row=>{
    expect(guestId(row?.id)&&!ids.has(row.id)&&label(row.label)&&revision(row.revision)&&
      models(row.models,supported)&&Array.isArray(row.devices)&&integer(row.devices.length,1,8));
    const funnel=row.channel==='funnel';
    expect(funnel||row.channel===undefined);
    ids.add(row.id);
    return {id:row.id,label:row.label,revision:row.revision,models:row.models,...allowances(row,funnel),...(funnel?{channel:'funnel'}:{}),
      devices:row.devices.map(d=>{
        expect(deviceId(d?.id)&&!devices.has(d.id)&&label(d.label));
        devices.add(d.id);
        if(funnel){
          expect(typeof d.pending==='boolean'&&(d.pending?timestamp(d.codeExpiresAt):d.codeExpiresAt===0));
          return {id:d.id,label:d.label,pending:d.pending,codeExpiresAt:d.codeExpiresAt};
        }
        return {id:d.id,label:d.label};
      })};
  });
  if(payload?.action==='batchCodes')return batchResult(members,payload,codes,supported,owner);
  if(payload){
    const member=members.find(m=>m.id===payload.id);
    if(payload.action==='revoke')expect(!member);
    else if(payload.action==='revokeDevice')expect(!member||
      member.revision>payload.revision&&!member.devices.some(d=>d.id===payload.deviceId));
    else{
      expect(member&&member.revision>(payload.revision??0));
      if(payload.label)expect(member.label===payload.label);
      if(payload.models)expect(member.models.length===payload.models.length&&payload.models.every(id=>member.models.includes(id))&&
        member.expiresAt===payload.expiresAt&&limits.every(k=>member.quota[k]===payload.quota[k]));
      if(token){
        const device=member.devices.find(d=>d.id===payload.device.id&&d.label===payload.device.label);
        expect(device);
        if(payload.action==='inviteCode'||payload.action==='addCode'){
          expect(member.channel==='funnel'&&device.pending);
          return {members,inviteCode:invitationCode(owner,token)};
        }
        expect(!member.channel);
      }
    }
  }
  // Discard any unexpected server fields, including token and login hashes.
  return token?{members,token}:{members};
}

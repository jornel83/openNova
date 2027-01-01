/** Exercise the packaged marker with synthetic devices and an in-memory Spark API. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {Readable} from 'node:stream';
import {pathToFileURL} from 'node:url';
import {ROOT} from '../../runtime/sources.mjs';
import {sparkBetaConsentVersion as consentVersion} from '../spark-invite.mjs';

const models=['minimax-h3-image','minimax-h3-veda','ace-music-v1-flash'];
const endpoint='https://fixture.example.ts.net:8443';
const instanceId='7'.repeat(32);
const code='a'.repeat(64);
const inviteCode='ON6.fixture.example.ts.net.'+instanceId+'.'+code;
const privateProfile={endpoint:endpoint.replace('8443','9443'),userId:'owner',instanceId,token:'b'.repeat(64)};
const hash=value=>createHash('sha256').update(value).digest('hex');

async function fixture(t,{archived=true}={}){
  const temp=mkdtempSync(join(tmpdir(),'nova beta guest '));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root=join(temp,'app'),home=join(temp,'profile');
  for(const file of ['runtime/paths','agent/settings',
    'runtime/sources','bot/friends-beta','bot/spark-invite','bot/aesthetic-video-models',
    'bot/images/h3-native','bot/images/providers','bot/images/spark-api','bot/images/spark-access','bot/images/spark-funnel']){
    const path='services/'+file+'.mjs';
    mkdirSync(dirname(join(root,path)),{recursive:true});
    copyFileSync(join(ROOT,path),join(root,path));
  }
  mkdirSync(join(root,'packaging/macos'),{recursive:true});
  if(archived)writeFileSync(join(root,'packaging/macos/friends-beta.json'),'{}');
  mkdirSync(join(home,'credentials'),{recursive:true,mode:0o700});
  const file=join(home,'credentials/spark-api.json');
  const host=await import(pathToFileURL(join(root,'services/bot/images/spark-api.mjs')));
  const seals=new Map(),calls=[];
  const crypt=(action,input)=>{
    if(action==='decrypt')return seals.get(input.toString('hex'));
    const id=randomBytes(32);
    seals.set(id.toString('hex'),input);
    return id;
  };
  const data={version:1,instanceId,userId:'guest_'+randomBytes(16).toString('hex'),models,role:'guest',beta:true,
    queued:0,running:0,vedaMemoryGiB:64,expiresAt:Math.floor(Date.now()/1000)+3600,
    quota:{active:1,daily:null,storageMiB:256,uploadMiBPerMinute:60},usage:{daily:0,active:0,storageMiB:0}};
  const request=(url,options,callback)=>{
    const req=new EventEmitter();
    req.end=body=>{
      calls.push({url,options,body:body&&JSON.parse(body)});
      const result=url===endpoint+'/v1/activate'?{userId:data.userId,instanceId}:data;
      callback(Object.assign(Readable.from([Buffer.from(JSON.stringify(result))]),{statusCode:200}));
    };
    return req;
  };
  const control=(action='',args={})=>host.sparkApiControl('/media-credential'+(action?'-'+action:'s'),
    {provider:'spark',...args},home,request,crypt);
  const connect=()=>host.sparkConnection(home,crypt);
  return {host,home,file,seals,calls,data,request,control,connect};
}

test('Beta blocks private profiles, SSH fallback, issuer routes and unconfirmed activation before sending',async t=>{
  const {host,home,file,calls,request,control,connect}=await fixture(t);
  assert.deepEqual(await control(),{configured:false,status:'missing',friendsBeta:true});
  assert.equal(host.hasSparkApiProfile(home),true);
  assert.equal(host.sparkGuestOnly(home),true);
  assert.throws(connect,/spark_api_disconnected/);
  for(const action of ['save','check']){
    await assert.rejects(control(action,{endpoint:privateProfile.endpoint,token:privateProfile.token}),/forbidden/);
  }
  for(const invalid of [undefined,0,'1',true,2]){
    await assert.rejects(control('save',{inviteCode,consentVersion:invalid}),/consent_required/);
  }
  await assert.rejects(control('save',{inviteCode,consentVersion,token:privateProfile.token}),/invalid_media_credential/);
  await assert.rejects(host.exchangeSpark(privateProfile,'/v1/capabilities',{request}),/forbidden/);
  await assert.rejects(host.sparkAccessControl({action:'list'},home,request),/owner_required/);
  writeFileSync(file,JSON.stringify(privateProfile),{mode:0o600});
  assert.throws(connect,/spark_api_config_invalid/);
  assert.equal((await control()).status,'invalid');
  await assert.rejects(control('check'),/disconnected/);
  assert.equal((await control('clear')).friendsBeta,true);
  assert.throws(connect,/spark_api_disconnected/);
  assert.equal(calls.length,0);
});

test('Beta seals the accepted notice and activates one 8443 guest identity for all three models',async t=>{
  const {host,file,seals,calls,data,request,control,connect}=await fixture(t);
  const profile=await control('save',{inviteCode,consentVersion});
  assert.deepEqual(profile.models,models);
  assert.equal(profile.role,'guest');
  assert.equal(profile.channel,'funnel');
  assert.equal(profile.beta,true);
  assert.deepEqual(profile.quota,data.quota);
  assert.equal(calls.length,2);
  assert.equal(calls[0].url,endpoint+'/v1/activate');
  assert.equal(calls[0].options.method,'POST');
  assert.equal(calls[0].options.headers.Authorization,undefined);
  const connection=connect();
  assert.deepEqual(Object.keys(connection).sort(),['endpoint','instanceId','token','userId']);
  assert.equal(connection.userId,data.userId);
  assert.deepEqual(calls[0].body,{instanceId,code,tokenSha256:hash(connection.token)});
  assert.equal(calls[1].url,endpoint+'/v1/capabilities');
  assert.equal(calls[1].options.headers.Authorization,'Bearer '+connection.token);
  assert.ok(calls.every(({options})=>options.agent===false&&options.rejectUnauthorized===true));
  assert.equal(seals.size,2);
  for(const input of seals.values())assert.equal(JSON.parse(input)[0],'OpenNova.Spark.FriendsBeta.Consent.v'+consentVersion);
  const visible=JSON.stringify(profile)+readFileSync(file,'utf8');
  for(const secret of [connection.token,code,data.userId])assert.equal(visible.includes(secret),false);
  await assert.rejects(host.exchangeSpark(connection,'/v1/access',{request}),/forbidden/);
  await assert.rejects(control('check',{endpoint}),/forbidden/);
  assert.deepEqual((await control('check')).models,models);
  await control('clear');
  assert.throws(connect,/spark_api_disconnected/);
  assert.equal(calls.length,3);
});

test('unified activation requires explicit notice before any traffic and never reuses a private endpoint',async t=>{
  const {data,control,calls,connect}=await fixture(t,{archived:false});
  assert.deepEqual(await control(),{configured:false,status:'missing'});
  for(const invalid of [undefined,0,'1',true,2])
    await assert.rejects(control('save',{inviteCode,consentVersion:invalid}),/consent_required/);
  await assert.rejects(control('save',{inviteCode,consentVersion,endpoint:privateProfile.endpoint}),/invalid_media_credential/);
  assert.equal(calls.length,0);
  data.models=[models[2]];
  delete data.beta;
  data.quota.daily=5;
  const activated=await control('save',{inviteCode,consentVersion});
  assert.deepEqual(activated.models,[models[2]]);
  assert.equal(activated.binding,undefined);
  for(const action of ['save','check'])
    await assert.rejects(control(action,{endpoint:privateProfile.endpoint,token:privateProfile.token}),/invite_disconnect/);
  assert.equal(connect().endpoint,endpoint);
  await control('clear');
  await assert.rejects(control('check'),/disconnected/);
  assert.equal(calls.length,2);
});

for(let mask=1;mask<8;mask++)test('verified invitations admit exactly their model subset '+mask,async t=>{
  const {calls,data,control,connect}=await fixture(t);
  const allowed=models.filter((_,i)=>mask&(1<<i));
  data.models=allowed;
  if(!allowed.includes(models[1]))delete data.vedaMemoryGiB;
  const enrolled=await control('save',{inviteCode,consentVersion});
  assert.deepEqual(enrolled.models,allowed);
  assert.equal(enrolled.binding,undefined);
  const saved=connect();
  data.models=[models[2]];
  const checked=await control('check');
  assert.deepEqual(checked.models,data.models);
  assert.equal(checked.vedaMemoryGiB,undefined);
  assert.equal(checked.binding,undefined);
  assert.deepEqual(connect(),saved);
  assert.equal(calls.filter(({options})=>options.method==='POST').length,1);
});

test('two invited devices cannot reuse the other device’s sealed profile and disconnect independently',async t=>{
  const a=await fixture(t),b=await fixture(t);
  await a.control('save',{inviteCode,consentVersion});
  await b.control('save',{inviteCode:inviteCode.replace(code,'d'.repeat(64)),consentVersion});
  const first=a.connect(),second=b.connect();
  assert.notEqual(first.userId,second.userId);
  assert.notEqual(first.token,second.token);
  const original=readFileSync(b.file);
  copyFileSync(a.file,b.file);
  assert.throws(b.connect,/spark_api_keychain/);
  writeFileSync(b.file,original);
  await a.control('clear');
  assert.throws(a.connect,/spark_api_disconnected/);
  assert.deepEqual(b.connect(),second);
  assert.equal((await b.control('check')).check,'ok');
});

test('Beta refuses an owner role during activation and a changed identity during verification',async t=>{
  const {control,connect,data,calls}=await fixture(t);
  data.role='owner';
  await assert.rejects(control('save',{inviteCode,consentVersion}),/spark_api_identity_changed/);
  assert.throws(connect,/spark_api_invite_uncertain/);
  data.role='guest';
  await control('save',{inviteCode,consentVersion});
  const activated=connect();
  data.userId='guest_'+randomBytes(16).toString('hex');
  await assert.rejects(control('check'),/spark_api_identity_changed/);
  assert.deepEqual(connect(),activated);
  assert.equal(calls.filter(({options})=>options.method==='POST').length,1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {EventEmitter} from 'node:events';
import {Readable} from 'node:stream';
import {mkdtempSync,realpathSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sparkAccessControl,sparkApiControl,sparkConnection,sparkGuestOnly} from '../images/spark-api.mjs';
import {parseSparkInvite} from '../spark-invite.mjs';
import {browserHandler} from '../web-http.mjs';
import {createControls} from '../controls.mjs';

const endpoint='https://spark.test.ts.net:9443',token='a'.repeat(64),instanceId='b'.repeat(32);
const models=['ace-music-v1-flash'];
const owner={version:1,userId:'owner',instanceId,models,queued:0,running:0,role:'owner'};
const expiresAt=Math.floor(Date.now()/1000)+86400;
const quota={daily:5,active:1,storageMiB:128,uploadMiBPerMinute:16},usage={daily:3,active:1,storageMiB:2};
const guest={...owner,userId:'guest_'+'c'.repeat(32),role:'guest',expiresAt,quota,usage};
const invite={action:'invite',label:'测试用户',login:' One@Example.org ',models,expiresAt,quota,deviceLabel:'笔记本电脑',confirmed:true};
const hash=txt=>createHash('sha256').update(txt).digest('hex');
const allModels=['minimax-h3-image','minimax-h3-veda',...models];
const batchOwner={...owner,models:allModels,vedaMemoryGiB:64};
const batch={action:'batchCodes',count:2,expiresAt};
const betaQuota={daily:null,active:1,storageMiB:256,uploadMiBPerMinute:60};

function batchMembers({batchId,items,expiresAt}){
  return items.map(({id,deviceId},i)=>({
    id,label:'内测 '+batchId.slice(0,8)+'-'+String(i+1).padStart(2,'0'),expiresAt,revision:1,
    channel:'funnel',beta:true,models:allModels,quota:betaQuota,usage:{daily:0,active:0,storageMiB:0},
    devices:[{id:deviceId,label:'设备 1',pending:true,codeExpiresAt:expiresAt}],
  }));
}

function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-spark-access-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const file=join(home,'credentials/spark-api.json');
  const remote={profile:owner,list:[],calls:[]};
  const request=(url,options,cb)=>{
    const req=new EventEmitter();
    req.end=raw=>{
      const path=url.slice(endpoint.length);
      const body=raw&&JSON.parse(raw);
      remote.calls.push({path,body,options});
      const reply=(data,statusCode=200)=>cb(Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]),{statusCode}));
      if(path==='/v1/capabilities'){
        remote.beforeCheck?.();
        return reply(remote.profile,remote.denied);
      }
      if(path==='/v1/access'){
        if(remote.fail)return req.emit('error',Error(token));
        if(remote.reply)return reply(typeof remote.reply==='function'?remote.reply(body):remote.reply,remote.status);
        if(body){
          const {id,device,label,models,expiresAt,quota,action}=body;
          const member=remote.list.find(m=>m.id===id);
          if(member)member.revision++;
          if(action==='invite')remote.list.push({id,label,models,expiresAt,quota,devices:[device],revision:1,usage,loginSha256:body.loginSha256});
          if(action==='addDevice')member.devices.push(device);
          if(action==='update')Object.assign(member,{models,expiresAt,quota});
          if(action==='revokeDevice')member.devices=member.devices.filter(d=>d.id!==body.deviceId);
          if(action==='revoke')remote.list=[];
        }
        return reply({members:remote.list,ownerToken:token});
      }
      return reply({},404);
    };
    return req;
  };
  const call=(verb,body={})=>sparkApiControl('/media-credential'+verb,{provider:'spark',...body},home,request);
  const save=async()=>{
    const profile=await call('-save',{endpoint,token});
    remote.binding=profile.binding;
    return profile;
  };
  const run=body=>sparkAccessControl({binding:remote.binding,...body},home,request);
  return {home,file,remote,call,save,run};
}

test('only a currently verified saved owner can list, issue or change access',async t=>{
  const {home,file,remote,call,save,run}=fixture(t);
  assert.equal(sparkGuestOnly(home),false);
  assert.equal((await call('-check',{endpoint,token})).binding,undefined);
  await assert.rejects(run({action:'list'}),/owner_required/);
  const profile=await save();
  assert.equal(profile.role,'owner');
  assert.match(profile.binding,/^[0-9a-f]{64}$/);
  assert.equal((await call('-check')).binding,profile.binding);
  assert.equal(sparkGuestOnly(home),false);
  await assert.rejects(run({...invite,binding:instanceId}),/settings_changed/);
  remote.profile={...owner,role:undefined};
  await assert.rejects(run(invite),/owner_required/);
  remote.profile={...owner,instanceId:'0'.repeat(32)};
  await assert.rejects(run(invite),/identity_changed/);
  remote.profile=owner;
  remote.beforeCheck=()=>writeFileSync(file,'{"disabled":true}');
  await assert.rejects(run(invite),/disconnected/);
  assert.equal(remote.calls.every(c=>c.path==='/v1/capabilities'),true);
  assert.equal(sparkGuestOnly(home),false);
  writeFileSync(file,JSON.stringify({instanceId,userId:'legacy_user',endpoint,token}));
  assert.ok(sparkGuestOnly(home));
  await assert.rejects(run(invite),/owner_required/);
});

test('invites and device additions show one fresh token while only its hash and login digest go to Spark',async t=>{
  const {remote,save,run,file}=fixture(t);
  await save();
  const original=readFileSync(file,'utf8');
  const result=await run(invite);
  const {options,body,path}=remote.calls.at(-1);
  assert.equal(options.method,'POST');assert.equal(options.agent,false);assert.equal(options.rejectUnauthorized,true);
  assert.equal(path,'/v1/access');assert.equal(options.headers.Authorization,'Bearer '+token);
  assert.match(body.id,/^guest_[0-9a-f]{32}$/);assert.match(body.device.id,/^[0-9a-f]{32}$/);
  assert.match(result.token,/^[a-f0-9]{64}$/);
  assert.equal(body.device.tokenSha256,hash(result.token));
  assert.equal(body.loginSha256,hash('one@example.org'));
  assert.equal(body.binding,undefined);assert.equal(body.login,undefined);
  const listed=await run({action:'list'});
  assert.equal(remote.calls.at(-1).options.method,'GET');
  assert.deepEqual(listed,{members:result.members});
  const [entry]=listed.members;
  const identity={id:entry.id,revision:entry.revision};
  const updated=await run({...identity,action:'update',confirmed:true,expiresAt,models,quota:{...quota,daily:1}});
  assert.equal(updated.members[0].quota.daily,1);assert.equal(updated.members[0].usage.daily,3);
  const another=await run({...identity,revision:2,action:'addDevice',confirmed:true,deviceLabel:'平板'});
  assert.equal(another.members[0].devices.length,2);
  assert.notEqual(another.token,result.token);
  assert.equal(remote.calls.at(-1).body.device.tokenSha256,hash(another.token));
  const detached=await run({...identity,revision:3,action:'revokeDevice',deviceId:body.device.id});
  assert.deepEqual(detached.members[0].devices,[another.members[0].devices[1]]);
  assert.deepEqual(await run({...identity,revision:4,action:'revoke'}),{members:[]});
  for(const raw of [result.token,another.token,invite.login.trim()]){
    assert.ok(!JSON.stringify(remote.calls).includes(raw));
    assert.ok(!readFileSync(file,'utf8').includes(raw));
  }
  for(const raw of [result.token,another.token,token,body.loginSha256,body.device.tokenSha256]){
    assert.ok(!JSON.stringify([listed,updated,detached]).includes(raw));
  }
  assert.equal(readFileSync(file,'utf8'),original);
});

test('invalid, unconfirmed or overly permissive grants never leave the workbench',async t=>{
  const {remote,save,run}=fixture(t);
  await save();remote.calls.length=0;
  const unsupported=[{action:'toString'},{action:'list'},{confirmed:false},{confirmed:1},{id:guest.userId},{token},
    {login:'a b@example.org'},{login:'nobody'},{login:'@'},{login:'a@b@c'},{login:'x'.repeat(253)+'@y'},
    {label:' '},{label:'x'.repeat(41)},{label:'a\nb'},{label:'\u202eb'},{deviceLabel:''},
    {expiresAt:1},{expiresAt:expiresAt+367*86400},{models:['other']},{models:[]},{models:[...models,...models]}];
  for(const fields of [{daily:1001},{daily:0},{daily:null},{daily:'1'},{active:17},{storageMiB:31},{uploadMiBPerMinute:0},{extra:true}])
    unsupported.push({quota:{...quota,...fields}});
  for(const o of unsupported)await assert.rejects(run({...invite,...o}),/access_invalid/);
  for(const op of [{action:'revoke',id:'owner',revision:1},{action:'revokeDevice',id:guest.userId,revision:0,deviceId:instanceId},
    {action:'list',endpoint:'https://other.test.ts.net:9443'},{action:'revokeDevice',id:guest.userId,revision:1,deviceId:token}]){
    await assert.rejects(run(op),/access_invalid/);
  }
  assert.equal(remote.calls.length,0);
  await assert.rejects(run({...invite,models:['minimax-h3-image']}),/forbidden/);
  assert.equal(remote.calls.length,1);assert.equal(remote.calls[0].path,'/v1/capabilities');
});

test('guest quota is sanitized, no owner actions are possible and SSH stays disabled across disconnects',async t=>{
  const {home,remote,file,save,run,call}=fixture(t);
  remote.profile={...guest,token,quota:{...quota,extra:token},usage:{...usage,extra:token},members:[token]};
  const profile=await save();
  assert.equal(profile.role,'guest');assert.deepEqual(profile.quota,quota);assert.deepEqual(profile.usage,usage);
  assert.equal(profile.expiresAt,expiresAt);assert.equal(profile.binding,undefined);
  assert.ok(!JSON.stringify(profile).includes(token));
  assert.deepEqual(sparkConnection(home),{endpoint,token,instanceId,userId:guest.userId});
  assert.ok(sparkGuestOnly(home));
  await assert.rejects(run(invite),/owner_required/);
  assert.equal(remote.calls.length,1);
  for(const change of [{quota:null},{quota:betaQuota},{quota:betaQuota,beta:true},{quota:{...quota,active:17}},{usage:{...usage,daily:-1}},
      {usage:{...usage,storageMiB:1.5}},{expiresAt:0},{role:'owner'},{role:undefined}]){
    remote.profile={...guest,...change};await assert.rejects(call('-check'),/invalid_response/);
  }
  for(let n=0;n<2;n++){
    await call('-clear');
    assert.ok(sparkGuestOnly(home));assert.throws(()=>sparkConnection(home),/disconnected/);
    assert.deepEqual(JSON.parse(readFileSync(file)),{disabled:true,guest:true});
  }
  for(const bad of ['{','{"disabled":true,"guest":false}','{"disabled":true,"userId":"owner"}']){
    writeFileSync(file,bad);
    assert.ok(sparkGuestOnly(home));assert.throws(()=>sparkConnection(home),/config_invalid/);
  }
  await call('-clear');
  assert.ok(sparkGuestOnly(home));
});

test('unknown or lost admission replies fail closed without replaying a grant or leaking secrets',async t=>{
  const {remote,save,run}=fixture(t);await save();
  remote.reply={members:[],detail:token};
  for(const [status,code] of [[400,'access_invalid'],[403,'forbidden'],[409,'access_conflict'],[200,'access_uncertain'],
    [503,'access_uncertain'],[302,'access_uncertain']]){
    remote.status=status;
    await assert.rejects(run(invite),{message:'spark_api_'+code});
  }
  remote.fail=true;
  await assert.rejects(run(invite),/access_uncertain/);
  assert.equal(remote.calls.filter(c=>c.options.method==='POST').length,7);
  remote.fail=false;remote.status=200;
  for(const members of [null,[null],[{...guest,id:'owner'}],Array(25).fill({})]){
    remote.reply={members};await assert.rejects(run({action:'list'}),/invalid_response/);
  }
  remote.reply={members:[],extra:token.repeat(5000)};
  await assert.rejects(run({action:'list'}),/invalid_response/);
  for(const error of ['quota_daily','queue_full','upload_limit','upload_rate',token]){
    remote.reply={error};remote.status=429;
    await assert.rejects(run({action:'list'}),{message:'spark_api_'+(error===token?'rate_limited':error)});
  }
});

test('a full batch sends one bounded private POST and reveals each code once in request order',async t=>{
  const {remote,save,run,file}=fixture(t);
  remote.profile=batchOwner;
  await save();
  const saved=readFileSync(file,'utf8');
  remote.reply=body=>{
    remote.list=batchMembers(body).reverse();
    return {members:remote.list,inviteCodes:[token]};
  };
  const {members,inviteCodes}=await run({...batch,count:24});
  const posts=remote.calls.filter(c=>c.options.method==='POST');
  assert.equal(posts.length,1);
  const [{path,body,options}]=posts;
  assert.equal(path,'/v1/access');
  assert.ok(options.headers['Content-Length']<8192);
  assert.deepEqual(Object.keys(body).sort(),['action','batchId','expiresAt','items']);
  assert.equal(body.action,batch.action);assert.equal(body.expiresAt,expiresAt);
  assert.match(body.batchId,/^[a-f0-9]{32}$/);
  assert.equal(body.items.length,24);assert.equal(inviteCodes.length,24);
  assert.equal(new Set(body.items.map(item=>item.codeSha256)).size,24);
  remote.reply=null;
  const listed=await run({action:'list'});
  assert.deepEqual(listed,{members});
  assert.equal(readFileSync(file,'utf8'),saved);
  for(const [i,{id,label,inviteCode}] of inviteCodes.entries()){
    const parsed=parseSparkInvite(inviteCode);
    assert.equal(parsed.endpoint,'https://spark.test.ts.net:8443');assert.equal(parsed.instanceId,instanceId);
    const member=members.find(m=>m.id===id);
    assert.equal(member.label,label);
    assert.deepEqual(body.items[i],{id,deviceId:member.devices[0].id,codeSha256:hash(parsed.code)});
    assert.ok(!JSON.stringify([remote.calls,listed,saved]).includes(parsed.code));
  }
});

test('batch creation rejects extra controls and incomplete replies without retrying',async t=>{
  const {remote,save,run}=fixture(t);
  await save();remote.calls.length=0;
  for(const patch of [{count:0},{count:25},{count:'2'},{count:1.5},{expiresAt:0},{expiresAt:expiresAt+367*86400},
    {expiresAt:expiresAt+0.1},{confirmed:true},{models},{quota},{items:[]},{batchId:instanceId},{login:'name@example.test'}])
    await assert.rejects(run({...batch,...patch}),/access_invalid/);
  assert.equal(remote.calls.length,0);
  await assert.rejects(run(batch),/forbidden/); // The saved host only advertised one model.
  assert.equal(remote.calls.length,1);
  remote.profile=batchOwner;
  const corruptions=[
    rows=>rows.pop(),rows=>rows[1]=rows[0],rows=>rows[1].beta=undefined,rows=>rows[1].beta='true',
    rows=>rows[1].channel=undefined,rows=>rows[1].label='其他',rows=>rows[1].models=models,
    rows=>rows[1].quota={...betaQuota,daily:1},rows=>rows[1].quota={...betaQuota,active:2},
    rows=>rows[1].devices[0].codeExpiresAt--,rows=>rows[1].devices[0].id=instanceId,
    rows=>Object.assign(rows[1].devices[0],{pending:false,codeExpiresAt:0}),
  ];
  for(const corrupt of corruptions){
    remote.reply=body=>{const members=batchMembers(body);corrupt(members);return {members};};
    await assert.rejects(run(batch),{message:'spark_api_access_uncertain'});
  }
  remote.fail=true;
  await assert.rejects(run(batch),{message:'spark_api_access_uncertain'});
  assert.equal(remote.calls.filter(c=>c.options.method==='POST').length,corruptions.length+1);
});

test('an unlimited update uses fresh member identity and cannot upgrade an existing non-beta account',async t=>{
  const {remote,save,run}=fixture(t);
  await save();
  const {members:[{id,revision}]}=await run(invite);
  const update={action:'update',confirmed:true,id,revision,models,expiresAt,quota:betaQuota};
  remote.calls.length=0;
  await assert.rejects(run({...update,beta:true}),/access_invalid/);
  await assert.rejects(run(update),/access_invalid/);
  await assert.rejects(run({...update,revision:revision+1}),/access_conflict/);
  assert.equal(remote.calls.every(call=>call.options.method==='GET'),true);
});

test('guest management requires same-origin browser credentials and never caches an issued token',async t=>{
  const {home}=fixture(t),calls=[];
  const controls=createControls({home});
  for(const source of [undefined,false,1,'true'])await assert.rejects(controls('/spark-access',invite,source),/owner_required/);
  const handler=browserHandler({assets:home},(path,body,interactive)=>{
    calls.push({path,body,interactive});
    return {members:[],token};
  });
  const host='127.0.0.1:17777',url='/web/api/spark-access';
  async function request(url,more={}){
    const req=Object.assign(Readable.from([Buffer.from(JSON.stringify(invite))]),{url,method:'POST',socket:{localPort:17777},
      headers:{host,origin:'http://'+host,'content-type':'application/json','x-opennova-web':'1',...more}});
    const res={setHeader(k,v){this[k]=v;},writeHead(status){this.status=status;},end(data){this.body=JSON.parse(data);}};
    assert.ok(await handler(req,res));
    return res;
  }
  assert.equal((await request(url)).status,401);
  const session=await request('/web/session'),cookie=session['Set-Cookie'].split(';')[0];
  assert.equal((await request(url,{cookie})).status,403);
  const auth={cookie,'x-opennova-csrf':session.body.csrf};
  assert.equal((await request(url,{...auth,origin:'https://external.invalid'})).status,403);
  assert.equal(calls.length,0);
  const result=await request(url,auth);
  assert.equal(result.status,200);assert.equal(result['Cache-Control'],'no-store');
  assert.deepEqual(calls,[{path:'/spark-access',body:invite,interactive:true}]);
});

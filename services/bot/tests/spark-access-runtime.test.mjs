/** Two workbenches and an isolated loopback API. Simulate Serve, never run a dispatcher. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {request} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ROOT} from '../../runtime/sources.mjs';
import {sparkAccessControl,sparkApiControl,sparkConnection,sparkGuestOnly,exchangeSpark} from '../images/spark-api.mjs';
import {parseSparkInvite,sparkBetaConsentVersion} from '../spark-invite.mjs';

const hash=text=>createHash('sha256').update(text).digest('hex');
const endpoint='https://isolated.test.ts.net:9443';
const gateway=endpoint.replace(':9443',':8443');
const loopback=`
import sys, threading
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from api import Server
from gateway import Gateway
with Server(Path.cwd(), port=0) as api, Gateway(Path.cwd(), port=0) as gateway:
    threading.Thread(target=api.serve_forever,daemon=True).start()
    threading.Thread(target=gateway.serve_forever,daemon=True).start()
    print(api.server_port, gateway.server_port, flush=True)
    sys.stdin.read()
    api.shutdown()
    gateway.shutdown()
`;

async function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'nova-spark-access-runtime-')));
  const token=randomBytes(32).toString('hex'),ownerLogin='owner@example.test';
  const auth={instanceId:randomBytes(16).toString('hex'),tokens:{[hash(token)]:'owner'},loginSha256:hash(ownerLogin)};
  writeFileSync(join(root,'auth.json'),JSON.stringify(auth),{mode:0o600});
  const child=spawn(process.env.OPENNOVA_PYTHON||'python3.11',
    ['-I','-B','-c',loopback,join(ROOT,'deploy/spark')],{cwd:root,stdio:['pipe','pipe','inherit']});
  const closed=once(child,'close');
  t.after(async()=>{
    try{
      child.stdin.end();
      const [code]=await closed;
      assert.equal(code,0);
    }finally{rmSync(root,{recursive:true,force:true});}
  });
  const [ready]=await Promise.race([once(child.stdout,'data'),closed]);
  const [port,publicPort]=String(ready).trim().split(' ').map(Number);
  for(const p of [port,publicPort])assert.ok(p>0&&p<=65535);
  function client(login){
    const home=mkdtempSync(join(root,'workbench-'));
    const serve=(url,{method,headers,signal},callback)=>{
      assert.ok(url.startsWith(endpoint+'/v1/'));
      return request({host:'127.0.0.1',port,path:url.slice(endpoint.length),method,agent:false,signal,
        headers:{...headers,'Tailscale-User-Login':login}},callback);
    };
    const profile=(action,input={})=>sparkApiControl('/media-credential-'+action,{provider:'spark',...input},home,serve);
    return {
      save:token=>profile('save',{endpoint,token}),
      check:()=>profile('check'),
      access:body=>sparkAccessControl(body,home,serve),
      api:(path,payload)=>exchangeSpark(sparkConnection(home),'/v1/'+path,{
        request:serve,payload,signal:AbortSignal.timeout(5000)}),
    };
  }
  function publicClient(){
    const home=mkdtempSync(join(root,'guest-'));
    const keys=new Map(),calls=[];
    const crypt=(operation,value)=>{
      if(operation==='decrypt')return keys.get(value.toString('hex'));
      const key=randomBytes(32);
      keys.set(key.toString('hex'),value);
      return key;
    };
    const submit=(url,{method,headers,signal,agent,rejectUnauthorized},callback)=>{
      assert.equal(agent,false);assert.equal(rejectUnauthorized,true);
      assert.ok(url.startsWith(gateway+'/v1/'));
      assert.equal('Tailscale-User-Login' in headers,false);
      const path=url.slice(gateway.length);
      calls.push(method+' '+path);
      if(path==='/v1/activate')assert.equal('Authorization' in headers,false);
      return request({host:'127.0.0.1',port:publicPort,path,method,agent,signal,headers},res=>{
        if(client.lost&&path==='/v1/activate'&&res.statusCode===200){
          client.lost=false;
          res.resume();
          res.req.emit('error',Error('offline'));
        }else callback(res);
      });
    };
    const profile=(action,input={})=>sparkApiControl('/media-credential'+action,{provider:'spark',...input},home,submit,crypt);
    const connection=()=>sparkConnection(home,crypt);
    const client={
      profile,connection,calls,guestOnly:()=>sparkGuestOnly(home,crypt),
      read:()=>readFileSync(join(home,'credentials/spark-api.json'),'utf8'),
      activate:inviteCode=>profile('-save',{inviteCode,consentVersion:sparkBetaConsentVersion}),
      api:(path,payload)=>exchangeSpark(connection(),'/v1/'+path,{request:submit,payload,signal:AbortSignal.timeout(5000)}),
    };
    return client;
  }
  const owner=client(ownerLogin);
  const {binding}=await owner.save(token);
  return {client,publicClient,manage:body=>owner.access({binding,...body})};
}

test('two private profiles use separate grants, quotas and same-number jobs on the Python API',async t=>{
  const {client,manage}=await fixture(t);
  const expiresAt=Math.floor(Date.now()/1000)+86400,model='ace-music-v1-flash';
  const policy={models:[model],confirmed:true,expiresAt,quota:{active:2,daily:1,storageMiB:100,uploadMiBPerMinute:8}};
  const invite=name=>manage({action:'invite',label:name,login:name+'@example.test',deviceLabel:'电脑',...policy});
  const a=client('one@example.test'),b=client('two@example.test');
  const first=await invite('One'),second=await invite('Two');
  await assert.rejects(b.save(first.token),/spark_api_forbidden/);
  const aProfile=await a.save(first.token);
  assert.deepEqual(aProfile.models,[model]);
  assert.equal(aProfile.role,'guest');assert.equal(aProfile.usage.daily,0);
  assert.equal((await b.save(second.token)).usage.active,0);
  await assert.rejects(a.api('access'),/spark_api_forbidden/);
  const path='jobs/music_'+'1'.repeat(32),other='jobs/music_'+'2'.repeat(32);
  const payload={model,seed:110,seconds:10,prompt:'振动的琴弦',lyrics:''};
  await assert.rejects(a.api('jobs/veda_'+'3'.repeat(32),{}),/spark_api_forbidden/);
  assert.equal((await a.api(path,payload)).status,'queued');
  assert.equal((await a.api(path,payload)).status,'queued');
  assert.equal((await a.check()).usage.daily,1);
  await assert.rejects(a.api(other,payload),/spark_api_quota_daily/);
  await assert.rejects(b.api(path),/spark_api_missing/);
  assert.equal((await b.check()).usage.daily,0);
  await b.api(path,{...payload,seed:120});
  assert.equal((await a.api(path)).seed,110);
  assert.equal((await b.api(path)).seed,120);
  const {id,revision,devices}=first.members[0];
  const {token}=await manage({action:'addDevice',id,revision,deviceLabel:'平板',confirmed:true});
  const tablet=client('one@example.test');
  assert.equal((await tablet.save(token)).usage.daily,1);
  await assert.rejects(manage({action:'revoke',id,revision}),/spark_api_access_conflict/);
  await manage({action:'revokeDevice',id,revision:2,deviceId:devices[0].id});
  await assert.rejects(a.check(),/spark_api_unauthorized/);
  assert.equal((await tablet.api(path)).status,'cancelled');
  await manage({action:'update',id,revision:3,...policy,models:['minimax-h3-veda']});
  assert.deepEqual((await tablet.check()).models,['minimax-h3-veda']);
  await assert.rejects(tablet.api(path),/spark_api_forbidden/);
  await manage({action:'revoke',id,revision:4});
  await assert.rejects(tablet.check(),/spark_api_unauthorized/);
  const again=await invite('One');
  assert.equal((await a.save(again.token)).usage.daily,1);
  await assert.rejects(a.api(path),/spark_api_missing/);
  assert.equal((await b.api(path)).status,'queued');
  for(const {id,revision} of again.members)await manage({action:'revoke',id,revision});
  assert.deepEqual(await manage({action:'list'}),{members:[]});
});

test('single-use Funnel code activates at a fixed origin, shares P5 limits, survives lost replies and revokes promptly',async t=>{
  const {publicClient,manage}=await fixture(t);
  const [image,video,music]=['minimax-h3-image','minimax-h3-veda','ace-music-v1-flash'];
  const grant={action:'inviteCode',label:'独立测试',login:'test@example.org',deviceLabel:'测试机',
    confirmed:true,models:[image,video,music],expiresAt:Math.floor(Date.now()/1000)+7200,
    quota:{active:4,daily:5,storageMiB:64,uploadMiBPerMinute:60}};
  const {inviteCode,members:[first],token}=await manage(grant);
  assert.equal(token,undefined);
  assert.equal(first.channel,'funnel');
  assert.equal(first.devices[0].pending,true);
  assert.equal(first.devices[0].codeExpiresAt,grant.expiresAt);
  assert.equal(parseSparkInvite(inviteCode).endpoint,gateway);
  const a=publicClient(),b=publicClient();
  for(const invalid of [inviteCode.replace('test.ts.net','attacker.invalid'),inviteCode+'?q=x',inviteCode.replace('isolated','name@host')])
    await assert.rejects(a.activate(invalid),/invite_invalid/);
  assert.equal(a.calls.length,0);
  a.lost=true;
  const pending=a.activate(inviteCode);
  await assert.rejects(a.activate(inviteCode),/settings_changed/);
  await assert.rejects(pending,/invite_uncertain/);
  assert.throws(a.connection,/invite_uncertain/);
  assert.ok(a.guestOnly());
  assert.equal((await a.profile('s')).status,'pending');
  assert.equal(a.read().includes(inviteCode),false);
  await assert.rejects(a.activate(inviteCode.replace('isolated','other')),/invite_disconnect/);
  const result=await a.activate(inviteCode);
  assert.deepEqual(a.calls,['POST /v1/activate','GET /v1/capabilities']);
  assert.equal(result.channel,'funnel');
  assert.equal(result.role,'guest');
  assert.equal(result.configured,true);
  assert.deepEqual(result.models,grant.models);
  assert.equal(result.endpoint,gateway);
  assert.deepEqual(Object.keys(JSON.parse(a.read())),['sealedGuest']);
  for(const secret of [a.connection().token,parseSparkInvite(inviteCode).code,grant.login])
    assert.ok(!JSON.stringify([result,first,a.read()]).includes(secret));
  await assert.rejects(b.activate(inviteCode),/invite_invalid/);
  await assert.rejects(a.activate(inviteCode),/invite_disconnect/);
  await assert.rejects(a.api('access'),/forbidden/);
  await assert.rejects(a.profile('-check',{endpoint,token:'0'.repeat(64)}),/invite_disconnect/);
  assert.equal((await a.profile('-check',{endpoint:gateway})).userId,undefined);
  const {members:[active]}=await manage({action:'list'});
  assert.equal(active.revision,2);
  assert.equal(active.devices[0].pending,false);
  const second=await manage({action:'addCode',id:active.id,revision:active.revision,confirmed:true,deviceLabel:'第二台'});
  const code2=second.inviteCode;
  assert.notEqual(code2,inviteCode);
  await b.activate(code2);
  const post=(kind,digit,fields)=>a.api('jobs/'+kind+digit.repeat(32),{prompt:'测试',...fields});
  const v={model:video,seconds:4,seed:1,references:[]},m={model:music,lyrics:'',seed:1,seconds:10};
  assert.equal((await post('h3-image-','1',{model:image,mode:'create',references:[]})).status,'queued');
  assert.equal((await post('veda_','2',v)).status,'queued');
  await assert.rejects(post('veda_','3',v),/quota_video_daily/);
  await assert.rejects(post('music_','4',{...m,seconds:61}),/duration_limit/);
  assert.equal((await post('music_','4',m)).status,'queued');
  assert.equal((await b.profile('-check')).usage.daily,3);
  assert.equal((await b.api('jobs/music_'+'4'.repeat(32))).status,'queued');
  const {members:[updated]}=await manage({action:'revokeDevice',id:first.id,revision:4,deviceId:first.devices[0].id});
  await assert.rejects(a.profile('-check'),/unauthorized/);
  assert.equal((await b.api('jobs/music_'+'4'.repeat(32))).status,'cancelled');
  await manage({action:'revoke',id:first.id,revision:updated.revision});
  await assert.rejects(b.profile('-check'),/unauthorized/);
  await b.profile('-clear');
  assert.ok(b.guestOnly());
  assert.throws(b.connection,/disconnected/);
  assert.deepEqual(await manage({action:'list'}),{members:[]});
});

test('a beta batch activates isolated Funnel profiles, supports finite and unlimited usage and revokes individually',async t=>{
  const {publicClient,manage}=await fixture(t);
  const models=['minimax-h3-image','minimax-h3-veda','ace-music-v1-flash'];
  const expiresAt=Math.floor(Date.now()/1000)+14*86400;
  const policy={daily:null,active:1,storageMiB:256,uploadMiBPerMinute:60};
  const batch={action:'batchCodes',count:24,expiresAt};
  const {inviteCodes,members}=await manage(batch);
  assert.equal(inviteCodes.length,24);
  await assert.rejects(manage({...batch,count:1}),/spark_api_access_conflict/);
  assert.deepEqual(await manage({action:'list'}),{members});
  const [first,second,third]=inviteCodes;
  const a=publicClient(),b=publicClient();
  const profile=await a.activate(first.inviteCode);
  assert.equal(profile.beta,true);assert.equal(profile.channel,'funnel');
  assert.deepEqual(profile.models,models);assert.deepEqual(profile.quota,policy);
  assert.equal(profile.expiresAt,expiresAt);
  assert.equal(a.connection().userId,first.id);
  await assert.rejects(b.activate(first.inviteCode),/spark_api_invite_invalid/);
  assert.equal((await b.activate(second.inviteCode)).beta,true);
  assert.equal(b.connection().userId,second.id);
  await assert.rejects(a.api('access',batch),/spark_api_forbidden/);
  const video={model:models[1],seconds:8,seed:1,references:[],prompt:'风吹过山谷'};
  const song={model:models[2],seconds:90,seed:2,lyrics:'',prompt:'测试'};
  const path='jobs/veda_'+'1'.repeat(32),later='jobs/veda_'+'2'.repeat(32);
  assert.equal((await a.api(path,video)).status,'queued');
  await assert.rejects(a.api(later,video),/spark_api_queue_full/);
  await assert.rejects(b.api(path),/spark_api_missing/);
  assert.equal((await b.profile('-check')).usage.daily,0);
  assert.equal((await b.api('jobs/music_'+'3'.repeat(32),song)).status,'queued');
  const update=(revision,daily)=>manage({action:'update',confirmed:true,id:first.id,revision,
    expiresAt,models,quota:{...policy,active:3,daily}});
  await update(2,1);
  assert.equal((await a.profile('-check')).quota.daily,1);
  await assert.rejects(a.api(later,video),/spark_api_quota_daily/);
  await update(3,null);
  assert.equal((await a.profile('-check')).quota.daily,null);
  assert.equal((await a.api(later,video)).status,'queued');
  const image={model:models[0],mode:'create',references:[],prompt:'山谷'};
  assert.equal((await a.api('jobs/h3-image-'+'4'.repeat(32),image)).status,'queued');
  assert.equal((await a.profile('-check')).usage.daily,3);
  await manage({action:'revoke',id:first.id,revision:4});
  await assert.rejects(a.profile('-check'),/spark_api_unauthorized/);
  assert.equal((await b.profile('-check')).usage.daily,1);
  await manage({action:'revoke',id:third.id,revision:1});
  await assert.rejects(publicClient().activate(third.inviteCode),/spark_api_invite_invalid/);
});

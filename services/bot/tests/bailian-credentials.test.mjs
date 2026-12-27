import test from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {bailianCredentials,mediaCredentialControl,minimaxCredentials} from '../images/ark-credentials.mjs';
import {errorText} from '../web/api.mjs';

const missing={configured:false,status:'missing',managed:false};
const configured={configured:true,status:'configured',managed:false};
const invalid={configured:false,status:'invalid',managed:false};
const fixtureKey='offline-bailian-key';
function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'nova-bailian-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const env={HOME:home,OPENNOVA_BOT_HOME:home};
  const file=join(home,'credentials','bailian.key');
  const call=(path,body={},transport=()=>assert.fail('unexpected request'))=>
    mediaCredentialControl(path,{provider:'bailian',...body},env,home,transport);
  return {home,env,file,call,save:apiKey=>call('/media-credential-save',{apiKey}),
    status:()=>call('/media-credentials'),clear:()=>call('/media-credential-clear'),
    check:transport=>call('/media-credential-check',{},transport)};
}

test('Bailian files are private, replaceable, and independent of other providers and workbenches',t=>{
  const {home,env,file,status,save,clear}=fixture(t);
  const reader=bailianCredentials(home,env),minimax=minimaxCredentials(home,env);
  assert.deepEqual(minimax.control({action:'set',apiKey:'minimax-fixture'}),{cloud:true,managed:false});
  mediaCredentialControl('/media-credential-save',{apiKey:'ark-fixture'},env);
  assert.deepEqual(status(),missing);
  assert.deepEqual(save(' '+fixtureKey+' '),configured);
  assert.equal(reader.read(),fixtureKey);
  assert.deepEqual(fixture(t).status(),missing);
  assert.deepEqual(save('rotated-fixture'),configured);
  assert.equal(statSync(file).mode&0o777,0o600);
  assert.equal(bailianCredentials(home,env).read(),'rotated-fixture');
  assert.deepEqual(clear(),missing);
  assert.equal(reader.read(),undefined);
  assert.equal(existsSync(file),false);
  assert.equal(minimax.read(),'minimax-fixture');
  assert.equal(readFileSync(join(home,'.config','opennova','ark-image-gif.key'),'utf8'),'ark-fixture');
});

test('managed Bailian keys take precedence and cannot be changed through the web routes',t=>{
  const {home,env,file,status,save,clear}=fixture(t);
  save(fixtureKey);
  env.DASHSCOPE_API_KEY=' env-fixture ';
  assert.deepEqual(status(),{...configured,managed:true});
  assert.equal(bailianCredentials(home,env).read(),'env-fixture');
  assert.throws(()=>clear(),{message:'invalid_media_credential'});
  assert.throws(()=>save('replacement'),{message:'invalid_media_credential'});
  env.DASHSCOPE_API_KEY='malformed key';
  assert.deepEqual(status(),{...invalid,managed:true});
  assert.equal(bailianCredentials(home,env).read(),undefined);
  assert.equal(readFileSync(file,'utf8'),fixtureKey);
});

test('an unavailable workbench returns a fixed error and points to media settings',t=>{
  const {home,env}=fixture(t);
  assert.throws(()=>mediaCredentialControl('/media-credentials',{provider:'bailian'},env,join(home,'missing')),
    {message:'bailian_credentials_unavailable'});
  assert.match(errorText({code:'bailian_credentials_unavailable'}),/设置 → 媒体生成 → 阿里云百炼/);
});

test('malformed keys, unsafe files and directory links are never used for permission checks',async t=>{
  const {home,env,file,status,save,call,check}=fixture(t);
  for(const key of [null,42,[],{},'','key\nsecond','x'.repeat(16_385)]){
    assert.throws(()=>save(key),{message:'invalid_media_credential'});
  }
  for(const path of ['/media-credential-check','/media-credential-clear','/media-credentials']){
    assert.throws(()=>call(path,{apiKey:fixtureKey}),{message:'invalid_media_credential'});
  }
  assert.throws(()=>call('/media-credential-save',{apiKey:fixtureKey,url:'https://example.test'}),{message:'invalid_media_credential'});
  save(fixtureKey);
  chmodSync(file,0o644);
  assert.deepEqual(status(),invalid);
  let requests=0;
  assert.deepEqual(await check(()=>requests++),{...invalid,check:'missing'});
  assert.equal(requests,0);
  rmSync(join(home,'credentials'),{recursive:true});
  const other=join(home,'another-workbench');
  mkdirSync(other);
  const otherFile=join(other,'bailian.key');
  writeFileSync(otherFile,'other-fixture',{mode:0o600});
  symlinkSync(other,join(home,'credentials'));
  assert.deepEqual(status(),invalid);
  assert.equal(bailianCredentials(home,env).read(),undefined);
  assert.throws(()=>save(fixtureKey),{message:'media_credential_save_failed'});
  assert.throws(()=>call('/media-credential-clear'),{message:'media_credential_save_failed'});
  assert.equal(readFileSync(otherFile,'utf8'),'other-fixture');
});

test('HappyWan authorization only queries inference permissions and returns known model flags',async t=>{
  const {save,check}=fixture(t);
  save(fixtureKey);
  const requests=[];
  const state=await check(async (url,options)=>{
    requests.push({url,options});
    return Response.json({success:true,request_id:fixtureKey,output:{permissions:[
      {model:'happywan',name:fixtureKey,permissions:{inference:true}},
      {model:'happywan-prime',permissions:{inference:false,deploy:true}},
      {model:'happywan-prime-preview',permissions:{inference:true}},
      {model:fixtureKey,permissions:{inference:true}},
    ]}});
  });
  assert.equal(requests.length,1);
  const [{url,options}]=requests;
  assert.equal(url,'https://dashscope.aliyuncs.com/api/v1/models/permissions?name=happywan&authorization_scope=AUTHORIZED&action=INFERENCE');
  assert.equal(options.method,'GET');
  assert.equal(options.redirect,'error');
  assert.equal(options.body,undefined);
  assert.equal(options.headers.Authorization,'Bearer '+fixtureKey);
  assert.deepEqual(state,{...configured,check:'ok',permissions:{happywan:true,'happywan-prime':false}});
  const none=await check(async()=>Response.json({output:{permissions:[]}}));
  assert.deepEqual(none,{...configured,check:'ok',permissions:{happywan:false,'happywan-prime':false}});
});

test('Bailian checks suppress remote error details and discard stale results after key replacement',async t=>{
  const {save,check}=fixture(t);
  save(fixtureKey);
  for(const [status,reason] of [[401,'unauthorized'],[403,'forbidden'],[429,'unavailable'],[500,'unavailable']]){
    const result=await check(async()=>Response.json({message:fixtureKey},{status}));
    assert.deepEqual(result,{...configured,check:reason});
  }
  for(const failure of [
    async()=>{throw Error(fixtureKey);},
    async()=>new Response(fixtureKey),
    async()=>Response.json({success:false,message:fixtureKey,output:{permissions:[]}}),
    async()=>Response.json({success:true,output:{}}),
  ])assert.deepEqual(await check(failure),{...configured,check:'unavailable'});
  const changed=await check(async()=>{
    save('rotated-fixture');
    return Response.json({output:{permissions:[{model:'happywan',permissions:{inference:true}}]}});
  });
  assert.deepEqual(changed,{...configured,check:'changed'});
});

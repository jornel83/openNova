import test from 'node:test';
import assert from 'node:assert/strict';
import {authorizeAccount,parseAuthorizationArgs,authorizationFailureText} from '../authorize.mjs';
test('native login diagnostics expose only allowed codes and valid upstream statuses',()=>{
 for(const [code,status,reason] of [
   ['api_error',403,/拒绝/],['api_error',429,/频繁/],['api_error',503,/暂时不可用/],
   ['discovery_failed',200,/验证/],['network_error',undefined,/无法连接/],
   ['proxy_configuration_unavailable',undefined,/代理配置不可用/],
 ]){
   const text=authorizationFailureText({code,status,message:'https://secret.invalid/?token=private',requestId:'private'});
   assert.ok(text.includes(code));assert.match(text,reason);
   assert.match(text,/设置与诊断 → 测试连接/);
   if(status)assert.ok(text.includes('HTTP '+status));
   else assert.doesNotMatch(text,/HTTP/);
   assert.doesNotMatch(text,/secret|https:|token|private/);
 }
 for(const status of ['403',99,600,429.1])assert.doesNotMatch(authorizationFailureText({status,code:'secret_code',message:'secret_text'}),/HTTP|secret/);
 assert.match(authorizationFailureText({code:'secret_code',status:502}),/api_error，HTTP 502/);
});
const old={status:'connected',sharing:true,profileId:'old',profileLabel:'Original'};
test('default login leaves a connected account untouched; malformed switch arguments fail before touching credentials',async()=>{
 let calls=0;const clientFactory=async()=>({getSession:async()=>old,signIn:async()=>{calls++;}});
 assert.equal(await authorizeAccount([],{clientFactory,log:()=>{}}),old);assert.equal(calls,0);
 for(const args of [['--new'],['--select-account'],['--select-account','../escape'],['--add-account','--list-accounts']])assert.throws(()=>parseAuthorizationArgs(args),/invalid_authorization_arguments/);
});
test('adding an account starts explicit new-profile OAuth, keeps the old profile, and only redirects to official sign-in',async()=>{
 let received,login;const newer={...old,profileId:'new',profileLabel:'Second'};
 const clientFactory=async({openBrowser})=>({signIn:async options=>{received=options;openBrowser('https://auth.openai.com/oauth/authorize?state=fixture');
  const response=await fetch(login,{redirect:'manual'});assert.equal(response.status,302);assert.equal(new URL(response.headers.get('location')).origin,'https://auth.openai.com');assert.equal(response.headers.get('cache-control'),'no-store');
  assert.equal((await fetch(login,{method:'POST'})).status,403);return newer;
 }});
 const result=await authorizeAccount(['--add-account'],{clientFactory,port:0,log:message=>{const m=message.match(/http:\/\/127\.0\.0\.1:\d+\/login/);if(m)login=m[0];}});
 assert.deepEqual(received,{newProfile:true});assert.equal(result,newer);
 await assert.rejects(authorizeAccount(['--add-account'],{port:0,log:()=>{},clientFactory:async({openBrowser})=>({signIn:async()=>{openBrowser('https://example.com/login');}})}),/unexpected_auth_origin/);
});
test('cancelled authorization does not disconnect the old profile; pending registration resumes without selecting early',async()=>{
 const selected=[];let received;
 const clientFactory=async()=>({listProfiles:async()=>[{id:'pending',pending:true,status:'disconnected'}],selectProfile:async id=>selected.push(id),signIn:async options=>{received=options;throw Error('cancelled');}});
 await assert.rejects(authorizeAccount(['--select-account','pending'],{clientFactory,port:0,log:()=>{}}),/cancelled/);
 assert.deepEqual(received,{profileId:'pending'});assert.deepEqual(selected,[]);
});
test('selecting an existing connected account reuses its registration; listing never exposes extra credential fields',async()=>{
 let chosen,output;const profile={...old,id:'old',label:'Original',credentials:'DO_NOT_LOG'};
 const clientFactory=async()=>({getSession:async()=>old,listProfiles:async()=>[profile],selectProfile:async id=>{chosen=id;return old;}});
 assert.equal(await authorizeAccount(['--select-account','old'],{clientFactory,log:()=>{}}),old);assert.equal(chosen,'old');
 await authorizeAccount(['--list-accounts'],{clientFactory,log:text=>output=text});assert.doesNotMatch(output,/DO_NOT_LOG|credentials/);assert.equal(JSON.parse(output)[0].active,true);
});

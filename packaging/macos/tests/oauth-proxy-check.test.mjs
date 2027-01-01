import test from 'node:test';
import assert from 'node:assert/strict';
import {checkAuthorizationRoute} from '../../../services/runtime/oauth-proxy-check.mjs';

const issuer='https://auth.openai.com';
const metadata={issuer,authorization_endpoint:issuer+'/authorize',token_endpoint:issuer+'/token',jwks_uri:issuer+'/keys'};
const secret='private-proxy-fixture';
const fixture=(response,timeoutMs=1000)=>checkAuthorizationRoute({fetchImpl:async()=>response,timeoutMs});

function failure(result,why){
  assert.equal(result.ok,false);
  assert.deepEqual(Object.keys(result).sort(),['ok','text']);
  assert.match(result.text,why);
  assert.doesNotMatch(result.text,/private-proxy-fixture|https?:|auth\.openai|\.test|127\.0\.0\.1|[\n\r]/);
}

test('isolated discovery makes one fixed unauthenticated GET and never requests a login or keys',async()=>{
  const calls=[];
  const result=await checkAuthorizationRoute({fetchImpl:async(url,options)=>{
    calls.push({url,options});
    return Response.json({...metadata,revocation_endpoint:issuer+'/revoke',additional:secret});
  }});
  assert.equal(calls.length,1);
  const [{url,options}]=calls;
  assert.equal(url,issuer+'/.well-known/openid-configuration');
  assert.equal(options.method,'GET');
  assert.equal(options.redirect,'manual');
  assert.equal(options.credentials,'omit');
  assert.equal(options.cache,'no-store');
  assert.deepEqual(options.headers,{accept:'application/json'});
  assert.equal(options.body,undefined);
  assert.equal(result.ok,true);
  assert.match(result.text,/HTTP 200/);
  assert.ok(!result.text.includes(secret));
  assert.equal((await fixture(Response.json(metadata))).ok,true);
});

test('discovery requires the same issuer and trusted SIWC endpoints',async()=>{
  const bad=[
    null,[],{}, {...metadata,issuer:issuer+'/'},{...metadata,issuer:'https://other.test'},
    ...['authorization_endpoint','token_endpoint','jwks_uri'].map(k=>({...metadata,[k]:undefined}))
  ];
  for(const key of ['authorization_endpoint','token_endpoint','jwks_uri','revocation_endpoint']){
    for(const value of [null,[],true,'/endpoint','http://auth.openai.com/path',issuer+'.test/path',
      issuer+':8443/token','https://user:'+secret+'@auth.openai.com/token',issuer+'/token#'+secret,
      issuer+'/to\nken','blob:'+issuer+'/token','https://[bad']){
      bad.push({...metadata,[key]:value});
    }
  }
  for(const item of bad)failure(await fixture(Response.json(item)),/HTTP 200.*无效/);
  failure(await fixture(new Response('<html>'+secret+'</html>')),/HTTP 200.*无效/);
  failure(await fixture(new Response(null)),/HTTP 200.*无效/);
});

test('HTTP errors, redirects and spoofed response URLs never reveal body, location or status text',async()=>{
  for(const status of [201,301,302,307,308,401,403,407,429,500,503]){
    const response=new Response(secret,{status,statusText:secret,headers:{location:'https://elsewhere.test/'+secret}});
    const result=await fixture(response);
    failure(result,new RegExp('HTTP '+status));
    if(status>=300&&status<400)assert.match(result.text,/重定向/);
    if(status===407)assert.match(result.text,/代理/);
  }
  for(const [name,value] of [['url','https://other.test/'+secret],['redirected',true],['status',secret]]){
    const response=Response.json(metadata);
    Object.defineProperty(response,name,{value});
    failure(await fixture(response),/来源|状态/);
  }
});

test('discovery caps declared and streamed bytes and requires valid UTF-8',async()=>{
  failure(await fixture(Response.json(metadata,{headers:{'content-length':'1000000'}})),/过大/);
  let cancelled=false;
  const body=new ReadableStream({
    start(controller){
      controller.enqueue(new Uint8Array(65536));
      controller.enqueue(new Uint8Array(1));
    },
    cancel(){cancelled=true;}
  });
  failure(await fixture(new Response(body,{headers:{'content-length':'2'}})),/过大/);
  assert.equal(cancelled,true);
  const raw=Buffer.from(JSON.stringify({...metadata,extra:'!'}));
  raw[raw.indexOf('!')]=0xff;
  failure(await fixture(new Response(raw)),/无效/);
});

test('timeout includes both connection and stalled body reads',async()=>{
  for(const phase of ['headers','body']){
    let signal,cancelled=false;
    const result=await checkAuthorizationRoute({timeoutMs:20,fetchImpl:async(_,options)=>{
      signal=options.signal;
      if(phase==='headers')return new Promise(()=>{});
      return new Response(new ReadableStream({cancel(){cancelled=true;}}));
    }});
    failure(result,/超时/);
    assert.equal(signal.aborted,true);
    if(phase==='body')assert.equal(cancelled,true);
  }
});

test('nested network and CONNECT failures are mapped to fixed safe descriptions',async()=>{
  for(const [code,reason] of [['ENOTFOUND',/DNS/],['ECONNRESET',/中断/],['ETIMEDOUT',/超时/],
    ['ECONNREFUSED',/拒绝/],['ENETUNREACH',/不可达/],['UND_ERR_BODY_TIMEOUT',/超时/],
    ['ERR_TLS_CERT_ALTNAME_INVALID',/证书/],['SELF_SIGNED_CERT_IN_CHAIN',/证书/],
    ['UNKNOWN_'+secret,/无法连接/]]){
    const result=await checkAuthorizationRoute({fetchImpl:async()=>{
      throw new TypeError(secret,{cause:Object.assign(new Error('http://127.0.0.1/'+secret),{code})});
    }});
    failure(result,reason);
  }
  failure(await checkAuthorizationRoute({fetchImpl:async()=>{
    throw new Error(secret,{cause:new Error('Proxy response (407) '+secret)});
  }}),/HTTP 407.*代理/);
});

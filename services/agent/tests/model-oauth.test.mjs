import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {copyFileSync,mkdtempSync,readdirSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {createServer,get} from 'node:http';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {setImmediate} from 'node:timers/promises';
import {createModelOAuth,getGoogleModelAccess,googleOAuthSettings} from '../model-oauth.mjs';
import {siwcModule} from '../siwc.mjs';

const google = {projectId:'nova-demo',clientId:'test.apps.googleusercontent.com',clientSecret:'client-test-secret'};
const grant = {access_token:'test-access',refresh_token:'test-refresh',scope:'https://www.googleapis.com/auth/cloud-platform',token_type:'Bearer',expires_in:3600};
function setup(t, options={}) {
  const home = mkdtempSync(join(tmpdir(),'nova-model-oauth-'));
  const oauth = createModelOAuth({home,...options});
  t.after(() => {oauth.close(); rmSync(home,{force:true,recursive:true});});
  return {home,oauth};
}
function callback(authorizationUrl, values={}) {
  const auth = new URL(authorizationUrl);
  const url = new URL(auth.searchParams.get('redirect_uri'));
  url.search = new URLSearchParams({state:auth.searchParams.get('state'),code:'sample-code',...values}).toString();
  return fetch(url);
}
async function settled(oauth, flowId) {
  const deadline = Date.now()+2000;
  while (oauth.status(flowId).status === 'pending' && Date.now()<deadline) await setImmediate();
  return oauth.status(flowId);
}

test('Google PKCE pins its callback and host, grants Vertex access and only exposes public metadata',async t => {
  let exchange;
  const {oauth,home} = setup(t,{fetchImpl:async (url,options) => {assert.equal(url,'https://oauth2.googleapis.com/token');exchange=options.body;return Response.json(grant);}});
  assert.equal(oauth.connected('google'),false);
  await assert.rejects(oauth.start('google'),/google_oauth_client_required/);
  const {flowId,authorizationUrl} = await oauth.start('google',google);
  const url = new URL(authorizationUrl);
  assert.equal(url.origin,'https://accounts.google.com');
  assert.equal(url.searchParams.get('code_challenge_method'),'S256');
  assert.equal(authorizationUrl.includes(google.clientSecret),false);
  assert.equal((await callback(authorizationUrl,{state:'unrelated'})).status,400);
  assert.deepEqual(oauth.status(flowId),{status:'pending'});
  await assert.rejects(oauth.start('google',google),/oauth_in_progress/);
  assert.equal((await callback(authorizationUrl)).status,200);
  assert.deepEqual(await settled(oauth,flowId),{status:'connected'});
  assert.equal(exchange.get('redirect_uri'),url.searchParams.get('redirect_uri'));
  assert.equal(createHash('sha256').update(exchange.get('code_verifier')).digest('base64url'),url.searchParams.get('code_challenge'));
  assert.equal(exchange.get('client_secret'),google.clientSecret);
  assert.equal(exchange.get('code'),'sample-code');
  assert.deepEqual(googleOAuthSettings(home),{projectId:'nova-demo',clientId:google.clientId,hasClientSecret:true,connected:true});
  assert.deepEqual(await getGoogleModelAccess(home),{projectId:'nova-demo',accessToken:'test-access',baseUrl:'https://aiplatform.googleapis.com/v1/projects/nova-demo/locations/global/endpoints/openapi'});
  const [filename] = readdirSync(home);
  assert.equal(statSync(join(home,filename)).mode & 0o777,0o600);
  // Stored desktop secrets are reused on reconnect only for their own client ID.
  await assert.rejects(oauth.start('google',{clientId:'other.apps.googleusercontent.com'}),/google_oauth_client_required/);
  const reconnect = await oauth.start('google',{projectId:'other-nova'});
  oauth.cancel(reconnect.flowId);
  assert.deepEqual(await settled(oauth,reconnect.flowId),{status:'failed',error:'oauth_cancelled'});
  assert.equal(googleOAuthSettings(home).projectId,'nova-demo');
});

test('canceling/removing a Google connection during code exchange cannot restore the tokens',async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const {oauth,home} = setup(t,{fetchImpl:async () => {entered.resolve();return release.promise;}});
  const {flowId,authorizationUrl} = await oauth.start('google',google);
  await callback(authorizationUrl);
  await entered.promise;
  oauth.disconnectGoogle();
  release.resolve(Response.json(grant));
  await setImmediate();
  assert.deepEqual(oauth.status(flowId),{status:'failed',error:'oauth_cancelled'});
  assert.equal(googleOAuthSettings(home).connected,false);
  await assert.rejects(getGoogleModelAccess(home),/google_authorization_required/);
});

test('refresh uses the Google token endpoint, caches the refreshed token, and honors removal during a request',async t => {
  const {oauth,home} = setup(t,{fetchImpl:async () => Response.json({...grant,expires_in:1})});
  const {flowId,authorizationUrl} = await oauth.start('google',google);
  await callback(authorizationUrl);
  assert.equal((await settled(oauth,flowId)).status,'connected');
  const renewing = getGoogleModelAccess(home,{fetchImpl:async (url,{body}) => {
    assert.equal(url,'https://oauth2.googleapis.com/token');
    assert.equal(body.get('grant_type'),'refresh_token');
    assert.equal(body.get('refresh_token'),grant.refresh_token);
    return Response.json({...grant,access_token:'renewed'});
  }});
  assert.equal((await renewing).accessToken,'renewed');
  assert.equal((await getGoogleModelAccess(home,{fetchImpl:assert.fail})).accessToken,'renewed');
  const reconnect = await oauth.start('google');
  await callback(reconnect.authorizationUrl);
  assert.equal((await settled(oauth,reconnect.flowId)).status,'connected');
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const access = getGoogleModelAccess(home,{fetchImpl:async () => {entered.resolve();return release.promise;}});
  await entered.promise;
  oauth.disconnectGoogle();
  release.resolve(Response.json({...grant,access_token:'refreshed'}));
  await assert.rejects(access,/google_authorization_required/);
  assert.deepEqual(readdirSync(home),[]);
});

test('ChatGPT resumes pending SIWC registration and exposes only the official browser URL and result',async t => {
  const gate = Promise.withResolvers();
  const {oauth} = setup(t,{clientFactory:({openBrowser}={}) => ({
    getSession:async () => ({status:'disconnected',sharing:false}),
    listProfiles:async () => [{id:'previous-registration',pending:true}],
    signIn:async ({profileId,reconsent}) => {
      assert.equal(profileId,'previous-registration');assert.equal(reconsent,true);
      openBrowser('https://auth.openai.com/authorize?state=test');return gate.promise;
    },
  })});
  assert.equal(await oauth.connected('chatgpt'),false);
  const {flowId,authorizationUrl} = await oauth.start('chatgpt');
  assert.equal(new URL(authorizationUrl).origin,'https://auth.openai.com');
  assert.deepEqual(oauth.status(flowId),{status:'pending'});
  gate.resolve({status:'connected',sharing:true,identity:{email:'private@example.com'}});
  assert.deepEqual(await settled(oauth,flowId),{status:'connected'});
  assert.throws(() => oauth.status('wrong-id'),/oauth_flow_not_found/);
});

test('switching always requests an unbound registration and preserves the SDK result on refusal or cancellation',async t => {
  let complete;
  const {oauth} = setup(t,{clientFactory:({openBrowser}) => ({
    listProfiles:assert.fail,
    signIn:async ({newProfile,profileId,selectAccount,reconsent,signal}) => {
      assert.equal(newProfile,true);
      assert.equal(selectAccount,true);
      assert.equal(reconsent,true);
      assert.equal(profileId,undefined);
      const gate = Promise.withResolvers();
      complete = gate;
      signal.addEventListener('abort',() => gate.reject(signal.reason),{once:true});
      openBrowser('https://auth.openai.com/authorize');
      return gate.promise;
    },
  })});
  for (const code of ['access_denied','same_account_selected','sharing_not_enabled']) {
    const {flowId} = await oauth.start('chatgpt',{switchAccount:true});
    await assert.rejects(oauth.selectChatGPTAccount('second'),/connection_busy/);
    complete.reject(Object.assign(Error('Private provider message'),{code}));
    assert.deepEqual(await settled(oauth,flowId),{status:'failed',error:code});
  }
  const late=await oauth.start('chatgpt',{switchAccount:true});
  complete.reject(Object.assign(Error('private body'),{code:'api_error',status:429}));
  assert.deepEqual(await settled(oauth,late.flowId),{status:'failed',error:'api_error',httpStatus:429});
  const cancelling = await oauth.start('chatgpt',{switchAccount:true});
  assert.deepEqual(await oauth.cancel(cancelling.flowId),{status:'failed',error:'oauth_cancelled'});
  const committed = await oauth.start('chatgpt',{switchAccount:true});
  complete.resolve({status:'connected',sharing:true});
  assert.deepEqual(await oauth.cancel(committed.flowId),{status:'connected'});
});

test('the account picker exposes only usable alternatives and serializes selection against browser sign-in',async t => {
  const gate = Promise.withResolvers();
  const profiles = [
    {id:'first',identity:{email:'first@example.test'},active:true,status:'connected',sharing:true},
    {id:'second',identity:{name:'Second'},status:'connected',sharing:true},
    {id:'pending',label:'Pending account',status:'disconnected',sharing:false,pending:true},
    {id:'offline',label:'Needs login',status:'reauth_required',sharing:false},
    {id:'private',label:'No sharing',status:'connected',sharing:false},
  ];
  const {oauth} = setup(t,{clientFactory:() => ({
    listProfiles:async () => profiles,
    selectProfile:async (id,options) => {
      assert.deepEqual(options,{requireSharing:true});
      if (id === 'missing') throw Object.assign(Error('Private client detail'),{code:'profile_not_found'});
      assert.equal(id,'second');
      await gate.promise;
      for (const profile of profiles) profile.active = profile.id === id;
    },
  })});
  assert.deepEqual(await oauth.chatGPTConnection(),{connected:true,accountLabel:'first@example.test',accounts:[{id:'second',label:'Second'}]});
  await assert.rejects(oauth.selectChatGPTAccount('missing'),/^Error: profile_not_found$/);
  const selection = oauth.selectChatGPTAccount('second');
  await assert.rejects(oauth.selectChatGPTAccount('first'),/connection_busy/);
  await assert.rejects(oauth.start('chatgpt',{switchAccount:true}),/connection_busy/);
  gate.resolve();
  await selection;
  assert.deepEqual(await oauth.chatGPTConnection(),{connected:true,accountLabel:'Second',accounts:[{id:'first',label:'first@example.test'}]});
  profiles[0].label = 'Connection 1';
  profiles[1].label = 'Connection 2';
  profiles[1].identity.email = profiles[0].identity.email;
  assert.deepEqual(await oauth.chatGPTConnection(),{connected:true,accountLabel:'first@example.test（Connection 2）',
    accounts:[{id:'first',label:'first@example.test（Connection 1）'}]});
});

test('empty Beta settings never initialize an SDK or a Keychain while inspecting account status',async t => {
  const home=mkdtempSync(join(tmpdir(),'nova-empty-beta-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  for (const file of ['chatgpt.mjs','model-oauth.mjs','google-oauth.mjs','authorization-failure.mjs'])
    copyFileSync(new URL('../'+file,import.meta.url),join(home,file));
  writeFileSync(join(home,'settings.mjs'),`
    export const modelCredentialFile=()=>{ throw Error('unexpected Google grant access'); };
    export const loadSettings=()=>({storageDir:import.meta.dirname});`);
  writeFileSync(join(home,'siwc.mjs'),`
    export let attempts=0;
    export function siwcModule(){ attempts++;throw Error('siwc_build_missing'); }`);
  const {createModelOAuth}=await import(pathToFileURL(join(home,'model-oauth.mjs')));
  const sdk=await import(pathToFileURL(join(home,'siwc.mjs')));
  const oauth=createModelOAuth({home});
  t.after(()=>oauth.close());
  assert.deepEqual(await oauth.chatGPTConnection(),{connected:false,accounts:[]});
  assert.equal(await oauth.connected('chatgpt'),false);
  await assert.rejects(oauth.selectChatGPTAccount('stale-profile'),/profile_not_found/);
  assert.equal(sdk.attempts,0);
  await assert.rejects(oauth.start('chatgpt'),/siwc_build_missing/);
  assert.equal(sdk.attempts,1);
  writeFileSync(join(home,'chatgpt-auth.json'),'{}');
  assert.equal(await oauth.connected('chatgpt'),false);
  assert.equal(sdk.attempts,2);
});

test('failed storage access and a cancelled setup never start a browser transaction',async t=>{
  const gate=Promise.withResolvers();
  let ready=false;
  const {oauth}=setup(t,{clientFactory:()=>({
    listProfiles:async()=>{
      if (!ready) throw Object.assign(Error('private diagnostic'),{code:'storage_encryption_unavailable'});
      return gate.promise;
    },
    signIn:assert.fail,
  })});
  await assert.rejects(oauth.start('chatgpt'),{message:'secure_storage_unavailable'});
  ready=true;
  const starting=oauth.start('chatgpt');
  await setImmediate();
  oauth.close();
  gate.resolve([]);
  await assert.rejects(starting,{message:'oauth_cancelled'});
});

test('ChatGPT disallows caller-provided registrations, unsafe browser URLs and stale sharing values',async t=>{
  const issuer='https://auth.openai.com/authorize';
  let link, attempts=0;
  const {oauth}=setup(t,{clientFactory:({openBrowser})=>({
    listProfiles:async()=>[],
    signIn:async()=>{
      attempts++;
      openBrowser(link);
      return {status:'connected',sharing:'false'};
    },
  })});
  for (const options of [{switchAccount:'true'},{profileId:'other'},{redirectPort:0},{token:'private'}])
    await assert.rejects(oauth.start('chatgpt',options),/invalid_model_settings/);
  assert.equal(attempts,0);
  for (link of ['https://example.invalid/authorize','blob:'+issuer,issuer+'#token',
    issuer+'?id_token_hint=private',issuer+'?code_verifier=private',issuer+'?redirect_uri=https://example.invalid/']){
    await assert.rejects(oauth.start('chatgpt'),{message:'model_oauth_failed'});
  }
  link=issuer;
  const {flowId}=await oauth.start('chatgpt');
  assert.deepEqual(await settled(oauth,flowId),{status:'failed',error:'sharing_not_enabled'});
});

test('SIWC discovery failures preserve only the HTTP status and safe code before opening a browser',async t=>{
  const {createChatGPT}=await import(pathToFileURL(siwcModule()));
  let response;
  const network=t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(String(url),'https://auth.openai.com/.well-known/openid-configuration');
    return response();
  });
  const {oauth,home}=setup(t,{clientFactory:()=>createChatGPT({
    appName:'Test',appId:'test',storageDir:home,redirectPort:0,openBrowser:assert.fail,
    credentialEncryption:{id:'test',isAvailable:()=>true,encrypt:assert.fail,decrypt:assert.fail},
  })});
  const secret='https://private.invalid/?code=do-not-forward';
  const cases=[
    ...[403,429,503].map(status=>[()=>new Response(secret,{status}),'api_error',status]),
    [()=>Response.json({error:secret},{status:502}),'discovery_failed',502],
    [()=>Response.json({issuer:'https://auth.openai.com',authorization_endpoint:'broken'}),'discovery_failed',200],
    [()=>new Response(secret),'invalid_response',200],
    [()=>{throw Error(secret);},'network_error',undefined],
  ];
  for(const [simulate,code,status] of cases){
    response=simulate;
    await assert.rejects(oauth.start('chatgpt'),error=>{
      assert.equal(error.message,code);
      assert.equal(error.httpStatus,status);
      assert.doesNotMatch(JSON.stringify(error),/private|do-not-forward/);
      return true;
    });
  }
  assert.equal(network.mock.callCount(),cases.length);
});

test('SIWC loopback conflict, cancellation, restart and stale callback stay isolated with mock discovery',async t=>{
  // Use a spare loopback port for the same SDK listener as the app. Neither
  // the regular 14555 port nor any real identity, storage or browser is used.
  const busy=createServer();
  t.after(()=>busy.close());
  busy.listen(0,'127.0.0.1');
  await once(busy,'listening');
  const port=busy.address().port;
  const issuer='https://auth.openai.com';
  const network=t.mock.method(globalThis,'fetch',async url=>{
    assert.equal(String(url),issuer+'/.well-known/openid-configuration');
    return Response.json({issuer,authorization_endpoint:issuer+'/authorize',token_endpoint:issuer+'/token',jwks_uri:issuer+'/keys'});
  });
  const {createChatGPT}=await import(pathToFileURL(siwcModule()));
  const {oauth,home}=setup(t,{clientFactory:({openBrowser}={})=>createChatGPT({
    appName:'Test',appId:'test',storageDir:home,redirectPort:port,openBrowser:openBrowser??assert.fail,
    credentialEncryption:{id:'test',isAvailable:()=>true,encrypt:assert.fail,decrypt:assert.fail},
  })});
  assert.equal(await oauth.connected('chatgpt'),false);
  assert.equal(network.mock.callCount(),0);
  await assert.rejects(oauth.start('chatgpt'),{message:'callback_port_unavailable'});
  assert.equal(busy.listening,true);
  await new Promise(resolve=>busy.close(resolve));
  const initial=await oauth.start('chatgpt');
  assert.throws(()=>oauth.status(initial.flowId,'google'),/oauth_flow_not_found/);
  await assert.rejects(oauth.cancel(initial.flowId,'google'),/oauth_flow_not_found/);
  assert.equal(oauth.status(initial.flowId,'chatgpt').status,'pending');
  assert.deepEqual(await oauth.cancel(initial.flowId,'chatgpt'),{status:'failed',error:'oauth_cancelled'});
  const next=await oauth.start('chatgpt');
  await assert.rejects(oauth.cancel(initial.flowId),/oauth_flow_not_found/);
  const redirect='http://127.0.0.1:'+port+'/auth/callback';
  async function deny({authorizationUrl}){
    const params=new URL(authorizationUrl).searchParams;
    assert.equal(params.get('redirect_uri'),redirect);
    assert.equal(params.get('code_challenge_method'),'S256');
    const query=new URLSearchParams({state:params.get('state'),error:'access_denied'});
    return new Promise((resolve,reject)=>{
      get(redirect+'?'+query,{agent:false},response=>{
        response.on('error',reject);
        response.on('end',()=>resolve(response.statusCode));
        response.resume();
      }).on('error',reject);
    });
  }
  assert.equal(await deny(initial),400);
  assert.equal(oauth.status(next.flowId).status,'pending');
  assert.equal(await deny(next),200);
  assert.deepEqual(await settled(oauth,next.flowId),{status:'failed',error:'access_denied'});
  assert.equal(network.mock.callCount(),1);
  assert.deepEqual(await oauth.chatGPTConnection(),{connected:false,accounts:[]});
  assert.deepEqual(readdirSync(home),['chatgpt-host.json']);
});

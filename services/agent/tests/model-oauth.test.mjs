import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,readdirSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate} from 'node:timers/promises';
import {createModelOAuth,getGoogleModelAccess,googleOAuthSettings} from '../model-oauth.mjs';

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

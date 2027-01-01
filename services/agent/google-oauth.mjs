/** Google Desktop OAuth credentials for the Vertex AI OpenAI-compatible endpoint. */
import {createHash, randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import {mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {modelCredentialFile} from './settings.mjs';

const scope = 'https://www.googleapis.com/auth/cloud-platform';
const tokenEndpoint = 'https://oauth2.googleapis.com/token';
const credentialFile = home => modelCredentialFile(home, 'google-model-oauth.json');
const accessCache = new Map();
const projectPattern = /^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]{6,20})$/;
const clientPattern = /^[a-zA-Z0-9_-]{1,240}\.apps\.googleusercontent\.com$/;
const fresh = token => token && token.expiresAt > Date.now() + 60_000;

function readGrant(home) {
  try {
    const grant = JSON.parse(readFileSync(credentialFile(home), 'utf8'));
    if (!validClient(grant) || typeof grant.refreshToken !== 'string' || !grant.refreshToken || !grant.id) throw Error();
    return grant;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw Error('google_credentials_unavailable');
  }
}

function validClient({projectId,clientId,clientSecret}) {
  return typeof projectId === 'string' && projectPattern.test(projectId) &&
    typeof clientId === 'string' && clientPattern.test(clientId) &&
    typeof clientSecret === 'string' && clientSecret.length > 0 && clientSecret.length <= 512 && !/\s/.test(clientSecret);
}

export function googleOAuthSettings(home) {
  const grant = readGrant(home);
  if (!grant) return {connected:false,hasClientSecret:false};
  return {connected:true,hasClientSecret:true,projectId:grant.projectId,clientId:grant.clientId};
}

export const isGoogleConnected = home => googleOAuthSettings(home).connected;

export function clearGoogleGrant(home) {
  rmSync(credentialFile(home), {force:true});
  accessCache.delete(home);
}

function saveGrant(home, grant) {
  mkdirSync(home, {recursive:true,mode:0o700});
  const file = credentialFile(home), tmp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(grant), {flag:'wx',mode:0o600});
    renameSync(tmp, file);
    accessCache.delete(home);
  } finally { rmSync(tmp, {force:true}); }
}

function credentialsForSignIn(home, options) {
  const previous = readGrant(home);
  const projectId = options.projectId?.trim() || previous?.projectId;
  const clientId = options.clientId?.trim() || previous?.clientId;
  const clientSecret = options.clientSecret?.trim() || (clientId === previous?.clientId ? previous?.clientSecret : undefined);
  const client = {projectId,clientId,clientSecret};
  if (!validClient(client)) throw Error('google_oauth_client_required');
  return client;
}

async function requestToken(client, fields, signal, fetchImpl) {
  const timeout = AbortSignal.timeout(20_000);
  const response = await fetchImpl(tokenEndpoint, {
    method:'POST', redirect:'error', signal:signal ? AbortSignal.any([signal,timeout]) : timeout,
    body:new URLSearchParams({client_id:client.clientId,client_secret:client.clientSecret,...fields}),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = data.error === 'invalid_grant' ? 'google_authorization_required' : 'google_token_exchange_failed';
    throw Object.assign(Error(code), {status:response.status});
  }
  if (typeof data.access_token !== 'string' || !data.access_token || data.token_type?.toLowerCase() !== 'bearer' ||
      !Number.isFinite(data.expires_in) || data.expires_in <= 0 || (data.scope && !data.scope.split(' ').includes(scope))) {
    throw Error('google_token_exchange_failed');
  }
  return {accessToken:data.access_token,expiresAt:Date.now()+data.expires_in*1000,refreshToken:data.refresh_token};
}

// Only interactive consent changes the saved grant. Worker refreshes cannot replace a
// subsequently selected account or recreate credentials after a disconnect.
export async function getGoogleModelAccess(home, {signal,fetchImpl=fetch}={}) {
  signal?.throwIfAborted();
  const grant = readGrant(home);
  if (!grant) throw Error('google_authorization_required');
  let token = accessCache.get(home);
  if (token?.id !== grant.id || !fresh(token)) token = grant;
  if (!fresh(token)) {
    token = await requestToken(grant,{grant_type:'refresh_token',refresh_token:grant.refreshToken},signal,fetchImpl);
    signal?.throwIfAborted();
    if (readGrant(home)?.id !== grant.id) throw Error('google_authorization_required');
    accessCache.set(home, {id:grant.id,accessToken:token.accessToken,expiresAt:token.expiresAt});
  }
  return {accessToken:token.accessToken,projectId:grant.projectId,
    baseUrl:`https://aiplatform.googleapis.com/v1/projects/${grant.projectId}/locations/global/endpoints/openapi`};
}

function sameState(values, state) {
  if (values.length !== 1) return false;
  const actual = Buffer.from(values[0]), expected = Buffer.from(state);
  return actual.length === expected.length && timingSafeEqual(actual,expected);
}

export async function signInGoogle({home,options,signal,openBrowser,fetchImpl}) {
  const client = credentialsForSignIn(home, options);
  const state = randomBytes(32).toString('base64url'), verifier = randomBytes(48).toString('base64url');
  const callback = Promise.withResolvers();
  // Ignore unrelated or repeated callbacks without consuming the active transaction.
  let redirectUri, consumed = false;
  const server = createServer({requestTimeout:15_000,headersTimeout:10_000}, (req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    if (!redirectUri || req.method !== 'GET' || req.headers.host !== new URL(redirectUri).host || consumed) {
      res.writeHead(404).end(); return;
    }
    let url;
    try { url = new URL(req.url,redirectUri); } catch { res.writeHead(400).end(); return; }
    if (url.origin !== new URL(redirectUri).origin || url.pathname !== '/' || !sameState(url.searchParams.getAll('state'),state)) {
      res.writeHead(400).end(); return;
    }
    consumed = true;
    res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8'}).end('请返回 OpenNova 工作台查看授权结果，可以关闭此页面。');
    const codes = url.searchParams.getAll('code');
    if (url.searchParams.has('error') || codes.length !== 1 || !codes[0] || codes[0].length > 8192) {
      callback.reject(Error('google_authorization_denied'));
    } else callback.resolve(codes[0]);
  });
  const onAbort = () => callback.reject(signal.reason);
  callback.promise.catch(() => {});
  server.on('error', callback.reject);
  try {
    signal.throwIfAborted();
    await new Promise((resolve,reject) => {
      server.once('error',reject);
      server.listen(0,'127.0.0.1',() => {server.off('error',reject);resolve();});
    });
    redirectUri = `http://127.0.0.1:${server.address().port}/`;
    signal.addEventListener('abort',onAbort,{once:true});
    signal.throwIfAborted();
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({client_id:client.clientId,response_type:'code',redirect_uri:redirectUri,scope,
      access_type:'offline',prompt:'consent',state,code_challenge_method:'S256',
      code_challenge:createHash('sha256').update(verifier).digest('base64url')}).toString();
    openBrowser(url.href);
    const code = await callback.promise;
    const token = await requestToken(client,{grant_type:'authorization_code',code,code_verifier:verifier,redirect_uri:redirectUri},signal,fetchImpl);
    if (typeof token.refreshToken !== 'string' || !token.refreshToken) throw Error('google_offline_access_required');
    signal.throwIfAborted();
    saveGrant(home,{id:randomUUID(),...client,...token});
  } finally {
    signal.removeEventListener('abort',onAbort);
    server.close();
    server.closeAllConnections();
  }
}

/** Renderer-facing OAuth transactions. Only the official authorization URL and safe status leave the host. */
import {randomUUID} from 'node:crypto';
import {createClient, hasChatGPTStorage} from './chatgpt.mjs';
import {friendsBeta} from './settings.mjs';
import {clearGoogleGrant, isGoogleConnected, signInGoogle} from './google-oauth.mjs';
export {getGoogleModelAccess, googleOAuthSettings, isGoogleConnected} from './google-oauth.mjs';

const origins = new Map([['chatgpt','https://auth.openai.com'],['google','https://accounts.google.com']]);
const knownErrors = new Set([
  'google_oauth_client_required','google_credentials_unavailable','google_authorization_required','google_token_exchange_failed',
  'google_authorization_denied','google_offline_access_required','oauth_cancelled','oauth_timeout','oauth_retry_required',
  'callback_port_unavailable','secure_storage_unavailable','discovery_failed','registration_upgrade_required','account_mismatch',
  'invalid_client','access_denied','sharing_not_enabled','same_account_selected','siwc_build_missing','network_error','connection_busy','connection_changed',
  'model_authorization_required','profile_not_found',
]);
function errorCode(error) {
  if (['storage_encryption_unavailable','storage_encryption_failed','storage_provider_mismatch','storage_decryption_failed'].includes(error?.code))
    return 'secure_storage_unavailable';
  return [error?.code,error?.message].find(code => knownErrors.has(code)) || 'model_oauth_failed';
}

// The workbench can display and copy this URL. Never relay credentials, callback
// results or opaque URLs whose embedded origin only appears to match the issuer.
function browserLink(id, raw) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || url.origin !== origins.get(id) || url.username || url.password || url.hash)
    throw Error('invalid_oauth_origin');
  for (const key of ['access_token','refresh_token','id_token','id_token_hint','client_secret','code','code_verifier'])
    if (url.searchParams.has(key)) throw Error('invalid_oauth_parameters');
  if (id === 'chatgpt' && url.searchParams.has('redirect_uri')) {
    const redirects = url.searchParams.getAll('redirect_uri');
    const callback = new URL(redirects[0]);
    if (redirects.length !== 1 || !callback.port || callback.port === '0' ||
        callback.href !== `http://127.0.0.1:${callback.port}/auth/callback`) throw Error('invalid_oauth_callback');
  }
  return url.href;
}

const hasSharing = profile => profile?.status === 'connected' && profile.sharing === true;
const accountLabel = profile => profile?.identity?.email || profile?.identity?.name || profile?.label;
const emptyBeta = clientFactory => friendsBeta && clientFactory === createClient && !hasChatGPTStorage();

async function chatGPTConnection(clientFactory) {
  if (emptyBeta(clientFactory)) return {connected:false,accounts:[]};
  try {
    const client = await clientFactory();
    const profiles = (await client.listProfiles()).filter(profile => profile.active || (!profile.pending && hasSharing(profile)));
    function displayLabel(profile) {
      const label = accountLabel(profile);
      // Different saved registrations (such as workspaces) can share an email.
      return profiles.some(other => other.id !== profile.id && accountLabel(other) === label)
        ? `${label}（${profile.label}）` : label;
    }
    const active = profiles.find(profile => profile.active);
    const accounts = profiles.filter(profile => !profile.active).map(profile => ({id:profile.id,label:displayLabel(profile)}));
    const label = active && displayLabel(active);
    return {connected:hasSharing(active), ...(label ? {accountLabel:label} : {}), accounts};
  } catch { return {connected:false,accounts:[]}; }
}

export async function isChatGPTConnected(clientFactory=createClient) {
  if (emptyBeta(clientFactory)) return false;
  try { return hasSharing(await (await clientFactory()).getSession()); }
  catch { return false; }
}

async function reconnectProfile(client) {
  const profiles = await client.listProfiles();
  const active = profiles.find(profile => profile.active);
  if (active && !active.requiresNewRegistration) return {};
  const pending = profiles.findLast(profile => profile.pending);
  if (pending) return {profileId:pending.id};
  return active ? {newProfile:true} : {};
}

async function signInChatGPT({clientFactory,openBrowser,signal,switchAccount}) {
  const client = await clientFactory({openBrowser});
  // Even a pending dynamic registration can be bound to the previous workspace.
  const account = switchAccount ? {newProfile:true,selectAccount:true} : await reconnectProfile(client);
  signal.throwIfAborted();
  const result = await client.signIn({...account,reconsent:true,signal});
  if (!hasSharing(result)) throw Error('sharing_not_enabled');
}

export function createModelOAuth({home,clientFactory=createClient,fetchImpl=fetch}) {
  const flows = new Map(); // One latest transaction per provider, including its final result.
  let closed = false;
  let selectingChatGPT = false;
  const find = (flowId, provider) => {
    const flow = [...flows.values()].find(value => value.id === flowId);
    if (!flow || (provider !== undefined && flows.get(provider) !== flow)) throw Error('oauth_flow_not_found');
    return flow;
  };
  function cancelFlow(flow) {
    if (flow?.result.status !== 'pending') return;
    flow.controller.abort(Error('oauth_cancelled'));
  }
  return {
    async start(id, options={}) {
      if (closed || !origins.has(id)) throw Error('invalid_oauth_provider');
      if (id === 'chatgpt' && (!options || typeof options !== 'object' || Array.isArray(options) ||
          Object.keys(options).some(key => key !== 'switchAccount' || typeof options[key] !== 'boolean')))
        throw Error('invalid_model_settings');
      if (id === 'chatgpt' && selectingChatGPT) throw Error('connection_busy');
      if (flows.get(id)?.result.status === 'pending') throw Error('oauth_in_progress');
      const ready = Promise.withResolvers();
      const flow = {id:randomUUID(),controller:new AbortController(),result:{status:'pending'}};
      flows.set(id,flow);
      const timer = setTimeout(() => flow.controller.abort(Error('oauth_timeout')), 10 * 60_000);
      timer.unref();
      const signal = flow.controller.signal;
      let opened = false;
      function openBrowser(raw) {
        signal.throwIfAborted();
        if (opened) throw Error('oauth_retry_required');
        const authorizationUrl = browserLink(id,raw);
        opened = true;
        ready.resolve({flowId:flow.id,authorizationUrl});
      }
      const run = id === 'google' ? signInGoogle({home,options,signal,openBrowser,fetchImpl})
        : signInChatGPT({clientFactory,openBrowser,signal,switchAccount:options.switchAccount === true});
      flow.finished = run.then(() => {
        // SIWC can commit just as a late cancellation arrives. Its successful
        // return is authoritative once the selected profile is on disk.
        if (!opened) throw Error('model_oauth_failed');
        flow.result = {status:'connected'};
      }).catch(error => {
        const code = errorCode(signal.aborted ? signal.reason : error);
        flow.result = {status:'failed',error:code};
        ready.reject(Error(code));
      }).finally(() => clearTimeout(timer));
      return ready.promise;
    },
    status(flowId, provider) { return {...find(flowId,provider).result}; },
    async cancel(flowId, provider) {
      const flow = find(flowId,provider);
      cancelFlow(flow);
      await flow.finished;
      return {...flow.result};
    },
    chatGPTConnection() { return chatGPTConnection(clientFactory); },
    async selectChatGPTAccount(profileId) {
      if (closed || selectingChatGPT || flows.get('chatgpt')?.result.status === 'pending') throw Error('connection_busy');
      if (typeof profileId !== 'string' || !profileId) throw Error('invalid_model_settings');
      if (emptyBeta(clientFactory)) throw Error('profile_not_found');
      selectingChatGPT = true;
      try {
        const client = await clientFactory();
        // The SDK checks sharing and usable credentials under the same lock as
        // selection, even when the caller's settings snapshot has gone stale.
        await client.selectProfile(profileId,{requireSharing:true});
      } catch (error) {
        throw Error(errorCode(error));
      } finally { selectingChatGPT = false; }
    },
    connected(id) {
      if (id === 'chatgpt') return isChatGPTConnected(clientFactory);
      if (id === 'google') return isGoogleConnected(home);
      throw Error('invalid_oauth_provider');
    },
    disconnectGoogle() { cancelFlow(flows.get('google')); clearGoogleGrant(home); },
    close() { closed = true; for (const flow of flows.values()) cancelFlow(flow); },
  };
}

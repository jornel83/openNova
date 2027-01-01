/** Non-secret machine settings; environment variables override local JSON. */
import {readFileSync, existsSync, lstatSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename, dirname, isAbsolute, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runtimeSources} from '../runtime/sources.mjs';
import {runtimePaths,writableRuntimePath} from '../runtime/paths.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const legacyBeta=existsSync(join(root,'packaging/macos/friends-beta.json'));
const folders = new Map([
  ['main','OpenNova Workbench Candidate'], ['beta','OpenNova Beta'], ['test','OpenNova Test'],
]);

// The launcher supplies both fields together. Neither OAuth options, old
// machine settings nor a tool request may select a helper or redirect storage.
function accountSpace(env) {
  const profile=env.OPENNOVA_DATA_PROFILE;
  if (profile === undefined) {
    // The historical standalone Beta compiled its own service into the
    // unsuffixed helper. Unified bundles do not need its feature marker.
    return {unified:false, profile:legacyBeta?'beta':'main', keychainPath:join(root,'output/bin/siwc-keychain')};
  }
  if (!folders.has(profile) || !isAbsolute(env.OPENNOVA_APP_DATA || '')) throw Error('invalid_agent_configuration');
  const dataRoot=writableRuntimePath(env.OPENNOVA_APP_DATA,env,root);
  for (const [id,folder] of folders) {
    if (basename(dataRoot)===folder && id!==profile) throw Error('invalid_agent_configuration');
  }
  const helper=profile==='main'?'siwc-keychain':'siwc-keychain-'+profile;
  return {unified:true,profile,dataRoot,keychainPath:join(root,'output/bin',helper)};
}

// A profile switch restarts the host. Keep the identity fixed for its lifetime.
export const accounts=Object.freeze(accountSpace(process.env));
export const friendsBeta=!accounts.unified && legacyBeta;

const proxyKeys=['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','NODE_USE_ENV_PROXY','OPENNOVA_PROXY'];
export function clearProxyEnvironment(env) {
  for (const key of Object.keys(env)) if (proxyKeys.includes(key.toUpperCase())) delete env[key];
}

// The CLI installs a policy from its frozen launch snapshot before loading
// plugins. Give both it and Node a direct baseline. Blank names also outrank
// Harness-home .env entries until the first live policy replaces them.
export function prepareHarnessProxy(env) {
  if (env.OPENNOVA_PACKAGED !== '1' || !folders.has(env.OPENNOVA_DATA_PROFILE) || !isAbsolute(env.OPENNOVA_CONFIG || '')) return false;
  clearProxyEnvironment(env);
  for (const name of proxyKeys) env[name] = env[name.toLowerCase()] = '';
  return true;
}

export async function refreshHarnessProxy(provider) {
  if (!accounts.unified || process.env.OPENNOVA_PACKAGED !== '1' || !isAbsolute(process.env.OPENNOVA_CONFIG || '')) return;
  const {refreshProxy} = await import('./harness-proxy.mjs');
  const available=await refreshProxy();
  if (!available && provider==='chatgpt') throw Error('proxy_configuration_unavailable');
}

function checkAccountPath(path, directory) {
  const stat=lstatSync(path,{throwIfNoEntry:false});
  if (stat && (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink!==1))
    throw Error('invalid_agent_configuration');
}

export function modelCredentialFile(home,name) {
  const file=join(home,name);
  if (accounts.unified) {
    if (resolve(home)!==join(accounts.dataRoot,'bot')) throw Error('invalid_agent_configuration');
    checkAccountPath(accounts.dataRoot,true);
    checkAccountPath(home,true);
    checkAccountPath(file,false);
  }
  return file;
}

export function loadSettings(env = process.env, file) {
  const space=env===process.env?accounts:accountSpace(env);
  const {harnessRoot,siwcRoot}=runtimeSources(root);
  const sources={harnessRoot,siwcRoot,keychainPath:space.keychainPath};
  if (space.unified) {
    const storageDir=join(space.dataRoot,'auth');
    checkAccountPath(space.dataRoot,true);
    checkAccountPath(storageDir,true);
    for(const name of ['chatgpt-auth.json','chatgpt-host.json'])checkAccountPath(join(storageDir,name),false);
    return {...sources,storageDir};
  }
  const paths=runtimePaths(env,root);
  file ??= paths.configFile;
  let config;
  try {
    const data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    config = data.agent ?? {};
    if (!config || Array.isArray(config) || typeof config !== 'object' || Object.values(config).some(value => typeof value !== 'string')) throw new Error();
  } catch { throw new Error('invalid_agent_configuration'); }
  const path = (key, name, fallback) => {
    const value = env[key] || config[name] || fallback;
    return writableRuntimePath(value,env,root);
  };
  return {
    ...sources,
    // Independent of all inherited CLI options and imported account paths.
    storageDir: legacyBeta ? join(homedir(),'Library/Application Support/OpenNova Beta/auth')
      : path('OPENNOVA_SIWC_STORAGE', 'siwc_storage', paths.siwcStorage),
  };
}

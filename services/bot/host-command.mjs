import {mkdirSync,existsSync,writeFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {join,dirname,resolve} from 'node:path';
import {loadSettings,prepareHarnessProxy} from '../agent/settings.mjs';
import {botSettings,ROOT} from './settings.mjs';
import {setup} from './setup.mjs';
import {loadResearchConfig} from './research/config.mjs';
import {runtimePatch} from './configuration.mjs';
import {assertRestoreLocation} from '../../tools/bot/state-backup.mjs';
import {launchEnvironment} from './launch-environment.mjs';
import {assertNoTeamSoak} from '../../scripts/team-soak-lock.mjs';
import {buildGeneration} from '../../scripts/build-record.mjs';

// Both launchers create the same host. Build validation belongs to the caller
// in this process, never to a persisted flag inherited by a later launch.
export function hostCommand(source,generation) {
  const b=botSettings(source),s=loadSettings(source),research=loadResearchConfig({env:source});
  assertRestoreLocation(b.home);
  assertNoTeamSoak(ROOT);
  if(!generation||generation!==buildGeneration())throw Error('build_changed_during_startup: retry launch');
  setup();
  mkdirSync(b.home,{recursive:true,mode:0o700});mkdirSync(b.workspace,{recursive:true,mode:0o700});
  const webAssets=join(ROOT,'output/bot/web');
  if(!existsSync(b.tokenPath))writeFileSync(b.tokenPath,randomBytes(32).toString('hex'),{mode:0o600,flag:'wx'});
  // The web profile hosts the runtime; experimental interaction is bridge-only.
  const patch=runtimePatch({bot:{...b,trackOpenDocuments:process.platform==='darwin'},agent:s,webAssets,desktop:true,research});
  // JSON is valid YAML; no shell interpolation or generated executable expressions.
  const patchPath=join(b.home,'experiment.patch.yml');writeFileSync(patchPath,JSON.stringify(patch,null,2));
  const env=launchEnvironment(source);
  // Keep a source launch on the same settings file as loadResearchConfig after the cwd changes.
  if(source.OPENNOVA_PACKAGED!=='1')env.OPENNOVA_CONFIG=resolve(source.OPENNOVA_CONFIG||join(ROOT,'config/voice.local.json'));
  Object.assign(env,research.childEnv,{DSH_HOME:join(b.home,'harness'),OPENNOVA_BOT_PLUGIN:b.plugin,OPENNOVA_HARNESS_ROOT:s.harnessRoot,
    PATH:dirname(process.execPath)+':'+(env.PATH||'/usr/bin:/bin'),
    OPENNOVA_SIWC_ROOT:s.siwcRoot,OPENNOVA_SIWC_STORAGE:s.storageDir,OPENNOVA_KEYCHAIN_HELPER:s.keychainPath,
    NODE_OPTIONS:`--import=${JSON.stringify(join(ROOT,'services/bot/resolve.mjs'))}`});
  if(!prepareHarnessProxy(env)){
    if(env.OPENNOVA_PROXY){env.HTTPS_PROXY=env.OPENNOVA_PROXY;env.HTTP_PROXY=env.OPENNOVA_PROXY;}
    if(env.HTTPS_PROXY||env.HTTP_PROXY){env.NODE_USE_ENV_PROXY='1';env.NO_PROXY='localhost,127.0.0.1'+(env.NO_PROXY?','+env.NO_PROXY:'');}
  }
  return {command:process.execPath,args:[join(s.harnessRoot,'apps/cli/lib/bin.js'),'--profile','web','--patch',patchPath,'--host','127.0.0.1','--port',String(b.webPort),'--no-open'],
    cwd:b.workspace,env};
}

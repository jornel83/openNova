import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {promisify} from 'node:util';
import {BUILD_ARTIFACTS,checkBuild,recordBuild} from '../build-record.mjs';
import {acquireBuild,acquireTeamSoak,teamSoakLock} from '../team-soak-lock.mjs';
import {executeBuild,requireStartupBuild} from '../project.mjs';
import {ROOT} from '../../services/runtime/sources.mjs';

const run=promisify(execFile);
const textArgs=['--no-voice','--no-ui','--output-device','Fixture speaker'];

// Run the real launcher, freshness check, execution plan and interprocess build
// lock. Only the expensive compilers and the final audio/UI process are fixtures.
function checkout(t) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'nova-start-build-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  function write(path,contents) {
    mkdirSync(dirname(join(root,path)),{recursive:true});
    writeFileSync(join(root,path),contents);
  }
  for(const path of ['start.command','upstream.lock.json','scripts/project.mjs','scripts/build-record.mjs',
    'scripts/team-soak-lock.mjs','services/runtime/sources.mjs','services/runtime/paths.mjs','services/runtime/git-environment.mjs',
    'services/bot/images/runtime-path.mjs',
    'services/bot/launch.mjs','services/bot/host-command.mjs','services/bot/launch-environment.mjs','services/bot/setup.mjs',
    'services/bot/start-options.mjs','services/bot/settings.mjs','services/agent/settings.mjs']) {
    mkdirSync(dirname(join(root,path)),{recursive:true});
    copyFileSync(join(ROOT,path),join(root,path));
  }
  const {components}=JSON.parse(readFileSync(join(root,'upstream.lock.json')));
  for(const [id,name,dir] of [['harness','@deepseek-ai/dsh-root','engine/harness'],
    ['bot','ds-bot','engine/bot/ds-bot'],['siwc','sign-in-with-chatgpt','engine/siwc']]) {
    const pkg={name,version:components[id].version,scripts:{build:':'}};
    if(id==='siwc')pkg.workspaces=['packages/local'];
    write(join(dir,'package.json'),JSON.stringify(pkg));
    write(join(dir,'LICENSE'),'fixture');
  }
  write('engine/siwc/packages/local/package.json',JSON.stringify({name:'@siwc/local',version:'1.0.0',scripts:{build:':'}}));
  for(const path of BUILD_ARTIFACTS)write(path,'fixture artifact');
  if(process.platform==='darwin')write('output/bin/siwc-keychain','fixture helper');
  write('services/bot/web/build.mjs','');
  write('services/bot/research/config.mjs','export const loadResearchConfig=()=>({});');
  write('services/bot/configuration.mjs','export const runtimePatch=()=>[];');
  write('tools/bot/client.mjs','export const api=async()=>null;');
  write('tools/bot/state-backup.mjs','export const assertRestoreLocation=()=>{};');
  write('tools/desktop/start.mjs','export const prepareDesktop=()=>{};');
  write('services/bot/resolve.mjs','');
  write('engine/harness/apps/cli/lib/bin.js',"console.log('fixture host started');");
  write('trace.mjs',`
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    const read=fs.readFileSync;
    fs.readFileSync=(path,...args)=>{
      if(path===process.env.TRACE_ASSET)fs.appendFileSync(process.env.TRACE_EVENTS,'read\\n');
      return read(path,...args);
    };
    syncBuiltinESMExports();
  `);
  write('config/.env.daily','OPENNOVA_TTS_PROVIDER=doubao\n');
  write('fixture-pnpm.mjs',`
    import {appendFileSync} from 'node:fs';
    import {setTimeout as delay} from 'node:timers/promises';
    appendFileSync(process.env.BUILD_EVENTS,'build\\n');
    if(process.env.BUILD_DELAY)await delay(Number(process.env.BUILD_DELAY));
    if(process.env.BUILD_FAIL){console.error('fixture compiler failed');process.exitCode=7;}
  `);
  write('tools/voice/start.mjs',`
    import {appendFileSync,rmSync} from 'node:fs';
    import {parseArgs as parse} from ${JSON.stringify(new URL('../../tools/voice/start.mjs',import.meta.url).href)};
    export function parseArgs(args){parse(args);return args;}
    export async function main(args,{env,botCommand}={}){
      if(env?.TRACE_ASSET){
        if(env.INVALIDATE_BEFORE_HOST)rmSync('output/build/manifest.json');
        const host=await botCommand(env);
        if(host.command!==process.execPath)throw Error('expected direct host command');
      }
      const entry={args,tts:process.env.OPENNOVA_TTS_PROVIDER};
      appendFileSync(process.env.LAUNCH_EVENTS,JSON.stringify(entry)+'\\n');
    }
    if(process.argv[1]===import.meta.filename)await main(parseArgs(process.argv.slice(2)));
  `);
  const env={PATH:process.env.PATH,OPENNOVA_NODE:process.execPath,OPENNOVA_PYTHON:'/usr/bin/true',
    npm_execpath:join(root,'fixture-pnpm.mjs'),npm_config_cache:join(root,'npm-cache'),
    BUILD_EVENTS:join(root,'build-events'),LAUNCH_EVENTS:join(root,'launch-events')};
  const events=file=>existsSync(file)?readFileSync(file,'utf8').trimEnd().split('\n'):[];
  const trace={NODE_OPTIONS:'--import='+JSON.stringify(join(root,'trace.mjs')),TRACE_ASSET:join(root,'output/bot/web/assets/app.js'),
    TRACE_EVENTS:join(root,'reads'),OPENNOVA_BOT_HOME:join(root,'state')};
  return {root,write,trace,reads:()=>events(trace.TRACE_EVENTS).length,
    bot:(direct,args=['--no-ui'])=>run(process.execPath,direct?['services/bot/launch.mjs',...args]:['scripts/project.mjs','start',...args],
      {cwd:root,env:{...env,...trace},timeout:10000}),
    start:(args,overrides={})=>run(join(root,'start.command'),args,{env:{...env,...overrides},cwd:root,timeout:20000}),
    builds:()=>events(env.BUILD_EVENTS),launches:()=>events(env.LAUNCH_EVENTS).map(line=>JSON.parse(line))};
}

test('one-command launch builds once, skips a fresh build and rebuilds after a source edit',async t=>{
  const f=checkout(t);
  for(const state of ['missing','fresh','stale']){
    if(state==='stale')f.write('tools/changed-source.mjs','export const changed=true;');
    assert.equal(checkBuild(f.root).ready,state==='fresh');
    await f.start(textArgs);
    assert.equal(checkBuild(f.root).ready,true);
    assert.equal(f.builds().length,state==='stale'?2:1);
  }
  assert.deepEqual(f.launches(),Array(3).fill({args:textArgs,tts:'doubao'}));
});

test('a failed automatic build never launches and a second invocation can recover',async t=>{
  const f=checkout(t);
  recordBuild(f.root);
  f.write('tools/changed-source.mjs','export const changed=true;');
  await assert.rejects(f.start(textArgs,{BUILD_FAIL:'1'}),error=>{
    assert.match(error.stderr,/fixture compiler failed/);
    return true;
  });
  assert.equal(checkBuild(f.root).ready,false);
  assert.deepEqual(f.launches(),[]);
  await f.start(textArgs);
  assert.equal(checkBuild(f.root).ready,true);
  assert.equal(f.builds().length,2);
  assert.deepEqual(f.launches(),[{args:textArgs,tts:'doubao'}]);
});

test('help and device listing reach their entry points without building',async t=>{
  const f=checkout(t);
  await assert.rejects(f.start(['--device']),error=>error.stderr.includes('--device'));
  for(const arg of ['--help','--list-devices'])await f.start([arg]);
  assert.equal(checkBuild(f.root).ready,false);
  assert.deepEqual(f.builds(),[]);
  assert.deepEqual(f.launches().map(entry=>entry.args),[['--help'],['--list-devices']]);
});

test('simultaneous one-command launches share a single build and both continue',async t=>{
  const f=checkout(t);
  const results=await Promise.allSettled([f.start(textArgs,{BUILD_DELAY:'700'}),f.start(['--no-voice'],{BUILD_DELAY:'700'})]);
  for(const result of results)if(result.status==='rejected')throw result.reason;
  assert.equal(f.builds().length,1);
  assert.equal(checkBuild(f.root).ready,true);
  assert.deepEqual(f.launches().map(entry=>entry.args).sort((a,b)=>a.length-b.length),[['--no-voice'],textArgs]);
});

test('fresh text, direct and one-command voice launches each read an indexed asset once',async t=>{
  const f=checkout(t);
  recordBuild(f.root);
  for(const direct of [false,true]){
    const before=f.reads();
    assert.match((await f.bot(direct)).stdout,/fixture host started/);
    assert.equal(f.reads()-before,1);
  }
  const before=f.reads();
  await f.start(textArgs,f.trace);
  assert.equal(f.reads()-before,1);
  assert.deepEqual(f.builds(),[]);
});

test('every new host verifies changed sources and artifacts, while inspection stays available',async t=>{
  const f=checkout(t);
  for(const path of ['services/changed.mjs','output/bot/web/assets/app.js']){
    recordBuild(f.root);
    f.write(path,'edited');
    for(const direct of [true,false]){
      await assert.rejects(f.bot(direct),error=>/build_missing_or_stale/.test(error.stderr)&&!error.stdout.includes('fixture host started'));
    }
  }
  const before=f.reads();
  for(const arg of ['--help','--check','--stop'])await f.bot(false,[arg]);
  assert.equal(f.reads(),before);
  assert.equal(existsSync(join(f.root,'state/client.token')),false);
});

test('a rebuild during voice preflight invalidates the earlier check before any host state is created',async t=>{
  const f=checkout(t);
  recordBuild(f.root);
  await assert.rejects(f.start(textArgs,{...f.trace,INVALIDATE_BEFORE_HOST:'1'}),/build_changed_during_startup/);
  assert.equal(f.reads(),1);
  assert.equal(existsSync(join(f.root,'state/client.token')),false);
  assert.deepEqual(f.launches(),[]);
});

test('launch waits for the build owner, rechecks changes and refuses stale or soak locks',async t=>{
  const f=checkout(t);
  recordBuild(f.root);
  const owner={pid:process.pid,runId:'fixture'};
  const release=acquireBuild(f.root,owner);
  const waiting=requireStartupBuild({root:f.root});
  f.write('output/bot/web/assets/app.js','changed during build');
  release();
  await assert.rejects(waiting,/并行构建结束后校验未通过/);
  recordBuild(f.root);
  const unlock=acquireTeamSoak(f.root,owner);
  try{
    await assert.rejects(f.bot(false),/team_soak_owns_build/);
    await assert.rejects(f.start(textArgs),/team_soak_owns_build/);
  }finally{unlock();}
  const interrupted=acquireBuild(f.root,owner);
  const file=join(teamSoakLock(f.root),'owner.json');
  const changed={...interrupted.owner,processStarted:'different owner'};
  writeFileSync(file,JSON.stringify(changed));
  await assert.rejects(f.bot(true),/上次构建留下了锁/);
  // Only the fixture teardown may remove a lock whose owner has changed.
  assert.throws(interrupted,/team_soak_lock_owner_changed/);
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),changed);
  assert.equal(f.reads(),0);
  assert.deepEqual(f.launches(),[]);
});

test('a failed rebuild invalidates even a previously fresh manifest before modifying any artifact',async t=>{
  const f=checkout(t);
  recordBuild(f.root);
  const step={command:process.execPath,args:['-e','process.exit(7)'],cwd:f.root};
  await assert.rejects(executeBuild([step],{root:f.root}),/failed \(7\)/);
  assert.equal(checkBuild(f.root).ready,false);
  await assert.rejects(f.bot(false),/build_missing_or_stale/);
});

test('a host that comes up during validation is reused instead of spawning a second one',async t=>{
  const f=checkout(t);
  f.write('tools/bot/client.mjs',`
    let attempts=0;
    export const api=async()=>++attempts===1?null:{ready:true,workspace:process.cwd()};
  `);
  recordBuild(f.root);
  const {stdout}=await f.bot(false);
  assert.match(stdout,/复用现有会话/);
  assert.doesNotMatch(stdout,/fixture host started/);
  assert.equal(f.reads(),1);
  assert.equal(existsSync(join(f.root,'state/client.token')),false);
});

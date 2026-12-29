import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {chmodSync,copyFileSync,existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {ROOT} from '../../services/runtime/sources.mjs';
import {main} from '../first-run.mjs';

const steps=['setup','build','doctor','audit:sources'];

function fixture(t) {
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova first run ')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const root=join(home,'source archive'),bin=join(home,'fake tools');
  mkdirSync(bin);
  const env={HOME:home,PATH:bin,TRACE:join(home,'commands')};
  for(const name of ['pnpm','npm','python3.11','uv','cc','swiftc']){
    writeFileSync(join(bin,name),`#!/bin/sh
printf '%s|%s|%s|%s\\n' "$PWD" "${name}" "$#" "$*" >> "$TRACE"
if [ "$2" = "$FAIL" ]; then exit 31; fi
if [ "$2" = "$INTERRUPT" ]; then kill -TERM "$$"; fi
exit 0
`,{mode:0o755});
  }
  for(const file of ['package.json','upstream.lock.json','scripts/first-run.mjs','services/runtime/sources.mjs',
    'engine/harness/package.json','engine/bot/ds-bot/package.json','engine/siwc/package.json']){
    mkdirSync(dirname(join(root,file)),{recursive:true});
    copyFileSync(join(ROOT,file),join(root,file));
  }
  for(const file of ['engine/harness/LICENSE','engine/bot/ds-bot/LICENSE','engine/siwc/LICENSE',
    'pnpm-lock.yaml','engine/harness/pnpm-lock.yaml','engine/bot/ds-bot/package-lock.json',
    'engine/siwc/package-lock.json','services/bot/desktop/package-lock.json','tools/image/requirements.lock.txt',
    'scripts/project.mjs','scripts/source-audit.mjs','tools/setup/image-runtime.py','tools/setup/bootstrap.py','services/agent/keychain.swift']){
    mkdirSync(dirname(join(root,file)),{recursive:true});
    writeFileSync(join(root,file),'fixture');
  }
  function run(args,options={}) {
    const lines=[];
    const status=main(args,{root,env,platform:'darwin',nodeVersion:'24.24.0',log:s=>lines.push(s),...options});
    return {status,output:lines.join('\n')};
  }
  const calls=()=>existsSync(env.TRACE)?readFileSync(env.TRACE,'utf8').trimEnd().split('\n'):[];
  return {home,root,bin,env,run,calls};
}

test('offline default works without write or child process permission, dependencies, accounts or Git',t=>{
  const {home,root,env,run,calls}=fixture(t);
  const result=run([]);
  assert.equal(result.status,0,result.output);
  assert.match(result.output,/--setup/);
  assert.match(result.output,/可选.*FFmpeg/);
  const cli=spawnSync(process.execPath,['--permission','--allow-fs-read=*',join(root,'scripts/first-run.mjs')],
    {cwd:home,env,encoding:'utf8'});
  assert.match(cli.stdout,/Mac 环境预检/);
  assert.doesNotMatch(cli.stdout,/源码检查失败/);
  const expected=run([],{platform:process.platform,nodeVersion:process.versions.node});
  assert.equal(cli.status,expected.status,cli.stderr);
  assert.equal(cli.stdout.trimEnd(),expected.output);
  assert.deepEqual(calls(),[]);
});

test('CLI resolves a linked checkout from another directory and respects the real host preflight',t=>{
  const {home,root,env,run,calls}=fixture(t);
  const link=join(home,'linked source');
  symlinkSync(root,link);
  const host=run([],{platform:process.platform,nodeVersion:process.versions.node});
  const cli=spawnSync(process.execPath,[join(link,'scripts/first-run.mjs'),'--setup'],{cwd:home,env,encoding:'utf8'});
  assert.equal(cli.status,host.status,cli.stderr);
  assert.deepEqual(calls(),host.status===0?steps.map(step=>root+'|pnpm|2|run '+step):[]);
});

test('help and unrecognized arguments never authorize setup',t=>{
  const {run,calls}=fixture(t);
  for(const flag of ['--help','-h'])assert.equal(run([flag]).status,0);
  for(const args of [['setup'],['--setpu'],['--setup','--help'],['--setup','--setup'],['--setup','start']]){
    assert.equal(run(args).status,2);
  }
  assert.deepEqual(calls(),[]);
});

test('direct pnpm metadata can warn about another version without executing it',t=>{
  const {home,bin,run,calls}=fixture(t);
  const pkg=join(home,'pnpm'),entry=join(pkg,'bin/pnpm.cjs');
  mkdirSync(dirname(entry),{recursive:true});
  writeFileSync(join(pkg,'package.json'),JSON.stringify({name:'pnpm',version:'10.29.3'}));
  copyFileSync(join(bin,'pnpm'),entry);
  rmSync(join(bin,'pnpm'));
  symlinkSync(entry,join(bin,'pnpm'));
  const result=run([]);
  assert.equal(result.status,0,result.output);
  assert.match(result.output,/pnpm@10\.29\.3.*pnpm@11\.28\.5/);
  assert.deepEqual(calls(),[]);
});

test('Mac and supported Node range are checked before setup',t=>{
  const {run,calls}=fixture(t);
  for(const nodeVersion of ['22.16.0','24.21.9','24.22.2','24.24.0-rc.1','25.0.0']){
    const result=run(['--setup'],{nodeVersion});
    assert.equal(result.status,1);
    assert.match(result.output,/>=24\.22\.3 <25/);
  }
  for(const nodeVersion of ['24.22.3','24.23.0'])assert.equal(run([],{nodeVersion}).status,0);
  assert.equal(run(['--setup'],{platform:'linux'}).status,1);
  assert.deepEqual(calls(),[]);
});

test('missing tools, directories and non-executable files give repair hints before any install',t=>{
  const {run,bin,env,calls}=fixture(t);
  chmodSync(join(bin,'uv'),0o644);
  rmSync(join(bin,'cc'));
  mkdirSync(join(bin,'cc'));
  env.OPENNOVA_PYTHON=join(bin,'missing interpreter');
  const result=run(['--setup']);
  assert.equal(result.status,1);
  assert.match(result.output,/brew install uv/);
  assert.match(result.output,/待处理.*cc 和 swiftc.*xcode-select --install/);
  assert.match(result.output,/OPENNOVA_PYTHON/);
  env.PATH='';
  const missing=run(['--setup']);
  assert.equal(missing.status,1);
  assert.match(missing.output,/corepack prepare pnpm@11\.28\.5 --activate/);
  assert.match(missing.output,/待处理.*npm 命令.*Node 24/);
  assert.deepEqual(calls(),[]);
});

test('incomplete source archives fail before setup',t=>{
  const {root,run,calls}=fixture(t);
  rmSync(join(root,'services/bot/desktop/package-lock.json'));
  const result=run(['--setup']);
  assert.equal(result.status,1);
  assert.match(result.output,/desktop\/package-lock\.json.*完整源码/);
  rmSync(join(root,'engine/harness/LICENSE'));
  assert.match(run(['--setup']).output,/bundled_harness_license_missing/);
  assert.deepEqual(calls(),[]);
});

test('explicit setup honors custom Python and runs exactly four pnpm commands in the checkout',t=>{
  const {root,bin,env,run,calls}=fixture(t);
  env.OPENNOVA_PYTHON=join(bin,'custom python');
  copyFileSync(join(bin,'python3.11'),env.OPENNOVA_PYTHON);
  rmSync(join(bin,'python3.11'));
  const result=run(['--setup']);
  assert.equal(result.status,0,result.output);
  assert.deepEqual(calls(),steps.map(step=>root+'|pnpm|2|run '+step));
});

for(const [index,step] of steps.entries())test('stops immediately on failed '+step,t=>{
  const {env,root,run,calls}=fixture(t);
  env.FAIL=step;
  const result=run(['--setup']);
  assert.equal(result.status,31);
  assert.ok(result.output.includes('pnpm run '+step+' 失败'));
  assert.deepEqual(calls(),steps.slice(0,index+1).map(name=>root+'|pnpm|2|run '+name));
});

test('signal interruption and failure to spawn are fatal',t=>{
  const {env,bin,run,calls}=fixture(t);
  env.INTERRUPT='setup';
  const interrupted=run(['--setup']);
  assert.equal(interrupted.status,1);
  assert.match(interrupted.output,/SIGTERM/);
  writeFileSync(join(bin,'pnpm'),'#!/missing/interpreter\n');
  const failed=run(['--setup']);
  assert.equal(failed.status,1);
  assert.match(failed.output,/pnpm run setup 失败.*ENOENT/);
  assert.equal(calls().length,1);
});

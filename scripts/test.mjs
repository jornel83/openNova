#!/usr/bin/env node
/** Default regression lane: local fixtures only; never starts account authorization. */
import {existsSync,globSync,readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {join,dirname} from 'node:path';
import {ROOT,requireBuiltHarness} from '../services/runtime/sources.mjs';
import {installedImagePython} from '../services/bot/images/runtime-path.mjs';

try {
  if(process.argv.length>2)throw Error('Use pnpm test without arguments; run a test file directly for focused checks.');
  requireBuiltHarness();
  const env={...process.env,PATH:dirname(process.execPath)+':'+(process.env.PATH||'')};
  const python=process.env.OPENNOVA_PYTHON||'python3.11';
  const installed=installedImagePython(),imagePython=process.env.OPENNOVA_IMAGE_PYTHON||(existsSync(installed)?installed:python);
  const portrait=installedImagePython(readFileSync(join(ROOT,'skills/aesthetic-video-workflow/requirements.lock.txt')));
  if(!env.OPENNOVA_PORTRAIT_PYTHON&&existsSync(portrait))env.OPENNOVA_PORTRAIT_PYTHON=portrait;
  const groups=['services/agent/tests','services/bot/tests','tools/voice/tests','scripts/tests','extensions/browser/tests'];
  const files=groups.flatMap(dir=>[...globSync('*.test.mjs',{cwd:join(ROOT,dir)})].sort().map(file=>join(ROOT,dir,file)));
  // Each process may launch multiple Harness hosts and native renderers.
  const runs=[[process.execPath,['--test','--test-concurrency=4',...files]],...['tools/asr/tests','tools/voice/tests','services/tts/tests','tools/setup/tests','tools/video/tests','tools/documents/tests','tools/image/tests']
    .map(dir=>[dir==='tools/image/tests'?imagePython:python,['-m','unittest','discover','-s',dir,'-v']])];
  for(const [command,args] of runs) {
    const result=spawnSync(command,args,{cwd:ROOT,env,stdio:'inherit'});
    if(result.error)throw result.error;
    if(result.status!==0)throw Error(`${command} tests failed (${result.signal||result.status})`);
  }
}catch(error){console.error(error.message);process.exitCode=1;}

#!/usr/bin/env node
/** Local fixtures only. Provision dependencies during setup, never during tests. */
import {existsSync,globSync,readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {join,dirname,delimiter} from 'node:path';
import {tmpdir} from 'node:os';
import {ROOT,requireBuiltHarness} from '../services/runtime/sources.mjs';
import {installedImagePython} from '../services/bot/images/runtime-path.mjs';

const product=['services/agent/tests','services/bot/tests','tools/voice/tests','scripts/tests','extensions/browser/tests'];
const pythonGroups=['tools/asr/tests','tools/voice/tests','services/tts/tests','tools/setup/tests','tools/video/tests','tools/documents/tests','tools/image/tests'];

export function testPlan({root=ROOT,env=process.env,platform=process.platform,scope='all'}={}){
  if(!['all','macos','legacy-sdk'].includes(scope))throw Error('Unknown test scope');
  if(scope==='macos'&&platform!=='darwin')throw Error('test:macos requires macOS');
  const runs=[],python=env.OPENNOVA_PYTHON||'python3.11';
  const childEnv={...env,PATH:dirname(process.execPath)+delimiter+(env.PATH||'')};
  const node=(name,groups)=>{
    const files=groups.flatMap(dir=>{
      const cwd=join(root,dir),found=[...globSync('*.test.mjs',{cwd})].sort();
      if(!found.length)throw Error('No Node tests discovered in '+dir);
      return found.map(file=>join(cwd,file));
    });
    runs.push({name,node:true,command:process.execPath,args:['--test','--test-concurrency=4',...files]});
  };
  const suite=(name,command=python,isolated=false)=>runs.push({name,command,
    args:[...(isolated?['-I']:[]),'-B',join(root,'scripts/test-python.py'),name]});
  if(scope==='all'){
    const image=installedImagePython(undefined,root,env);
    const portrait=installedImagePython(readFileSync(join(root,'skills/aesthetic-video-workflow/requirements.lock.txt')),root,env);
    if(!childEnv.OPENNOVA_PORTRAIT_PYTHON&&existsSync(portrait))childEnv.OPENNOVA_PORTRAIT_PYTHON=portrait;
    const runtimes={
      'tools/video/tests':childEnv.OPENNOVA_PORTRAIT_PYTHON||python,
      'tools/image/tests':env.OPENNOVA_IMAGE_PYTHON||(existsSync(image)?image:python),
    };
    node('product',product);
    for(const dir of pythonGroups)suite(dir,runtimes[dir]);
    suite('deploy/spark/tests',python,true);
  }
  if(platform==='darwin'&&scope!=='legacy-sdk'){
    node('packaging/macos/tests',['packaging/macos/tests']);
    suite('scripts/macos/tests',python,true);
    suite('scripts/tests/test_macos_smoke.py',python,true);
  }
  if(scope!=='macos'){
    const legacy=env.OPENNOVA_LEGACY_SDK_PYTHON||join(root,'output/image/runtime/py311-sdk354/bin/python');
    if(env.OPENNOVA_LEGACY_SDK_PYTHON||existsSync(legacy))suite('legacy-sdk',legacy,true);
    else {
      const reason='Set OPENNOVA_LEGACY_SDK_PYTHON to the Python 3.11 environment for tools/image/requirements-openai-legacy.lock.txt and run pnpm run test:legacy-sdk';
      if(scope==='legacy-sdk')throw Error(reason);
      runs.push({name:'legacy-sdk',skip:reason});
    }
  }
  return {runs,env:childEnv};
}

export function runTests({runs,env},{root=ROOT}={}){
  const dir=mkdtempSync(join(tmpdir(),'opennova-test-')),skips=[];
  try{
    for(const [index,run] of runs.entries()){
      const {name,command,args,node,skip}=run;
      if(skip){skips.push({name,reason:skip});continue;}
      const file=join(dir,index+'.jsonl');
      // Keep normal live output. Collect skip events from the test frameworks,
      // independent of log formatting, terminal colors and translated messages.
      const argv=node?['--test-reporter=spec','--test-reporter-destination=stdout',
        '--test-reporter='+join(root,'scripts/test-skips.mjs'),'--test-reporter-destination='+file,...args]:[...args,file];
      console.log('\nOpenNova tests — '+name+' ('+command+')');
      const result=spawnSync(command,argv,{cwd:root,env,stdio:'inherit'});
      if(result.error)throw result.error;
      const entries=existsSync(file)?readFileSync(file,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line)):[];
      for(const entry of entries)skips.push({name:name+' / '+entry.test,reason:entry.reason});
      if(result.status!==0)throw Error(name+' tests failed ('+(result.signal||result.status)+')');
      if(!existsSync(file))throw Error('Missing test report for '+name);
      if(entries.length&&(name==='legacy-sdk'||env.CI==='true'&&['tools/video/tests','tools/image/tests','scripts/macos/tests'].includes(name))){
        throw Error(name+' requires a complete test environment');
      }
    }
  }finally{
    rmSync(dir,{recursive:true,force:true});
    console.log('\nOpenNova skipped tests or groups: '+skips.length);
    for(const {name,reason} of skips)console.log('  SKIP '+name+' — '+reason);
  }
  return skips;
}

if(process.argv[1]===import.meta.filename)try{
  const args=process.argv.slice(2);
  if(args.length>1||args.length&&!['--macos','--legacy-sdk'].includes(args[0]))throw Error('Use pnpm test, pnpm run test:macos or pnpm run test:legacy-sdk.');
  if(!args.length)requireBuiltHarness();
  runTests(testPlan({scope:args[0]?.slice(2)}));
}catch(error){console.error(error.message);process.exitCode=1;}

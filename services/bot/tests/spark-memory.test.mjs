import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {ROOT} from '../../runtime/sources.mjs';
import {archiveBundle,captureBundle} from '../skills/bundle.mjs';
import {installedImagePython} from '../images/runtime.mjs';
import {readSparkImageMemory} from '../images/spark-memory.mjs';

const unavailable={message:'spark_image_memory_unavailable'};
const memory='MemTotal:       130000000 kB\nMemAvailable:   111149056 kB\n';
const pressure='some avg10=11.23 avg60=0.01 avg300=0.00 total=5678\nfull avg10=0.09 avg60=0.00 avg300=0.00 total=1234\n';

function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'spark-memory-')));
  const snapshot=archiveBundle(home,captureBundle(join(ROOT,'skills/image-production'),{root:ROOT,source:'bundled'}));
  const python=process.env.OPENNOVA_IMAGE_PYTHON||installedImagePython();
  const env={HOME:home,OPENNOVA_IMAGE_PYTHON:join(home,'python'),OPENNOVA_SPARK_SSH_HOST:'fixture-host',
    SSH_AUTH_SOCK:join(home,'agent'),ARK_API_KEY:'private'};
  const saved=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  t.after(()=>{
    for(const [key,value] of Object.entries(saved))if(value===undefined)delete process.env[key];else process.env[key]=value;
    rmSync(home,{recursive:true,force:true});
  });
  // Keep the genuine pinned transport but remove all real executables from
  // its PATH. The fake SSH runs the submitted reader against in-memory /proc.
  const shim='#!/bin/sh\nexport PATH="$HOME"\nexec \''+python.replaceAll("'","'\\''")+"' ";
  writeFileSync(env.OPENNOVA_IMAGE_PYTHON,shim+'"$@"\n',{mode:0o700});
  writeFileSync(join(home,'ssh'),shim+'-I -B "$HOME/ssh.py" "$@"\n',{mode:0o700});
  writeFileSync(join(home,'ssh.py'),`
import io,json,os,sys,time
from pathlib import Path
home=Path.home()
(home/'called').touch()
assert sys.argv[-3:]==['--','fixture-host','python3 -I -B -']
assert 'BatchMode=yes' in sys.argv and 'ARK_API_KEY' not in os.environ
assert os.environ['SSH_AUTH_SOCK']==str(home/'agent')
data=json.loads((home/'sample.json').read_text())
if data.get('stall'):
    time.sleep(10)
files={'/proc/meminfo':data['memory'],'/proc/pressure/memory':data['pressure']}
exec(sys.stdin.buffer.read(),{'open':lambda path:io.StringIO(files[path])})
`);
  Object.assign(process.env,env);
  const sample=values=>writeFileSync(join(home,'sample.json'),JSON.stringify({memory,pressure,...values}));
  sample();
  return {home,snapshot,sample,called:()=>existsSync(join(home,'called'))};
}

test('ambient SSH settings cannot turn a missing workbench connection into an owner probe',async t=>{
  const {snapshot,home,called}=fixture(t);
  await assert.rejects(readSparkImageMemory({snapshot}),unavailable);
  await assert.rejects(readSparkImageMemory({home,snapshot}),unavailable);
  await assert.rejects(readSparkImageMemory({home,snapshot,legacySSH:true}),unavailable);
  assert.equal(called(),false);
});

test('read-only probe uses the pinned SSH host, scoped environment and actual Linux metric formats',async t=>{
  const {snapshot,sample}=fixture(t);
  assert.deepEqual(await readSparkImageMemory({legacySSH:true,snapshot}),{availableKiB:111149056,someAvg10:11.23,fullAvg10:0.09});
  sample({pressure:'some avg10=0.00\nfull avg10=0.00\n'});
  assert.deepEqual(await readSparkImageMemory({legacySSH:true,snapshot}),{availableKiB:111149056,someAvg10:0,fullAvg10:0});
});

test('ambiguous, malformed or impossible readings fail without revealing diagnostics',async t=>{
  const {snapshot,sample}=fixture(t);
  for(const data of [{memory:memory.repeat(2)},{memory:'MemAvailable: 107 GiB\n'},
    {pressure:'some avg10=0.00\n'},{pressure:pressure.replace('11.23','NaN')},
    {pressure:pressure.replace('11.23','101.00')},{pressure:pressure.replace('0.09','90.00')}]){
    sample(data);
    await assert.rejects(readSparkImageMemory({legacySSH:true,snapshot}),unavailable);
  }
});

test('invalid snapshot, expired budget, cancellation or invalid host cannot reach SSH',async t=>{
  const {snapshot,called}=fixture(t);
  await assert.rejects(readSparkImageMemory({legacySSH:true,snapshot:{...snapshot,version:'bad'}}),unavailable);
  await assert.rejects(readSparkImageMemory({legacySSH:true,snapshot,timeoutMs:0}),unavailable);
  await assert.rejects(readSparkImageMemory({legacySSH:true,snapshot,signal:AbortSignal.abort()}),unavailable);
  process.env.OPENNOVA_SPARK_SSH_HOST='-o forbidden';
  await assert.rejects(readSparkImageMemory({legacySSH:true,snapshot}),unavailable);
  assert.equal(called(),false);
});

test('an in-flight probe can be cancelled and has its own time limit',{timeout:8000},async t=>{
  const {snapshot,sample,called}=fixture(t);
  sample({stall:true});
  const controller=new AbortController();
  const result=assert.rejects(readSparkImageMemory({legacySSH:true,snapshot,signal:controller.signal}),unavailable);
  for(let i=0;i<150&&!called();i++)await delay(20);
  controller.abort();
  await result;
  assert.ok(called());
  await assert.rejects(readSparkImageMemory({legacySSH:true,snapshot,timeoutMs:500}),unavailable);
});

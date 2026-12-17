import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {vedaFailure,vedaMemoryGiB} from '../skills/veda.mjs';
import {createVideoTransport} from '../skills/video.mjs';

test('missing Veda job is distinct from OOM or an interrupted video',()=>{
  const missing='Spark has no accepted job for this ID. /private/payload';
  for(const result of [vedaFailure('S01',{},missing),vedaFailure('S01',{error:missing})]){
    assert.equal(result.failureCode,'spark_veda_not_accepted');
    assert.match(result.failureMessage,/未查到 S01 的接单记录/);
    assert.doesNotMatch(result.failureMessage,/内存|private/);
  }
});

test('Veda only reports confirmed OOM, never copying provider logs into the message',()=>{
  const legacy=vedaFailure('S01',{},'Spark Veda exited 137: /some/private/path');
  assert.equal(legacy.failureCode,'spark_veda_killed');
  assert.match(legacy.failureMessage,/S01.*137.*可能/);
  assert.doesNotMatch(legacy.failureMessage,/private/);
  const oom=vedaFailure('S02',{error_code:'spark_veda_oom',memory_limit_gib:72,exit_code:137,memory_peak_bytes:72000000});
  assert.equal(oom.failureCode,'spark_veda_oom');
  assert.equal(oom.memoryPeakBytes,72000000);
  assert.match(oom.failureMessage,/内存不足.*72 GiB.*S02/);
  assert.equal(vedaFailure('S01',{exit_code:1},'unrelated error 137').failureCode,'spark_veda_failed');
});

test('Veda transport reads the app limit on each new job and ignores it during polling',async t=>{
  const root=mkdtempSync(join(tmpdir(),'nova-veda-')),file=join(root,'config','veda.json');
  const saved={...process.env};
  t.after(()=>{
    for(const key of ['OPENNOVA_APP_DATA','OPENNOVA_VEDA_MEMORY_GIB','OPENNOVA_PACKAGED']){
      if(saved[key]===undefined)delete process.env[key];else process.env[key]=saved[key];
    }
    rmSync(root,{recursive:true,force:true});
  });
  mkdirSync(join(root,'config'));
  process.env.OPENNOVA_APP_DATA=root;
  process.env.OPENNOVA_PACKAGED='1';
  delete process.env.OPENNOVA_VEDA_MEMORY_GIB;
  assert.equal(vedaMemoryGiB({OPENNOVA_VEDA_MEMORY_GIB:'80'}),80);
  const limits=[];
  const run=createVideoTransport({spawn:(_,__,{env})=>{limits.push(env.OPENNOVA_VEDA_MEMORY_GIB);throw Error('stub');}});
  const submit=()=>run({name:'video_generate',args:{config:{model:'minimax-h3-veda'}}});
  await assert.rejects(submit(),/video_process_unavailable/);
  writeFileSync(file,'{"memoryGiB":72}');
  await assert.rejects(submit(),/video_process_unavailable/);
  for(const bad of ['{','{}','{"memoryGiB":81}','{"memoryGiB":"64"}','{"memoryGiB":47}','{"memoryGiB":64.5}']){
    writeFileSync(file,bad);
    await assert.rejects(submit(),e=>e.message==='invalid_veda_memory'&&e.beforeSubmit);
  }
  await assert.rejects(run({name:'video_generate',args:{task_id:'existing'}}),/video_process_unavailable/);
  assert.deepEqual(limits,['64','72',undefined]);
});

test('only an explicit verified resume can pass Veda upload credentials to the matching generation',async t=>{
  const keys=['OPENNOVA_VEDA_RESUME_UPLOAD','OPENNOVA_VEDA_RESUME_FRAME_SHA256','OPENNOVA_VEDA_RESUME_CONFIG_SHA256'];
  const saved={...process.env};
  t.after(()=>{
    for(const key of keys){
      if(saved[key]===undefined)delete process.env[key];else process.env[key]=saved[key];
    }
  });
  const taskId='veda_'+'1'.repeat(32),frameSha256='2'.repeat(64),configSha256='3'.repeat(64);
  const uploadResume={taskId,frameSha256,configSha256};
  const request={name:'video_generate',args:{task_id:taskId},spark:true};
  const calls=[];
  for(const key of keys)process.env[key]='inherited';
  const run=createVideoTransport({spawn:(_,__,{env})=>{calls.push(keys.map(k=>env[k]));throw Error('stub');}});
  await assert.rejects(run(request),/video_process_unavailable/);
  await assert.rejects(run({...request,uploadResume}),/video_process_unavailable/);
  for(const change of [{name:'video_status'},{spark:false},{args:{task_id:'veda_'+'4'.repeat(32)}},
    {args:{...request.args,config:{}}},{uploadResume:{...uploadResume,frameSha256:''}}]){
    await assert.rejects(run({...request,uploadResume,...change}),/invalid_video_arguments/);
  }
  assert.deepEqual(calls,[[undefined,undefined,undefined],[taskId,frameSha256,configSha256]]);
});

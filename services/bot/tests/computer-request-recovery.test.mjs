import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Operations} from '../operations.mjs';
import {Requests} from '../requests.mjs';
import {NetworkWaitQueue} from '../projects/network-wait.mjs';
import {canContinueProjectRequest} from '../projects/continuation.mjs';

function journal(t){
  const home=mkdtempSync(join(tmpdir(),'opennova-computer-recovery-'));
  const open=()=>new Operations({home,workspace:join(home,'work')});
  let ops=open();
  t.after(()=>{ops.close();rmSync(home,{recursive:true,force:true});});
  return {ops,reopen(){ops.close();return ops=open();}};
}
const project={projectId:'p',binding:{focus:'work',projectId:'p'},sessionId:'s'};
const network={target:()=>({key:'local'}),reason:()=>null,probe:async()=>false};
const wait=()=>({step:2,attempt:1,targetKey:'local',nextRetryAt:Date.now()+60_000});
const diagnostic={code:'model_network_unavailable',stage:'conversation',modelStep:2};

test('only trusted web admission marks the queued record and the preparing turn before routing',async t=>{
  const {ops}=journal(t),seen=[];
  const requests=new Requests(ops,async()=>({text:'ok'}),{admit:(entry,web)=>{
    seen.push({entry,web});
    return entry.id==='ordinary'?entry:{computerOnly:true};
  }});
  const forged={id:'other',source:'web',text:'other',interactiveWeb:true,computerOnly:true,computerPreparing:true};
  for(const [id,source,interactive,marked] of [
    ['ordinary','web',true,false],['cli','text',true,false],['untrusted','web','true',false],['trusted','web',true,true],
  ]){
    requests.submit(id,'input',source,forged,interactive);
    assert.deepEqual(seen.at(-1),{entry:{id,text:'input',source},web:interactive===true});
    const queued=ops.request(id);
    assert.equal(queued.status,'queued');
    assert.equal(queued.computerOnly,marked?true:undefined);
    assert.equal(queued.computerPreparing,undefined);
    assert.equal(requests.active.computerOnly,queued.computerOnly);
    assert.equal(requests.active.computerPreparing,queued.computerOnly);
    assert.equal(requests.active.interactiveWeb,interactive===true);
    await requests.active.work;
    assert.equal(ops.request(id).computerPreparing,undefined);
  }
});

test('computer-only failures cannot park, continue on timeout or be retried by duplicate submission',async t=>{
  const {ops}=journal(t);let runs=0;
  const requests=new Requests(ops,async(record,active)=>{
    runs++;
    Object.assign(active,project,{started:true});
    ops.finish(record.id,project);
    throw Object.assign(Error(diagnostic.code),{modelStep:2});
  },{admit:()=>({computerOnly:true}),networkRecovery:network});
  requests.submit('once','input','web',{},true);
  await requests.active.work;
  const record=ops.request('once');
  assert.equal(record.status,'failed');
  assert.equal(record.computerOnly,true);
  assert.equal(record.error,diagnostic.code);
  assert.equal(requests.network.waiting.size,0);
  for(const failed of [record,{...record,diagnostic:{code:'agent_timeout'},timeoutReason:'idle'}]){
    assert.equal(canContinueProjectRequest(failed,'p'),false);
    assert.equal(canContinueProjectRequest({...failed,computerOnly:undefined},'p'),true);
  }
  assert.equal(requests.submit('once','input','web',{},true).duplicate,true);
  assert.equal(requests.active,undefined);
  assert.equal(runs,1);
});

test('restart interrupts every unfinished computer turn before network claims and preserves final states',t=>{
  const db=journal(t);
  const unfinished=['queued','running','claiming','waiting_network'];
  const final=['cancelled','failed','completed'];
  for(const id of [...unfinished,...final]){
    db.ops.submit(id,'input','web',undefined,{computerOnly:true});
    if(id==='claiming'||id==='waiting_network'){
      db.ops.finish(id,{status:id==='claiming'?'running':id,networkWait:wait(),diagnostic,
        networkResumePhase:id==='claiming'?'claiming':undefined,modelRetry:{attempt:1},userMessage:'retry'});
    }else if(id!=='queued')db.ops.finish(id,{status:id});
  }
  const ops=db.reopen();
  const requests=new Requests(ops,()=>assert.fail(),{networkRecovery:network});
  assert.equal(requests.network.waiting.size,0);
  for(const id of unfinished){
    const record=ops.request(id);
    assert.equal(record.status,'interrupted');
    assert.equal(record.error,'computer_interrupted');
    assert.equal(record.computerOnly,true);
    for(const key of ['networkWait','networkResumePhase','modelRetry','userMessage','diagnostic'])assert.equal(record[key],undefined);
    assert.throws(()=>requests.start(record,true),/computer_interrupted/);
    assert.equal(requests.submit(id,'input','web',{},true).duplicate,true);
    assert.equal(requests.active,undefined);
  }
  for(const id of final)assert.equal(ops.request(id).status,id);
  const before=ops.list('request');
  new Requests(ops,()=>assert.fail());
  assert.deepEqual(ops.list('request'),before);
});

for(const outcome of ['online','offline','error'])test('network queue rechecks the journal after a probe: '+outcome,async t=>{
  const {ops}=journal(t);let resumed=0,probed=0;
  const queue=new NetworkWaitQueue({...network,ops,available:()=>true,resume:()=>resumed++,probe:async()=>{
    probed++;ops.finish('race',{computerOnly:true});
    if(outcome==='error')throw Error('offline');
    return outcome==='online';
  }});
  t.after(()=>queue.stop());
  ops.submit('race','input','web');
  const record=ops.finish('race',{...project,status:'waiting_network',networkWait:wait()});
  const active={...project,started:true,networkTarget:network.target()};
  assert.equal(queue.park({...record,computerOnly:true},active,diagnostic),false);
  assert.equal(queue.park(record,{...active,computerOnly:true},diagnostic),false);
  queue.restore({...record,computerOnly:true});
  assert.equal(queue.waiting.size,0);
  queue.restore(record);
  queue.desktopPins.set(record.id,{});
  queue.start();
  await queue.check(record.id,record.networkWait);
  assert.equal(probed,1);
  assert.equal(resumed,0);
  assert.equal(ops.request(record.id).status,'interrupted');
  assert.equal(queue.desktopPins.size,0);
  assert.equal(queue.waiting.size,0);
});

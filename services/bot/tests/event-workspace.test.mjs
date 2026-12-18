import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Operations} from '../operations.mjs';
import {TaskManager} from '../tasks/manager.mjs';
import {fileObservation} from '../tasks/event-sources.mjs';

const paths=['sample.txt'];
const write=(root,text)=>writeFileSync(join(root,paths[0]),text);
const digest=root=>fileObservation(root,paths).digest;
const rule={id:'watch',taskId:'agent',type:'file',source:{paths},instruction:'Read change',enabled:true,maxRuns:2};

function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-event-workspace-'))),a=join(home,'A'),b=join(home,'B');
  const ops=new Operations({home,workspace:a});
  mkdirSync(b);write(a,'A initial');write(b,'B initial');
  let now=Date.now(),tasks;
  function open(){
    tasks=new TaskManager({home,ops,workspace:a,eventOptions:{now:()=>now},spawnWorker(){throw Error('unexpected worker');}});
    clearInterval(tasks.timer);tasks.tick=()=>{};
    return tasks;
  }
  open();
  t.after(async()=>{await tasks.close();ops.close();rmSync(home,{recursive:true,force:true});});
  tasks.projects={taskBinding:()=>({projectId:'B',cwd:b})};
  tasks.create({id:'agent',kind:'agent',title:'Watch B',goal:'Inspect B'});
  tasks.projects.taskBinding=()=>({projectId:'A',cwd:a});
  const task=tasks.row('task','agent'),run=tasks.row('run',task.runId),job=tasks.row('job',run.jobId);
  tasks.put('task',{...task,status:'completed'});tasks.put('run',{...run,status:'completed'});
  tasks.put('job',{...job,status:'completed',cleanupConfirmed:true});
  return {tasks,a,b,async restart(){await tasks.close();return open();},
    async settle(){await tasks.automation.poll();now+=2001;await tasks.automation.poll();}};
}

test('file rules use the original project through selection changes, re-enabling, pause and restart',async t=>{
  const {tasks,a,b,settle,restart}=fixture(t);
  tasks.ruleCreate(rule);
  assert.equal(tasks.row('rule',rule.id).sourceState.baseline,digest(b));
  tasks.ruleToggle({id:rule.id,revision:1,enabled:false});
  write(b,'B while disabled');
  tasks.ruleToggle({id:rule.id,revision:2,enabled:true});
  assert.equal(tasks.row('rule',rule.id).sourceState.baseline,digest(b));
  write(a,'A private');await settle();
  assert.equal(tasks.automation.rows('event').length,0);
  tasks.automationPause({id:'agent',paused:true});
  write(b,'B changed');await settle();tasks.automation.dispatch();
  assert.equal(tasks.automation.pending()[0].reason,'automation_paused');
  assert.equal(tasks.row('rule',rule.id).usedRuns,0);
  const next=await restart();
  write(a,'A private again');await settle();
  next.automationPause({id:'agent',paused:false});next.automation.dispatch();next.automation.dispatch();
  const {runs,automation}=next.detail('agent');
  assert.equal(runs.length,2);assert.equal(automation.rules[0].usedRuns,1);
  assert.equal(automation.deliveries.length,1);assert.equal(runs[1].sourceWorkspace,b);
  assert.equal(runs[1].eventContext.data.workspace,b);
  assert.equal(runs[1].eventContext.data.files[0].text,'B changed');
});

test('the pinned source takes precedence over the execution directory, including when the source disappears',async t=>{
  const {tasks,a,b,settle}=fixture(t);
  tasks.put('task',{...tasks.row('task','agent'),cwd:a});
  tasks.ruleCreate(rule);
  write(b,'B pending');await settle();
  assert.equal(tasks.automation.pending().length,1);
  renameSync(b,b+'-saved');
  tasks.automation.dispatch();
  const {runs,automation}=tasks.detail('agent');
  assert.equal(runs.length,1);assert.equal(automation.rules[0].usedRuns,0);
  assert.equal(automation.rules[0].state,'attention');
  assert.equal(automation.deliveries[0].reason,'event_workspace_unavailable');
  assert.throws(()=>tasks.ruleCreate({...rule,id:'new'}),/event_workspace_unavailable/);
});

test('upgrade drops unscoped candidates and isolates wrong or missing roots before the first poll',async t=>{
  const {tasks,a,b,settle,restart}=fixture(t);
  tasks.ruleCreate(rule);
  const old=tasks.row('rule',rule.id);
  old.sourceState={baseline:digest(a),candidate:{digest:digest(b),since:0}};
  tasks.put('rule',old);
  for(const [id,workspace] of [['wrong',a],['unknown',undefined]]){
    const event={id,type:'file.changed',data:{workspace,files:[{text:'A private'}]}};
    tasks.put('event',event);tasks.automation.deliver(old,event);
  }
  const next=await restart();
  assert.doesNotMatch(JSON.stringify(next.detail('agent')),/A private/);
  next.automation.dispatch();await settle();next.automation.dispatch();
  const {runs,automation}=next.detail('agent');
  assert.equal(runs.length,1);assert.equal(automation.rules[0].usedRuns,0);
  assert.equal(automation.deliveries.length,2);
  assert.ok(automation.deliveries.every(d=>d.status==='ignored'&&d.reason==='event_workspace_mismatch'));
  assert.equal(automation.rules[0].sourceState.baseline,digest(b));
  assert.equal(automation.rules[0].sourceState.candidate,undefined);
  write(b,'B after upgrade');await settle();next.automation.dispatch();
  assert.equal(next.detail('agent').runs[1].eventContext.data.files[0].text,'B after upgrade');
});

test('legacy tasks retain their original cwd and valid pending deliveries without a scoped baseline',async t=>{
  const {tasks,b}=fixture(t);
  const task=tasks.row('task','agent');delete task.sourceWorkspace;delete task.specWorkspace;tasks.put('task',task);
  tasks.ruleCreate(rule);
  const old=tasks.row('rule',rule.id);
  assert.equal(old.sourceState.baseline,digest(b));
  tasks.put('rule',{...old,sourceState:{baseline:digest(b)}});
  const event={id:'valid',type:'file.changed',data:{workspace:b,files:[{text:'B pending'}]}};
  tasks.put('event',event);tasks.automation.deliver(old,event);tasks.automation.dispatch();
  assert.deepEqual(tasks.detail('agent').runs[1].eventContext,event);
});

test('ambiguous legacy cwd and redirected original directories stop file rules without fallback',async t=>{
  const {tasks,a,b,settle}=fixture(t);
  tasks.ruleCreate(rule);
  const task=tasks.row('task','agent');
  for(const cwd of [undefined,'relative',a]){
    tasks.put('task',{...task,sourceWorkspace:undefined,cwd});
    assert.throws(()=>tasks.ruleCreate({...rule,id:'new'}),/event_workspace_unavailable/);
  }
  tasks.put('task',task);
  renameSync(b,b+'-saved');symlinkSync(a,b);
  write(a,'A private');await settle();
  const {automation}=tasks.detail('agent');
  assert.equal(automation.rules[0].state,'attention');
  assert.equal(automation.rules[0].error,'event_workspace_unavailable');
  assert.equal(automation.deliveries.length,0);
  tasks.ruleToggle({id:rule.id,revision:1,enabled:false});
  assert.throws(()=>tasks.ruleToggle({id:rule.id,revision:2,enabled:true}),/event_workspace_unavailable/);
  assert.equal(tasks.row('rule',rule.id).enabled,false);
});

test('a previously queued event from the wrong project cannot launch or expose its contents in task detail',t=>{
  const {tasks,a}=fixture(t);
  tasks.ruleCreate(rule);
  const task=tasks.row('task','agent');
  const eventContext={id:'wrong',type:'file.changed',data:{workspace:a,files:[{text:'A private'}]}};
  tasks.atomic(()=>tasks.newRun(task,2,rule.instruction,{trigger:{ruleId:rule.id,eventId:eventContext.id},eventContext}));
  tasks.launch(task);
  const detail=tasks.detail('agent');
  assert.equal(detail.task.status,'paused');
  assert.equal(detail.task.error,'event_workspace_mismatch');
  assert.doesNotMatch(JSON.stringify(detail),/A private/);
  assert.deepEqual(tasks.row('run',task.runId).eventContext,eventContext);
});

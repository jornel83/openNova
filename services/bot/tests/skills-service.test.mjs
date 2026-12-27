import test from 'node:test';
import assert from 'node:assert/strict';
import {cpSync,mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {SkillService} from '../skills/service.mjs';
import {ROOT} from '../../runtime/sources.mjs';

async function fixture(t){
  const folder=mkdtempSync(join(tmpdir(),'nova-skill-sync-')),root=join(folder,'project'),home=join(folder,'private');mkdirSync(join(root,'skills','sample'),{recursive:true});mkdirSync(home);
  writeFileSync(join(root,'skills','sample','SKILL.md'),'---\nname: sample\ndescription: Sample skill\n---\nRead the input.');
  const db=new DatabaseSync(join(home,'bridge.sqlite')),bots={chief:{id:'chief',capabilities:[]},employee:{id:'employee',capabilities:[]}},state={bots,capabilities:{items:{}}};let fail=false;
  const bindings=[];
  const rt={state,async capabilitySave(body){if(fail)throw Error('fixture_mirror_unavailable');state.capabilities.items[body.name]={...body};},async capabilityEndpoint(route,{botId,name,attached}){assert.equal(route,'bot-capability');bindings.push({botId,name,attached});const names=new Set(bots[botId].capabilities);attached?names.add(name):names.delete(name);bots[botId].capabilities=[...names];}};
  const team={chiefId:'chief',rt,bot:id=>{if(!bots[id])throw Error('unknown_team_member');return bots[id];}},tasks={closed:false},options={db,root,home,team,tasks};let service=new SkillService(options);await service.initialize();
  t.after(async()=>{tasks.closed=true;if(service.syncing)await service.syncing;db.close();rmSync(folder,{recursive:true,force:true});});
  return {root,bots,db,team,tasks,bindings,get service(){return service;},fail(value){fail=value;},async restart(){service=new SkillService(options);await service.initialize();return service;}};
}
const save=(actionId,name)=>({action:'save',actionId,name,description:'Reusable task method',content:'Read {{input}}, validate the requested output, and report evidence.'});

test('an existing install discovers image-production once without changing employee selections or reversing a later opt-out',async t=>{
  const f=await fixture(t);
  await f.service.mutate({action:'assign',actionId:'existing-employee',botId:'employee',names:['sample'],revision:1});
  cpSync(join(ROOT,'skills/image-production'),join(f.root,'skills/image-production'),{recursive:true});
  cpSync(join(ROOT,'tools/image'),join(f.root,'tools/image'),{recursive:true});
  cpSync(join(ROOT,'tools/__init__.py'),join(f.root,'tools/__init__.py'));
  cpSync(join(ROOT,'tools/spark_transport.py'),join(f.root,'tools/spark_transport.py'));
  cpSync(join(ROOT,'tools/spark_api.py'),join(f.root,'tools/spark_api.py'));
  if(f.service.store.row('head:image-production'))assert.fail('fixture should simulate an earlier install');
  await f.restart();
  assert.deepEqual(f.service.store.assignment('chief').names,['image-production','sample']);
  assert.deepEqual(f.service.store.assignment('employee').names,['sample']);
  const {revision}=f.service.store.assignment('chief');
  await f.service.mutate({action:'assign',actionId:'remove-image-production',botId:'chief',names:['sample'],revision});
  await f.restart();
  assert.deepEqual(f.service.store.assignment('chief').names,['sample']);
  assert.deepEqual(f.service.store.assignment('employee').names,['sample']);
});

test('saving makes a skill available to the chief once, and restart or old request replay preserves later removal',async t=>{
  const f=await fixture(t),body=save('save-new','document-method');await f.service.mutate(body);assert.ok(f.bots.chief.capabilities.includes('document-method'));
  let binding=f.service.store.assignment('chief');await f.service.mutate({action:'assign',actionId:'remove-saved',botId:'chief',names:[],revision:binding.revision});
  await f.service.mutate(body);assert.deepEqual(f.bots.chief.capabilities,[]);await f.restart();assert.deepEqual(f.bots.chief.capabilities,[]);
  assert.equal(f.service.catalog({}).sync.pending,0);
});

test('a mirror failure stays visibly pending and restarts finish the original default binding intent',async t=>{
  const f=await fixture(t);f.fail(true);const result=await f.service.mutate(save('save-offline','offline-method'));
  assert.ok(result.sync.pending>0);assert.ok(result.problems.some(problem=>problem.error==='fixture_mirror_unavailable'));
  assert.ok(!f.bots.chief.capabilities.includes('offline-method'));assert.equal(f.service.store.pendingAssignments().length,1);
  f.fail(false);await f.restart();assert.ok(f.bots.chief.capabilities.includes('offline-method'));assert.equal(f.service.catalog({}).sync.pending,0);assert.equal(f.service.store.pendingAssignments().length,0);
});

test('new explicit binding intent supersedes an unsynchronized default instead of resurrecting removed skills',async t=>{
  const f=await fixture(t);f.fail(true);await f.service.mutate(save('save-pending','pending-method'));
  const current=f.service.store.assignment('chief');await f.service.mutate({action:'assign',actionId:'remove-before-sync',botId:'chief',names:[],revision:current.revision});
  f.fail(false);await f.service.synchronize(true);assert.deepEqual(f.bots.chief.capabilities,[]);
  await f.service.mutate(save('save-pending','pending-method'));await f.restart();assert.deepEqual(f.bots.chief.capabilities,[]);
});

test('multiple saved skills during a mirror outage merge pending additions without losing earlier skills',async t=>{
  const f=await fixture(t);f.fail(true);await f.service.mutate(save('save-a','method-a'));await f.service.mutate(save('save-b','method-b'));
  f.fail(false);await f.service.synchronize(true);assert.deepEqual([...f.bots.chief.capabilities].sort(),['method-a','method-b','sample']);
  assert.equal(f.service.catalog({}).sync.pending,0);assert.equal(f.service.catalog({}).sync.blocked,0);
});

test('the ordinary tick retries a persisted mirror failure without another user action',async t=>{
  const f=await fixture(t);f.fail(true);await f.service.mutate(save('tick-save','tick-method'));f.fail(false);
  f.service.tick(true);await f.service.syncing;assert.ok(f.bots.chief.capabilities.includes('tick-method'));assert.equal(f.service.catalog({}).sync.pending,0);
});

test('saving after disabling an existing skill retains its binding without reattaching or granting it elsewhere',async t=>{
  const f=await fixture(t);await f.service.mutate({action:'disable',actionId:'disable-original',name:'sample',revision:1});f.bindings.length=0;
  const body=save('save-after-disable','enabled-method');await f.service.mutate(body);
  assert.deepEqual([...f.bots.chief.capabilities].sort(),['enabled-method','sample']);
  assert.deepEqual(f.service.store.snapshot({assignedBotId:'chief'}).map(skill=>skill.name),['enabled-method']);
  assert.deepEqual(f.bindings,[{botId:'chief',name:'enabled-method',attached:true}]);
  await assert.rejects(f.service.mutate({action:'assign',actionId:'new-disabled-binding',botId:'employee',names:['sample'],revision:1}),/skill_not_available/);
  await f.restart();await f.service.mutate(body);
  assert.deepEqual([...f.bots.chief.capabilities].sort(),['enabled-method','sample']);assert.equal(f.service.store.get('sample').enabled,false);
  assert.deepEqual(f.bindings,[{botId:'chief',name:'enabled-method',attached:true}]);assert.equal(f.service.catalog({}).sync.pending,0);
});

function learningCandidate(f,name='learned-method',owner='employee'){
  const task={id:'source-task',kind:'agent',runId:'source-run',status:'completed',assignmentVersion:1,assignedBotId:owner,reportId:'source-report'};
  const report={id:'source-report',taskId:task.id,runId:task.runId,assignmentVersion:1,status:'completed',assignedBotId:owner,artifacts:[],evidence:{execution:{cleanupConfirmed:true},steps:[]}};
  const review={id:'source-review',taskId:task.id,runId:task.runId,reportId:report.id,assignmentVersion:1,status:'accepted'};
  Object.assign(f.tasks,{row:()=>task,reports:{get:()=>report,assertCurrent:()=>report},supervisor:{get:()=>review,summary:()=>({reportId:report.id,reviewStatus:'accepted',reviewVersion:review.id})}});
  const candidate=f.service.store.observeAccepted(task,report,review);
  f.service.store.refineCandidate({actionId:'refine-source',candidateId:candidate.id,revision:candidate.revision,source:candidate.source,name,description:'Reusable reviewed method',content:'Read {{input}}, calculate numeric values, write {{output}}, and compare the result with the inputs.'});
  return candidate;
}

test('promoting a learned skill preserves disabled chief and source-employee bindings across restart and replay',async t=>{
  const f=await fixture(t);await f.service.mutate({action:'assign',actionId:'employee-original',botId:'employee',names:['sample'],revision:1});
  const candidate=learningCandidate(f);
  await f.service.mutate({action:'disable',actionId:'disable-before-promote',name:'sample',revision:1});f.bindings.length=0;
  const body={action:'promote',actionId:'promote-after-disable',candidateId:candidate.id};await f.service.mutate(body);
  for(const bot of Object.values(f.bots))assert.deepEqual([...bot.capabilities].sort(),['learned-method','sample']);
  assert.deepEqual(f.bindings.map(item=>item.name),['learned-method','learned-method']);
  await f.restart();await f.service.mutate(body);assert.equal(f.bindings.length,2);
  const assignment=f.service.store.assignment('employee');await f.service.mutate({action:'assign',actionId:'remove-learned-only',botId:'employee',names:['sample'],revision:assignment.revision});
  await f.service.mutate(body);await f.restart();assert.deepEqual(f.bots.employee.capabilities,['sample']);assert.deepEqual(f.service.store.snapshot({assignedBotId:'employee'}),[]);
});

const removeSkill=(service,name,id)=>{
  const skill=service.catalog({management:true,includeDisabled:true}).skills.find(s=>s.name===name);
  return {action:'delete',actionId:id,name,revision:skill.revision,previous:skill.assignedBotIds,relatedIds:skill.relatedIds};
};
const undoDelete=result=>({action:'restore',actionId:'undo-'+result.deletionId,name:result.name,deletionId:result.deletionId,revision:result.revision});

async function learnedFixture(t){
  const f=await fixture(t),candidate=learningCandidate(f,'sample','chief');
  await f.service.mutate({action:'promote',actionId:'learn',candidateId:candidate.id,revision:1});
  assert.equal(f.service.store.head('sample').source,'learned');
  return f;
}

test('delete checks the stored source before changing versions, owners, candidates or sync state',async t=>{
  const f=await fixture(t),s=f.service;
  await s.mutate(save('create-personal','custom'));
  await s.mutate({...save('update-method','custom'),revision:1,content:'Check the file and the output format.',changeNote:'Changed checks'});
  assert.equal(s.store.history('custom').versions[0].changeNote,'Changed checks');
  for(const name of ['sample','custom']){
    const body=removeSkill(s,name,'protected-'+name);
    const before=s.store.history(name),bindings=f.bindings.length;
    await assert.rejects(s.mutate({...body,source:'learned'}),/invalid_skill_action/);
    await assert.rejects(s.mutate(body),/skill_delete_forbidden/);
    assert.deepEqual(s.store.history(name),before);
    assert.equal(s.store.row('action:'+body.actionId),null);
    assert.equal(f.bindings.length,bindings);
  }
  const restarted=await f.restart();
  assert.deepEqual(restarted.store.assignment('chief').names,['custom','sample']);
});

test('management removes learned skills across restart, leaves pinned runs and evaluations intact and restores exact bindings once',async t=>{
  const f=await learnedFixture(t),s=f.service,store=s.store;
  const assign={action:'distribute',actionId:'both',previous:['chief'],botIds:['employee','chief'],name:'sample',revision:2};
  const stale=removeSkill(s,'sample','old');
  await s.mutate(assign);
  assert.equal((await s.mutate(assign)).replayed,true);
  await assert.rejects(s.mutate(stale),/skill_assignment_changed/);
  const pinned=store.snapshot({assignedBotId:'employee'})[0];
  const before=store.history('sample');
  assert.equal(before.versions.length,2);
  const c={kind:'candidate',id:'candidate-linked',status:'ready',ready:true,revision:1,name:'sample',baseSkill:{name:'sample'},source:{reportId:'source'}};
  const beforeDraft=removeSkill(s,'sample','stale-draft');
  store.put(c.id,c);
  store.put('evaluation-1',{kind:'evaluation',id:'evaluation-1',name:'sample',status:'completed',cases:[],candidateId:c.id,headRevision:1});
  await assert.rejects(s.mutate(beforeDraft),/skill_candidate_changed/);
  const body=removeSkill(s,'sample','delete-learned');
  const {result}=await s.mutate(body);
  assert.equal((await s.mutate(body)).replayed,true);
  assert.equal(store.catalog({includeDisabled:true}).skills.length,0);
  assert.equal(store.catalog({management:true}).candidates.length,0);
  assert.equal(s.catalog({management:true}).evaluations.length,1);
  assert.throws(()=>store.get('sample'),/unknown_skill/);
  assert.throws(()=>store.history('sample'),/unknown_skill/);
  assert.throws(()=>store.version('sample',pinned.version),/unknown_skill_version/);
  assert.deepEqual(f.bots.employee.capabilities,[]);
  assert.deepEqual(f.bots.chief.capabilities,[]);
  assert.equal(f.team.rt.state.capabilities.items.sample.enabled,false);
  const {verifySkillSnapshot}=await import('../skills/bundle.mjs');
  verifySkillSnapshot(pinned);
  const restarted=await f.restart();
  assert.equal(restarted.catalog({includeDisabled:true}).skills.length,0);
  await assert.rejects(restarted.mutate({...undoDelete(result),deletionId:'wrong'}),/skill_changed/);
  await restarted.mutate(undoDelete(result));
  assert.equal((await restarted.mutate(undoDelete(result))).replayed,true);
  assert.deepEqual(restarted.store.history('sample').versions,before.versions);
  assert.deepEqual(restarted.catalog({}).skills[0].assignedBotIds.sort(),['chief','employee']);
  assert.equal(restarted.store.catalog({management:true}).candidates[0].status,'ready');
  assert.equal(restarted.store.catalog({management:true}).candidates[0].ready,true);
  assert.equal((await restarted.mutate(body)).replayed,true);
  assert.equal(restarted.store.head('sample').enabled,true);
});

test('deletion survives a failed Bot sync, skips bundled reimport, and cannot overwrite a new skill with the same name',async t=>{
  const f=await learnedFixture(t),s=f.service,body=removeSkill(s,'sample','failed-sync');
  f.fail(true);
  const removed=await s.mutate(body);
  assert.ok(removed.sync.pending);
  assert.deepEqual(s.store.snapshot({assignedBotId:'chief'}),[]);
  await assert.rejects(s.mutate(save('premature','sample')),/skill_management_busy/);
  f.fail(false);
  const restarted=await f.restart();
  assert.deepEqual(f.bots.chief.capabilities,[]);
  assert.equal(restarted.catalog({}).sync.pending,0);
  assert.deepEqual(restarted.store.catalog({includeDisabled:true}).skills,[]);
  const fresh=await restarted.mutate(save('fresh','sample'));
  assert.ok(fresh.result.revision>removed.result.revision);
  assert.equal(restarted.store.history('sample').versions.length,1);
  await assert.rejects(restarted.mutate(undoDelete(removed.result)),/skill_changed/);
  await assert.rejects(restarted.mutate({...body,actionId:'new-delete'}),/skill_changed/);
});

test('disabled skill undo retains existing owners and bulk edits validate every new owner before writing',async t=>{
  const f=await learnedFixture(t),s=f.service;
  await s.mutate({action:'disable',name:'sample',actionId:'disable',revision:2});
  const body={action:'distribute',name:'sample',previous:['chief'],botIds:['employee'],revision:3,actionId:'dist'};
  await assert.rejects(s.mutate(body),/skill_not_available/);
  await assert.rejects(s.mutate({...body,botIds:['missing']}),/invalid_skill_assignment/);
  assert.deepEqual(s.store.assignment('chief').names,['sample']);
  const {result}=await s.mutate(removeSkill(s,'sample','disabled'));
  await s.mutate(undoDelete(result));
  assert.deepEqual(s.store.assignment('chief').names,['sample']);
  assert.deepEqual(s.store.snapshot({assignedBotId:'chief'}),[]);
});

test('in-flight improvements block deletion, ignoring a finished draft remains idempotent and leaves the skill untouched',async t=>{
  const f=await learnedFixture(t),s=f.service,store=s.store;
  const c={kind:'candidate',id:'draft',status:'refining',ready:false,revision:1,name:'sample'};
  store.put(c.id,c);
  const deletion=removeSkill(s,'sample','in-flight');
  await assert.rejects(s.mutate(deletion),/skill_management_busy/);
  store.put(c.id,{...c,status:'ready',ready:true,revision:2});
  const ignore={action:'ignore',candidateId:c.id,revision:2,actionId:'hide'};
  await s.mutate(ignore);
  assert.equal((await s.mutate(ignore)).replayed,true);
  assert.equal(store.catalog({management:true}).candidates.length,0);
  assert.equal(store.catalog({}).skills.length,1);
  await assert.rejects(s.mutate({...ignore,actionId:'other'}),/skill_candidate_changed/);
});

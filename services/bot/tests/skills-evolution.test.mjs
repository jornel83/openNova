import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {SkillService} from '../skills/service.mjs';
import {SkillEvolution,publicationGate} from '../skills/evolution.mjs';
import {archiveExperience} from '../skills/program-learning.mjs';
import {digest} from '../skills/bundle.mjs';
import {saveJson} from '../tasks/agent-files.mjs';

const pass=(extra={})=>({status:'passed',passed:true,metrics:{beats:10,beatHitRate:.7,frames:450,expectedFrames:450,
  audioCorrelation:.99,lightCorrelation:.65,lumaRange:30,...extra},durationMs:4200});
const fail={status:'failed',passed:false,reason:'frame count',metrics:{expectedFrames:450,requiredFrames:900}};
const better={baseline:pass(),candidate:pass({beatHitRate:.9})},worse={baseline:pass(),candidate:fail};
function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'evolution-')),db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(home,{force:true,recursive:true});});
  const name='stereo-show',sources=new Map(),taskTable=new Map(),tasks={
    row:(type,id)=>taskTable.get(id),directory:job=>join(home,job.id),
    create:(input,{source,managementReview})=>{
      assert.equal(source,'supervisor');assert.equal(input.permission,'read-only');assert.equal(input.managementEnabled,false);
      const id=input.id,runId=id+'-run',jobId=id+'-job';
      taskTable.set(id,{...input,runId,managementReview,status:'running'});
      taskTable.set(runId,{id:runId,taskId:id,jobId});taskTable.set(jobId,{id:jobId,runId,cleanupConfirmed:true});
    }
  };
  const team={chiefId:'chief',rt:{state:{bots:{chief:{capabilities:[name]}}}}};
  const service=new SkillService({db,home,root:home,team,tasks}),{store,evolution}=service;
  const versions=[];
  let c,programs,previous;
  for(let i=1;i<=3;i++){
    const source={taskId:'t'+i,runId:'r'+i,reportId:'report'+i,reviewId:'review'+i,assignmentVersion:1};
    const dir=join(home,source.taskId),path=i===3?'inputs/song.mp3':'inputs/song.wav',sourcePath=join(dir,path),bytes=Buffer.from('music '+i);
    mkdirSync(join(dir,'inputs'),{recursive:true});writeFileSync(sourcePath,bytes);
    const task={id:source.taskId,runId:source.runId,sourceWorkspace:dir,inputSnapshot:{source:dir,files:[{sourcePath,path,sha256:digest(bytes),size:bytes.length}]}};
    sources.set(task.id,{task,report:{artifacts:[{name:'song'+i+'.mp4',status:'available'}]}});taskTable.set(task.id,task);
    programs=['music.py','verify.py','show.cpp'].map(file=>{
      const bytes=Buffer.from('fixture '+i);return {name:file,bytes,size:bytes.length,sha256:digest(bytes)};
    });
    c={kind:'candidate',name,id:'draft'+i,source,description:'stereo light show',content:'Read audio '+i,ready:true,revision:2,
      status:'ready',programFiles:programs.map(({bytes,...file})=>file),...(previous?{baseSkill:{name,version:previous.version}}:{})};
    const v=archiveExperience(home,{...c,candidate:c,previous,programs});
    versions.push(v);c.programVersion=v.version;
    if(i<3)store.saveVersion(v,source);
    previous=v;
  }
  store.put(c.id,c);
  store.put('head:'+name,{kind:'head',name,revision:2,version:versions[1].version,enabled:true});
  store.assertCandidateCurrent=({source})=>sources.get(source.taskId);
  const verify=store.candidateEvidence.bind(store);
  store.candidateEvidence=candidate=>candidate.repair?verify(candidate):{candidate,programs};
  const body={action:'evaluate',actionId:'action-1',candidateId:c.id,revision:c.revision};
  const start=async(autoPromote=false)=>{
    const {result}=await service.mutate({...body,autoPromote});evolution.tick();
    const row=store.row(result.id);assert.equal(row.status,'running',row.error);return row;
  };
  function receipts(e,pair=better,decision='promote'){
    const task=tasks.row('task',e.internalId),run=tasks.row('run',task.runId),dir=tasks.directory(tasks.row('job',run.jobId)),reason='两首曲目的实测结果。';
    const emit=(tool,id,args,output)=>saveJson(join(dir,'steps',id+'.json'),{id,tool,arguments:args,output:JSON.stringify(output),taskId:task.id,runId:run.id,status:'completed'});
    for(const item of e.cases){
      const result={...item,...(typeof pair==='function'?pair(item):pair),evaluationId:e.id,managementRunId:run.id};
      saveJson(join(dir,item.id+'.json'),result);emit('skill_regression',item.id,{caseId:item.id},result);
    }
    saveJson(join(dir,'skill-evaluation.json'),{...e.managementReview,managementRunId:run.id,decision,reason});
    emit('skill_evaluate','decision',{decision,reason},{submitted:true});
    task.status='completed';return dir;
  }
  return {service,evolution,versions,c,sources,store,start,receipts,body,head:()=>store.head(name)};
}

test('paired comparisons reject regressions, missing metrics, ties, a timing win alone and a single sample',()=>{
  assert.equal(publicationGate([better,better]).eligible,true);
  assert.equal(publicationGate([better,worse]).regression,true);
  assert.equal(publicationGate([better,{baseline:pass(),candidate:pass({lightCorrelation:.4})}]).regression,true);
  for(const pairs of [[better],[better,{baseline:pass(),candidate:pass({frames:449})}],
    [better,{baseline:pass(),candidate:{status:'blocked',passed:false}}],
    Array(2).fill({baseline:pass(),candidate:{...pass(),durationMs:2}})]){
    assert.ok(!publicationGate(pairs).eligible);
  }
});
test('review only runs on frozen lineage in chronological order, survives restart and does not change the head',async t=>{
  const f=fixture(t),e=await f.start();
  assert.deepEqual(e.cases.map(c=>c.label),['song1','song2']);
  assert.equal(readFileSync(join(e.managementReview.evidenceDirectory,'replay','inputs','case-1.wav'),'utf8'),'music 1');
  assert.equal((await f.service.mutate(f.body)).replayed,true);
  await assert.rejects(f.service.mutate({...f.body,actionId:'action-2'}),/evaluation_running/);
  await assert.rejects(f.service.mutate({...f.body,autoPromote:true}),/action_conflict/);
  f.receipts(e);new SkillEvolution(f.service).tick();
  const row=f.service.catalog().evaluations[0];
  assert.equal(row.status,'completed',row.error);assert.equal(row.decision,'promote');assert.equal(row.promoted,false);
  assert.equal(f.head().version,e.baseVersion);assert.ok(!JSON.stringify(row).includes(f.store.home));
});
test('only a complete pair and model approval can advance a still current revision; repeated ticks are inert',async t=>{
  const f=fixture(t),e=await f.start(true);
  f.receipts(e);f.evolution.tick();f.evolution.tick();
  assert.equal(f.head().version,e.programVersion);assert.equal(f.store.row(e.id).promoted,true);
  assert.equal(f.head().revision,3);assert.equal(f.store.row(f.c.id).status,'promoted');
  assert.equal(f.store.rows('binding').length,0);assert.equal(f.service.syncRows().length,1);
});
for(const mode of ['changed audio','changed head','missing receipt','forged score','keep','regression']){
  test('fail closed on '+mode,async t=>{
    const f=fixture(t),e=await f.start(true);
    const dir=f.receipts(e,mode==='regression'?worse:better,mode==='keep'?'keep':'promote');
    if(mode==='changed audio')writeFileSync(f.sources.get('t1').task.inputSnapshot.files[0].sourcePath,'changed');
    if(mode==='changed head')f.store.put('head:'+e.name,{...f.head(),revision:8});
    if(mode==='missing receipt')rmSync(join(dir,'case-2.json'));
    if(mode==='forged score')saveJson(join(dir,'case-1.json'),{...e.cases[0],evaluationId:e.id,managementRunId:e.internalId+'-run',...worse});
    f.evolution.tick();
    assert.equal(f.store.row(e.id).status,['keep','regression'].includes(mode)?'completed':'failed');
    assert.equal(f.head().version,e.baseVersion);assert.equal(f.store.row(f.c.id).status,'ready');
  });
}
test('policy opt-in independently queues, revocation stops release; unavailable and unrelated skills stay idle',async t=>{
  const f=fixture(t);
  f.evolution.onDraft(f.c);assert.equal(f.store.rows('evaluation').length,0);
  assert.throws(()=>f.store.mutate({action:'policy',actionId:'bad',revision:1,autoPromote:true}),/invalid_skill_policy/);
  f.store.mutate({action:'policy',actionId:'on',revision:1,autoPromote:true,autoEvaluate:true});
  f.evolution.onDraft({...f.c,programFiles:[]});assert.equal(f.store.rows('evaluation').length,0);
  f.evolution.onDraft(f.c);f.evolution.tick();
  const [e]=f.store.rows('evaluation');f.receipts(e);
  f.store.mutate({action:'policy',actionId:'off',revision:2,autoPromote:false});f.evolution.tick();
  assert.equal(f.head().revision,2);assert.equal(f.store.row(e.id).error,'skill_evaluation_stale');
});
test('production failure triggers one recheck only on actual unmodified use; a confirmed regression rolls back',async t=>{
  const f=fixture(t);
  f.store.mutate({action:'policy',actionId:'opt-in',revision:1,autoEvaluate:true,autoPromote:true});
  f.evolution.onDraft(f.c);f.evolution.tick();
  const [first]=f.store.rows('evaluation');f.receipts(first);f.evolution.tick();
  const {name,version}=f.head(),step={id:'load',tool:'skill',status:'completed',skillPrograms:{name,version,files:[{path:'p',sha256:'same'}]}};
  const run={skills:[{name,version}]},command={status:'failed',failedProgramInputs:[{skillStepId:'load',path:'p',sha256:'edited'}]};
  f.service.tasks.reports={current:()=>({evidence:{steps:[step],commands:[command]}})};
  f.evolution.afterFailure({},run);assert.equal(f.store.rows('evaluation').length,1);
  command.failedProgramInputs[0].sha256='same';f.evolution.afterFailure({},run);f.evolution.tick();
  const check=f.store.rows('evaluation')[1];assert.equal(check.recheck,true);assert.equal(f.head().revision,3);
  f.receipts(check,worse,'keep');f.evolution.tick();
  assert.equal(f.store.row(check.id).rolledBack,true);assert.equal(f.head().version,first.baseVersion);assert.equal(f.head().revision,4);
});

async function beginRepair(t,{autoPromote=false,automatic=false}={}){
  const f=fixture(t);
  if(automatic){
    f.store.mutate({action:'policy',actionId:'policy',revision:1,autoEvaluate:true,autoRepair:true,autoPromote});
    f.evolution.onDraft(f.c);f.evolution.tick();
  }else await f.start();
  const [old]=f.store.rows('evaluation');
  f.receipts(old,worse,'keep');f.evolution.tick();
  const body={action:'repair',evaluationId:old.id,actionId:'repair',autoPromote};
  if(!automatic){
    assert.equal(f.service.catalog().evaluations[0].canRepair,true);
    const a=await f.service.mutate(body);
    assert.equal(a.result.status,'queued');
    assert.ok((await f.service.mutate(body)).replayed);
    await assert.rejects(f.service.mutate({...body,autoPromote:!autoPromote}),/conflict/);
  }
  f.evolution.tick();
  const [,e]=f.store.rows('evaluation');
  assert.equal(e.status,'repairing',e.error);
  return {...f,old,e,body};
}

function edit(f,e,changed='music.py'){
  const {tasks}=f.service,task=tasks.row('task',e.internalId),run=tasks.row('run',task.runId),dir=tasks.directory(tasks.row('job',run.jobId));
  const source=e.repairReview,summary='改进程序，请独立复测。';
  const emit=(tool,id,args,output)=>saveJson(join(dir,'steps',id+'.json'),{id,tool,arguments:args,output:JSON.stringify(output),
    taskId:task.id,runId:run.id,status:'completed'});
  mkdirSync(join(dir,'repaired'),{recursive:true});
  const files=source.manifest.map(item=>{
    const name=item.name,original=readFileSync(join(source.evidenceDirectory,'programs',name));
    const bytes=name===changed?Buffer.concat([original,Buffer.from(' updated')]):original;
    writeFileSync(join(dir,'repaired',name),bytes);
    if(name===changed)emit('skill_repair_edit','edit',{name},{updated:true,name,before:item.sha256,after:digest(bytes)});
    return {name,size:bytes.length,sha256:digest(bytes)};
  });
  saveJson(join(dir,'skill-repair.json'),{...source,managementRunId:run.id,files,summary});
  emit('skill_repair_submit','submit',{summary},{submitted:true,evaluationId:e.id,files});
  task.status='completed';
  return dir;
}

function rereview(f,e){
  const service=new SkillEvolution(f.service),before=f.store.candidates();
  service.tick();service.tick();
  const row=f.store.row(e.id);
  assert.equal(row.status,'running',row.error);
  assert.notEqual(row.repairTaskId,row.internalId);
  assert.equal(row.managementReview.repairOf,e.repairOf);
  assert.equal(row.cases.length,3);
  assert.notEqual(row.programVersion,e.fromVersion);
  assert.deepEqual(f.store.candidates(),before);
  return row;
}

test('blind repair adds the original input, resists hints, and produces a separate publishable snapshot after independent review',async t=>{
  const f=await beginRepair(t),{e}=f;
  const report=JSON.parse(readFileSync(join(e.repairReview.evidenceDirectory,'report.json')));
  assert.deepEqual(report.evidence.cases.map(r=>[r.label,r.passed]),[['song1',false],['song2',false],['song3',null]]);
  assert.doesNotMatch(JSON.stringify(report),/frame count|900|450|Read audio|requiredFrames|diagnostic|\.wav/);
  edit(f,e);const next=rereview(f,e);
  const review=JSON.parse(readFileSync(join(next.managementReview.evidenceDirectory,'report.json')));
  assert.doesNotMatch(JSON.stringify(review),/frame count|900|Read audio|改进程序/);
  f.receipts(next);f.evolution.tick();
  const completed=f.store.row(e.id),draft=f.store.row(next.candidateId);
  assert.equal(completed.status,'completed',completed.error);
  assert.equal(completed.draftReady,true);
  assert.equal(f.head().version,e.baseVersion);
  assert.equal(draft.status,'ready');assert.equal(f.store.candidates().length,2);
  assert.deepEqual(f.store.row(f.c.id),f.c);
  f.store.mutate({action:'promote',actionId:'publish',candidateId:draft.id,revision:f.head().revision});
  assert.equal(f.head().version,next.programVersion);
});
test('automatic failure triggers a separate repair and re-evaluation, then upgrades only the tested version',async t=>{
  const f=await beginRepair(t,{automatic:true,autoPromote:true});
  edit(f,f.e);const next=rereview(f,f.e);f.receipts(next);f.evolution.tick();
  const end=f.store.row(next.id);
  assert.equal(end.status,'completed',end.error);assert.ok(end.promoted);
  assert.equal(f.head().version,next.programVersion);assert.equal(f.store.row(f.c.id).status,'ready');
  assert.equal(f.store.rows('evaluation').length,2);
});
test('repeated failure continues from the latest copy and stops at the attempt cap with no publishable residue',async t=>{
  const f=await beginRepair(t,{autoPromote:true});let e=f.e;
  for(let i=1;i<=3;i++){
    assert.equal(e.attempt,i);edit(f,e);const check=rereview(f,e);
    f.receipts(check,worse,'keep');f.evolution.tick();f.evolution.tick();
    if(i<3){
      e=f.store.rows('evaluation').at(-1);
      assert.equal(e.repairOf,check.id);assert.equal(e.fromVersion,check.programVersion);
      assert.equal(e.status,'repairing',e.error);
    }
  }
  assert.equal(f.store.rows('evaluation').length,4);
  assert.equal(f.store.candidates().length,1);
  assert.equal(f.service.catalog().evaluations[0].canRepair,false);
  assert.equal(f.head().version,e.baseVersion);
});
for(const scenario of ['receipt removed','changed code','stale version','changed third input','review incomplete','blocked replay','policy withdrawn']){
  test('no repair publication on '+scenario,async t=>{
    const f=await beginRepair(t,{automatic:true,autoPromote:true}),{e}=f;
    const dir=edit(f,e);
    if(scenario==='receipt removed')rmSync(join(dir,'skill-repair.json'));
    if(scenario==='changed code')writeFileSync(join(dir,'repaired','show.cpp'),'other');
    if(scenario==='stale version')f.store.put('head:'+e.name,{...f.head(),revision:8});
    if(scenario==='changed third input')writeFileSync(f.sources.get('t3').task.inputSnapshot.files[0].sourcePath,'tampered');
    if(scenario==='policy withdrawn')f.store.mutate({action:'policy',actionId:'off',revision:2,autoRepair:false});
    if(scenario==='review incomplete'||scenario==='blocked replay'){
      const check=rereview(f,e);
      if(scenario==='review incomplete')rmSync(join(f.receipts(check),'case-3.json'));
      else f.receipts(check,{baseline:pass(),candidate:{status:'blocked',passed:false}},'inconclusive');
    }
    f.evolution.tick();
    assert.equal(f.store.row(e.id).status,scenario==='blocked replay'?'completed':'failed');
    assert.equal(f.store.rows('evaluation').length,2);
    assert.equal(f.store.candidates().length,1);
    assert.equal(f.head().version,e.baseVersion);
  });
}

test('an environment-only retry replays the identical frozen repair and cannot inherit publication permission',async t=>{
  const f=await beginRepair(t,{autoPromote:true});
  edit(f,f.e);const check=rereview(f,f.e);
  f.receipts(check,{baseline:pass(),candidate:{status:'blocked',passed:false}},'inconclusive');
  f.evolution.tick();
  const blocked=f.service.catalog().evaluations[0];
  assert.ok(blocked.canRetest);assert.equal(blocked.canRepair,false);
  const body={action:'retest',evaluationId:blocked.id,actionId:'retry-env'};
  await assert.rejects(f.service.mutate({...body,autoPromote:true}),/invalid_skill_action/);
  const {result}=await f.service.mutate(body);
  assert.ok((await f.service.mutate(body)).replayed);
  f.evolution.tick();
  const retry=f.store.row(result.id);
  assert.equal(retry.status,'running',retry.error);
  assert.equal(retry.programVersion,check.programVersion);
  assert.equal(retry.repairRunId,check.repairRunId);
  assert.equal(retry.autoPromote,false);
  assert.notEqual(retry.internalId,check.internalId);
  assert.deepEqual(retry.managementReview.manifests,check.managementReview.manifests);
  assert.deepEqual(retry.cases,check.cases);
  f.receipts(retry);f.evolution.tick();
  const accepted=f.store.row(result.id);
  assert.ok(accepted.draftReady,accepted.error);
  assert.equal(f.head().version,check.baseVersion);
  assert.equal(f.store.row(check.id).decision,'inconclusive');
  assert.equal(f.store.row(check.candidateId).repair.verifiedBy,retry.id);
  f.store.mutate({action:'promote',candidateId:check.candidateId,revision:f.head().revision,actionId:'save-after-retest'});
  assert.equal(f.head().version,retry.programVersion);
});

// Two short tracks and a longer source only the candidate can render.
function comparisons(light){
  return ({id})=>{
    if(id==='case-1')return {baseline:pass({lightCorrelation:.67095}),candidate:{
      ...pass({lightCorrelation:light}),reason:'private diagnostic',diagnostic:{file:'hidden.py',line:99}}};
    if(id==='case-2')return {baseline:pass({beatHitRate:.93103}),candidate:pass({beatHitRate:.86207})};
    return {baseline:{...fail,metrics:{expectedFrames:900,requiredFrames:450}},candidate:pass({expectedFrames:900,frames:900})};
  };
}

test('a prior three-track retest can be optimized from numeric quality feedback without granting publication',async t=>{
  const f=await beginRepair(t,{autoPromote:true});
  edit(f,f.e);const first=rereview(f,f.e);
  f.receipts(first,{baseline:pass(),candidate:{status:'blocked',passed:false}},'inconclusive');f.evolution.tick();
  const retry=await f.service.mutate({action:'retest',actionId:'retest',evaluationId:first.id});
  f.evolution.tick();
  const replay=f.store.row(retry.result.id);
  f.receipts(replay,comparisons(.599));f.evolution.tick();
  // Old workbenches stored the raw comparisons but no derived quality fields.
  const legacy=f.store.row(replay.id);
  delete legacy.qualityIssues;delete legacy.eligible;
  f.store.put(legacy.id,legacy);
  const current=f.service.catalog().evaluations[0];
  assert.equal(current.id,legacy.id);
  assert.ok(current.draftReady&&current.canRepair);
  assert.equal(current.eligible,false);
  assert.equal(current.decision,'promote');
  assert.deepEqual(current.qualityIssues,[{caseId:'case-1',label:'song1',metric:'lightCorrelation',
    baseline:.67095,candidate:.599,drop:.07195,limit:.05}]);
  const source=f.store.row(legacy.candidateId);
  const request={action:'repair',actionId:'quality',evaluationId:legacy.id};
  const {result}=await f.service.mutate(request);
  assert.ok((await f.service.mutate(request)).replayed);
  f.evolution.tick();
  const repair=f.store.row(result.id);
  assert.equal(repair.status,'repairing',repair.error);
  assert.equal(repair.repairMode,'quality');
  assert.equal(repair.fromVersion,legacy.programVersion);
  assert.equal(repair.autoPromote,false);
  assert.deepEqual(repair.cases,replay.cases);
  const dir=repair.repairReview.evidenceDirectory,report=JSON.parse(readFileSync(join(dir,'report.json')));
  assert.deepEqual(report.evidence.quality.issues,current.qualityIssues);
  assert.deepEqual(report.evidence.quality.maxDrop,{audioCorrelation:.002,lightCorrelation:.05,beatHitRate:.08});
  assert.deepEqual(report.evidence.quality.results.map(r=>[r.caseId,r.baseline?.lightCorrelation??null,r.candidate.lightCorrelation]),
    [['case-1',.67095,.599],['case-2',.65,.65],['case-3',null,.65]]);
  assert.doesNotMatch(JSON.stringify(report),/private diagnostic|hidden\.py|两首曲目的实测结果|改进程序|Read audio|frame count/);
  for(const {name,sha256} of replay.managementReview.manifests.candidate)
    assert.equal(digest(readFileSync(join(dir,'programs',name))),sha256);
  edit(f,repair);const next=rereview(f,repair);
  assert.deepEqual(next.cases,replay.cases);
  assert.deepEqual(next.managementReview.manifests.baseline,replay.managementReview.manifests.baseline);
  assert.deepEqual(next.cases.map(c=>c.extension),['.wav','.wav','.mp3']);
  assert.equal(JSON.parse(readFileSync(join(next.managementReview.evidenceDirectory,'report.json'))).evidence.quality,undefined);
  f.receipts(next,comparisons(.65));f.evolution.tick();f.evolution.tick();
  const done=f.service.catalog().evaluations[0];
  assert.equal(done.id,next.id);
  assert.ok(done.eligible&&done.draftReady&&!done.canRepair&&!done.promoted);
  assert.equal(f.head().version,first.baseVersion);
  assert.deepEqual(f.store.row(legacy.id),legacy);
  assert.deepEqual(f.store.row(source.id),source);
  const {candidate}=f.store.candidateEvidence(f.store.row(next.candidateId));
  assert.equal(candidate.repair.verifiedBy,next.id);
  assert.equal(candidate.repair.fromVersion,legacy.programVersion);
  assert.equal(candidate.repair.rootId,f.c.id);
});

test('quality regressions respect automatic opt-in, including when publication was separately authorized',t=>{
  // Evaluating a draft and allowing publication do not implicitly allow rewriting it.
  for(const autoRepair of [false,true]){
    const f=fixture(t);
    f.store.mutate({action:'policy',actionId:'policy',revision:1,autoEvaluate:true,autoPromote:true,autoRepair});
    f.evolution.onDraft(f.c);f.evolution.tick();
    const [e]=f.store.rows('evaluation');
    f.receipts(e,comparisons(.599));f.evolution.tick();f.evolution.tick();
    assert.equal(f.head().version,e.baseVersion);
    assert.equal(f.store.rows('evaluation').length,autoRepair?2:1);
    if(!autoRepair)continue;
    const repair=f.store.rows('evaluation').at(-1);
    assert.equal(repair.status,'repairing',repair.error);
    assert.equal(repair.repairMode,'quality');
    edit(f,repair);const next=rereview(f,repair);
    f.receipts(next,comparisons(.65));f.evolution.tick();
    assert.ok(f.store.row(next.id).promoted);
    assert.equal(f.head().version,next.programVersion);
  }
});

test('metric differences exactly at the three limits are allowed but one measurement unit more is a regression',()=>{
  const boundary={baseline:pass(),candidate:pass({audioCorrelation:.988,lightCorrelation:.60,beatHitRate:.62})};
  assert.equal(publicationGate([better,boundary]).eligible,true);
  for(const [metric,value] of [['audioCorrelation',.98799],['lightCorrelation',.59999],['beatHitRate',.61999]]){
    const gate=publicationGate([better,{baseline:pass(),candidate:pass({[metric]:value})}]);
    assert.ok(gate.regression&&!gate.eligible,metric);
  }
});

test('a queued quality edit checks the original measurement receipts before delivering feedback',async t=>{
  const f=fixture(t),e=await f.start();
  f.receipts(e,comparisons(.599));f.evolution.tick();
  const {result}=await f.service.mutate({action:'repair',evaluationId:e.id,actionId:'edit'});
  const prior=f.store.row(e.id);
  prior.cases[0].candidate.metrics.lightCorrelation=.45;
  f.store.put(prior.id,prior);
  f.evolution.tick();
  const stopped=f.store.row(result.id);
  assert.equal(stopped.status,'failed');
  assert.ok(!stopped.repairTaskId);
  assert.equal(f.head().version,e.baseVersion);
});

for(const mode of ['altered feedback','verification-only edit']){
  test('quality repair rejects '+mode+' before creating a draft',async t=>{
    const f=fixture(t),e=await f.start();
    f.receipts(e,comparisons(.599));f.evolution.tick();
    const {result}=await f.service.mutate({action:'repair',evaluationId:e.id,actionId:'quality'});
    f.evolution.tick();
    const repair=f.store.row(result.id);
    assert.equal(repair.repairMode,'quality');
    edit(f,repair,mode==='altered feedback'?'show.cpp':'verify.py');
    if(mode==='altered feedback'){
      const path=join(repair.repairReview.evidenceDirectory,'report.json'),brief=JSON.parse(readFileSync(path));
      brief.evidence.quality.maxDrop.lightCorrelation=.5;
      rmSync(path);writeFileSync(path,JSON.stringify(brief));
    }
    f.evolution.tick();
    const stopped=f.store.row(repair.id);
    assert.equal(stopped.status,'failed');
    assert.equal(stopped.error,mode==='altered feedback'?'skill_repair_changed':'skill_repair_incomplete');
    assert.equal(f.store.rows('repair-draft').length,0);
    assert.deepEqual(f.store.candidates(),[f.c]);
    assert.equal(f.head().version,e.baseVersion);
  });
}

test('partial, incomparable or tied evidence cannot trigger a quality edit',async t=>{
  for(const pair of [
    {baseline:pass(),candidate:{status:'blocked',passed:false}},
    {baseline:pass(),candidate:pass({lightCorrelation:.45,beats:12})},
    {baseline:pass(),candidate:pass({lightCorrelation:.45,frames:449})},
    {baseline:pass(),candidate:pass()}
  ]){
    const f=fixture(t),e=await f.start();
    f.receipts(e,pair);f.evolution.tick();
    assert.equal(f.service.catalog().evaluations[0].canRepair,false);
    await assert.rejects(f.service.mutate({action:'repair',evaluationId:e.id,actionId:'edit'}),/repair_unavailable/);
  }
});

test('persistent quality drops cannot cause unbounded retries or publish a regressed candidate',async t=>{
  const f=await beginRepair(t,{automatic:true,autoPromote:true});
  for(let i=1;i<=3;i++){
    const e=f.store.rows('evaluation').at(-1);
    assert.equal(e.status,'repairing',e.error);
    assert.equal(e.attempt,i);
    if(i>1){
      assert.equal(e.repairMode,'quality');
      assert.equal(e.fromVersion,f.store.row(e.repairOf).programVersion);
    }
    edit(f,e);const check=rereview(f,e);
    f.receipts(check,comparisons(.599),i===2?'keep':'promote');f.evolution.tick();f.evolution.tick();
    assert.equal(f.head().version,e.baseVersion);
  }
  assert.equal(f.store.rows('evaluation').length,4);
  const last=f.service.catalog().evaluations[0];
  assert.equal(last.canRepair,false);
  await assert.rejects(f.service.mutate({action:'repair',actionId:'too-many',evaluationId:last.id}),/repair_unavailable/);
  // An independent evaluation does not reset the candidate's edit history.
  const candidate=f.store.row(last.candidateId);
  assert.equal(candidate.repair.attempt,3);
  const {result}=await f.service.mutate({action:'evaluate',actionId:'judge-again',candidateId:candidate.id,revision:candidate.revision});
  f.evolution.tick();
  const review=f.store.row(result.id);
  assert.equal(review.status,'running',review.error);
  f.receipts(review,comparisons(.599));f.evolution.tick();
  const reassessed=f.service.catalog().evaluations[0];
  assert.equal(reassessed.id,review.id);
  assert.equal(reassessed.status,'completed',reassessed.error);
  assert.deepEqual(reassessed.qualityIssues,last.qualityIssues);
  assert.equal(reassessed.canRepair,false);
  await assert.rejects(f.service.mutate({action:'repair',actionId:'reset',evaluationId:review.id}),/repair_unavailable/);
});

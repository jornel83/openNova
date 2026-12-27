import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {chmodSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {builtinChecks} from '../team/candidate-profile.mjs';
import {candidateIndexClean,candidatePatch,candidatePatchDigest} from '../team/candidate-patch.mjs';
import {normalizeReviewDecision,prepareReviewEvidence} from '../team/review.mjs';
import {CandidateChecks} from '../team/candidate-checks.mjs';
import {TeamReports} from '../team/reports.mjs';
import {TeamSupervisor} from '../team/supervisor.mjs';

function temp(t){
  const directory=mkdtempSync(join(tmpdir(),'nova-candidate-report-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  return directory;
}

test('candidate patch includes untracked binary files, modes and deletions while the existing index stays untouched',async t=>{
  const path=temp(t),git=(...args)=>execFileSync('git',args,{cwd:path}).toString().trim();
  git('init','-q');writeFileSync(join(path,'old.txt'),'old\n');git('add','.');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','base');
  const workspace={path,base:git('rev-parse','HEAD')};
  writeFileSync(join(path,'old.txt'),'user staging\n');git('add','old.txt');rmSync(join(path,'old.txt'));
  writeFileSync(join(path,'new.bin'),Buffer.from([0,127,17,0,255]));chmodSync(join(path,'new.bin'),0o755);
  const gbk=Buffer.from('c4e3bac30a','hex');writeFileSync(join(path,'gbk.txt'),gbk);
  const index=readFileSync(join(path,'.git','index')),result=candidatePatch(workspace,{keepIndex:true});
  assert.deepEqual(result.names,['gbk.txt','new.bin','old.txt']);assert.ok(result.bytes.includes(gbk));
  assert.match(result.bytes.toString(),/GIT binary patch/);assert.match(result.bytes.toString(),/new file mode 100755/);
  assert.equal(candidatePatchDigest(workspace),result.sha256);
  assert.equal(candidateIndexClean(workspace,result.index),true);assert.deepEqual(readFileSync(join(path,'.git','index')),index);
  chmodSync(join(path,'new.bin'),0o644);assert.equal(candidateIndexClean(workspace,result.index),false);assert.notEqual(candidatePatchDigest(workspace),result.sha256);
  chmodSync(join(path,'new.bin'),0o755);assert.equal(candidatePatchDigest(workspace),result.sha256);
  const state=temp(t);writeFileSync(join(state,'workspace.json'),JSON.stringify(workspace));
  const task={id:'t',runId:'r',assignmentVersion:1},report={id:'report',runId:'r',assignmentVersion:1,evidence:{candidateReview:{patchSha256:result.sha256,workspacePath:workspace.path,workspaceBase:workspace.base}}};
  let now=0;
  const checks=new CandidateChecks(()=>now);
  const reports=Object.assign(Object.create(TeamReports.prototype),{tasks:{agentHome:()=>state},candidateChecks:checks,current:()=>report});
  t.after(()=>reports.close());
  const supervisor=Object.assign(Object.create(TeamSupervisor.prototype),{reports,history:()=>[{id:'decision',reportId:report.id,runId:'r',assignmentVersion:1,status:'accepted'}]});
  assert.equal(supervisor.summary(task).reviewStatus,'accepted');
  await checks.idle;
  assert.equal(reports.candidatePatchCurrent(task,report),true);
  writeFileSync(join(path,'extra.md'),'after review');assert.equal(candidateIndexClean(workspace,result.index),false);
  now=5001;
  supervisor.summary(task);
  await checks.idle;
  assert.equal(supervisor.summary(task).reviewStatus,'stale');
  assert.deepEqual(readFileSync(join(path,'.git','index')),index);
});

function candidateReport(t){
  const directory=temp(t);
  const artifacts=[];
  function add(id,size=10,name=id+'.log'){
    const bytes=Buffer.alloc(size,65),path=join(directory,name),sha256=createHash('sha256').update(bytes).digest('hex');
    writeFileSync(path,bytes);artifacts.push({id,name,path,size,sha256,status:'available'});return sha256;
  }
  const patchSha256=add('patch');
  // Put the receipt beyond the generic 40-file limit, including a log above the normal text cap.
  add('launcher',10,'start.command');
  for(let n=1;n<40;n++)add('note'+n);
  add('receipt',300000);
  return {id:'report',taskId:'t',runId:'r',assignmentVersion:1,status:'completed',artifacts,evidence:{
    execution:{status:'completed',cleanupConfirmed:true,exitCode:0},
    commands:[{stepId:'repro',status:'failed',exitCode:1},{stepId:'final',status:'completed',exitCode:0}],
    steps:[{id:'repro',tool:'task_command',status:'failed'},{id:'final',tool:'task_command',status:'completed'}],checks:[],
    candidateReview:{status:'passed',reportId:'report',taskId:'t',runId:'r',assignmentVersion:1,patchSha256,stepId:'final',
      requiredChecks:builtinChecks,checks:builtinChecks.map(check=>({check,stepId:'final',artifactId:'receipt',status:'passed'})),artifactIds:['receipt'],coveredStepIds:['repro'],patchArtifactId:'patch'}}};
}
const decision={action:'accept',summary:'Candidate verified',evidenceIds:['patch','receipt','final']};
test('candidate reviewer sees all checked artifacts, including the full log; acceptance binds the cited checks to the current report',t=>{
  const report=candidateReport(t),directory=temp(t);
  prepareReviewEvidence({report,task:{id:'t'},directory});
  const payload=JSON.parse(readFileSync(join(directory,'report.json'),'utf8'));
  assert.equal(payload.artifacts.length,42);assert.equal(readFileSync(join(directory,payload.artifacts.at(-1).path)).length,300000);
  assert.deepEqual(normalizeReviewDecision(decision,payload),decision);
  assert.throws(()=>normalizeReviewDecision({...decision,evidenceIds:['receipt']},payload),/candidate_review_evidence_required/);
  for(const key of ['taskId','runId','reportId','assignmentVersion','patchSha256']){
    const changed=structuredClone(payload);changed.evidence.candidateReview[key]='other';
    assert.throws(()=>normalizeReviewDecision(decision,changed),/candidate_verification_incomplete/);
  }
  for(const mutate of [
    r=>r.evidence.candidateReview.checks.pop(),r=>{r.evidence.candidateReview.requiredChecks.pop();r.evidence.candidateReview.checks.pop();},r=>r.evidence.candidateReview.artifactIds.push('omitted'),
    r=>r.evidence.candidateReview.status='incomplete',r=>r.evidence.steps.push({id:'edit',tool:'write',status:'failed'}),
    r=>r.evidence.commands.push({stepId:'other',status:'failed',exitCode:1}),r=>r.evidence.checks.push({taskId:'repro',status:'failed',exitCode:1})
  ]){
    const changed=structuredClone(payload);mutate(changed);
    assert.throws(()=>normalizeReviewDecision(decision,changed),/verification_incomplete/);
  }
});

test('a matching applied receipt skips repeated worktree checks, but never authorizes a fresh action',async t=>{
  const home=temp(t),workspace={path:join(home,'missing-worktree'),base:'a'.repeat(40)};
  const task={id:'dev',runId:'run',assignmentVersion:1,selfDevelopment:true,candidateReview:{kind:'workbench-feature'}};
  const gate={kind:'workbench-feature',status:'passed',patchSha256:'b'.repeat(64),workspacePath:workspace.path,workspaceBase:workspace.base};
  const report={id:'report',taskId:'dev',runId:'run',assignmentVersion:1,artifacts:[],evidence:{candidateReview:gate}};
  const receipt={status:'applied',patchSha256:gate.patchSha256};
  const save=r=>writeFileSync(join(home,'applications.json'),JSON.stringify({action:r}));
  writeFileSync(join(home,'workspace.json'),JSON.stringify(workspace));
  let scans=0,now=0;
  const checks=new CandidateChecks(()=>now,async()=>{scans++;throw Error('scan');});
  const reports=Object.assign(Object.create(TeamReports.prototype),{
    tasks:{agentHome:()=>home,row:()=>task},candidateChecks:checks,
    current:()=>structuredClone(report),get:()=>report,currentId:()=>report.id,history:()=>[],
  });
  t.after(()=>reports.close());
  const supervisor=Object.assign(Object.create(TeamSupervisor.prototype),{reports,history:()=>[
    {id:'decision',reportId:report.id,runId:task.runId,assignmentVersion:1,status:'accepted'}]});
  save(receipt);
  for(let i=0;i<4;i++){
    now+=65000;
    assert.equal(supervisor.summary(task).reviewStatus,'accepted');
    assert.equal(reports.view(task).current.evidence.candidateReview.patchCurrent,true);
    await checks.idle;
  }
  assert.equal(scans,0);
  assert.throws(()=>reports.assertCurrent(task,report.id),/team_report_artifact_changed/);
  for(const change of [{status:'unknown'},{status:'applying'},{patchSha256:'d'.repeat(64)}]){
    now+=65000;save({...receipt,...change});
    supervisor.summary(task);
    await checks.idle;
    assert.equal(supervisor.summary(task).reviewStatus,'stale');
  }
  assert.equal(scans,3);
});

test('background checks coalesce reads and discard superseded results without blocking the loop',async t=>{
  const work={path:'/test',base:'base'};
  let release,scans=0;
  const checks=new CandidateChecks(Date.now,async()=>{
    scans++;
    if(scans===1)await new Promise(resolve=>{release=resolve;});
    return {sha256:scans===1?'old':'new'};
  });
  t.after(()=>checks.close());
  for(let i=0;i<100;i++)assert.equal(checks.observe('id',work,'new'),undefined);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(scans,1);
  checks.forget('id');
  checks.observe('id',work,'new');
  release();
  await checks.idle;
  assert.equal(scans,2);
  assert.equal(checks.observe('id',work,'new'),true);
  await checks.close();
  checks.observe('id',work,'new');
  await checks.idle;
  assert.equal(scans,2);
});

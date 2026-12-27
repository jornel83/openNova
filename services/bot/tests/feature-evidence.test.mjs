import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {execFileSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {saveJson,readJson} from '../tasks/agent-files.mjs';
import {candidatePatchDigest} from '../team/candidate-patch.mjs';
import {captureFeatureEvidence,featureChecks,featureCommand,featureKind} from '../team/feature-evidence.mjs';
import {TeamReports} from '../team/reports.mjs';
import {TeamSupervisor} from '../team/supervisor.mjs';
import {reportReadiness} from '../team/report-readiness.mjs';
import {reviewView} from '../web/team-view.mjs';
import {managementInstructions,normalizeReviewDecision,prepareReviewEvidence} from '../team/review.mjs';

function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-feature-evidence-'))),db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(home,{recursive:true,force:true});});
  const path=join(home,'worktree'),source=join(home,'source'),jobDir=join(home,'job');
  mkdirSync(source);mkdirSync(path);
  const git=(...args)=>execFileSync('git',args,{cwd:path}).toString().trim();
  git('init','-q');
  git('-c','user.name=Nova','-c','user.email=nova@localhost','commit','--allow-empty','-qm','baseline');
  const workspace={path,source,base:git('rev-parse','HEAD'),assignmentVersion:1,mode:'edit'};
  saveJson(join(home,'workspace.json'),workspace);
  writeFileSync(join(path,'feature.mjs'),'export const setting=true;\n');
  const patchSha256=candidatePatchDigest(workspace);
  const rule={version:1,kind:featureKind,source,regressions:[{check:'workbenchRegression',command:featureCommand}]};
  const task={kind:'agent',workspaceMode:'code',id:'task',runId:'run',teamReportVersion:1,assignmentVersion:1,cwd:source,candidateReview:rule};
  const run={id:'run',taskId:'task',jobId:'job',assignmentVersion:1};
  const job={id:'job',runId:'run',taskId:'task',status:'completed',exitCode:0,cleanupConfirmed:true};
  const reports=new TeamReports({root:join(home,'tasks'),db,agentHome:()=>home,directory:()=>jobDir,all:()=>[],row:()=>task});
  const marker=JSON.stringify({kind:featureKind,patchSha256,checks:featureChecks});
  const add=(id='verify',createdAt=20,exitCode=0,output=marker,step={},result={})=>{
    const finishedAt=createdAt+5,status=exitCode?'failed':'completed',dir=join(jobDir,'commands',id);
    saveJson(join(jobDir,'steps',id+'.json'),{id,taskId:'task',runId:'run',createdAt,finishedAt,tool:'task_command',
      arguments:{command:featureCommand},status,exitCode,cleanupConfirmed:true,candidatePatchSha256:patchSha256,...step});
    saveJson(join(dir,'result.json'),{jobId:id,runId:'run',status,exitCode,finishedAt,bytes:Buffer.byteLength(output),cleanupConfirmed:true,...result});
    writeFileSync(join(dir,'output.log'),output);
  };
  add();
  const capture=()=>captureFeatureEvidence({task,run,job,jobDir,workspace,patchSha256,snapshot:()=>({id:'log',status:'available'})});
  return {home,rule,task,run,job,path,reports,marker,patchSha256,add,capture};
}

test('workbench feature report binds one full verifier log, three checks and the final patch for both review paths',t=>{
  const {home,reports,task,run,job,path,marker,add}=fixture(t);
  add('earlier',10,1,'feature test failed');
  const output='before marker\n'+marker+'\n';add('verify',20,0,output);
  const report=reports.capture(task,run,job),gate=report.evidence.candidateReview;
  assert.equal(gate.status,'passed',gate.reason);
  assert.deepEqual(gate.requiredChecks,['webBuild','featureTest','workbenchRegression']);
  assert.deepEqual(gate.coveredStepIds,['earlier']);
  assert.equal(readFileSync(report.artifacts.find(a=>a.id===gate.artifactIds[0]).path,'utf8'),output);
  const decision={action:'accept',summary:'Verified',evidenceIds:[gate.stepId,gate.patchArtifactId,...gate.artifactIds]};
  const directory=prepareReviewEvidence({report,task,directory:join(home,'review')});
  assert.match(managementInstructions(directory),/工作台功能/);
  const payload=readJson(join(directory,'report.json'));
  assert.deepEqual(normalizeReviewDecision(decision,payload),decision);
  assert.equal(normalizeReviewDecision({...decision,evidenceIds:[]},report,{manual:true}).action,'accept');
  assert.throws(()=>normalizeReviewDecision({...decision,evidenceIds:[gate.stepId]},payload),/candidate_review_evidence_required/);
  for(const mutate of [
    (g)=>delete g.kind,
    (g)=>{g.requiredChecks.pop();g.checks.pop();},
    (g)=>g.checks[0].stepId='earlier',
    (g,e)=>e.commands[0].command='different',
    (g,e)=>e.commands[1].logHash='stale',
    (g,e)=>e.steps.push({id:'edit-failed',tool:'edit',status:'failed'}),
    (g)=>g.patchSha256='f'.repeat(64)
  ]){
    const changed=structuredClone(payload);
    mutate(changed.evidence.candidateReview,changed.evidence);
    for(const manual of [false,true])assert.throws(()=>normalizeReviewDecision(decision,changed,{manual}),/verification_incomplete/);
  }
  assert.equal(reports.assertCurrent(task,report.id).id,report.id);
  assert.throws(()=>reports.assertCurrent({...task,candidateReview:{kind:'text-only-start'}},report.id),/kind_mismatch/);
  writeFileSync(join(path,'extra.mjs'),'// edited after review\n');
  assert.throws(()=>reports.assertCurrent(task,report.id),/artifact_changed/);
});

function manifestProbeFixture(t){
  const {home,reports,task,run,job,path,marker,add}=fixture(t);
  Object.assign(task,{selfDevelopment:true,status:'completed',management:{enabled:true}});
  const read=(id,createdAt,status,output)=>saveJson(join(home,'job/steps',id+'.json'),
    {id,taskId:task.id,runId:run.id,createdAt,finishedAt:createdAt+1,tool:'read',status,output});
  read('lookup',1,'failed','Error: cannot read "'+path+'/services/bot/package.json": not found');
  read('manifest',3,'completed','<path>'+path+'/package.json</path>\n<type>file</type>\n<content>\n1: {"name":"opennova"}\n\n(End of file - total 1 lines)\n</content>');
  add('earlier',10,1,'test failed');
  const receipt={jobId:'verify',runId:run.id,cleanupConfirmed:true,status:'completed',exitCode:0,cwd:path,output:marker};
  add('verify',20,0,marker,{output:JSON.stringify(receipt)});
  const report=reports.capture(task,run,job),gate=report.evidence.candidateReview;
  const directory=prepareReviewEvidence({report,task,directory:join(home,'review')});
  const decision={action:'accept',summary:'Checked',evidenceIds:[gate.stepId,gate.patchArtifactId,...gate.artifactIds]};
  return {home,reports,task,path,report,directory,decision,payload:readJson(join(directory,'report.json'))};
}

test('a nested manifest lookup recovered before final verification is reviewable without changing frozen steps',t=>{
  const {report,directory,decision,payload,task}=manifestProbeFixture(t);
  const before=structuredClone(payload);
  assert.deepEqual([...reportReadiness(report).manifestReads],[['lookup','manifest']]);
  assert.deepEqual([...reportReadiness(report).covered],['earlier']);
  assert.equal(reviewView({task,teamReview:{current:report}}).canAccept,true);
  assert.match(managementInstructions(directory),/已恢复的查找步骤.*lookup.*manifest/);
  assert.deepEqual(normalizeReviewDecision(decision,payload),decision);
  assert.equal(normalizeReviewDecision({...decision,evidenceIds:[]},report,{manual:true}).action,'accept');
  assert.deepEqual(payload,before);
  assert.deepEqual(readJson(join(directory,'report.json')),before);
  assert.equal(report.evidence.steps[0].status,'failed');
});

test('manifest recovery never covers a real tool failure, foreign evidence or an unsuccessful final check',t=>{
  const {decision,payload}=manifestProbeFixture(t);
  for(const mutate of [
    e=>e.steps[0].output=e.steps[0].output.replace('not found','permission denied'),
    e=>e.steps[0].output=e.steps[0].output.replace('services/bot/','../'),
    e=>e.steps[0].output=e.steps[0].output.replace('services/bot/','services/bot/desktop/'),
    e=>e.steps[0].output=e.steps[0].output.replace('services/bot/','node_modules/vue/'),
    e=>e.steps[0].output=e.steps[0].output.replace('package.json','README.md'),
    e=>e.steps[0].error='EACCES',
    e=>e.steps[0].tool='write',
    e=>e.steps[1].output=e.steps[1].output.replace('/package.json','/other/package.json'),
    e=>e.steps[1].output=e.steps[1].output.replace('file</type>','directory</type>'),
    e=>e.steps[1].output=e.steps[1].output.replace('"opennova"','"unrelated"'),
    e=>e.steps[1].originRunId='old',
    e=>e.steps[1].id='lookup',
    e=>e.steps.reverse(),
    e=>e.steps.splice(1,0,{id:'edit',tool:'edit',status:'completed'}),
    e=>e.steps.push({id:'other',tool:'read',status:'failed'}),
    e=>e.steps.push({id:'edit',tool:'edit',status:'failed'}),
    e=>e.candidateReview.workspacePath='/other',
    e=>e.candidateReview.status='incomplete',
    e=>e.candidateReview.coveredStepIds=[],
    e=>e.commands.at(-1).logTruncated=true,
    e=>e.commands.at(-1).exitCode=1,
    e=>e.checks.push({status:'failed',exitCode:1})
  ]){
    const changed=structuredClone(payload);
    mutate(changed.evidence);
    assert.equal(reportReadiness(changed).verificationFailed,true,String(mutate));
    for(const manual of [false,true])
      assert.throws(()=>normalizeReviewDecision(decision,changed,{manual}),/verification_incomplete/,String(mutate));
  }
});

test('a rejected supervisor accept can retry the original report only while its patch is current',t=>{
  const {home,report,reports,task,directory,decision,path}=manifestProbeFixture(t);
  const binding={reviewId:'review',reportId:report.id,targetTaskId:task.id,targetRunId:task.runId,assignmentVersion:1,evidenceDirectory:directory};
  const review={id:'review',source:'supervisor',taskId:task.id,reportId:report.id,runId:task.runId,assignmentVersion:1,
    managementTaskId:'child',managementReview:binding,status:'needs_user',error:'management_review_incomplete'};
  const failed={taskId:'child',runId:'review-run',status:'failed'};
  const child={id:'child',runId:failed.runId,status:'failed',managementReview:binding,permission:'read-only'};
  const row=(kind,id)=>kind==='task'?(id===task.id?task:child):kind==='run'?
    {id:failed.runId,jobId:'job',taskId:'child',status:'failed'}:
    {...failed,id:'job',cleanupConfirmed:true,agentResult:{...failed,error:'management_decision_missing'}};
  const tasks={...reports.tasks,row,directory:()=>join(home,'review-job')};
  reports.db.prepare("UPDATE team_outbox SET body=json_set(body,'$.status','delivered') WHERE id=?").run(report.eventId);
  const supervisor=new TeamSupervisor({tasks,reports});
  const attempt={...failed,id:'decision',tool:'review_decide',arguments:decision,output:'Error: review_verification_incomplete'};
  const file=join(tasks.directory(),'steps/decision.json');
  saveJson(file,attempt);
  assert.equal(supervisor.canRetry(review),true);
  assert.equal(supervisor.canRetry({...review,decision}),false);
  saveJson(file,{...attempt,output:'Error: review_artifact_not_inspected'});
  assert.equal(supervisor.canRetry(review),false);
  saveJson(file,attempt);
  writeFileSync(join(path,'other.mjs'),'// changed');
  assert.equal(supervisor.canRetry(review),false);
  assert.deepEqual(readJson(file),attempt);
});

test('workbench evidence rejects incomplete, ambiguous, stale and foreign host records',t=>{
  const {add,capture,marker,patchSha256,rule}=fixture(t);
  for(const output of ['',marker+'\nmore',marker+'\n'+marker,marker.replace('webBuild','other'),marker.replace(patchSha256,'0'.repeat(64))]){
    add('verify',20,0,output);assert.throws(capture,/feature_marker_invalid/);
  }
  for(const overrides of [{candidatePatchSha256:null},{arguments:{command:featureCommand+' '}},{arguments:{command:featureCommand,workdir:'sub'}},
    {runId:'other'},{taskId:'other'},{reusedRunId:'old'},{cleanupConfirmed:false}]){
    add('verify',20,0,marker,overrides);assert.throws(capture,/candidate_/);
  }
  for(const result of [{jobId:'other'},{runId:'other'},{truncated:true},{bytes:1},{exitCode:2},{cleanupConfirmed:false}]){
    add('verify',20,0,marker,{},result);assert.throws(capture,/candidate_/);
  }
  add();assert.equal(capture().status,'passed');
  rule.kind='text-only-start';assert.throws(capture,/policy_invalid/);
});

test('only a later successful rerun can cover a failed workbench verification',t=>{
  const {add,capture}=fixture(t);
  add('prior',10,1,'failed',{arguments:{command:'unrelated'}});assert.throws(capture,/feature_command_invalid/);
  add('prior',10,1,'failed',{}, {cleanupConfirmed:false});assert.throws(capture,/command_result_invalid/);
  add('prior',19,1,'failed');assert.throws(capture,/feature_command_overlap/);
  add('prior',10,1,'failed');assert.deepEqual(capture().coveredStepIds,['prior']);
  add('last',30,1,'failed');assert.throws(capture,/final_command_failed/);
});

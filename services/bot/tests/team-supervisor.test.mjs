import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Operations} from '../operations.mjs';
import {saveJson} from '../tasks/agent-files.mjs';
import {TeamSupervisor,MANAGEMENT_DEFAULTS} from '../team/supervisor.mjs';
import {managementInstructions,normalizeReviewDecision,prepareReviewEvidence,prepareReviewWorkspace} from '../team/review.mjs';
import {recoveredVerificationReport} from './fixtures/recovered-verification.mjs';
import {addAnalysisSidecar} from './fixtures/analysis-support.mjs';
import {allowedTaskTools} from '../tasks/execution.mjs';
import {recoveredProbeReport} from './fixtures/recovered-probe.mjs';
const hash=value=>createHash('sha256').update(value).digest('hex');
function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'nova-supervisor-')),ops=new Operations({home,workspace:join(home,'project')}),db=ops.db;
  for(const table of ['task','run','job'])db.exec(`CREATE TABLE background_${table} (id TEXT PRIMARY KEY,body TEXT NOT NULL)`);
  let sequence=1,report,creates=0,failCreate=false;
  const tasks={db,root:join(home,'tasks'),team:{chiefId:'chief'},closed:false,workers:new Map(),
    row(kind,id){const row=db.prepare(`SELECT body FROM background_${kind} WHERE id=?`).get(id);if(!row)throw Error('unknown_task');return JSON.parse(row.body);},
    put(kind,value){db.prepare(`INSERT INTO background_${kind} VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(value.id,JSON.stringify(value));return value;},
    all(){return db.prepare('SELECT body FROM background_task').all().map(row=>JSON.parse(row.body));},directory:job=>join(home,'jobs',job.id),changed(){},
    atomic(fn){db.exec('BEGIN');try{const value=fn();db.exec('COMMIT');return value;}catch(error){db.exec('ROLLBACK');throw error;}},
    newRun(task,number,instruction,extra={}){const run={id:'run-'+(++sequence),taskId:task.id,number,jobId:'job-'+sequence,status:'queued',instruction,...extra};task.runId=run.id;task.status='queued';this.put('run',run);this.put('job',{id:run.jobId,status:'queued',cleanupConfirmed:true});this.put('task',task);},
    pause({id}){const task=this.row('task',id);task.status='paused';this.put('task',task);},
  };
  mkdirSync(tasks.root);
  const base={id:'employee-work',kind:'agent',runId:'run-1',assignmentVersion:1,assignedBotId:'employee',status:'completed',goal:'生成完整报告',management:{...MANAGEMENT_DEFAULTS,tokenBudget:600000,timeBudgetMs:7200000},tokenBudget:200000,timeoutMs:1800000};
  tasks.put('task',base);tasks.put('run',{id:'run-1',taskId:base.id,number:1,status:'completed',jobId:'job-1',startedAt:100,finishedAt:150});tasks.put('job',{id:'job-1',status:'completed',cleanupConfirmed:true});
  function finishTarget(content='draft'){
    const task=tasks.row('task',base.id);task.status='completed';tasks.put('task',task);
    const run=tasks.row('run',task.runId);run.status='completed';tasks.put('run',run);tasks.put('job',{...tasks.row('job',run.jobId),status:'completed',cleanupConfirmed:true});
    const path=join(home,'artifact-'+sequence+'.md');writeFileSync(path,content);
    report={id:'report-'+sequence,taskId:task.id,runId:task.runId,assignmentVersion:task.assignmentVersion,status:'completed',summary:content,
      artifacts:[{id:'artifact-'+sequence,name:'report.md',path,sha256:hash(content),status:'available',sourceStatus:'available'}],evidence:{execution:{status:'completed',exitCode:0,cleanupConfirmed:true},steps:[{id:'write-step',tool:'write',status:'completed'}],commands:[],checks:[]},sources:[]};return report;
  }
  finishTarget();
  const reports={current:task=>report.runId===task.runId&&report.assignmentVersion===task.assignmentVersion?structuredClone(report):null,get:()=>structuredClone(report),isDelivered:()=>true,
    assertCurrent(task,id){if(id!==report.id||task.runId!==report.runId||task.assignmentVersion!==report.assignmentVersion)throw Error('report_changed');return structuredClone(report);}};
  const createManagementTask=({id,managementReview,budgets})=>{
    creates++;if(failCreate){failCreate=false;throw Error('simulated_creation_interruption');}
    if(tasks.all().some(task=>task.id===id))return;
    const child={id,runId:id+'-run',kind:'agent',status:'queued',managementReview,...budgets};tasks.put('task',child);
    tasks.put('run',{id:child.runId,taskId:id,jobId:id+'-job',number:1,status:'queued'});tasks.put('job',{id:id+'-job',cleanupConfirmed:true,status:'queued'});
  };
  const supervisor=new TeamSupervisor({tasks,reports,createManagementTask,now:()=>1000});
  function decide(decision){const review=supervisor.history(base.id).find(r=>['queued','reviewing'].includes(r.status)),child=tasks.row('task',review.managementTaskId),run=tasks.row('run',child.runId);child.status='completed';run.status='completed';tasks.put('task',child);tasks.put('run',run);saveJson(join(tasks.directory(tasks.row('job',run.jobId)),'review-decision.json'),{...child.managementReview,managementRunId:run.id,decision});return review;}
  t.after(()=>{tasks.closed=true;ops.close();rmSync(home,{recursive:true,force:true});});
  return {tasks,supervisor,reports,home,finishTarget,decide,base,get report(){return report;},get creates(){return creates;},failOnce(){failCreate=true;}};
}
test('verification-only feature runs cannot dispatch edits without a new user decision',t=>{
  const {tasks,supervisor,base,report,decide}=fixture(t);
  tasks.put('task',{...base,selfDevelopment:true});
  tasks.put('run',{...tasks.row('run',base.runId),featureVerification:{reportId:'prior',sourceRunId:'prior-run',patchSha256:'a'.repeat(64)}});
  supervisor.tick();
  const review=decide({action:'request_changes',summary:'缺少边界测试',instruction:'修改代码并复验'});
  assert.equal(review.reviewOnly,true);
  // The persisted review might predate the restriction. Its host run remains authoritative.
  supervisor.put({...review,reviewOnly:undefined});
  supervisor.tick();
  const result=supervisor.get(review.id),unchanged=tasks.row('task',base.id);
  assert.equal(result.status,'needs_user');
  assert.match(result.decision.summary,/仅重新验证.*缺少边界测试/);
  assert.equal(unchanged.runId,base.runId);
  assert.equal(unchanged.management.usedReworks,0);
  supervisor.userDecision({id:base.id,runId:base.runId,reportId:report.id,action:'request_changes',text:'补充测试',actionId:'explicit-rework'});
  const edited=tasks.row('task',base.id);
  assert.notEqual(edited.runId,base.runId);
  assert.equal(tasks.row('run',edited.runId).instruction,'补充测试');
});
test('incomplete delivery is reworked once and the new report can be accepted',t=>{
  const f=fixture(t);f.supervisor.tick();assert.equal(f.creates,1);
  f.decide({action:'request_changes',summary:'缺少结论',instruction:'补上结论',evidenceIds:[]});f.supervisor.tick();
  const next=f.tasks.row('task',f.base.id);assert.equal(next.status,'queued');assert.equal(next.management.usedReworks,1);assert.ok(f.tasks.row('run',next.runId).executionBudget.tokenBudget>0);
  f.finishTarget('complete');f.supervisor.tick();f.decide({action:'accept',summary:'内容完整',evidenceIds:[f.report.artifacts[0].id]});f.supervisor.tick();
  assert.equal(f.supervisor.isAccepted(f.report),true);assert.equal(f.creates,2);assert.deepEqual(f.supervisor.history(f.base.id).map(r=>r.status),['accepted','changes_requested']);
  f.supervisor.tick();assert.equal(f.creates,2,'management reports do not start a review loop');
  f.tasks.put('task',{...f.tasks.row('task',f.base.id),unread:false});f.supervisor.tick();assert.equal(f.tasks.row('task',f.base.id).unread,false,'unchanged acceptance must not renew the unread notification');
});

test('closure pauses pending review and rejects late decisions or automatic continuation',t=>{
  const f=fixture(t);f.supervisor.tick();const review=f.decide({action:'request_changes',summary:'late',instruction:'continue'});
  f.tasks.put('task',{...f.tasks.row('task',f.base.id),closure:{status:'closing'},unread:false});f.supervisor.tick();
  assert.equal(f.supervisor.get(review.id).status,'paused');assert.equal(f.supervisor.get(review.id).error,'task_closed');
  assert.equal(f.tasks.row('task',f.base.id).runId,f.base.runId);assert.equal(f.tasks.row('task',f.base.id).unread,false);
  assert.throws(()=>f.supervisor.apply(review,{action:'request_changes',summary:'late',instruction:'continue'}),/task_closed/);
  assert.throws(()=>f.supervisor.userDecision({id:f.base.id,runId:f.base.runId,reportId:f.report.id,action:'accept',text:'yes',actionId:'late-user'}),/task_closed/);
  assert.throws(()=>f.supervisor.configure({id:f.base.id,runId:f.base.runId,paused:false}),/task_closed/);
  assert.deepEqual(f.supervisor.continuationBudget(f.tasks.row('task',f.base.id)),{reason:'task_closed'});
  f.tasks.put('task',{...f.tasks.row('task',f.base.id),closure:{status:'closed'}});f.supervisor.tick();assert.equal(f.creates,1);
});

test('closed acceptance remains historical evidence but cannot authorize new dependencies',t=>{
  const f=fixture(t);f.supervisor.userDecision({id:f.base.id,runId:f.base.runId,reportId:f.report.id,action:'accept',text:'用户验收',actionId:'accept-before-close'});
  f.tasks.put('task',{...f.tasks.row('task',f.base.id),closure:{status:'closed'}});
  assert.equal(f.supervisor.summary(f.tasks.row('task',f.base.id)).reviewStatus,'accepted');
  assert.equal(f.supervisor.isAccepted(f.report),false);
});
test('paused management and cumulative rework/token budgets prevent automatic continuation',t=>{
  const f=fixture(t);f.supervisor.configure({id:f.base.id,runId:f.base.runId,paused:true});f.supervisor.tick();assert.equal(f.creates,0);
  f.supervisor.configure({id:f.base.id,runId:f.base.runId,paused:false,maxReworks:0});f.supervisor.tick();f.decide({action:'request_changes',summary:'不完整',instruction:'补充'});f.supervisor.tick();
  assert.equal(f.supervisor.history(f.base.id)[0].status,'budget_exhausted');assert.equal(f.tasks.row('task',f.base.id).runId,'run-1');
  const task=f.tasks.row('task',f.base.id);f.tasks.newRun(task,2,'manual');f.finishTarget();saveJson(join(f.tasks.directory(f.tasks.row('job',f.tasks.row('run',task.runId).jobId)),'progress.json'),{totalTokens:600000});
  f.supervisor.tick();assert.equal(f.supervisor.history(f.base.id)[0].status,'budget_exhausted');assert.equal(f.creates,1);
});
test('event continuation or assignment changes make an old review stale',t=>{
  const f=fixture(t);f.supervisor.tick();const review=f.decide({action:'request_changes',summary:'补充',instruction:'continue'});
  const task=f.tasks.row('task',f.base.id);f.tasks.newRun(task,2,'event already resumed');const runId=task.runId;f.supervisor.tick();
  assert.equal(f.supervisor.get(review.id).status,'stale');assert.equal(f.tasks.row('task',f.base.id).runId,runId);
  assert.throws(()=>f.supervisor.userDecision({id:task.id,runId:'run-1',reportId:f.report.id,action:'accept',summary:'yes',actionId:'old'}),/task_run_changed/);
});
test('manual acceptance supersedes an in-flight automatic decision and is idempotent',t=>{
  const f=fixture(t);f.supervisor.tick();const automatic=f.decide({action:'request_changes',summary:'late',instruction:'late work'});
  const action={id:f.base.id,runId:f.base.runId,reportId:f.report.id,action:'accept',text:'用户验收',actionId:'user-accept'};
  assert.equal(f.supervisor.userDecision(action).status,'accepted');assert.equal(f.supervisor.userDecision(action).status,'accepted');f.supervisor.tick();
  assert.equal(f.supervisor.get(automatic.id).status,'stale');assert.equal(f.tasks.row('task',f.base.id).runId,'run-1');assert.equal(f.supervisor.isAccepted(f.report),true);
});
test('creation intent resumes after interruption without duplicate management tasks',t=>{
  const f=fixture(t);f.failOnce();f.supervisor.tick();assert.equal(f.supervisor.history(f.base.id)[0].status,'queued');f.supervisor.tick();f.supervisor.tick();
  assert.equal(f.tasks.all().filter(task=>task.managementReview).length,1);assert.equal(f.creates,2);
});
test('internal reviews, skill extraction and command checks cannot enter recursive review or enable management',t=>{
  const f=fixture(t);
  for(const internal of [{managementReview:{targetTaskId:'parent'}},{managementReview:{kind:'skill-extraction',targetTaskId:'parent'}},{parentTaskId:'parent'}]){
    const task={...f.base,assignedBotId:'chief',...internal};f.tasks.put('task',task);
    f.supervisor.tick();assert.equal(f.creates,0);
    assert.throws(()=>f.supervisor.configure({id:task.id,runId:task.runId,enabled:true}),/management_task_not_configurable/);
  }
});
test('acceptance rejects failed verification, uninspectable artifacts and summary-only evidence',t=>{
  const f=fixture(t),decision={action:'accept',summary:'verified',evidenceIds:[f.report.artifacts[0].id]};
  assert.throws(()=>normalizeReviewDecision({...decision,evidenceIds:['report:summary']},f.report),/concrete_evidence/);
  assert.throws(()=>normalizeReviewDecision(decision,{...f.report,evidence:{...f.report.evidence,commands:[{status:'completed',exitCode:1}]}}),/verification_incomplete/);
  assert.throws(()=>normalizeReviewDecision(decision,{...f.report,artifacts:f.report.artifacts.map(a=>({...a,name:'report.pdf'}))}),/artifact_not_readable/);
  assert.throws(()=>normalizeReviewDecision(decision,{...f.report,artifacts:f.report.artifacts.map(a=>({...a,status:'changed'}))}),/not_ready|invalid_review_evidence/);
});
test('management evidence workspace is copied and tool allowlist is strictly local read plus decision',t=>{
  const f=fixture(t),directory=join(f.home,'review-inputs');prepareReviewEvidence({report:f.report,task:f.base,directory});
  const workspace=prepareReviewWorkspace({home:join(f.home,'management'),managementReview:{reportId:f.report.id,targetTaskId:f.base.id,targetRunId:f.base.runId,assignmentVersion:1,evidenceDirectory:directory}});
  assert.equal(JSON.parse(readFileSync(join(workspace.path,'report.json'),'utf8')).reportId,f.report.id);
  assert.deepEqual(allowedTaskTools({managementReview:{},permission:'full',checksEnabled:true,networkTools:['web_search'],hostTools:['browser_open']}),['glob','grep','read','review_decide']);
});
test('answering an existing question uses the original session without consuming another rework',t=>{
  const f=fixture(t),task=f.tasks.row('task',f.base.id);task.status='waiting_input';task.stopIntent='paused';task.management.usedReworks=2;f.tasks.put('task',task);f.report.status='waiting_input';f.report.question='用哪个标题？';
  f.supervisor.tick();f.decide({action:'answer',summary:'原目标已指定标题',instruction:'使用原目标中的标题。'});f.supervisor.tick();
  const next=f.tasks.row('task',task.id);assert.equal(next.status,'queued');assert.equal(next.management.usedReworks,2);assert.equal(next.stopIntent,undefined);
  assert.equal(f.supervisor.history(task.id)[0].status,'answered');
});
test('effective acceptance becomes stale on artifact drift while history keeps the prior decision',t=>{
  const f=fixture(t);f.supervisor.userDecision({id:f.base.id,runId:f.base.runId,reportId:f.report.id,action:'accept',text:'验收',actionId:'accept-before-drift'});
  assert.equal(f.supervisor.summary(f.base).reviewStatus,'accepted');f.report.artifacts[0].sourceStatus='changed';
  assert.equal(f.supervisor.summary(f.base).reviewStatus,'stale');assert.equal(f.supervisor.view(f.base).currentReview.status,'stale');assert.equal(f.supervisor.history(f.base.id)[0].status,'accepted');
});
test('event continuation shares the cumulative management token and time budget',t=>{
  const f=fixture(t),task=f.tasks.row('task',f.base.id);assert.ok(f.supervisor.continuationBudget(task).executionBudget.tokenBudget>0);
  assert.equal(f.supervisor.continuationBudget({...task,management:{...task.management,paused:true}}).reason,'management_paused');
  saveJson(join(f.tasks.directory(f.tasks.row('job','job-1')),'progress.json'),{totalTokens:600000});
  assert.equal(f.supervisor.continuationBudget(task).reason,'management_budget_exhausted');
  assert.deepEqual(f.supervisor.continuationBudget({...task,management:{...task.management,enabled:false}}),{});
});
test('pause and resume continue the same management task with fresh Run receipts and immutable inputs',t=>{
  const f=fixture(t);f.supervisor.tick();const review=f.supervisor.history(f.base.id)[0],child=f.tasks.row('task',review.managementTaskId),oldRun=f.tasks.row('run',child.runId);
  const receipt={...child.managementReview,managementRunId:oldRun.id,decision:{action:'accept',summary:'旧轮已提交',evidenceIds:[f.report.artifacts[0].id]}};
  saveJson(join(f.tasks.directory(f.tasks.row('job',oldRun.jobId)),'review-decision.json'),receipt);
  f.supervisor.configure({id:f.base.id,runId:f.base.runId,paused:true});assert.equal(f.supervisor.get(review.id).status,'paused');
  f.supervisor.configure({id:f.base.id,runId:f.base.runId,paused:false});f.supervisor.tick();
  const resumed=f.tasks.row('task',child.id),run=f.tasks.row('run',resumed.runId);
  assert.notEqual(run.id,oldRun.id);assert.equal(run.number,2);assert.deepEqual(resumed.managementReview,child.managementReview);assert.equal(f.creates,1);
  assert.equal(f.supervisor.get(review.id).status,'queued');assert.equal(f.supervisor.get(review.id).resumePending,false);assert.ok(run.executionBudget.tokenBudget>0);
  f.supervisor.tick();assert.equal(f.supervisor.isAccepted(f.report),false,'the old Run decision receipt cannot complete the new Run');
  f.decide({action:'accept',summary:'重新读证据并验收',evidenceIds:[f.report.artifacts[0].id]});f.supervisor.tick();assert.equal(f.supervisor.isAccepted(f.report),true);
});
test('resume requested while management is pausing waits for cleanup and worker exit',t=>{
  const f=fixture(t);f.supervisor.tick();const review=f.supervisor.history(f.base.id)[0],child=f.tasks.row('task',review.managementTaskId),run=f.tasks.row('run',child.runId),job=f.tasks.row('job',run.jobId);
  f.tasks.pause=({id})=>{const item=f.tasks.row('task',id);f.tasks.put('task',{...item,status:'pausing',stopIntent:'paused'});};
  f.tasks.put('task',{...child,status:'running'});f.tasks.put('job',{...job,status:'running',cleanupConfirmed:false});f.tasks.workers.set(job.id,{});
  f.supervisor.configure({id:f.base.id,runId:f.base.runId,paused:true});f.supervisor.configure({id:f.base.id,runId:f.base.runId,paused:false});f.supervisor.tick();
  assert.equal(f.tasks.row('task',child.id).runId,run.id);assert.equal(f.supervisor.get(review.id).resumePending,true);
  f.tasks.put('task',{...f.tasks.row('task',child.id),status:'paused'});f.supervisor.tick();assert.equal(f.tasks.row('task',child.id).runId,run.id,'uncertain cleanup blocks resume');
  f.tasks.put('job',{...job,status:'paused',cleanupConfirmed:true});f.supervisor.tick();assert.equal(f.tasks.row('task',child.id).runId,run.id,'live worker blocks resume despite a cleanup receipt');
  f.tasks.workers.delete(job.id);f.supervisor.tick();const resumed=f.tasks.row('task',child.id);assert.notEqual(resumed.runId,run.id);assert.equal(resumed.stopIntent,undefined);assert.equal(f.supervisor.get(review.id).resumePending,false);
});
test('manual decisions override pending resume and exhausted budgets block it',t=>{
  const f=fixture(t);f.supervisor.tick();const review=f.supervisor.history(f.base.id)[0],child=f.tasks.row('task',review.managementTaskId);
  f.supervisor.configure({id:f.base.id,runId:f.base.runId,paused:true});f.supervisor.configure({id:f.base.id,runId:f.base.runId,paused:false});
  f.supervisor.userDecision({id:f.base.id,runId:f.base.runId,reportId:f.report.id,action:'accept',text:'用户验收',actionId:'accept-pending-resume'});f.supervisor.tick();
  assert.equal(f.supervisor.get(review.id).status,'stale');assert.equal(f.tasks.row('task',child.id).runId,child.runId);assert.equal(f.supervisor.isAccepted(f.report),true);
  const target=f.tasks.row('task',f.base.id);f.tasks.newRun(target,2,'new delivery');f.finishTarget();f.supervisor.tick();const next=f.supervisor.history(target.id)[0];
  f.supervisor.configure({id:target.id,runId:target.runId,paused:true});f.supervisor.configure({id:target.id,runId:target.runId,paused:false});
  saveJson(join(f.tasks.directory(f.tasks.row('job','job-1')),'progress.json'),{totalTokens:600000});f.supervisor.tick();assert.equal(f.supervisor.get(next.id).status,'budget_exhausted');
});
test('cumulative management time includes asynchronous command checks',t=>{
  const f=fixture(t);f.tasks.put('task',{id:'check',parentTaskId:f.base.id});f.tasks.put('run',{id:'check-run',taskId:'check',jobId:'check-job',startedAt:200,finishedAt:800});f.tasks.put('job',{id:'check-job'});
  assert.deepEqual(f.supervisor.usage(f.base),{usedTokens:0,usedDurationMs:650});
});

test('unlimited employee and supervisor budgets pass old thresholds and preserve rework counting',t=>{
  const f=fixture(t),task=f.tasks.row('task',f.base.id);
  assert.equal(MANAGEMENT_DEFAULTS.tokenBudget,0);assert.equal(MANAGEMENT_DEFAULTS.timeBudgetMs,0);
  Object.assign(task,{tokenBudget:0,timeoutMs:0,maxSteps:0,management:{...MANAGEMENT_DEFAULTS}});f.tasks.put('task',task);
  saveJson(join(f.tasks.directory(f.tasks.row('job','job-1')),'progress.json'),{totalTokens:9000000});
  f.tasks.put('run',{...f.tasks.row('run','run-1'),finishedAt:100000000});
  assert.deepEqual(f.supervisor.continuationBudget(task),{executionBudget:{tokenBudget:0,timeoutMs:0}});
  f.supervisor.tick();let review=f.supervisor.history(task.id)[0];
  assert.deepEqual(review.budgets,{maxSteps:0,tokenBudget:0,timeoutMs:0});
  f.decide({action:'request_changes',summary:'补全交付',instruction:'补充遗漏内容。'});f.supervisor.tick();
  const next=f.tasks.row('task',task.id);assert.equal(next.management.usedReworks,1);
  assert.deepEqual(f.tasks.row('run',next.runId).executionBudget,{tokenBudget:0,timeoutMs:0});
  f.finishTarget();f.supervisor.tick();review=f.supervisor.history(task.id)[0];
  f.supervisor.configure({id:task.id,runId:next.runId,paused:true});f.supervisor.configure({id:task.id,runId:next.runId,paused:false});f.supervisor.tick();
  const child=f.tasks.row('task',review.managementTaskId);assert.deepEqual(f.tasks.row('run',child.runId).executionBudget,{tokenBudget:0,timeoutMs:0});
});

test('cumulative limits can be cleared per dimension without erasing explicit per-run limits',t=>{
  const f=fixture(t),bound={id:f.base.id,runId:f.base.runId};
  f.supervisor.configure({...bound,tokenBudget:0,timeBudgetMs:0});let task=f.tasks.row('task',bound.id);
  assert.deepEqual(f.supervisor.continuationBudget(task),{executionBudget:{tokenBudget:200000,timeoutMs:1800000}});
  f.supervisor.configure({...bound,tokenBudget:1500});task=f.tasks.row('task',bound.id);
  assert.deepEqual(f.supervisor.continuationBudget(task),{executionBudget:{tokenBudget:1500,timeoutMs:1800000}});
  f.supervisor.tick();assert.deepEqual(f.supervisor.history(task.id)[0].budgets,{maxSteps:0,tokenBudget:1500,timeoutMs:0});
  for(const key of ['tokenBudget','timeBudgetMs'])for(const value of [-1,999,null,NaN,Infinity,'0'])assert.throws(()=>f.supervisor.configure({...bound,[key]:value}),/invalid_management_policy/);
});

test('management activity is shown only for the current bound review while history remains immutable',t=>{
  const f=fixture(t);f.supervisor.tick();const review=f.supervisor.history(f.base.id)[0];
  f.tasks.activity=(task,run,job)=>{assert.equal(task.id,review.managementTaskId);assert.equal(run.id,task.runId);assert.equal(job.id,run.jobId);return {phase:'model',lastActivityAt:1000,heartbeatAt:2000};};
  assert.equal(f.supervisor.view(f.base).currentReview.activity.phase,'model');
  assert.equal(f.supervisor.get(review.id).activity,undefined,'live activity is not written into the acceptance record');
  f.decide({action:'accept',summary:'检查通过',evidenceIds:[f.report.artifacts[0].id]});f.supervisor.tick();
  assert.equal(f.supervisor.view(f.base).currentReview.activity,undefined);
});

test('retrying an incomplete network review validates cleanup, report, pause and keeps idempotent intent',t=>{
 const f=fixture(t);f.supervisor.tick();let review=f.supervisor.history(f.base.id)[0],child=f.tasks.row('task',review.managementTaskId),run=f.tasks.row('run',child.runId),job=f.tasks.row('job',run.jobId);
 f.tasks.put('task',{...child,status:'failed'});f.tasks.put('job',{...job,status:'failed',cleanupConfirmed:false,agentResult:{error:'network_error',diagnostic:{code:'network_error',stage:'conversation'}}});
 f.supervisor.put({...review,status:'needs_user',error:'management_review_incomplete'});review=f.supervisor.get(review.id);
 const action={id:f.base.id,runId:f.base.runId,reportId:f.report.id,reviewId:review.id,actionId:'retry-network',retryReview:true};
 assert.equal(f.supervisor.canRetry(review),false);assert.throws(()=>f.supervisor.configure(action),/review_retry_unavailable/);
 f.tasks.put('job',{...f.tasks.row('job',job.id),cleanupConfirmed:true});assert.equal(f.supervisor.canRetry(review),true);
 assert.throws(()=>f.supervisor.configure({...action,reportId:'other'}),/review_retry_unavailable/);
 f.supervisor.configure({id:f.base.id,runId:f.base.runId,paused:true});assert.equal(f.supervisor.canRetry(review),false);
 f.supervisor.configure({id:f.base.id,runId:f.base.runId,paused:false});
 f.supervisor.configure(action);f.supervisor.configure(action);f.supervisor.tick();
 const resumed=f.tasks.row('task',child.id);assert.notEqual(resumed.runId,run.id);assert.equal(f.tasks.row('run',resumed.runId).number,2);assert.equal(f.tasks.row('task',f.base.id).runId,f.base.runId);
 f.supervisor.configure(action);assert.equal(f.tasks.row('task',child.id).runId,resumed.runId);
 assert.throws(()=>f.supervisor.configure({...action,reportId:'other'}),/review_action_conflict/);
});

test('review-only recovery cannot turn a reviewer rework decision into another business run',t=>{
 const f=fixture(t);f.supervisor.tick();const review=f.supervisor.history(f.base.id)[0];
 f.supervisor.put({...review,reviewOnly:true});
 f.decide({action:'request_changes',summary:'还需调整内容',instruction:'重新执行原任务',evidenceIds:[]});f.supervisor.tick();
 assert.equal(f.tasks.row('task',f.base.id).runId,f.base.runId);assert.equal(f.supervisor.history(f.base.id)[0].status,'needs_user');assert.match(f.supervisor.history(f.base.id)[0].decision.summary,/未重新执行原任务/);
});

function rejectedProbeReview(t,makeReport=recoveredProbeReport){
  const f=fixture(t),{tasks,supervisor,report,base}=f;
  Object.assign(report,makeReport({taskId:base.id,runId:base.runId,assignmentVersion:base.assignmentVersion,id:report.id}));
  const movie=report.artifacts.find(file=>file.id==='movie'),bytes=Buffer.from('000000186674797069736f6d0000020069736f6d6d703432','hex');
  movie.path=join(f.home,movie.name);writeFileSync(movie.path,bytes);
  const version={size:bytes.length,sha256:hash(bytes)};
  Object.assign(movie,version);Object.assign(report.evidence.commandVideos.find(item=>item.artifactId===movie.id),version);
  supervisor.tick();
  const queued=supervisor.history(base.id)[0],child=tasks.row('task',queued.managementTaskId),run=tasks.row('run',child.runId);
  const failed={taskId:child.id,runId:run.id,status:'failed'};
  tasks.put('task',{...child,permission:'read-only',status:'failed'});
  tasks.put('run',{...run,status:'failed',finishedAt:900});
  const job=tasks.put('job',{...tasks.row('job',run.jobId),...failed,agentResult:{...failed,error:'management_decision_missing'}});
  const step={...failed,id:'attempt',createdAt:850,tool:'review_decide',arguments:{action:'accept',summary:'已核验成片凭证。',evidenceIds:['movie','export']},
    output:'Error: review_verification_incomplete'};
  const path=join(tasks.directory(job),'steps','attempt.json');saveJson(path,step);
  supervisor.tick();
  const review=supervisor.get(queued.id),retry={id:base.id,runId:base.runId,reviewId:review.id,reportId:report.id,retryReview:true,actionId:'verification-retry'};
  assert.equal(review.error,'management_review_incomplete');
  return {...f,review,retry,child,run,job,step,path};
}

test('a previously blocked accept can recheck the same movie without rerunning production or replacing the failed review',t=>{
  const {tasks,supervisor,base,report,review,retry,child,run,step,path,decide}=rejectedProbeReview(t);
  const input=join(review.managementReview.evidenceDirectory,'report.json'),snapshot=readFileSync(input,'utf8');
  assert.equal(supervisor.view(base).currentReview.canRetry,true);
  assert.equal(supervisor.get(review.id).status,'needs_user');
  supervisor.configure(retry);supervisor.configure(retry);supervisor.tick();
  const pending=supervisor.get(review.id),next=tasks.row('run',tasks.row('task',child.id).runId);
  assert.equal(pending.reviewOnly,true);assert.equal(pending.status,'queued');
  assert.deepEqual(pending.failedAttempts,[{runId:run.id,error:'management_decision_missing',finishedAt:900}]);
  assert.equal(next.number,2);assert.match(next.instruction,/重新读取 report.json、主成片凭证/);
  assert.equal(tasks.row('run',run.id).status,'failed');assert.deepEqual(JSON.parse(readFileSync(path,'utf8')),step);
  decide(step.arguments);supervisor.tick();
  assert.equal(supervisor.isAccepted(report),true);assert.equal(supervisor.get(review.id).reportId,report.id);
  assert.equal(readFileSync(input,'utf8'),snapshot);assert.equal(tasks.row('task',base.id).runId,base.runId);
  assert.equal(tasks.row('task',base.id).management.usedReworks,0);
  assert.throws(()=>supervisor.configure({...retry,actionId:'again'}),/review_retry_unavailable/);
});

test('a frozen report with a repaired check and an old raw analysis attachment can be reviewed without rerendering',t=>{
  const {tasks,supervisor,base,report,review,retry,step,decide}=rejectedProbeReview(t,options=>addAnalysisSidecar(recoveredVerificationReport(options)));
  const dir=review.managementReview.evidenceDirectory,path=join(dir,'report.json');
  const snapshot=JSON.parse(readFileSync(path,'utf8'));
  assert.deepEqual(snapshot.artifacts.map(f=>f.id),['movie']);
  // A pre-upgrade review also listed the raw PCM as an unreadable attachment.
  snapshot.artifacts.push({...report.artifacts.find(f=>f.id==='analysis'),reviewContent:'unavailable'});
  snapshot.evidenceIds.push('analysis');
  const original=JSON.stringify(snapshot);
  saveJson(path,snapshot);
  const instructions=managementInstructions(dir);
  assert.match(instructions,/\["syntax","retry"\]/);
  assert.match(instructions,/解码分析用的临时音频.*analysis/);
  assert.doesNotMatch(instructions,/已恢复的环境探测步骤 ID/);
  assert.throws(()=>normalizeReviewDecision({...step.arguments,evidenceIds:['movie','analysis']},snapshot),/invalid_review_evidence/);
  assert.equal(supervisor.canRetry(review),true);
  supervisor.configure(retry);supervisor.tick();
  const decision=normalizeReviewDecision({...step.arguments,evidenceIds:['movie','retry']},snapshot);
  decide(decision);supervisor.tick();
  assert.equal(supervisor.isAccepted(report),true);
  assert.equal(supervisor.get(review.id).failedAttempts.length,1);
  assert.equal(tasks.row('task',base.id).runId,base.runId);
  assert.equal(JSON.stringify(JSON.parse(readFileSync(path,'utf8'))),original);
});

test('an incomplete review alone cannot authorize a recovered probe retry',t=>{
  const {tasks,supervisor,reports,report,review,retry,child,job,step,path}=rejectedProbeReview(t);
  const denied=()=>assert.throws(()=>supervisor.configure(retry),/review_retry_unavailable/);
  for(const patch of [{tool:'read'},{status:'completed'},{runId:'stale'},{taskId:'other'},{arguments:{...step.arguments,action:'needs_user'}},
    {arguments:{...step.arguments,evidenceIds:['report:summary']}},{output:'Error: review_artifact_not_inspected'},{output:'log: review_verification_incomplete'}]){
    saveJson(path,{...step,...patch});denied();
  }
  saveJson(path,{...step,output:undefined,error:'review_verification_incomplete'});
  assert.equal(supervisor.canRetry(review),true);
  const target=tasks.row('task',child.id);
  tasks.put('task',{...target,managementReview:{...target.managementReview,targetRunId:'different'}});denied();tasks.put('task',target);
  tasks.put('job',{...job,cleanupConfirmed:false});denied();tasks.put('job',job);
  const probe=report.evidence.commands[0],query=probe.command;
  probe.command='python3 render.py';denied();probe.command=query;
  report.artifacts[0].sourceStatus='changed';denied();report.artifacts[0].sourceStatus='available';
  report.evidence.checks.push({status:'failed',exitCode:1});denied();report.evidence.checks.pop();
  report.evidence.captureIncomplete=true;denied();report.evidence.captureIncomplete=false;
  reports.isDelivered=()=>false;denied();reports.isDelivered=()=>true;
  saveJson(join(tasks.directory(job),'progress.json'),{totalTokens:600000});
  assert.throws(()=>supervisor.configure(retry),/management_budget_exhausted/);
  saveJson(join(tasks.directory(job),'review-decision.json'),{decision:step.arguments});denied();
  assert.equal(supervisor.get(review.id).status,'needs_user');assert.equal(tasks.row('task',child.id).runId,child.runId);
});

test('displaying retry eligibility uses background observations but retry still verifies the current patch',t=>{
  const f=fixture(t);
  f.supervisor.tick();
  const review=f.supervisor.history(f.base.id)[0],child=f.tasks.row('task',review.managementTaskId);
  const run=f.tasks.row('run',child.runId),job=f.tasks.row('job',run.jobId);
  f.tasks.put('task',{...child,status:'failed'});
  f.tasks.put('job',{...job,status:'failed',cleanupConfirmed:true,agentResult:{error:'network_error',diagnostic:{code:'network_error',stage:'conversation'}}});
  f.supervisor.put({...review,status:'needs_user',error:'management_review_incomplete'});
  let verified=0,observed=0;
  const reports=f.supervisor.reports,check=reports.assertCurrent.bind(reports);
  reports.assertCurrent=(task,id,options)=>{
    if(options?.verifyCandidate!==false){verified++;throw Error('team_report_artifact_changed');}
    const report=check(task,id);
    report.evidence.candidateReview={patchSha256:'a'.repeat(64)};
    return report;
  };
  reports.candidatePatchCurrent=()=>{observed++;return true;};
  assert.equal(f.supervisor.view(f.base).currentReview.canRetry,true);
  assert.equal(observed,1);
  assert.equal(verified,0);
  assert.throws(()=>f.supervisor.configure({id:f.base.id,runId:f.base.runId,reportId:f.report.id,
    reviewId:review.id,actionId:'old-diff',retryReview:true}),/review_retry_unavailable/);
  assert.equal(verified,1);
});

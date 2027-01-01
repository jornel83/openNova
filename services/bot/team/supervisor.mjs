/** Autonomous review uses the ordinary serial task queue and versioned reports. */
import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {readJson,readSteps} from '../tasks/agent-files.mjs';
import {deliveryArtifacts,recoveredCommandIds,reportReadiness} from './report-readiness.mjs';
import {normalizeReviewDecision,prepareReviewEvidence} from './review.mjs';
import {validBudget,remainingBudget,capBudget} from '../tasks/budgets.mjs';
import {assertTaskOpen,taskIsClosed} from '../tasks/closure.mjs';
import {recoverableModelFailure} from '../tasks/failure.mjs';
import {filmNativeSpecChoice} from '../tasks/film-production.mjs';
import {isFilmNativeSpecAnswer} from '../film-spec-answer.mjs';
const assertOpen=(tasks,task)=>tasks.assertOpen?tasks.assertOpen(task):assertTaskOpen(task);
const hash=value=>createHash('sha256').update(value).digest('hex');
const idOk=value=>typeof value==='string'&&/^[\w-]{1,100}$/.test(value);
const live=new Set(['queued','running','pausing','cancelling']);
const waiting=new Set(['completed','failed','waiting_input']);
// A rejected tool call leaves no decision receipt. Only a bound, failed accept
// that now validates against its original review input may reopen this route.
function recoveredVerificationRetry({review,report,child,run,job,directory}){
  const binding=child.managementReview,result=job.agentResult;
  if(review.decision||result?.error!=='management_decision_missing'||[child,run,job,result].some(item=>item.status!=='failed')||
    child.permission!=='read-only'||run.taskId!==child.id||job.taskId!==child.id||job.runId!==run.id||result.taskId!==child.id||result.runId!==run.id)return false;
  if(binding?.reviewId!==review.id||binding.reportId!==report.id||binding.targetTaskId!==report.taskId||binding.targetRunId!==report.runId||
    binding.assignmentVersion!==report.assignmentVersion||binding.evidenceDirectory!==review.managementReview?.evidenceDirectory)return false;
  const {recovered,manifestReads,evidenceChanged,verificationFailed}=reportReadiness(report,review,true);
  if(evidenceChanged||verificationFailed||(!recovered.size&&!manifestReads.size)||existsSync(join(directory,'review-decision.json')))return false;
  const step=readSteps(directory).findLast(item=>item.tool==='review_decide');
  if(step?.taskId!==child.id||step.runId!==run.id||step.status!=='failed'||step.arguments?.action!=='accept'||
    !/^(?:Error: )?review_verification_incomplete$/.test(step.error??step.output))return false;
  const input=readJson(join(binding.evidenceDirectory,'report.json'));
  if(input?.reportId!==report.id||input.taskId!==report.taskId||input.runId!==report.runId||input.assignmentVersion!==report.assignmentVersion)return false;
  return normalizeReviewDecision(step.arguments,{...input,id:input.reportId}).action==='accept';
}
export const MANAGEMENT_DEFAULTS={enabled:true,paused:false,maxReworks:2,tokenBudget:0,timeBudgetMs:0,usedReworks:0};
export class TeamSupervisor {
  constructor({tasks,reports,createManagementTask,now=Date.now}){
    Object.assign(this,{tasks,reports,createManagementTask,now,db:tasks.db});this.ticking=false;this.notifications=new Set();
    this.db.exec(`CREATE TABLE IF NOT EXISTS team_review (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS team_review_task ON team_review(json_extract(body,'$.taskId'));
      CREATE INDEX IF NOT EXISTS team_review_current ON team_review(json_extract(body,'$.taskId'),json_extract(body,'$.reportId'),json_extract(body,'$.runId'),json_extract(body,'$.assignmentVersion'));
      CREATE INDEX IF NOT EXISTS team_review_status ON team_review(json_extract(body,'$.status'))`);
    this.tasks.queries?.initializeReviews();
  }
  get(id){const row=this.db.prepare('SELECT body FROM team_review WHERE id=?').get(id);return row?JSON.parse(row.body):null;}
  put(value){
    const previous=this.get(value.id);
    this.db.prepare('INSERT INTO team_review VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(value.id,JSON.stringify(value));
    if(value.status==='accepted'&&previous?.status!=='accepted')this.tasks.skillService?.accepted(value);
    if(value.source!=='user'&&previous?.status!==value.status&&['accepted','needs_user','budget_exhausted','failed'].includes(value.status)){
      const task=this.tasks.row('task',value.taskId);if(!taskIsClosed(task)&&task.runId===value.runId&&task.assignmentVersion===value.assignmentVersion)this.tasks.put('task',{...task,unread:true});
    }
    if(!this.notifications.has(value.taskId)){this.notifications.add(value.taskId);queueMicrotask(()=>{this.notifications.delete(value.taskId);try{this.tasks.changed(this.tasks.row('task',value.taskId));}catch{}});}
    return value;
  }
  history(taskId){return this.db.prepare("SELECT body FROM team_review WHERE json_extract(body,'$.taskId')=? ORDER BY rowid DESC").all(taskId).map(row=>JSON.parse(row.body));}
  // The last recorded decision can gate scheduling. Using its artifacts still requires assertCurrent.
  recordedReview(task,reportId){
    return this.db.prepare(`SELECT json_extract(body,'$.status') AS status FROM team_review
      WHERE json_extract(body,'$.taskId')=? AND json_extract(body,'$.reportId')=?
      AND json_extract(body,'$.runId')=? AND json_extract(body,'$.assignmentVersion')=?
      ORDER BY rowid DESC LIMIT 1`).get(task.id,reportId,task.runId,task.assignmentVersion??1);
  }
  hasReview(task,reportId){return !!this.recordedReview(task,reportId);}
  management(task){return {...MANAGEMENT_DEFAULTS,enabled:false,...task.management};}
  usage(task){
    const ids=new Set([task.id,...(this.tasks.queries?.related({managementTargetId:task.id,parentTaskId:task.id})??this.tasks.all().filter(item=>item.managementReview?.targetTaskId===task.id||item.parentTaskId===task.id)).map(item=>item.id)]);let usedTokens=0,usedDurationMs=0;
    for(const row of this.db.prepare(`SELECT body FROM background_run WHERE json_extract(body,'$.taskId') IN (${[...ids].map(()=>'?').join(',')})`).all(...ids)){
      const run=JSON.parse(row.body);if(!ids.has(run.taskId))continue;
      const job=this.tasks.row('job',run.jobId),progress=readJson(join(this.tasks.directory(job),'progress.json'))??job.agentResult??{};
      usedTokens+=Number(progress.totalTokens)||0;
      if(run.startedAt)usedDurationMs+=Math.max(0,(run.finishedAt??this.now())-run.startedAt);
    }
    return {usedTokens,usedDurationMs};
  }
  summary(task){
    const report=this.reports.current(task),review=report&&this.history(task.id).find(item=>item.reportId===report.id&&item.runId===task.runId&&item.assignmentVersion===(task.assignmentVersion??1));
    let status=review?.status,reason;
    if(status==='accepted'&&(report.evidence?.candidateReview&&this.reports.candidatePatchCurrent(task,report)===false||report.evidence?.captureIncomplete||deliveryArtifacts(report).some(item=>item.status!=='available'||item.sourceStatus&&!['available','unchanged'].includes(item.sourceStatus))||(report.evidence?.codeChanges??[]).some(item=>item.deleted&&existsSync(item.path)))){status='stale';reason='accepted_report_evidence_changed';}
    return {reportId:report?.id,reviewStatus:status??(report?'pending':undefined),reviewVersion:review?.id,
      inboxReason:reason??(review&&['needs_user','budget_exhausted','failed'].includes(status)?review.decision?.summary??review.error:undefined)};
  }
  view(task){
    const reviews=this.history(task.id),effective=this.summary(task),current=reviews.find(review=>review.reportId===effective.reportId&&review.runId===task.runId&&review.assignmentVersion===(task.assignmentVersion??1));let activity;
    if(current?.managementTaskId&&['queued','reviewing'].includes(effective.reviewStatus))try{
      const child=this.tasks.row('task',current.managementTaskId),run=this.tasks.row('run',child.runId),job=this.tasks.row('job',run.jobId);
      if(child.managementReview?.reportId===current.reportId)activity=this.tasks.activity?.(child,run,job);
    }catch{}
    return {management:{...this.management(task),...this.usage(task)},currentReview:current?{...current,status:effective.reviewStatus,effectiveReason:effective.inboxReason,canRetry:this.canRetry(current,{display:true}),...activity?{activity}:{} }:null,reviewHistory:reviews,reviews};
  }
  continuationBudget(task){
    if(taskIsClosed(task))return {reason:'task_closed'};
    const settings=this.management(task);if(!settings.enabled)return {};
    if(settings.paused)return {reason:'management_paused'};
    const usage=this.usage(task),tokenBudget=remainingBudget(settings.tokenBudget,usage.usedTokens),timeoutMs=remainingBudget(settings.timeBudgetMs,usage.usedDurationMs);
    if(tokenBudget<1000||timeoutMs<1000)return {reason:'management_budget_exhausted'};
    return {executionBudget:{tokenBudget:capBudget(task.tokenBudget,tokenBudget),timeoutMs:capBudget(task.timeoutMs,timeoutMs)}};
  }
  isAccepted(report){
    if(!report)return false;
    const task=this.tasks.row('task',report.taskId),effective=this.summary(task);
    return !taskIsClosed(task)&&effective.reportId===report.id&&effective.reviewStatus==='accepted';
  }
  current(review,{verifyCandidate=true}={}){
    const task=this.tasks.row('task',review.taskId);
    assertOpen(this.tasks,task);
    if(review.source!=='user'&&this.history(task.id).some(other=>other.id!==review.id&&other.reportId===review.reportId&&other.runId===review.runId&&other.assignmentVersion===review.assignmentVersion&&other.source==='user'&&['accepted','changes_requested','answered','needs_user'].includes(other.status)))throw Error('review_stale');
    if(task.runId!==review.runId||task.assignmentVersion!==review.assignmentVersion||live.has(task.status)||!waiting.has(task.status))throw Error('review_stale');
    const report=this.reports.assertCurrent(task,review.reportId,{verifyCandidate,deliveryOnly:true})??this.reports.get(review.reportId);
    if(report.runId!==task.runId||report.assignmentVersion!==task.assignmentVersion)throw Error('review_stale');
    return {task,report};
  }
  configure(body){
    if(body.retryReview!==undefined){if(body.retryReview!==true)throw Error('invalid_management_policy');return this.retryReview(body);}
    const task=this.tasks.row('task',body.id);if(task.runId!==body.runId)throw Error('task_run_changed');
    assertOpen(this.tasks,task);
    if(task.managementReview||task.parentTaskId)throw Error('management_task_not_configurable');
    const settings=this.management(task);
    for(const key of ['enabled','paused'])if(body[key]!==undefined){if(typeof body[key]!=='boolean')throw Error('invalid_management_policy');settings[key]=body[key];}
    for(const [key,min,max] of [['maxReworks',0,5],['tokenBudget',1000,3000000],['timeBudgetMs',1000,28800000]])if(body[key]!==undefined){if(!validBudget(body[key],min,max))throw Error('invalid_management_policy');settings[key]=body[key];}
    task.management=settings;this.tasks.put('task',task);
    if(!settings.enabled||settings.paused)for(const review of this.history(task.id))if(['queued','reviewing'].includes(review.status)){
      try{const child=this.tasks.row('task',review.managementTaskId);if(live.has(child.status))this.tasks.pause({id:child.id,runId:child.runId});}catch{}
      this.put({...review,status:'paused',finishedAt:this.now()});
    }
    if(settings.enabled&&!settings.paused)for(const review of this.history(task.id))if(review.status==='paused')this.put({...review,status:'queued',resumePending:true,error:undefined,finishedAt:undefined});
    this.tasks.changed(task);return this.view(task);
  }
  canRetry(review,{display=false}={}){
    if(review?.source!=='supervisor'||review.status!=='needs_user'||review.error!=='management_review_incomplete')return false;
    try{
      const {task,report}=this.current(review,{verifyCandidate:!display}),settings=this.management(task),child=this.tasks.row('task',review.managementTaskId),run=this.tasks.row('run',child.runId),job=this.tasks.row('job',run.jobId);
      if(!settings.enabled||settings.paused||live.has(child.status)||job.cleanupConfirmed!==true)return false;
      if(display&&report.evidence?.candidateReview&&this.reports.candidatePatchCurrent(task,report)===false)return false;
      if(recoverableModelFailure(job.agentResult))return true;
      return task.status==='completed'&&report.status==='completed'&&this.reports.isDelivered(report.id)&&
        recoveredVerificationRetry({review,report,child,run,job,directory:this.tasks.directory(job)});
    }catch{return false;}
  }
  retryReview(body){
    if(!idOk(body.actionId)||['enabled','paused','maxReworks','tokenBudget','timeBudgetMs'].some(k=>body[k]!==undefined))throw Error('invalid_review_action_id');
    const task=this.tasks.row('task',body.id);assertOpen(this.tasks,task);
    const review=this.get(body.reviewId),fingerprint=JSON.stringify([body.id,body.runId,body.reportId,body.reviewId]);
    const priorAction=review?.retryActions?.[body.actionId]??(review?.retryActionId===body.actionId?review.retryFingerprint:undefined);
    if(priorAction){if(priorAction!==fingerprint)throw Error('review_action_conflict');return this.view(task);}
    if(task.runId!==body.runId||review?.taskId!==task.id||review.reportId!==body.reportId||!this.canRetry(review))throw Error('review_retry_unavailable');
    const child=this.tasks.row('task',review.managementTaskId),run=this.tasks.row('run',child.runId),job=this.tasks.row('job',run.jobId);
    const budget=this.continuationBudget(task);if(budget.reason)throw Error(budget.reason);
    this.put({...review,status:'queued',resumePending:true,reviewOnly:true,error:undefined,finishedAt:undefined,retryActionId:body.actionId,retryFingerprint:fingerprint,retryActions:{...review.retryActions,[body.actionId]:fingerprint},
      failedAttempts:[...(review.failedAttempts??[]),{runId:run.id,diagnostic:job.agentResult?.diagnostic,error:job.agentResult?.error,finishedAt:run.finishedAt}].slice(-20)});
    this.tasks.changed(task);queueMicrotask(()=>this.tick());return this.view(task);
  }
  userDecision(body,{trustedNativeSpecAnswer=false}={}){
    if(!idOk(body.actionId))throw Error('invalid_review_action_id');
    const id='user-review-'+hash(body.actionId),fingerprint=JSON.stringify(body),old=this.get(id);
    if(old){if(old.fingerprint!==fingerprint)throw Error('review_action_conflict');return old;}
    const task=this.tasks.row('task',body.id);if(task.runId!==body.runId)throw Error('task_run_changed');
    assertOpen(this.tasks,task);
    const report=this.reports.assertCurrent(task,body.reportId,{verifyCandidate:false,deliveryOnly:true})??this.reports.get(body.reportId);
    const review={id,fingerprint,taskId:task.id,projectId:task.projectId,runId:task.runId,assignmentVersion:task.assignmentVersion,reportId:report.id,source:'user',createdAt:this.now()};
    const result=this.apply(review,normalizeReviewDecision(body,report,{manual:true}),true,{trustedNativeSpecAnswer});
    for(const other of this.history(task.id))if(other.id!==id&&other.reportId===report.id&&['queued','reviewing'].includes(other.status)){
      this.put({...other,status:'stale',error:'superseded_by_user_decision',finishedAt:this.now()});
      try{const child=this.tasks.row('task',other.managementTaskId);if(live.has(child.status))this.tasks.pause({id:child.id,runId:child.runId});}catch{}
    }
    return result;
  }
  apply(review,decision,manual=false,{trustedNativeSpecAnswer=false}={}){
    const {task,report}=this.current(review,{verifyCandidate:false}),settings=this.management(task),usage=this.usage(task);
    decision=normalizeReviewDecision(decision,report,{manual});
    if(!manual&&(!settings.enabled||settings.paused))return this.put({...review,status:'paused',decision,finishedAt:this.now()});
    const continueTask=['request_changes','answer'].includes(decision.action);
    if(!manual&&continueTask){
      // Recheck the host's run when consuming a delayed or resumed decision.
      const verifyOnly=task.selfDevelopment&&this.tasks.row('run',task.runId).featureVerification;
      if(verifyOnly||review.reviewOnly){
        const reason=verifyOnly?'本次仅重新验证原补丁，未启动开发返工。':'本次仅重试验收，未重新执行原任务。';
        decision={action:'needs_user',summary:reason+decision.summary,evidenceIds:decision.evidenceIds};
      }
    }
    if(continueTask&&task.kind!=='agent')decision={action:'needs_user',summary:'命令任务需要用户指定新的执行要求，不能自动重放原命令。',evidenceIds:[]};
    if(continueTask&&decision.action!=='needs_user'){
      const remainingTokens=remainingBudget(settings.tokenBudget,usage.usedTokens),remainingTime=remainingBudget(settings.timeBudgetMs,usage.usedDurationMs);
      if(!manual&&(decision.action==='request_changes'&&settings.usedReworks>=settings.maxReworks||remainingTokens<1000||remainingTime<1000))return this.put({...review,status:'budget_exhausted',decision,error:'management_budget_exhausted',finishedAt:this.now()});
      const oldRun=this.tasks.row('run',task.runId),job=this.tasks.row('job',oldRun.jobId);
      if(job.cleanupConfirmed!==true)throw Error('review_cleanup_unconfirmed');
      this.tasks.atomic(()=>{
        this.current(review);delete task.stopIntent;task.management={...settings,usedReworks:settings.usedReworks+(!manual&&decision.action==='request_changes'?1:0)};
        const filmSpecConfirmation=trustedNativeSpecAnswer===true&&manual&&review.source==='user'&&decision.action==='answer'&&
          decision.instruction===decision.summary&&isFilmNativeSpecAnswer(decision.instruction)&&filmNativeSpecChoice(task,oldRun,report);
        this.tasks.newRun(task,oldRun.number+1,decision.instruction,{managementTrigger:{reviewId:review.id,reportId:report.id},
          ...(filmSpecConfirmation?{filmSpecConfirmation}:{}),
          ...(!manual?{executionBudget:{tokenBudget:capBudget(task.tokenBudget,remainingTokens),timeoutMs:capBudget(task.timeoutMs,remainingTime)}}:{})});
        this.put({...review,decision,...(filmSpecConfirmation?{nativeSpecAnswer:true}:{}),status:decision.action==='answer'?'answered':'changes_requested',nextRunId:task.runId,finishedAt:this.now()});
      });
    }else this.tasks.atomic(()=>{this.current(review);this.put({...review,decision,status:decision.action==='accept'?'accepted':'needs_user',finishedAt:this.now()});});
    this.tasks.changed(task);return this.get(review.id);
  }
  tick(){
    if(this.ticking||this.tasks.closed)return;this.ticking=true;
    try{
      for(const row of this.db.prepare("SELECT body FROM team_review WHERE json_extract(body,'$.status') IN ('queued','reviewing')").all()){
        const review=JSON.parse(row.body);if(!['queued','reviewing'].includes(review.status))continue;
        let current;try{current=this.current(review,{verifyCandidate:false});}catch(error){
          if(error.message==='developer_mode_required')continue;
          this.put({...review,status:error.message==='task_closed'?'paused':'stale',error:error.message==='task_closed'?'task_closed':undefined,finishedAt:this.now()});
          try{const child=this.tasks.row('task',review.managementTaskId);if(live.has(child.status))this.tasks.pause({id:child.id,runId:child.runId});}catch{}
          continue;
        }
        if(!this.management(current.task).enabled||this.management(current.task).paused){this.put({...review,status:'paused',finishedAt:this.now()});continue;}
        let child;try{child=this.tasks.row('task',review.managementTaskId);}catch{
          try{this.createManagementTask({id:review.managementTaskId,report:current.report,review,managementReview:review.managementReview,goal:'读取 report.json，独立检查任务成果并调用 review_decide。',budgets:review.budgets});}catch{}
          continue;
        }
        if(live.has(child.status)){if(child.status==='running'&&review.status!=='reviewing')this.put({...review,status:'reviewing'});continue;}
        const run=this.tasks.row('run',child.runId),job=this.tasks.row('job',run.jobId);
        if(job.cleanupConfirmed!==true)continue;
        if(review.resumePending&&child.status!=='completed'){
          if(this.tasks.workers?.has(job.id))continue;
          const settings=this.management(current.task),usage=this.usage(current.task),tokenBudget=remainingBudget(settings.tokenBudget,usage.usedTokens),timeoutMs=remainingBudget(settings.timeBudgetMs,usage.usedDurationMs);
          if(tokenBudget<1000||timeoutMs<1000){this.put({...review,status:'budget_exhausted',error:'management_budget_exhausted',finishedAt:this.now()});continue;}
          this.tasks.atomic(()=>{
            this.current(review);delete child.stopIntent;
            const instruction=review.failedAttempts?.at(-1)?.error==='management_decision_missing'&&recoveredCommandIds(current.report).size
              ?'仅重试同一报告的只读验收。上次验收工具拒绝提交不能说明制作失败。请重新读取 report.json、主成片凭证和相关证据，按当前验收规则独立判断，用 review_decide 提交本轮决定。'
              :'恢复同一报告的只读验收。重新读取 report.json 和相关证据，再用 review_decide 提交本轮决定。';
            this.tasks.newRun(child,run.number+1,instruction,{executionBudget:{tokenBudget:capBudget(child.tokenBudget,tokenBudget),timeoutMs:capBudget(child.timeoutMs,timeoutMs)}});
            this.put({...review,status:'queued',resumePending:false,resumedRunId:child.runId});
          });this.tasks.changed(child);continue;
        }
        const receipt=readJson(join(this.tasks.directory(job),'review-decision.json'));
        if(child.status!=='completed'||receipt?.reviewId!==review.id||receipt?.targetTaskId!==review.taskId||receipt?.targetRunId!==review.runId||receipt?.assignmentVersion!==review.assignmentVersion||receipt?.reportId!==review.reportId||receipt?.managementRunId!==run.id){this.put({...review,status:'needs_user',error:'management_review_incomplete',diagnostic:job.agentResult?.diagnostic,finishedAt:this.now()});continue;}
        try{this.apply(review,receipt.decision);}catch(error){this.put({...review,status:error.message==='review_stale'?'stale':'needs_user',error:String(error.message).slice(0,200),finishedAt:this.now()});}
      }
      for(const task of this.tasks.queries?.pendingReviews()??this.tasks.all()){
        if(this.tasks.developmentLocked?.(task))continue;
        const settings=this.management(task);
        if(taskIsClosed(task)||!task.management||!settings.enabled||settings.paused||task.managementReview||task.parentTaskId||!waiting.has(task.status))continue;
        // Accepted/history rows need no file hashing on every scheduler tick.
        // Resolve the current immutable report id each time: a new capture in
        // the same Run must still enter independent review.
        const reportId=this.reports.currentId?.(task);if(reportId&&this.hasReview(task,reportId))continue;
        const report=this.reports.current(task);if(!report||!this.reports.isDelivered(report.id))continue;
        if(this.hasReview(task,report.id))continue;
        const review={id:'review-'+hash(report.id),reportId:report.id,taskId:task.id,projectId:task.projectId,runId:task.runId,assignmentVersion:task.assignmentVersion,source:'supervisor',createdAt:this.now(),...(report.recovery?.kind==='summary_only'?{reviewOnly:true}:{})};
        try{
          if(task.selfDevelopment&&this.tasks.row('run',task.runId).featureVerification)review.reviewOnly=true;
          this.current(review);const usage=this.usage(task),tokensLeft=remainingBudget(settings.tokenBudget,usage.usedTokens),timeLeft=remainingBudget(settings.timeBudgetMs,usage.usedDurationMs);
          if(tokensLeft<1000||timeLeft<1000){this.put({...review,status:'budget_exhausted',error:'management_budget_exhausted',finishedAt:this.now()});continue;}
          const tokenBudget=capBudget(settings.tokenBudget===0?0:60000,tokensLeft),timeoutMs=capBudget(settings.timeBudgetMs===0?0:300000,timeLeft);
          const managementTaskId='management-'+hash(report.id),evidenceDirectory=join(this.tasks.root,'management-inputs',hash(report.id));
          prepareReviewEvidence({report,task,directory:evidenceDirectory});
          const managementReview={reviewId:review.id,reportId:report.id,targetTaskId:task.id,targetRunId:task.runId,assignmentVersion:task.assignmentVersion,evidenceDirectory};
          const budgets={maxSteps:0,tokenBudget,timeoutMs};
          this.put({...review,status:'queued',managementTaskId,managementReview,budgets});
          try{this.createManagementTask({id:managementTaskId,report,review,managementReview,goal:'读取 report.json，独立检查任务成果并调用 review_decide。',budgets});}catch(error){
            // Keep a recoverable intent even if creation or acknowledgement was interrupted.
            this.put({...this.get(review.id),error:String(error.message).slice(0,200)});
          }
        }catch(error){this.put({...review,status:'needs_user',error:String(error.message).slice(0,200),finishedAt:this.now()});}
      }
    }finally{this.ticking=false;}
  }
}

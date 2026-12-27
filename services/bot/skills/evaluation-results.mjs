/** Only host measurements can supply feedback. Model prose and program output are never instructions. */
import {join} from 'node:path';
import {readJson,readSteps} from '../tasks/agent-files.mjs';

const incomplete=()=>{throw Error('skill_evaluation_incomplete');};
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const limits=Object.freeze({audioCorrelation:.002,lightCorrelation:.05,beatHitRate:.08});
// The host records correlations and rates to five decimal places. Compare integer
// units so a drop exactly on a boundary does not spuriously start another run.
const units=value=>Math.round(value*100000);
function measured(m){
  return m&&Number.isSafeInteger(m.frames)&&m.frames>0&&m.frames===m.expectedFrames&&
    Object.keys(limits).every(k=>Number.isFinite(m[k])&&m[k]<=1)&&
    m.audioCorrelation>=.98&&m.lightCorrelation>=.30&&m.beatHitRate>=.40&&Number.isFinite(m.lumaRange)&&m.lumaRange>=5&&
    Number.isSafeInteger(m.beats)&&m.beats>=2;
}

export function publicationGate(cases){
  if(!cases?.length||cases.some(({baseline:b,candidate:c})=>[b,c].some(r=>!r||!['failed','passed'].includes(r.status)||r.passed!==(r.status==='passed'))))
    return {gate:'回归证据不完整，版本保持不变。'};
  let benefit=false,regression=false;
  const qualityIssues=[];
  for(const {id:caseId,label,baseline:b,candidate:c} of cases){
    if([b,c].some(r=>r.passed&&!measured(r.metrics)))return {gate:'缺少可对比的帧数或音画指标。'};
    if(!c.passed){regression||=b.passed;continue;}
    if(!b.passed){benefit=true;continue;}
    if(b.metrics.expectedFrames!==c.metrics.expectedFrames||b.metrics.beats!==c.metrics.beats)
      return {gate:'两版的参考时间轴或起音数量不一致。'};
    for(const [metric,limit] of Object.entries(limits)){
      const baseline=b.metrics[metric],candidate=c.metrics[metric],difference=units(baseline)-units(candidate);
      if(difference>units(limit))qualityIssues.push({caseId,label,metric,baseline,candidate,drop:difference/100000,limit});
      if(difference< -units(limit))benefit=true;
    }
  }
  if(regression||qualityIssues.length)return {regression:true,qualityIssues,gate:regression?
    '原本通过的样本发生执行失败。':'音画指标降幅超过升级允许的范围。'};
  if(cases.some(item=>!item.candidate.passed))return {gate:'候选版仍有未通过的历史样本。'};
  if(cases.length<2)return {gate:'自动升级至少需要两份不同的历史输入。'};
  if(!benefit)return {gate:'尚未证实兼容性或音画指标有明确提升。'};
  return {eligible:true,gate:'历史样本全部通过，有可验证的提升。'};
}

export function repairMode(e){
  const cases=e?.cases;
  if(!cases?.length||cases.some(item=>[item.candidate,item.baseline].some(r=>
    !['failed','passed'].includes(r?.status)||r.passed!==(r.status==='passed')||r.passed&&!measured(r.metrics))))return;
  if(cases.some(item=>!item.candidate.passed))return 'execution';
  if(['promote','keep'].includes(e.decision)&&publicationGate(cases).qualityIssues?.length)return 'quality';
}

// Include the comparison for every title, not just the one that triggered a veto.
// No diagnostics, failed program data, review text, suggested technique or target decision.
export function qualityFeedback(e){
  const {qualityIssues:issues}=publicationGate(e.cases);
  if(!issues?.length||repairMode(e)!=='quality')incomplete();
  const values=r=>r.passed?Object.fromEntries(Object.keys(limits).map(k=>[k,r.metrics[k]])):null;
  return {issues,maxDrop:limits,metrics:{audioCorrelation:'原声相关系数',lightCorrelation:'灯光相关系数',beatHitRate:'强起音命中率'},
    results:e.cases.map(({id,baseline,candidate})=>({caseId:id,baseline:values(baseline),candidate:values(candidate)}))};
}

export function collectEvaluation(e,dir,runId,final){
  const steps=readSteps(dir).filter(s=>s.runId===runId&&s.taskId===e.internalId&&s.status==='completed');
  const cases=e.managementReview.cases.map(item=>{
    const r=readJson(join(dir,item.id+'.json'));
    if(!r&&!final)return item;
    if(r?.managementRunId!==runId||r.evaluationId!==e.id||Object.keys(item).some(k=>r[k]!==item[k])||
      ![r.baseline,r.candidate].every(x=>['passed','failed','blocked'].includes(x?.status)&&x.passed===(x.status==='passed')))incomplete();
    const step=steps.find(s=>s.tool==='skill_regression'&&s.arguments?.caseId===item.id);
    if(!step&&!final)return item;
    if(!step)incomplete();
    const returned=JSON.parse(step.output);
    if(returned.evaluationId!==e.id||returned.managementRunId!==runId||returned.id!==item.id||
      ['baseline','candidate'].some(key=>JSON.stringify(returned[key])!==JSON.stringify(r[key])))incomplete();
    return {...item,baseline:r.baseline,candidate:r.candidate};
  });
  if(!final)return {cases};
  const receipt=readJson(join(dir,'skill-evaluation.json'));
  if(receipt?.managementRunId!==runId||!['promote','keep','inconclusive'].includes(receipt.decision)||
    typeof receipt.reason!=='string'||!receipt.reason.trim()||receipt.reason.length>4000||
    Object.entries(e.managementReview).some(([k,v])=>JSON.stringify(v)!==JSON.stringify(receipt[k]))||
    !steps.some(s=>s.tool==='skill_evaluate'&&s.arguments.decision===receipt.decision&&s.arguments.reason?.trim()===receipt.reason))incomplete();
  return {cases,decision:receipt.decision,reason:receipt.reason};
}

// Re-check the tool receipts when reusing measurements from a stored evaluation,
// including older releases whose rows contain no derived eligibility fields.
export function verifyEvaluation(store,e){
  const tasks=store.tasks,task=tasks.row('task',e.internalId),run=tasks.row('run',task.runId),job=tasks.row('job',run.jobId);
  if(e.status!=='completed'||task.status!=='completed'||!job.cleanupConfirmed||run.taskId!==task.id||job.runId!==run.id||
    e.managementReview?.evaluationId!==e.id||e.managementReview.programVersion!==e.programVersion||
    e.managementReview.baseVersion!==e.baseVersion||!same(task.managementReview,e.managementReview))incomplete();
  const {cases,decision,reason}=collectEvaluation(e,tasks.directory(job),run.id,true);
  if(!same(cases,e.cases)||decision!==e.decision||reason!==e.reason)incomplete();
}

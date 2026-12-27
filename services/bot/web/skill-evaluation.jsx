import React,{useState} from 'react';
import {errorText} from './api.mjs';
import {skillVersionLabel} from './skill-view.mjs';

export const evaluating=item=>['queued','repairing','running'].includes(item?.status);
// During a repair the host assigns a new version and candidate ID before the
// draft is ready. Keep the progress on its original card until it has its own.
export function candidateEvaluation(candidate,evaluations=[]){
  const latest=evaluations.filter(item=>item.candidateId===candidate.id&&item.programVersion===candidate.programVersion)
    .sort((a,b)=>b.createdAt-a.createdAt)[0];
  if(!latest)return;
  const linked=new Set([latest.id]);
  let current=latest;
  for(const item of [...evaluations].sort((a,b)=>a.createdAt-b.createdAt)){
    if((linked.has(item.repairOf)||linked.has(item.retestOf))&&!item.draftReady){
      linked.add(item.id);
      current=item;
    }
  }
  return current;
}
// A task may predate the catalog's most recent candidate page. The host
// repeats all support, source and version checks when admitting the action.
const audioPrograms=item=>['music.py','show.cpp','verify.py'].every(name=>item?.programFiles?.some(file=>file.name===name));

const metricNames={audioCorrelation:'原声相关系数',lightCorrelation:'灯光相关系数',beatHitRate:'强起音匹配率'};
function QualityIssue({issue}){
  const {label,metric,baseline,candidate,drop,limit}=issue;
  const rate=metric==='beatHitRate';
  const value=(n,delta=false)=>rate?Number((n*100).toFixed(3))+(delta?' 个百分点':'%'):Number(n.toFixed(5));
  return <p><strong>{label} · {metricNames[metric]}</strong> {value(baseline)} → {value(candidate)}
    { '，下降 '+value(drop,true)+'，允许下降 '+value(limit,true)+'。' }</p>;
}

function SampleResult({label,result,active}){
  if(!result)return <p className="subtle">{label} · {active?'等待结果':'无结果'}</p>;
  const {metrics={},durationMs,adaptations=[]}=result;
  const summary=[
    Number.isFinite(durationMs)&&'耗时 '+(durationMs/1000).toFixed(1)+' 秒',
    Number.isFinite(metrics.frames)&&'成片 '+metrics.frames+' 帧',
    Number.isFinite(metrics.audioCorrelation)&&'原声相关系数 '+metrics.audioCorrelation.toFixed(3),
    Number.isFinite(metrics.lightCorrelation)&&'灯光相关系数 '+metrics.lightCorrelation.toFixed(3),
    Number.isFinite(metrics.beatHitRate)&&'强起音匹配率 '+(metrics.beatHitRate*100).toFixed(1)+'%'
  ].filter(Boolean);
  return <p>{label} · <strong>{result.passed?'通过':result.status==='blocked'?'无法执行':'未通过'}</strong>
    {result.reason&&' · '+result.reason}
    {!!summary.length&&<><br/><small>{summary.join(' · ')}</small></>}
    {!!adaptations.length&&<><br/><small>测试适配 · {adaptations.join('、')}</small></>}
  </p>;
}

function statusText(item){
  const quality=item.repairMode==='quality';
  if(item.retestOf&&item.status==='queued')return '等待重新复测';
  if(quality&&item.status==='failed')return '质量优化与复测未完成';
  if(quality&&item.status==='queued')return item.changedFiles?.length?'已优化，等待复测':'等待质量优化';
  if(quality&&item.status==='repairing')return '正在根据退化指标自主优化';
  if(item.status==='failed')return item.repairOf?'修复与复测未完成':'评估未完成';
  if(item.status==='queued')return item.repairOf?(item.changedFiles?.length?'已修复，等待复测':'等待修复'):'等待评估';
  if(item.status==='repairing')return '正在自主修复';
  if(item.status==='running'){
    const samples=item.cases??[],done=samples.filter(test=>test.baseline&&test.candidate).length;
    if(!samples.length)return '正在准备历史样本';
    return done<samples.length?(item.repairOf?'正在复测':'正在回归')+' · 已完成 '+done+'/'+samples.length+' 组':'等待总管判断';
  }
  if(item.recheck)return {promote:'总管支持新版',keep:'总管建议回退',inconclusive:'证据不足'}[item.decision]??'复核结束';
  return {promote:'总管建议升级',keep:'总管建议保留原版',inconclusive:'证据不足'}[item.decision]??'评估结束';
}

function BeatComparison({samples}) {
  const pairs=(samples??[]).map(s=>[s.label,s.baseline?.metrics?.beatHitRate,s.candidate?.metrics?.beatHitRate])
    .filter(([,a,b])=>[a,b].every(value=>Number.isFinite(value)&&value>=0&&value<=1));
  if(!pairs.length)return null;
  const rate=value=>Number((value*100).toFixed(1))+'%';
  return <div className="comparison"><h3>强起音匹配率 · 原版 → 候选版</h3>
    {pairs.map(([label,a,b],i)=><div className="chart" key={i}><span>{label}</span>
      <div aria-hidden="true"><i style={{width:rate(a)}}/><i style={{width:rate(b)}}/></div>
      <span>{rate(a)} → {rate(b)}</span></div>)}
  </div>;
}

export function EvaluationReport({item,head,candidate,onRollback,disabled,comparison=false}){
  const active=evaluating(item),current=head?.version===item.programVersion;
  const ready=candidate?.id===item.candidateId&&candidate.status==='ready';
  const repairing=item.repairOf&&(item.status==='repairing'||item.status==='queued'&&!item.changedFiles?.length);
  const quality=item.repairMode==='quality',complete=item.status==='completed';
  const label=item.recheck?'复核版':quality?'优化版':item.repairOf?'修复版':'草稿';
  const gateKnown=complete&&!item.recheck&&typeof item.eligible==='boolean';
  const exhausted=complete&&item.attempt>=item.maxAttempts&&
    (item.qualityIssues?.length||item.cases?.some(sample=>sample.candidate?.status==='failed'));
  const publication=item.recheck?(active?'升级后复核':item.rolledBack?'已自动回退':'本次未自动回退')
    :active?(item.autoPromote?'允许通过后自动升级':item.repairOf?'不自动升级':'仅评估')
    :item.promoted?(current?'已升级为默认版':'曾升级，现已切换版本'):current?'已设为默认版':'本次未自动升级';
  return <section className="skill-evaluation" aria-label={item.name+' 回归评估'}>
    <p role="status">{item.repairOf&&<>第 {item.attempt}/{item.maxAttempts} {quality?'轮 · 质量优化':'次修复'} · </>}{item.retestOf&&'原'+label+'复测 · '}<strong>{statusText(item)}</strong>
      {gateKnown&&(item.eligible?' · 达到升级指标':' · 未达到升级指标')} · {publication}</p>
    <small>原版 {skillVersionLabel(item.baseVersion)}
      {item.fromVersion&&(quality?' · 优化前 ':' · 修复前 ')+skillVersionLabel(item.fromVersion)}
      {!repairing&&(!item.repairOf||item.programVersion!==item.fromVersion)&&' · '+label+' '+skillVersionLabel(item.programVersion)}
      {item.createdAt>0&&' · '+new Date(item.createdAt).toLocaleString('zh-CN')}</small>
    {item.repairOf&&head&&<p>当前默认版 · {skillVersionLabel(head.version)}{!head.enabled&&'（已停用）'}</p>}
    {item.repairSummary&&<p><strong>{quality?'优化说明':'修复说明'}</strong> · {item.repairSummary}</p>}
    {!!item.changedFiles?.length&&<p className="subtle">已修改 {item.changedFiles.join('、')}</p>}
    {comparison&&<BeatComparison samples={item.cases}/>}
    {complete&&item.qualityIssues?.map(issue=><QualityIssue key={issue.caseId+':'+issue.metric} issue={issue}/>)}
    {!!exhausted&&<p>已达到 {item.maxAttempts} 次修复与优化上限，本次不再继续。</p>}
    {item.reason&&<p className="skill-judgment">{item.reason}</p>}
    {item.gate&&<p className="subtle">{item.gate}</p>}
    {item.repairOf&&!active&&!item.draftReady&&!item.promoted&&<p className="subtle">这次修复未生成可启用的版本，原草稿已保留。</p>}
    {item.draftReady&&ready&&!current&&<p className="subtle">{label}已保留在经验候选中。{item.eligible===false?'手动替换默认版前请核对未达标的项目。':'可核对后手动保存。'}</p>}
    {item.error&&<p role="alert" className="error">{errorText({message:item.error})}</p>}
    {!repairing&&!!item.cases?.length&&<ul>{item.cases.map((sample,index)=><li key={index}>
      <strong>{sample.label}</strong>{sample.version&&<small> · 样本版本 {skillVersionLabel(sample.version)}</small>}
      <SampleResult label="原版" result={sample.baseline} active={active}/>
      <SampleResult label={label} result={sample.candidate} active={active}/>
    </li>)}</ul>}
    {onRollback&&item.promoted&&current&&<div className="task-actions">
      <button type="button" disabled={disabled} onClick={()=>onRollback({action:'rollback',name:item.name,revision:head.revision,version:item.baseVersion})}>回退至评估前版本</button>
    </div>}
  </section>;
}

export function EvaluationControls({candidate,item,head,operation,active,disabled}){
  const [autoPromote,setAutoPromote]=useState(false);
  if(operation.retryAction==='retest'||item?.canRetest===true&&!active&&!operation.retry){
    return <section aria-label="重新复测修复版">
      <p className="subtle">执行环境阻止了上次复测。再次运行原修复版，不修改程序，不自动升级。</p>
      <div className="task-actions"><button type="button" disabled={disabled||operation.pending}
        onClick={()=>void (operation.retry?operation.retryLast():operation.send({action:'retest',evaluationId:item.id},'已提交重新复测。'))}>
        {operation.pending?'正在提交…':operation.retry?'重试提交复测':'仅重新复测'}
      </button></div>
      {operation.error&&<p className="error" role="alert">{operation.error}</p>}
    </section>;
  }
  const supported=candidate?.evaluationSupported??(candidate?.ready&&audioPrograms(candidate)&&audioPrograms(head));
  const canEvaluate=candidate?.status==='ready'&&supported&&candidate.programVersion&&head?.enabled
    &&candidate.baseSkill?.name===head.name&&candidate.baseSkill.version===head.version;
  const canRepair=item?.canRepair&&item.status==='completed'&&!item.recheck&&head?.enabled&&item.baseVersion===head.version;
  const quality=canRepair&&!!item.qualityIssues?.length&&!item.cases?.some(sample=>sample.candidate?.status==='failed');
  const submit=async repair=>{
    const result=operation.retry?await operation.retryLast():repair?
      await operation.send({action:'repair',evaluationId:item.id,autoPromote},quality?'已提交质量优化与复测。':'已提交自主修复与复测。'):
      await operation.send({action:'evaluate',candidateId:candidate.id,revision:candidate.revision,autoPromote},'已提交回归评估。');
    if(result)setAutoPromote(false);
  };
  return <>
    {(operation.retry||(canEvaluate||canRepair)&&!active)&&<section aria-label="评估改进版">
      <p className="subtle">{canRepair?<>{quality?'总管会根据退化指标自主优化程序副本。':'总管会在独立副本上修复程序。'}
        每轮用历史音乐和草稿原曲对照复测，会消耗模型调用额度。还可修复或优化 {(item.maxAttempts??3)-(item.attempt??0)} 次。</>:
        '在本地用历史音乐分别运行原版和草稿的程序副本，调用总管模型判断是否升级。默认仅评估，自动升级至少需要两份不同的历史样本和明确提升。'}</p>
      <label className="task-check"><input type="checkbox" checked={autoPromote} disabled={disabled||operation.pending||operation.retry} onChange={event=>setAutoPromote(event.target.checked)}/>本次回归通过、达到升级指标且总管建议升级时，自动设为默认版</label>
      <div className="task-actions">
        {operation.retry?<button type="button" disabled={disabled||operation.pending} onClick={()=>void submit()}>
          {operation.pending?'正在提交…':operation.retryAction==='repair'?'重试提交修复':'重试提交评估'}
        </button>:<>
          {canRepair&&<button type="button" disabled={disabled||operation.pending} onClick={()=>void submit(true)}>
            {quality?(autoPromote?'优化复测并择优升级':'自主优化并重新评估'):(autoPromote?'修复复测并择优升级':'自主修复并重新评估')}
          </button>}
          {canEvaluate&&<button type="button" disabled={disabled||operation.pending} onClick={()=>void submit(false)}>
            {canRepair?(autoPromote?'重评原草稿并择优升级':'重新评估原草稿'):autoPromote?'评估并择优升级':'开始回归评估'}
          </button>}
        </>}
      </div>
    </section>}
    {operation.error&&<p className="error" role="alert">{operation.error}</p>}
  </>;
}

// Treat adoption as an employee statement, never infer it from a match or a passing test.
function statement(text,name){
  if(typeof text!=='string')return '';
  let fenced=false;
  for(const line of text.split(/\r?\n/)){
    if(/^\s*(?:```|~~~)/.test(line)){fenced=!fenced;continue;}
    if(fenced)continue;
    const sentence=line.trim().replace(/^(?:[-*+] |\d+[.)、] )/,'').replace(/`|\*\*/g,'').trim().match(/^[^。！？!?]*。?/)?.[0];
    if(!sentence||/[?？]/.test(line)||/暂未|未采用|没(?:有)?采用|未复用|未沿用|不(?:再|会)?(?:采用|复用|沿用)|仅供参考|拟采用|计划|打算|尚未|待确认|已撤销/.test(sentence))continue;
    // One declaration per line. Build 70 reports also use “沿用 <name> 经验，…”。
    const match=sentence.match(/^(?:本轮|本次)?(?:已(?:采用|沿用|复用)|沿用|采用了|复用了)(?:经验|技能)?\s*[:：]?\s*([a-z][a-z0-9-]*)\s*(?:经验|技能)?(?:[，,:：。]|$)/);
    if(match?.[1]===name)return sentence.length>160?sentence.slice(0,159)+'…':sentence;
  }
  return '';
}

export function adoptionEvidence(detail,run,item){
  const task=detail?.task,team=detail?.teamReview;
  if(!task?.id||!task.selfDevelopment||task.managementReview||!run?.id||run.taskId!==task.id||run.status!=='completed'||
     !item?.name||!Array.isArray(run.developmentExperience)||
     !run.developmentExperience.some(x=>x?.name===item.name&&x.id===item.id))return '';
  const history=Array.isArray(team?.history)?team.history:[];
  const report=[team?.current,...history].find(r=>r?.taskId===task.id&&r.runId===run.id);
  if(report)return report.status==='completed'?statement(report.summary,item.name):'';
  const result=run.job?.agentResult;
  if(result?.taskId!==task.id||result.runId!==run.id||result.status!=='completed')return '';
  return statement(result.text,item.name);
}

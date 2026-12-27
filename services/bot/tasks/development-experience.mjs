// References are frozen with the run. Never pass a draft body, resource or tool to the worker.
import {skillNameValid} from '../skills/bundle.mjs';
import {appliedFeature,appliedWebFiles} from './feature-release.mjs';
import {developing} from './self-development.mjs';
import {matchDevelopmentExperience} from './experience-match.mjs';

function summary(text,limit){
  if(typeof text!=='string'||/[\u0000-\u0008\u000b-\u001f\u202a-\u202e\u2066-\u2069]/u.test(text))return '';
  // Drop the entire field if it contains local/private literals, including quoted secrets.
  if(/(?:https?|ftp|file|ssh):\/\/|\/(?:Users|home|Volumes|private|var|tmp|root|mnt|opt|etc)\/|[a-z]:[\\/]|~\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}|-----BEGIN|Bearer\s+\S+|(?:sk-|gh[pousr]_|AKIA|ASIA)[\w-]{10,}|[a-z\d+/=_-]{40}|(?:password|api[ _-]?key|secret|token|cookie|密码|密钥|令牌|口令)["']?\s*[=:：]\s*\S/i.test(text))return '';
  return text.replace(/\s+/g,' ').trim().slice(0,limit);
}

function reference(tasks,task,candidate){
  const {source,id,revision}=candidate;
  if(!source||source.projectId!==task.projectId||source.taskId===task.id||candidate.repair||
     !candidate.ready||!Array.isArray(candidate.programFiles)||candidate.programFiles.length)return;
  const original=tasks.row('task',source.taskId);
  if(!original.selfDevelopment||!developing(original)||original.projectId!==task.projectId||
     original.candidateReview.source!==task.candidateReview.source||original.runId!==source.runId||
     (original.assignmentVersion??1)!==source.assignmentVersion)return;
  const receipt=appliedFeature(tasks,original);
  if(receipt?.status!=='applied'||!/^[a-f0-9]{64}$/.test(receipt.patchSha256))return;
  let name=candidate.name,description=candidate.description,kind='accepted',version;
  if(candidate.status==='promoted'){
    // Once promoted, respect employee binding, disablement, edits and rollbacks.
    name=candidate.skillName;
    if(!tasks.skills.validateSelection({...task,skillNames:undefined}).includes(name))return;
    const skill=tasks.skills.get(name);
    if(!skill.enabled||skill.source!=='learned'||skill.version!==candidate.skillVersion||
       skill.provenance?.reportId!==source.reportId||skill.programFiles?.length)return;
    kind='skill';version=skill.version;description=skill.description;
  }else if(candidate.status!=='ready'||tasks.skills.row('head:'+name))return;
  description=summary(description,320);
  if(!description||!skillNameValid(name))return;
  const sourceTitle=summary(original.title,100);
  // An old task may cover several unrelated changes. Use its files for exact matches
  // only, and keep the broader task title for attribution, not topic inference.
  const files=appliedWebFiles(receipt).slice(0,20).map(file=>file.path.split('/').at(-1).toLowerCase());
  return {name,description,files,original,source,patch:receipt.patchSha256,
    item:{id,revision,name,description,kind,...version?{version}:{},sourceTitle,sourceTaskId:source.taskId,
      sourceRunId:source.runId,reportId:source.reportId,reviewId:source.reviewId}};
}

export function developmentExperience(tasks,task,run){
  if(!task.selfDevelopment||!developing(task)||!task.projectId||!task.candidateReview.source||
     task.managementReview||run.featureVerification||run.summaryRecovery||!tasks.skills||!tasks.supervisor)return [];
  const query=[task.title,task.goal,task.acceptanceCriteria,run.instruction].filter(Boolean).join('\n');
  if(/(?:不要|无需|禁止|禁用|跳过|忽略|不)(?:自动)?(?:使用|复用|参考|匹配|加载)?(?:以往|过往|历史|已有|之前)?的?(?:自主)?(?:开发)?经验/.test(query+'\n'+(task.constraints??'')))return [];
  let candidates;
  try{candidates=tasks.skills.candidates({projectId:task.projectId});}catch{return [];}
  const choices=[];
  for(const candidate of candidates){
    try{
      const choice=reference(tasks,task,candidate);
      if(choice)choices.push(choice);
    }catch{/* A missing source or unbound version must not prevent new work. */}
  }
  // Only inspect artifacts for relevant entries. A matching applied receipt avoids a Git
  // scan of the old worktree. This observational check never authorizes a write.
  return matchDevelopmentExperience(query,choices,3,({original,source,patch})=>{
    try{
      const report=tasks.reports.get(source.reportId),gate=report.evidence?.candidateReview;
      if(report.projectId!==task.projectId||!gate||gate.kind!==task.candidateReview.kind||
         gate.status!=='passed'||gate.patchSha256!==patch)return false;
      tasks.skills.assertAccepted(original,report,tasks.supervisor.get(source.reviewId),{observing:true});
      return true;
    }catch{return false;}
  }).map(choice=>choice.item);
}

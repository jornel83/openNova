// A user can settle a request to inspect specific shot files. This never grants
// team acceptance or changes the immutable report and independent review records.
export function filmReportNotice(tasks,task,report,review,{since=review?.finishedAt,production}={}){
  if(!task?.filmProduction||!report||review?.source!=='supervisor'||review.status!=='needs_user'||
      review.error!=='management_review_incomplete'||review.decision||review.taskId!==task.id||
      report.taskId!==task.id||review.reportId!==report.id||review.runId!==report.runId||
      review.assignmentVersion!==report.assignmentVersion||report.assignmentVersion!==(task.assignmentVersion??1)||
      report.projectId!==task.projectId||review.projectId!=null&&review.projectId!==task.projectId||report.status!=='completed'||report.question||report.error||report.recovery)return null;
  const evidence=report.evidence;
  if(!evidence||evidence.execution?.status!=='completed'||evidence.execution.error||evidence.execution.cleanupConfirmed!==true||
      evidence.captureIncomplete||evidence.candidateReview||evidence.media?.length||evidence.codeChanges?.length||
      [evidence.steps,evidence.checks,evidence.commands].some(items=>items?.some(s=>s.status!=='completed'||s.exitCode!=null&&s.exitCode!==0)))return null;
  // Older reports did not capture filmScope. Only use an authorization recorded
  // by the host before that exact report, never today's scope or model prose.
  const scope=evidence.filmScope??task.filmActions?.filter(a=>a.at<=report.createdAt).at(-1)?.scope;
  if(scope?.allowEdit!==false||!scope.generateShots?.length||!report.artifacts?.length)return null;
  const video=evidence.video??[];
  if(video.some(v=>v.result?.error||!['succeeded','completed','validated'].includes(v.status)))return null;
  const generated=video.filter(v=>v.tool==='video_generate'&&v.status==='succeeded');
  if(!generated.length||!Number.isFinite(since))return null;
  const status=production??tasks.filmStatus(task.id),matched=new Map();
  for(const a of report.artifacts){
    if(!a.media||a.status!=='available'||!a.sourcePath||!/^[a-f0-9]{64}$/.test(a.sha256))return null;
    const result=generated.find(v=>v.result?.path===a.sourcePath&&v.result.sha256===a.sha256&&v.result.size_bytes===a.size)?.result;
    const shot=result?.videoRecordId&&status.shots.find(s=>s.recordId===result.videoRecordId&&s.sourceTaskId===task.id&&
      s.fileStatus==='available'&&s.artifact?.path===a.sourcePath&&s.artifact.sha256===a.sha256);
    if(!shot||!scope.generateShots.includes(shot.id))return null;
    matched.set(shot.id,shot);
  }
  if(scope.generateShots.some(id=>!matched.has(id))||generated.some(v=>![...matched.values()].some(s=>s.recordId===v.result.videoRecordId)))return null;
  const shotIds=[...matched.keys()],pendingTargets=[],accepted=[];
  const reviewResult=review.diagnostic?.code==='incomplete_model_response'?'自动检查时模型没有返回完整答复':'自动检查当时没有给出结论';
  for(const shot of matched.values()){
    const decision=shot.review;
    // A viewer can approve this exact take before the supervisor finishes its report.
    const sameReceipt=decision?.recordId===shot.recordId;
    if(decision?.status==='accepted'&&decision.sha256===shot.artifact.sha256&&
        (sameReceipt||decision.at>=Math.max(since,report.createdAt)))accepted.push(decision.at);
    else pendingTargets.push({shotId:shot.id,sha256:shot.artifact.sha256});
  }
  const pendingShotIds=pendingTargets.map(target=>target.shotId);
  if(!pendingShotIds.length)return {state:'handled',shotIds,pendingShotIds,handledAt:Math.max(...accepted),
    text:'你已认可本轮交付的 '+shotIds.join('、')+' 样片。'+reviewResult+'，这次样片确认已处理。'};
  return {state:'needs_review',shotIds,pendingShotIds,pendingTargets,
    text:shotIds.join('、')+' 样片已生成。'+reviewResult+'，请预览 '+pendingShotIds.join('、')+'，确认画面或提出修改意见。'};
}

/** Same evidence checks for the whole-run controls in task details and project chat. */
export function reportReadiness(report, review, latest) {
  const evidence=report?.evidence??{},candidate=evidence.candidateReview;
  const covered=new Set(candidate?.status==='passed'?candidate.coveredStepIds:[]);
  const failed=item=>item.status!=='completed'||(candidate||item.exitCode!=null)&&item.exitCode!==0;
  const candidateChanged=candidate&&(candidate.patchCurrent===false||latest&&review?.status==='stale');
  const evidenceChanged=!!report&&(!!candidateChanged||evidence.captureIncomplete||(report.artifacts??[]).some(file=>file.status!=='available'||file.sourceStatus&&file.sourceStatus!=='available'));
  const unresolvedStep=candidate&&evidence.steps?.some(step=>step.status!=='completed'&&!(step.tool==='task_command'&&covered.has(step.id)));
  const verificationFailed=!!(candidate&&candidate.status!=='passed'||unresolvedStep||
    evidence.execution?.exitCode!=null&&evidence.execution.exitCode!==0||
    evidence.commands?.some(item=>failed(item)&&!covered.has(item.stepId))||evidence.checks?.some(failed));
  return {covered,evidenceChanged,verificationFailed};
}

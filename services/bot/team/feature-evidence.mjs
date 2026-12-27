/** Workbench candidates use a host-owned command and the employee's final worktree patch. */
import {realpathSync} from 'node:fs';
import {commandRecord,jobSteps} from './candidate-evidence.mjs';

export const featureKind='workbench-feature';
export const featureCommand='opennova verify-feature';
export const featureChecks=Object.freeze(['webBuild','featureTest','workbenchRegression']);

function requireThat(ok,reason){if(!ok)throw Error('candidate_'+reason);}

function verifyMarker(output,patchSha256){
  // The host writes one marker after all child processes finish. Never accept an
  // earlier line printed by the project's tests as the verifier's final result.
  const lines=output.toString('utf8').trimEnd().split(/\r?\n/);
  let marker;
  for(const [index,line] of lines.entries()){
    if(!line.trimStart().startsWith('{'))continue;
    let value;try{value=JSON.parse(line);}catch{continue;}
    if(value.kind!==featureKind)continue;
    requireThat(index===lines.length-1,'feature_marker_invalid');
    marker=value;
  }
  requireThat(marker?.patchSha256===patchSha256&&Array.isArray(marker.checks)&&marker.checks.length===featureChecks.length&&
    featureChecks.every((check,i)=>marker.checks[i]===check),'feature_marker_invalid');
}

export function captureFeatureEvidence({task,run,job,jobDir,workspace,patchSha256,snapshot}){
  const rule=task.candidateReview,assignmentVersion=task.assignmentVersion??1;
  requireThat(task.runId===run.id&&run.taskId===task.id&&job.taskId===task.id&&job.runId===run.id&&run.jobId===job.id&&
    (run.assignmentVersion??1)===assignmentVersion&&job.status==='completed'&&job.cleanupConfirmed===true,'job_binding');
  requireThat(rule?.version===1&&rule.kind===featureKind&&rule.source===workspace?.source&&
    Array.isArray(rule.regressions)&&rule.regressions.length===1&&rule.regressions[0].command===featureCommand&&
    rule.regressions[0].check==='workbenchRegression','policy_invalid');
  requireThat(workspace.path!==rule.source&&realpathSync(workspace.path)===workspace.path&&
    realpathSync(task.cwd)===rule.source&&(workspace.assignmentVersion??1)===assignmentVersion,'workspace_mismatch');
  const commands=jobSteps(jobDir).filter(step=>step.tool==='task_command');
  const gate=commands.at(-1);
  requireThat(gate&&commands.every(step=>step.arguments?.command===featureCommand),'feature_command_invalid');
  requireThat(gate.status==='completed'&&gate.exitCode===0,'final_command_failed');
  requireThat(/^[a-f0-9]{64}$/.test(patchSha256)&&gate.candidatePatchSha256===patchSha256,'patch_mismatch');
  const output=commandRecord(jobDir,task,run,workspace,gate);
  verifyMarker(output,patchSha256);
  const coveredStepIds=[];
  for(const step of commands.slice(0,-1)){
    // Only a completed re-run of the identical host check can supersede a failed
    // attempt. An interrupted command or an overlapping run remains unresolved.
    commandRecord(jobDir,task,run,workspace,step);
    requireThat(step.finishedAt<=gate.createdAt,'feature_command_overlap');
    if(step.status==='failed'&&Number.isInteger(step.exitCode)&&step.exitCode>0)coveredStepIds.push(step.id);
  }
  const artifact=snapshot('candidate/workbench-feature.log',undefined,output);
  requireThat(artifact?.status==='available'&&artifact.id,'snapshot_failed');
  return {taskId:task.id,runId:run.id,assignmentVersion,status:'passed',stepId:gate.id,patchSha256,
    artifactIds:[artifact.id],coveredStepIds,
    checks:featureChecks.map(check=>({check,status:'passed',stepId:gate.id,artifactId:artifact.id}))};
}

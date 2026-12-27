import {recoveredProbeReport} from './recovered-probe.mjs';

// The host report and the review copy both contain the step and command
// evidence. The copy need not contain the Python source as an artifact.
export function recoveredVerificationReport(options={}){
  const report=recoveredProbeReport(options),e=report.evidence;
  const script='skill-work/lights/verify.py',cwd='/tmp/project/workspace';
  const path=cwd+'/'+script;
  const source={name:'verify.py',path:script,size:250,sha256:'b'.repeat(64)};
  const skill={id:'skill',tool:'skill',status:'completed',skillPrograms:{
    name:'lights',directory:'skill-work/lights',version:'c'.repeat(64),files:[source]}};
  const edit={id:'repair',tool:'edit',status:'completed',output:'The file '+path+' has been updated successfully.'};
  const command='set -eo pipefail\nffmpeg -v error -xerror -i show.mp4 -map 0:v -map 0:a -f null -\npython3 '+script+' | tee checks.txt';
  const failed={stepId:'syntax',status:'failed',exitCode:1,workdir:'.',programWorkdir:'.',programInputs:[],command,
    log:'  File "'+path+'", line 12\n    if ok:\nIndentationError: unexpected indent\n',logTruncated:false};
  const retry={...failed,stepId:'retry',status:'completed',exitCode:0,
    programInputs:[{path:script,size:251,sha256:'d'.repeat(64),skillStepId:'skill'}],
    log:'Decoded frames 450, matched beats 27, no mismatches.\n'};
  const step=({stepId:id,status,exitCode,log})=>({id,tool:'task_command',status,exitCode,
    output:JSON.stringify({jobId:id,runId:report.runId,status,exitCode,cleanupConfirmed:true,cwd,output:log})});
  e.steps=[skill,e.steps[1],step(failed),edit,step(retry)];
  e.commands=[e.commands[1],failed,retry];
  return report;
}

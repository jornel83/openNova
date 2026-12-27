import test from 'node:test';
import assert from 'node:assert/strict';
import {commandRecoveries,recoveredCommandIds,reportReadiness} from '../team/report-readiness.mjs';
import {normalizeReviewDecision,MEDIA_REVIEW_POLICY} from '../team/review.mjs';
import {recoveredVerificationReport} from './fixtures/recovered-verification.mjs';
import {recoveredProbeReport} from './fixtures/recovered-probe.mjs';

const decision={action:'accept',summary:'成片与重新运行的检查相符。',evidenceIds:['movie','retry']};
function fixture(){
  const report=recoveredVerificationReport(),e=report.evidence,movie=report.artifacts[0];
  report.mediaAcceptancePolicy=MEDIA_REVIEW_POLICY;
  movie.reviewContent='generated_media';
  movie.generatedMedia={verified:true,policy:MEDIA_REVIEW_POLICY,format:'mp4',kind:'video',size:movie.size,sha256:movie.sha256};
  const [load,exported,syntax,edit,success]=e.steps,[,failed,retry]=e.commands;
  return {report,e,movie,load,exported,syntax,edit,success,failed,retry,video:e.commandVideos[0],source:retry.programInputs[0]};
}
function updateWorker(step,change){
  step.output=JSON.stringify({...JSON.parse(step.output),...change});
}
function setLog(step,cmd,log){
  cmd.log=log;
  updateWorker(step,{output:log});
}
function layoutProbe({failed,syntax},line='32 514'){
  const query="python3 -c 'b=open(\"show.mp4\",\"rb\").read();print(b.index(b\"moov\"),b.index(b\"mdat\"))'";
  failed.command=failed.command.replace('\npython3','\n'+query+'\npython3');
  setLog(syntax,failed,line+'\n'+failed.log);
}
function verifyRecovery(report){
  const original=JSON.stringify(report);
  const {probes,verifications}=commandRecoveries(report);
  assert.equal(probes.size,0);
  assert.deepEqual([...verifications],[['syntax','retry']]);
  assert.deepEqual([...recoveredCommandIds(report)],['syntax']);
  assert.equal(reportReadiness(report,null,true).verificationFailed,false);
  assert.deepEqual(normalizeReviewDecision(decision,report),decision);
  assert.equal(JSON.stringify(report),original);
}

test('a completed layout probe preceding a parser error does not require replay',()=>{
  const f=fixture();
  layoutProbe(f);
  verifyRecovery(f.report);
});
test('structured edits, Unicode paths, working subdirectories and unpiped Python checks',()=>{
  const {report,movie,video,syntax,edit,success,failed,retry,source}=fixture();
  movie.name=video.name='render/演出.mp4';
  source.path=edit.editPath='render/validate.py';
  delete source.skillStepId;
  delete edit.output;
  const cwd='/tmp/project/workspace/render';
  for(const cmd of [failed,retry]){
    cmd.workdir=cmd.programWorkdir='render';
    cmd.command='set -eu\nffmpeg -hide_banner -loglevel error -xerror -i "演出.mp4" -map 0:v:0 -map 0:a:0 -f null -\npython3.11 -IB validate.py 演出.mp4';
  }
  updateWorker(syntax,{cwd});
  updateWorker(success,{cwd});
  setLog(syntax,failed,'  File "'+cwd+'/validate.py", line 2\n    print(data\n         ^\nSyntaxError: missing parenthesis\n');
  verifyRecovery(report);
});
test('recoveries for dependency probes and verification retries stay distinct',()=>{
  const {report,e}=fixture(),preflight=recoveredProbeReport().evidence;
  e.commands.unshift(preflight.commands[0]);
  e.steps.unshift(preflight.steps[0]);
  assert.deepEqual(commandRecoveries(report),{probes:new Set(['probe']),verifications:new Map([['syntax','retry']])});
  assert.deepEqual([...recoveredCommandIds(report)],['probe','syntax']);
  assert.equal(normalizeReviewDecision(decision,report).action,'accept');
  e.checks.push({taskId:'other',status:'failed',exitCode:1});
  assert.equal(reportReadiness(report,null,true).verificationFailed,true);
  assert.throws(()=>normalizeReviewDecision(decision,report),/review_verification_incomplete/);
});
test('unrelated commands, failed validations and unproven repair attempts remain blocking',()=>{
  const cases={
    wrongArtifact:({movie})=>movie.sha256='0'.repeat(64),
    wrongAssignment:({video})=>video.assignmentVersion++,
    noAudio:({video})=>delete video.audioCodec,
    laterExport:({video})=>video.stepId='retry',
    carried:({retry})=>retry.originRunId='previous',
    unknownStep:({retry})=>retry.stepId='other',
    differentWorkdir:({retry})=>retry.workdir=retry.programWorkdir='elsewhere',
    unrelatedEdit:({edit})=>edit.editPath='other.py',
    unrelatedLegacyEdit:({edit})=>edit.output=edit.output.replace('verify.py','other.py'),
    missingEdit:({e})=>e.steps.splice(3,1),
    failedEdit:({edit})=>edit.status='failed',
    extraMutation:({e})=>e.steps.splice(4,0,{id:'new',tool:'write',status:'completed'}),
    missingSource:({retry})=>delete retry.programInputs,
    wrongSource:({source})=>source.path='other.py',
    noHash:({source})=>delete source.sha256,
    noSkillReceipt:({source})=>delete source.skillStepId,
    wrongSkill:({load})=>load.skillPrograms.files[0].path='wrong.py',
    workerRun:({syntax})=>updateWorker(syntax,{runId:'other'}),
    workerJob:({success})=>updateWorker(success,{jobId:'other'}),
    workerCwd:({success})=>updateWorker(success,{cwd:'/tmp/other'}),
    unconfirmed:({syntax})=>updateWorker(syntax,{cleanupConfirmed:false}),
    empty:({success,retry})=>setLog(success,retry,''),
    truncated:({failed})=>failed.logTruncated=true,
    missingLog:({retry})=>retry.logMissing=true,
    workerMismatch:({failed})=>failed.log=failed.log.replace('line 12','line 13'),
    traceback:({syntax,failed})=>setLog(syntax,failed,'Traceback (most recent call last):\n'+failed.log),
    otherFailure:({syntax,failed})=>setLog(syntax,failed,failed.log.replace('IndentationError','AssertionError')),
    importFailure:({syntax,failed})=>setLog(syntax,failed,failed.log.replace('verify.py','deps.py')),
    failedDecode:({syntax,failed})=>setLog(syntax,failed,'invalid MP4\n'+failed.log),
    failedOutput:({success,retry})=>setLog(success,retry,'AssertionError: incorrect number of frames\n'),
    invalidLayout:f=>layoutProbe(f,'514 32'),
    omittedDecode:({retry})=>retry.command=retry.command.split('\n').at(-1),
    skippedCheck:({retry})=>retry.command+='\ntrue',
    extraWork:({failed})=>failed.command=failed.command.replace('\npython3','\nmake test\npython3'),
    unrelatedScript:({retry})=>retry.command=retry.command.replace('verify.py','noop.py'),
  };
  for(const [name,mutate] of Object.entries(cases)){
    const f=fixture();
    mutate(f);
    assert.equal(recoveredCommandIds(f.report).size,0,name);
    assert.equal(reportReadiness(f.report,null,true).verificationFailed,true,name);
    assert.throws(()=>normalizeReviewDecision(decision,f.report),/review_verification_incomplete/,name);
  }
});
test('even matching commands must fully decode the same export and run the check fail-fast',()=>{
  for(const [from,to] of [
    ['show.mp4','other.mp4'],['show.mp4','../show.mp4'],['show.mp4','$(echo show.mp4)'],['-xerror ',''],
    ['-map 0:a ',''],['-f null','-t 1 -f null'],['set -eo pipefail','set -e'],['set -eo pipefail','set -o pipefail'],
    ['python3','python3 -O'],['python3','python3 -IOO'],['python3','true; python3'],[' | tee',' || true | tee'],
    [' | tee checks.txt',' && true'],[' | tee checks.txt',' | tee checks.txt; exit 0'],
  ]){
    const {report,failed,retry}=fixture();
    retry.command=failed.command=failed.command.replace(from,to);
    assert.equal(recoveredCommandIds(report).size,0,retry.command);
  }
});

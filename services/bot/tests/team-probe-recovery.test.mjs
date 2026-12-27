import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {recoveredCommandIds,reportReadiness} from '../team/report-readiness.mjs';
import {normalizeReviewDecision,managementInstructions,MEDIA_REVIEW_POLICY} from '../team/review.mjs';
import {recoveredProbeReport} from './fixtures/recovered-probe.mjs';

const decision={action:'accept',summary:'已按另一套方法导出并检查成片。',evidenceIds:['movie']};
function snapshot(){
  const report=recoveredProbeReport(),file=report.artifacts[0];
  report.mediaAcceptancePolicy=MEDIA_REVIEW_POLICY;
  file.reviewContent='generated_media';
  file.generatedMedia={verified:true,policy:MEDIA_REVIEW_POLICY,format:'mp4',kind:'video',size:file.size,sha256:file.sha256};
  return report;
}
test('old and current immutable reports can cover an optional probe without editing history',t=>{
  const report=snapshot(),original=JSON.stringify(report);
  const dir=mkdtempSync(join(tmpdir(),'review-probe-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  writeFileSync(join(dir,'report.json'),original);
  assert.match(managementInstructions(dir),/已恢复的环境探测步骤 ID 为 \["probe"\]/);
  assert.deepEqual([...recoveredCommandIds(report)],['probe']);
  assert.equal(reportReadiness(report,null,true).verificationFailed,false);
  assert.deepEqual(normalizeReviewDecision(decision,report),decision);
  assert.throws(()=>normalizeReviewDecision({...decision,evidenceIds:['verify']},report),/review_concrete_evidence_required/);
  assert.equal(JSON.stringify(report),original);
  report.artifacts[0].generatedMedia.sha256='b'.repeat(64);
  assert.throws(()=>normalizeReviewDecision(decision,report),/review_artifact_not_readable/);
});
test('only preflight queries preceding successful production are eligible',()=>{
  for(const command of ['which optional_tool','command -v optional_tool','python3.11 -c "import optional_lib"']){
    const report=snapshot(),e=report.evidence;
    e.commands[0].command=command;
    e.commands.unshift({stepId:'first',command:'which python3',status:'completed',exitCode:0});
    e.steps.unshift({id:'first',tool:'task_command',status:'completed',exitCode:0});
    assert.equal(normalizeReviewDecision(decision,report).action,'accept',command);
  }
  for(const command of ['python3 render.py','python3 verify.py; python3 -c "import optional_lib"',
    'python3 -c "import optional_lib; run()"','python3 -c "import optional_lib" | tee log',
    'python3 -c "import other_lib"','which $(make)','pwd && which optional_tool',
    'false\nwhich optional_tool','echo no > x; which foo','ffprobe -hide_banner show.mp4; which foo']){
    const report=snapshot();report.evidence.commands[0].command=command;
    assert.throws(()=>normalizeReviewDecision({...decision,recovered:['probe']},report),/review_verification_incomplete/,command);
  }
});
test('missing, conflicting or cross-run evidence cannot cover a failed command',async t=>{
  const cases={
    no_receipt:e=>e.commandVideos=[],
    missing_primary:(_,r)=>delete r.artifacts[0].deliveryRole,
    receipt_sha:e=>e.commandVideos[0].sha256='b'.repeat(64),
    receipt_size:e=>e.commandVideos[0].size++,
    receipt_version:e=>e.commandVideos[0].assignmentVersion++,
    receipt_task:e=>e.commandVideos[0].taskId='different',
    receipt_run:e=>e.commandVideos[0].runId='previous',
    receipt_file:e=>e.commandVideos[0].artifactId='other',
    receipt_step:e=>e.commandVideos[0].stepId='probe',
    receipt_missing_video:e=>e.commandVideos[0].width=0,
    duplicate_receipt:e=>e.commandVideos.push(e.commandVideos[0]),
    duplicate_step:e=>e.steps.push(e.steps[0]),
    carryover:e=>e.steps[0].originRunId='previous',
    incomplete:e=>e.captureIncomplete=true,
    unconfirmed:e=>e.execution.cleanupConfirmed=false,
    changed_source:(_,r)=>r.artifacts[0].sourceStatus='changed',
    truncated:e=>e.commands[0].logTruncated=true,
    missing_reason:e=>e.commands[0].log='unrelated',
    step_mismatch:e=>e.steps[0].exitCode=2,
    late_probe:e=>{e.steps.reverse();e.commands.reverse();},
    after_write:e=>e.steps.unshift({id:'write',tool:'write',status:'completed'}),
    invalid_order:e=>e.commands.reverse(),
    missing_command:e=>e.commands.splice(1,1),
  };
  for(const [name,change] of Object.entries(cases))await t.test(name,()=>{
    const r=snapshot();change(r.evidence,r);
    assert.equal(recoveredCommandIds(r).size,0);
    assert.throws(()=>normalizeReviewDecision(decision,r),/review_verification_incomplete|report_not_ready_for_acceptance/);
  });
});
test('every primary export needs matching proof and must be cited',()=>{
  const r=snapshot(),e=r.evidence,other={...r.artifacts[0],id:'second',name:'other.mp4'};
  r.artifacts.push(other);
  assert.throws(()=>normalizeReviewDecision(decision,r),/review_verification_incomplete/);
  e.commandVideos.push({...e.commandVideos[0],artifactId:other.id,name:other.name});
  assert.throws(()=>normalizeReviewDecision(decision,r),/review_concrete_evidence_required/);
  assert.equal(normalizeReviewDecision({...decision,evidenceIds:['movie','second']},r).action,'accept');
});
test('successful delivery never hides failed verification, tools, or child checks',()=>{
  for(const change of [
    e=>{for(const item of [e.steps[2],e.commands[2]])Object.assign(item,{exitCode:1,status:'failed'});},
    e=>e.steps.push({id:'other',tool:'edit',status:'failed'}),
    e=>e.checks.push({taskId:'check',status:'failed',exitCode:1}),
    e=>e.checks.push({taskId:'check',status:'completed',exitCode:2}),
    e=>e.execution.exitCode=1,
  ]){
    const r=snapshot();change(r.evidence);
    assert.equal(reportReadiness(r,null,true).verificationFailed,true);
    assert.throws(()=>normalizeReviewDecision(decision,r),/review_verification_incomplete/);
  }
});

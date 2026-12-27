import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,mkdirSync,realpathSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileHash,signature} from '../tasks/artifact-hash.mjs';
import {saveJson} from '../tasks/agent-files.mjs';
import {TeamReports} from '../team/reports.mjs';
import {analysisSupportIds,isAnalysisCandidate} from '../team/analysis-support.mjs';
import {deliveryArtifacts} from '../team/report-readiness.mjs';
import {normalizeReviewDecision,MEDIA_REVIEW_POLICY} from '../team/review.mjs';
import {recoveredProbeReport} from './fixtures/recovered-probe.mjs';
import {addAnalysisSidecar} from './fixtures/analysis-support.mjs';

function fixture(){
  const r=recoveredProbeReport();
  r.evidence.commands.shift();r.evidence.steps.shift();
  return addAnalysisSidecar(r);
}

test('a measured MP3 analysis copy is optional in an old report and its immutable review input',()=>{
  const r=fixture(),[movie,file]=r.artifacts;
  assert.equal(isAnalysisCandidate(file),true);
  assert.deepEqual([...analysisSupportIds(r)],['analysis']);
  file.reviewContent='unavailable';
  movie.reviewContent='generated_media';r.mediaAcceptancePolicy=MEDIA_REVIEW_POLICY;
  movie.generatedMedia={verified:true,policy:MEDIA_REVIEW_POLICY,kind:'video',format:'mp4',size:movie.size,sha256:movie.sha256};
  const snapshot=JSON.stringify(r);
  assert.deepEqual(deliveryArtifacts(r),[movie]);
  const decision={action:'accept',summary:'核对带声成片。',evidenceIds:[movie.id]};
  assert.equal(normalizeReviewDecision(decision,r).action,'accept');
  assert.equal(JSON.stringify(r),snapshot);
  r.goal+=' and deliver the audio analysis.f32';
  assert.throws(()=>normalizeReviewDecision(decision,r),/review_artifact_not_readable/);
});

test('unconfirmed decodes, explicitly requested files and unrelated binaries stay in the gate',()=>{
  const cases={
    noVideoGoal:r=>r.goal='分析音乐',
    requested:r=>r.acceptanceCriteria='请附上解码后的音频数据',
    additional:r=>r.taskContext={events:[{text:'Include the float32 samples'}]},
    truncated:r=>r.taskContext={events:[],truncated:true},
    arbitrary:(_,f)=>f.name='result.f32',
    binary:(_,f)=>f.name='analysis.unknown',
    changed:(_,f)=>f.sourceStatus='changed',
    size:(_,f)=>f.size+=8,
    primary:(_,f)=>f.deliveryRole='primary',
    ambiguous:(r,f)=>r.artifacts.push({...f,id:'another'}),
    unmeasured:(_,f,e,c)=>delete c.log,
    missing:(_,f,e,c)=>c.logMissing=true,
    truncatedLog:(_,f,e,c)=>c.logTruncated=true,
    failedDecode:(_,f,e,c)=>c.exitCode=1,
    wrongDirectory:(_,f,e,c)=>c.workdir='other',
    notAnInput:(_,f,e,c)=>c.command=c.command.replace('inputs/','../'),
    notDecoded:(_,f,e,c)=>c.command=c.command.replace('ffmpeg -v','echo ffmpeg -v'),
    wrongFloat:(_,f,e,c)=>c.command=c.command.replace('f32le','f64le'),
    wrongInput:(_,f,e,c)=>c.command=c.command.replace('song.mp3','other.mp3'),
    anotherTrack:(_,f,e,c,d)=>d.command=d.command.replace('1:a','0:a'),
    outOfOrder:(_,f,e)=>{e.commands.reverse();e.steps.reverse();},
    missingStep:(_,f,e)=>e.steps.shift(),
    candidate:(_,f,e)=>e.candidateReview={},
    detached:(_,f,e)=>e.commands[0].originRunId='prior',
    wrongRun:(_,f,e)=>e.commandVideos[0].runId='prior',
    replaced:(_,f,e)=>e.commandVideos[0].sha256='b'.repeat(64),
    silent:(_,f,e)=>delete e.commandVideos[0].audioCodec,
  };
  for(const [name,change] of Object.entries(cases)){
    const r=fixture(),e=r.evidence;
    change(r,r.artifacts[1],e,...e.commands);
    assert.deepEqual(deliveryArtifacts(r),r.artifacts,name);
  }
});

test('new captures annotate supporting audio, previous captures are projected without rewriting',t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-analysis-'))),root=join(home,'workspace'),jobDir=join(home,'job');
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();rmSync(home,{recursive:true,force:true});});
  mkdirSync(root);saveJson(join(home,'workspace.json'),{kind:'general',path:root});
  const {taskId,runId,assignmentVersion,goal,evidence}=fixture(),binding={taskId,runId,assignmentVersion};
  const task={id:taskId,kind:'agent',permission:'full',policyVersion:2,teamReportVersion:1,runId,assignmentVersion,workspaceMode:'general',goal};
  const run={...binding,id:runId};
  const movie=join(root,'show.mp4'),pcm=join(root,'analysis.f32');
  writeFileSync(movie,'fixture');writeFileSync(pcm,Buffer.alloc(64));
  const completed={status:'completed',cleanupConfirmed:true,exitCode:0};
  const job={...binding,...completed,id:'job',artifacts:[{name:'analysis.f32',path:pcm}]};
  const reports=new TeamReports({root:join(home,'tasks'),db,agentHome:()=>home,directory:()=>jobDir,all:()=>[]});
  const receipt={...evidence.commandVideos[0],size:statSync(movie).size,sha256:fileHash(movie),signature:signature(statSync(movie))};
  for(const [index,step] of evidence.steps.entries()){
    const command=evidence.commands[index],path=join(jobDir,'commands',step.id);
    saveJson(join(path,'result.json'),{...completed,jobId:step.id,runId});
    writeFileSync(join(path,'output.log'),step.id==='decode'?'64 analysis.f32\n':'');
    saveJson(join(jobDir,'steps',step.id+'.json'),{...binding,...step,createdAt:index,arguments:{command:command.command},
      ...(step.id==='export'?{videoExports:[receipt]}:{})});
  }
  const created=reports.capture(task,run,job),old=reports.raw(created.id);
  const find=report=>report.artifacts.find(f=>f.name==='analysis.f32');
  assert.equal(find(old).deliveryRole,'supporting');
  delete find(old).deliveryRole;
  db.prepare('UPDATE team_report SET body=? WHERE id=?').run(JSON.stringify(old),created.id);
  assert.equal(find(reports.get(created.id)).deliveryRole,'supporting');
  assert.equal(find(reports.raw(created.id)).deliveryRole,undefined);
});

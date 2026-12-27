import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,symlinkSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname,basename} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {runtimeSources} from '../../runtime/sources.mjs';
import {fileHash} from '../tasks/artifact-hash.mjs';
import {saveJson,readJson,readSteps} from '../tasks/agent-files.mjs';
import {prepareReviewEvidence} from '../team/review.mjs';
import {allowedTaskTools} from '../tasks/execution.mjs';
import {installEvaluationTools,evaluationInstructions} from '../skills/evolution-plugin.mjs';
import {SkillEvolution} from '../skills/evolution.mjs';

async function fixture(t,run=()=>({status:'passed',passed:true,metrics:{frames:450}})){
  const root=mkdtempSync(join(tmpdir(),'nova-skill-judge-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const workspace=join(root,'review'),runDir=join(root,'run'),replay=join(root,'replay');
  const copy=path=>{
    const full=join(replay,path);
    mkdirSync(dirname(full),{recursive:true});writeFileSync(full,path);
    return fileHash(full);
  };
  const source={kind:'skill-evaluation',reportId:'report',evaluationId:'evaluation',evidenceDirectory:root,
    cases:['.wav','.mp3'].map((extension,index)=>{
      const id='case-'+(index+1);
      return {id,label:'样本'+index,extension,sha256:copy('inputs/'+id+extension)};
    }),manifests:{}};
  for(const side of ['baseline','candidate']){
    source.manifests[side]=['music.py','show.cpp','verify.py'].map(name=>({name,sha256:copy(side+'/programs/'+name)}));
  }
  saveJson(join(workspace,'report.json'),{reportId:'report',evidence:{cases:source.cases}});
  const config={harnessRoot:runtimeSources().harnessRoot,runDir,workspace,runId:'run-1',managementReview:source};
  const calls=[],tools={};
  await installEvaluationTools({effect:fn=>fn(),tools:{register:tool=>{tools[tool.name]=tool;}}},config,async args=>{
    calls.push(args);return await run(args);
  });
  return {config,calls,replay,tools,
    read:(runId=config.runId)=>saveJson(join(runDir,'steps','read.json'),{runId,tool:'read',arguments:{file_path:'report.json'},status:'completed'}),
    trial:(caseId,signal)=>tools.skill_regression.execute({caseId},{signal}).then(JSON.parse),
    vote:(decision,reason='两份样本中的关键指标已核对。')=>tools.skill_evaluate.execute({decision,reason},{}).then(JSON.parse),
    receipt:(id='skill-evaluation')=>readJson(join(runDir,id+'.json'))};
}

test('only the evaluator can invoke the bounded replay and decision tools',async t=>{
  const f=await fixture(t);
  assert.match(evaluationInstructions(true),/keep，即回退到发布前/);
  assert.match(evaluationInstructions(false),/发布前评估/);
  assert.deepEqual(allowedTaskTools({...f.config,permission:'full',networkTools:['web_fetch']}),['read','skill_regression','skill_evaluate']);
  assert.deepEqual(Object.keys(f.tools),['skill_regression','skill_evaluate']);
  for(const kind of ['skill-extraction','review',undefined]){
    assert.ok(!allowedTaskTools({managementReview:kind?{kind}:undefined}).includes('skill_regression'));
  }
  await assert.rejects(f.trial('case-1'),/not_inspected/);
  f.read('stale');await assert.rejects(f.trial('case-1'),/not_inspected/);
  f.read();await assert.rejects(f.trial('../../outside'));
  await assert.rejects(f.vote('keep'),/incomplete/);
  assert.equal(f.calls.length,0);
});

test('every pair is executed once and the receipt binds both versions to the selected sample and run',async t=>{
  const f=await fixture(t);f.read();
  const [one,two]=await Promise.all([f.trial('case-1'),f.trial('case-1')]);
  assert.deepEqual(one,two);assert.equal(f.calls.length,2);
  assert.equal(f.receipt('case-1').evaluationId,'evaluation');
  assert.equal(f.receipt('case-1').managementRunId,'run-1');
  await assert.rejects(f.vote('promote'),/case-2/);
  await f.trial('case-2');
  assert.deepEqual(f.calls.map(item=>basename(item.input)),['case-1.wav','case-1.wav','case-2.mp3','case-2.mp3']);
  assert.deepEqual(f.calls.map(item=>basename(dirname(item.programs))),['baseline','candidate','baseline','candidate']);
  assert.equal(new Set(f.calls.map(item=>item.directory)).size,4);
  await assert.rejects(f.vote('keep',' '),/invalid_skill_evaluation/);
  assert.equal(f.receipt(),null);
  const vote=await f.vote('promote');assert.equal(vote.submitted,true);
  assert.deepEqual(await f.vote('promote'),vote);
  await assert.rejects(f.vote('keep'),/already_evaluated/);
  assert.equal(f.receipt().decision,'promote');
  assert.deepEqual(f.receipt().cases,f.config.managementReview.cases);
});

test('regressions and unavailable comparisons cannot authorize publication',async t=>{
  for(const side of ['candidate','baseline']){
    const f=await fixture(t,({programs})=>{
      if(basename(dirname(programs))!==side)return {status:'passed',passed:true};
      if(side==='baseline')throw Error('private path');
      return {status:'failed',passed:false};
    });
    f.read();const pair=await f.trial('case-1');await f.trial('case-2');
    assert.equal(pair[side].status,side==='baseline'?'blocked':'failed');
    assert.doesNotMatch(JSON.stringify(pair),/private path/);
    await assert.rejects(f.vote('promote'),/not_passed/);assert.equal(f.receipt(),null);
    assert.equal((await f.vote(side==='baseline'?'inconclusive':'keep')).submitted,true);
  }
});

test('a changed input, linked program or unexpected file stops both replays before launching',async t=>{
  for(const type of ['changed','linked','extra']){
    const f=await fixture(t);f.read();
    if(type==='changed')writeFileSync(join(f.replay,'inputs','case-1.wav'),'other');
    else if(type==='linked'){
      const path=join(f.replay,'candidate','programs','show.cpp');
      const target=join(f.replay,'outside.cpp');
      writeFileSync(target,'candidate/programs/show.cpp');rmSync(path);symlinkSync(target,path);
    }else writeFileSync(join(f.replay,'baseline','programs','extra.py'),'unexpected');
    await assert.rejects(f.trial('case-1'),/evidence_changed/);
    assert.equal(f.calls.length,0);assert.equal(f.receipt('case-1'),null);
  }
});

test('cancellation between versions stops the pair and leaves no usable result',async t=>{
  const controller=new AbortController();
  const f=await fixture(t,({signal,directory})=>{
    assert.equal(signal,controller.signal);assert.ok(!existsSync(directory));
    controller.abort();return {status:'passed',passed:true};
  });
  f.read();await assert.rejects(f.trial('case-1',controller.signal),{name:'AbortError'});
  assert.equal(f.calls.length,1);assert.equal(f.receipt('case-1'),null);
  await assert.rejects(f.vote('promote'),/incomplete/);
});

test('real Harness with offline provider records the review steps without exposing general command access',{timeout:45000},async t=>{
  const f=await fixture(t),{runDir,runId,managementReview}=f.config;
  const root=managementReview.evidenceDirectory;
  Object.assign(managementReview,{targetTaskId:'task',targetRunId:'production',assignmentVersion:1});
  prepareReviewEvidence({task:{id:'task'},directory:root,report:{id:'report',runId:'production',assignmentVersion:1,status:'completed',
    artifacts:[],evidence:{cases:managementReview.cases}}});
  const spec=join(root,'spec.json');
  saveJson(spec,{policyVersion:2,permission:'read-only',mode:'analysis',workspaceMode:'general',runId,runDir,managementReview,
    taskId:'review-task',sessionId:'evaluation-fixture',source:root,agentHome:join(root,'agent'),goal:'回归样本',runNumber:1,
    maxSteps:8,timeoutMs:30000,tokenBudget:200000,providerModule:fileURLToPath(new URL('./fixtures/skills-evaluation-provider.mjs',import.meta.url))});
  await promisify(execFile)(process.execPath,[fileURLToPath(new URL('../tasks/agent-runner.mjs',import.meta.url)),spec],{
    cwd:root,env:{...process.env,NODE_OPTIONS:'',PATH:dirname(process.execPath)+':'+process.env.PATH},timeout:40000});
  assert.equal(f.receipt().decision,'inconclusive');
  assert.deepEqual(readSteps(runDir).map(step=>step.status+':'+step.tool),
    ['completed:read','completed:skill_regression','completed:skill_regression','completed:skill_evaluate']);
  for(const item of managementReview.cases)assert.equal(f.receipt(item.id).candidate.passed,false);
  const collected=new SkillEvolution({}).collect({managementReview,id:managementReview.evaluationId,internalId:'review-task'},runDir,runId,true);
  assert.equal(collected.decision,'inconclusive');
  assert.deepEqual(collected.cases.map(item=>item.id),['case-1','case-2']);
});

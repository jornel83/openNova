import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,symlinkSync,existsSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {runtimeSources} from '../../runtime/sources.mjs';
import {digest} from '../skills/bundle.mjs';
import {saveJson,readJson,readSteps} from '../tasks/agent-files.mjs';
import {prepareReviewEvidence} from '../team/review.mjs';
import {allowedTaskTools} from '../tasks/execution.mjs';
import {apply} from '../skills/repair-plugin.mjs';
import {collectRepair} from '../skills/repair.mjs';

const name='music.py',files=[name,'show.cpp','verify.py'];
const summary='已更新样本处理逻辑，等待复测。';
async function fixture(t,quality=false){
  const root=mkdtempSync(join(tmpdir(),'nova-repair-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const workspace=join(root,'evidence'),runDir=join(root,'run'),taskId='repair-task',runId='repair-run';
  mkdirSync(join(workspace,'programs'),{recursive:true});
  const contents=['print("old value")\n','main main','试\n'.repeat(6000)+'😀示例'];
  const manifest=files.map((name,index)=>{
    const text=contents[index];
    writeFileSync(join(workspace,'programs',name),text);
    return {name,size:Buffer.byteLength(text),sha256:digest(text)};
  });
  const source={kind:'skill-repair',evaluationId:'e1',repairOf:'e0',baseVersion:'baseline',programVersion:'draft',
    candidateId:'draft1',candidateRevision:2,reportId:'report',targetTaskId:'task',targetRunId:'production',assignmentVersion:1,
    reviewId:'review',manifest,evidenceDirectory:workspace};
  prepareReviewEvidence({task:{id:'task'},directory:workspace,report:{id:'report',runId:'production',assignmentVersion:1,status:'completed',
    artifacts:[],evidence:{cases:[{id:'case-1',label:'未通过样本',passed:false}],files:files.map(n=>'programs/'+n)}}});
  const input=join(workspace,'review-input.json'),initial=readJson(input);
  if(quality)source.feedbackHash=digest(readFileSync(join(workspace,'report.json')));
  saveJson(input,{...initial,files:[...initial.files,...manifest.map(({name,sha256})=>({path:'programs/'+name,sha256}))]});
  const config={harnessRoot:runtimeSources().harnessRoot,taskId,runId,runDir,workspace,managementReview:source};
  const tools={};
  await apply({effect:f=>f(),tools:{register:t=>{tools[t.name]=t;}}},config);
  return {root,workspace,runDir,source,config,
    read:(run=runId)=>saveJson(join(runDir,'steps','read.json'),{runId:run,taskId,tool:'read',status:'completed',arguments:{file_path:'report.json'}}),
    view:(filename=name,offset=0)=>tools.skill_repair_source.execute({name:filename,offset},{}).then(JSON.parse),
    edit:(changes,file=name)=>tools.skill_repair_edit.execute({name:file,changes},{}).then(JSON.parse),
    submit:(note=summary)=>tools.skill_repair_submit.execute({summary:note},{}).then(JSON.parse),
    receipt:()=>readJson(join(runDir,'skill-repair.json'))};
}
const patch=[{oldText:'old',newText:'new'}];

test('quality edits bind the delivered measurements and cannot submit a verifier-only change',async t=>{
  const f=await fixture(t,true);
  f.read();
  await f.edit([{oldText:'😀示例',newText:'changed'}],'verify.py');
  await assert.rejects(f.submit(),/skill_repair_no_changes/);
  await f.edit(patch);
  const report=join(f.workspace,'report.json');
  rmSync(report);saveJson(report,{reportId:'report',evidence:{}});
  await assert.rejects(f.submit(),/skill_repair_changed/);
  await assert.rejects(apply({},f.config),/skill_repair_changed/);
  assert.equal(existsSync(join(f.runDir,'repaired')),false);
});

test('repair can inspect only the submitted task evidence and edit a working set, never execute or publish',async t=>{
  const f=await fixture(t);
  assert.deepEqual(allowedTaskTools({...f.config,policyVersion:2,permission:'full',networkTools:['web_fetch']}),['read','skill_repair_source','skill_repair_edit','skill_repair_submit']);
  assert.deepEqual(allowedTaskTools({...f.config,summaryRecovery:true}),[]);
  for(const kind of ['skill-extraction','skill-evaluation','review',undefined]){
    assert.ok(!allowedTaskTools({managementReview:kind?{kind}:undefined}).includes('skill_repair_edit'));
  }
  await assert.rejects(f.view(),/not_inspected/);f.read('other');
  await assert.rejects(f.edit(patch),/not_inspected/);
  f.read();
  await assert.rejects(f.submit(),/no_changes/);
  await assert.rejects(f.view('../show.cpp'));
  await assert.rejects(f.edit(patch,'../show.cpp'));
  const a=await f.view('verify.py'),b=await f.view('verify.py',a.nextOffset);
  assert.equal(a.nextOffset,12000);assert.equal(b.text,'😀示例');assert.equal(b.nextOffset,undefined);
  await assert.rejects(f.view('verify.py',12001),/offset/);
});

test('edits are atomic, byte limited and revertible with exact replacements only',async t=>{
  const f=await fixture(t);f.read();
  await assert.rejects(f.edit([...patch,{oldText:'missing',newText:''}]),/match/);
  assert.equal((await f.view()).text,'print("old value")\n');
  await assert.rejects(f.edit([{oldText:'main',newText:'other'}],'show.cpp'),/match/);
  await assert.rejects(f.edit([{oldText:'old',newText:'A '.repeat(150000)}]),/too_large/);
  await assert.rejects(f.edit([{oldText:'old',newText:'/Users/example/private'}]),/invalid_skill_repair_source/);
  const after=await f.edit([...patch,{oldText:'new value',newText:'$&'}]);
  assert.deepEqual(after,{updated:true,name,before:f.source.manifest[0].sha256,after:digest('print("$&")\n')});
  assert.equal((await f.view()).text,'print("$&")\n');
  await f.edit([{oldText:'$&',newText:'old value'}]);await assert.rejects(f.submit(),/no_changes/);
  assert.equal(f.receipt(),null);
});

test('submitted files are private copies and the immutable receipt binds the source, run and all three digests',async t=>{
  const f=await fixture(t);f.read();
  await f.edit(patch);await assert.rejects(f.submit(' '),/summary/);
  const result=await f.submit();
  assert.equal(result.submitted,true);assert.equal(result.evaluationId,f.source.evaluationId);
  const dir=join(f.runDir,'repaired');assert.deepEqual(readdirSync(dir).sort(),files);
  assert.deepEqual(f.receipt(),{...f.source,managementRunId:f.config.runId,files:result.files,summary});
  for(const file of result.files){
    const bytes=readFileSync(join(dir,file.name));
    assert.equal(file.sha256,digest(bytes));assert.equal(file.size,bytes.length);
  }
  assert.equal(readFileSync(join(f.workspace,'programs',name),'utf8'),'print("old value")\n');
  assert.equal(readFileSync(join(dir,name),'utf8'),'print("new value")\n');
  assert.deepEqual(await f.submit(),result);
  await assert.rejects(f.submit('另一份摘要'),/already_submitted/);
  await assert.rejects(f.edit(patch),/already_submitted/);
});

test('changed originals, linked files and an existing output directory cannot be substituted',async t=>{
  for(const scenario of ['modified','symlink','output']){
    const f=await fixture(t);f.read();await f.edit(patch);
    const path=join(f.workspace,'programs',name);
    if(scenario==='modified')writeFileSync(path,'something else');
    if(scenario==='symlink'){rmSync(path);symlinkSync(join(f.workspace,'programs','verify.py'),path);}
    if(scenario==='output')symlinkSync(f.workspace,join(f.runDir,'repaired'));
    await assert.rejects(f.submit(),/source_changed|conflict/);
    assert.equal(f.receipt(),null);assert.ok(!existsSync(join(f.workspace,name)));
  }
});

test('offline Harness repairs through the constrained tools with no inherited hints',{timeout:45000},async t=>{
  const f=await fixture(t),{root,config:{runId,taskId,runDir,managementReview}}=f;
  const spec=join(root,'spec.json'),hint='UNRELATED_TECHNICAL_HINT',agentHome=join(root,'agent');
  saveJson(join(agentHome,'inbox.json'),[{id:'other',text:hint}]);
  saveJson(spec,{policyVersion:2,permission:'read-only',mode:'analysis',workspaceMode:'general',runId,runDir,managementReview,
    taskId,sessionId:'repair-fixture',source:root,agentHome,goal:'独立修复',runNumber:1,
    employee:{memory:hint},projectContext:{text:hint},instruction:hint,acceptanceCriteria:hint,eventContext:hint,
    maxSteps:12,timeoutMs:30000,tokenBudget:200000,providerModule:fileURLToPath(new URL('./fixtures/skills-repair-provider.mjs',import.meta.url))});
  await promisify(execFile)(process.execPath,[fileURLToPath(new URL('../tasks/agent-runner.mjs',import.meta.url)),spec],{
    cwd:root,env:{...process.env,NODE_OPTIONS:'',PATH:dirname(process.execPath)+':'+process.env.PATH},timeout:40000});
  const steps=readSteps(runDir),files=f.receipt().files;
  assert.deepEqual(steps.map(step=>step.status+':'+step.tool),
    ['completed:read','completed:read','completed:skill_repair_edit','completed:skill_repair_source','completed:skill_repair_submit']);
  assert.deepEqual(JSON.parse(steps[2].output),{updated:true,name,before:managementReview.manifest[0].sha256,after:files[0].sha256});
  assert.deepEqual(JSON.parse(steps[4].output),{submitted:true,evaluationId:managementReview.evaluationId,files});
  assert.equal(files[0].sha256,digest('print("new value")\n'));assert.equal(f.receipt().summary,summary);
  const rows={task:{id:taskId,status:'completed',runId,managementReview},run:{id:runId,taskId,jobId:'job'},job:{runId,cleanupConfirmed:true}};
  const result=collectRepair({tasks:{row:kind=>rows[kind],directory:()=>runDir}},{
    repairTaskId:taskId,repairReview:managementReview,id:managementReview.evaluationId,fromVersion:managementReview.programVersion,
  });
  assert.deepEqual(result.changedFiles,['music.py']);assert.equal(result.runId,runId);
  assert.equal(result.programs[0].sha256,files[0].sha256);
});

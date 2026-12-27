import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {archiveBundle,digest,editedBundle,verifySkillSnapshot} from '../skills/bundle.mjs';
import {learnedPrograms} from '../skills/program-learning.mjs';
import {programWorkspace} from '../tasks/skill-programs.mjs';
import {Operations} from '../operations.mjs';
import {TaskManager} from '../tasks/manager.mjs';

const name='example-skill',file='src/work.py',path='skill-work/'+name+'/'+file;
const original='print("original")\n',improved='print("improved")\n';
function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-skill-program-')));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const bundle=editedBundle({name,description:'Compute a result',content:'Check and reuse the program.'});
  bundle.programFiles=[{name:file,size:Buffer.byteLength(original),sha256:digest(original)}];
  bundle.files.set('skills/'+name+'/program-evidence.json',Buffer.from(JSON.stringify({programFiles:bundle.programFiles})));
  bundle.files.set('skills/'+name+'/programs/'+file,Buffer.from(original));
  bundle.files.set('skills/'+name+'/references/other.py',Buffer.from('print("unrelated")'));
  const skill=archiveBundle(home,bundle),agentHome=join(home,'agent'),workspace=join(agentHome,'workspace');
  mkdirSync(workspace,{recursive:true});
  const result={isError:false,value:{name,content:skill.content,resourceBase:skill.resourceBase},content:[{type:'text',text:skill.content}]};
  return {home,skill,workspace,result,config:{workspace,agentHome,workspaceMode:'general',permission:'full',mode:'edit',policyVersion:2,skills:[skill],runId:'r'}};
}
const load=id=>({id,tool:'skill',arguments:{name}});
const command=(id,text)=>({id,tool:'task_command',arguments:{command:text}});
const finish=step=>({status:'completed',exitCode:0,cleanupConfirmed:true,runId:'r',jobId:step.id});

test('failed replay trigger remains distinct from verified program use',t=>{
  const {workspace,config,result}=fixture(t),runtime=programWorkspace(config);
  runtime.afterSkill(load('first'),result);
  const step=command('bad','python3 '+path);
  runtime.observeCommand(step,workspace)({...finish(step),status:'failed',exitCode:1});
  assert.deepEqual(step.programInputs,[]);
  assert.equal(step.failedProgramInputs[0].skillStepId,'first');
  assert.equal(step.failedProgramInputs[0].sha256,digest(original));
});

test('loading materializes only declared sources in a new private directory and never overwrites a modified copy',t=>{
  const {workspace,skill,config,result}=fixture(t),runtime=programWorkspace(config);
  const destination=join(workspace,path);
  assert.equal(existsSync(destination),false);
  const first=load('first'),notice=runtime.afterSkill(first,result);
  assert.ok(notice.value.content.includes(path));
  assert.equal(first.skillPrograms.version,skill.version);
  assert.equal(readFileSync(destination,'utf8'),original);
  assert.equal(existsSync(join(workspace,'skill-work',name,'references/other.py')),false);
  writeFileSync(destination,improved);
  const second=load('second');runtime.afterSkill(second,result);
  assert.equal(second.skillPrograms.reusedStepId,first.id);
  assert.deepEqual(second.skillPrograms.changed,[path]);
  assert.equal(readFileSync(destination,'utf8'),improved);
  const next=load('next');programWorkspace(config).afterSkill(next,result);
  assert.notEqual(next.skillPrograms.directory,first.skillPrograms.directory);
  assert.equal(readFileSync(join(workspace,next.skillPrograms.files[0].path),'utf8'),original);
  assert.equal(readFileSync(destination,'utf8'),improved);
  assert.equal(verifySkillSnapshot(skill),skill);
});

test('no writes on read-only, review, typed, non-general, missing or failed loads',t=>{
  const {config,result,workspace}=fixture(t);
  for(const override of [{permission:'read-only'},{policyVersion:1},{managementReview:{}},{summaryRecovery:{}},{media:{}},
    {workspaceMode:'documents'},{workspaceMode:'code'},{skills:[]},{skills:[{name}]}]){
    const step=load('s');assert.equal(programWorkspace({...config,...override}).afterSkill(step,result),result);
    assert.equal(step.skillPrograms,undefined);
  }
  const failed={...result,isError:true};
  assert.equal(programWorkspace(config).afterSkill(load('s'),failed),failed);
  assert.throws(()=>programWorkspace(config).afterSkill(load('s'),{...result,value:{...result.value,name:'another'}}),/version_mismatch/);
  assert.equal(existsSync(join(workspace,'skill-work')),false);
});

test('working copy rejects symlinks and changes to the pinned program manifest',t=>{
  const {config,result,workspace,skill,home}=fixture(t);
  symlinkSync(home,join(workspace,'skill-work'));
  assert.throws(()=>programWorkspace(config).afterSkill(load('s'),result),/workspace_changed/);
  assert.equal(existsSync(join(home,name)),false);
  skill.programFiles[0].size++;
  assert.throws(()=>programWorkspace(config).afterSkill(load('s'),result),/skill_snapshot_changed/);
});

test('only stable command inputs from a successful matching invocation are recorded',t=>{
  const {config,workspace}=fixture(t),runtime=programWorkspace(config);
  const program=join(workspace,'work.py');
  writeFileSync(program,original);
  const step=command('s','python3 work.py');
  runtime.observeCommand(step,workspace)(finish(step));
  assert.deepEqual(step.programInputs,[{path:'work.py',sha256:digest(original),size:Buffer.byteLength(original)}]);
  for(const change of [{status:'failed'},{exitCode:1},{runId:'other'},{jobId:'other'},{cleanupConfirmed:false}]){
    runtime.observeCommand(step,workspace)({...finish(step),...change});
    assert.deepEqual(step.programInputs,[]);
  }
  const done=runtime.observeCommand(step,workspace);writeFileSync(program,improved);done(finish(step));
  assert.deepEqual(step.programInputs,[]);
  assert.equal(runtime.observeCommand(step,config.agentHome),undefined);
  assert.deepEqual(step.programInputs,[]);
});

test('an isolated Harness loads a skill, runs its editable copy, improves it and saves both command proofs',{timeout:45000},async t=>{
  const {home,skill}=fixture(t),workspace=join(home,'project'),ops=new Operations({home,workspace});
  const tasks=new TaskManager({ops,home,workspace,agentProviderModule:fileURLToPath(new URL('./fixtures/skills-provider.mjs',import.meta.url))});
  tasks.skills={snapshot:()=>[skill],candidates:()=>[],recordUsage:()=>{}};
  t.after(async()=>{await tasks.close();ops.close();});
  const actions=[
    ['skill',{name}],
    ['task_command',{command:'python3 '+path}],
    ['write',{file_path:path,content:improved}],
    ['skill',{name}],
    ['task_command',{command:'python3 work.py',workdir:'skill-work/'+name+'/src'}],
  ];
  const id='program-run',goal='SKILLS_PLAN='+Buffer.from(JSON.stringify({actions})).toString('base64');
  tasks.create({id,kind:'agent',goal,title:'Reuse a program',workspaceMode:'general',permission:'full',timeoutMs:30000});
  const deadline=Date.now()+35000;
  while(['running','queued'].includes(tasks.row('task',id).status)&&Date.now()<deadline)await delay(35);
  const detail=tasks.detail(id),jobs=detail.runs[0].jobs;
  assert.equal(detail.task.status,'completed',JSON.stringify({jobs,log:tasks.log({id}).text}));
  assert.ok(jobs.length===actions.length&&jobs.every(s=>s.status==='completed'),JSON.stringify(jobs));
  const [load1,run1,,load2,run2]=jobs;
  assert.ok(load1.output.includes(path));assert.equal(load2.skillPrograms.reusedStepId,load1.id);
  assert.match(run1.output,/original/);assert.match(run2.output,/improved/);
  const report=detail.teamReview.current;
  assert.equal(report.artifacts.find(f=>f.name===path).sha256,digest(improved));
  assert.deepEqual(report.evidence.steps[0].skillPrograms,load1.skillPrograms);
  assert.deepEqual(report.evidence.commands.map(c=>c.programInputs[0]?.skillStepId),[load1.id,load1.id]);
  assert.deepEqual(report.evidence.commands.map(c=>c.programInputs[0]?.sha256),[digest(original),digest(improved)]);
  const learned=learnedPrograms(tasks,tasks.row('task',id),report);
  assert.deepEqual(learned.baseSkill,{name,version:skill.version});
  assert.deepEqual(learned.programFiles.map(f=>[f.name,f.change,f.stepIds]),[[file,'modified',[run2.id]]]);
  assert.equal(verifySkillSnapshot(skill),skill);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {linkSync,mkdirSync,mkdtempSync,realpathSync,renameSync,rmSync,symlinkSync,utimesSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {assignmentWorkspaceId,digest} from '../tasks/workspace.mjs';
import {collectPrograms,commandPrograms,programNameValid,MAX_PROGRAM_BYTES,MAX_PROGRAM_FILES} from '../skills/programs.mjs';

function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'nova-program-source-')));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const binding={taskId:'owner',projectId:'project',assignmentVersion:1,status:'completed'};
  const run={...binding,id:'run',jobId:'job'};
  const task={...binding,id:binding.taskId,runId:run.id,kind:'agent',workspaceMode:'general',permission:'full',policyVersion:2};
  const report={...binding,id:'report-'+digest('report'),runId:run.id,artifacts:[],
    evidence:{execution:{status:'completed',cleanupConfirmed:true,exitCode:0},commands:[],steps:[]}};
  const put=(path,bytes)=>{mkdirSync(dirname(path),{recursive:true});writeFileSync(path,bytes);};
  function add(name,content='print("result")\n'){
    const id='artifact-'+digest('file:'+name);
    const path=join(root,'reports',report.id,'artifacts',id+'-'+basename(name));
    const sourcePath=join(root,'agents',assignmentWorkspaceId(task.id),'workspace',name);
    put(path,content);put(sourcePath,content);
    const row={id,name,path,sourcePath,size:Buffer.byteLength(content),sha256:digest(content),status:'available',sourceStatus:'available'};
    report.artifacts.push(row);return row;
  }
  function success(command,files,{legacy=false,workdir='.'}={}){
    const id='cmd-'+report.evidence.steps.length;
    const step={id,tool:'task_command',status:'completed',exitCode:0};
    const row={stepId:id,status:'completed',exitCode:0,command,workdir};
    if(legacy){
      put(join(root,run.jobId,'steps',id+'.json'),JSON.stringify({...step,runId:run.id,taskId:task.id,createdAt:Date.now()+100,arguments:{command,workdir}}));
      put(join(root,run.jobId,'commands',id,'result.json'),JSON.stringify({runId:run.id,jobId:id,status:'completed',exitCode:0,cleanupConfirmed:true,finishedAt:Date.now()+200}));
    }else{
      row.programWorkdir=workdir;
      row.programInputs=files.map(({name,sha256,size})=>({path:name,sha256,size}));
    }
    report.evidence.steps.push(step);report.evidence.commands.push(row);return row;
  }
  const collect=()=>collectPrograms({root,task,run,report});
  return {root,task,run,report,add,success,collect};
}

test('recognizes actual source operands only, including skills copied into a private subdirectory',()=>{
  const command='set -eo pipefail\n# analyse, then build\npython3 music.py > analysis.txt\nclang++ -std=c++17 -O3 -ffast-math show.cpp -o render\n./render < cue.txt | ffmpeg -v error -i - -i inputs/音乐.wav -c:v libx264 成片.mp4\nffprobe -v error 成片.mp4';
  assert.deepEqual(commandPrograms(command),['music.py','show.cpp']);
  assert.deepEqual(commandPrograms('set -eo pipefail\npython3 verify.py | tee verification.txt'),['verify.py']);
  assert.deepEqual(commandPrograms('cd skill-work/stage/ && node ./src/test.mjs'),['skill-work/stage/src/test.mjs']);
  assert.deepEqual(commandPrograms('python3.11 -I -B "音乐.py"','work'),['work/音乐.py']);
  assert.deepEqual(commandPrograms('set -e\npython3 start.py # comment; python3 fake.py\npython3 - <<EOF\npython3 hidden.py\nEOF'),['start.py']);
  assert.deepEqual(commandPrograms('node x.js input.py && gcc -O2 demo.c -o fake.cpp'),['x.js','demo.c']);
});

test('no inference from file mentions, failed chains, argv, subshells or external paths',()=>{
  for(const command of ['echo python3 unused.py','python3 -c "print(1)" ignored.py','printf "python3 x.py"',
    'sh -c "python3 x.py"','python3 x.py | tee log','python3 x.py; true','false && python3 x.py; true',
    'set -e\nfalse && python3 x.py\ntrue','python3 x.py || true','false && python3 x.py || true','exit 0; python3 x.py',
    'python3 x.py &','if true; then python3 x.py; fi','cat <<EOF\npython3 x.py\nEOF','node --check x.js',
    'cc -o destination.cpp unrelated.o','clang++ -E data.cpp','cc another.o > generated.cpp',
    'python3 /usr/foo.py','python3 a/../x.py','cd ../work && python3 x.py','python3 inputs/name.py','python3 $(echo script.py)']){
    assert.deepEqual(commandPrograms(command),[],command);
  }
  for(const file of ['a.py\0','a.bat','evil\n.py','../a.py','./a.py','a/.secrets/b.py','inputs/a.py','/root/a.py','a/credentials.py','node_modules/a.js','-V.py']){
    assert.equal(programNameValid(file),false,file);
  }
});

test('current reports bind the final bytes, tool step and version, not just a file path',t=>{
  const {add,success,collect}=fixture(t);
  const primary=add('skill-work/stage/music.py','y=v@np.array([.2126,.7152,.0722])\n');
  add('notes.txt');add('untouched.py');add('demo.mp4');add('binary');
  const earlier=success('python3 music.py',[primary],{workdir:'skill-work/stage'});
  earlier.programInputs[0].sha256=digest('earlier');
  const later=success('python3 '+primary.name,[primary]);
  assert.deepEqual(collect(),[{name:primary.name,artifactId:primary.id,sha256:primary.sha256,size:primary.size,
    stepIds:[later.stepId],bytes:Buffer.from('y=v@np.array([.2126,.7152,.0722])\n')}]);
  later.programInputs[0].sha256=digest('not-run');assert.deepEqual(collect(),[]);
});

test('historical reports require original execution records and no later source edits',t=>{
  const {root,run,add,success,collect}=fixture(t);
  const script=add('analysis.py'),check=add('check.py');
  const first=success('python3 analysis.py',[script],{legacy:true});
  success('set -eo pipefail\npython3 check.py | tee verify.txt',[check],{legacy:true});
  assert.deepEqual(collect().map(f=>f.name),['analysis.py','check.py']);
  utimesSync(check.sourcePath,new Date(),new Date(Date.now()+60000));
  assert.deepEqual(collect().map(f=>f.name),['analysis.py']);
  first.programInputs=[];assert.deepEqual(collect(),[],'new records cannot fall back to a missing receipt');
  delete first.programInputs;
  rmSync(join(root,run.jobId,'commands',first.stepId,'result.json'));
  assert.deepEqual(collect(),[]);
});

test('source must belong to the same successful general task and file snapshot',t=>{
  const cases=[
    f=>f.report.taskId='other',f=>f.report.runId='old',f=>f.report.assignmentVersion++,f=>f.run.projectId='other',f=>f.run.status='failed',
    f=>f.task.permission='read-only',f=>f.task.workspaceMode='code',f=>f.task.managementReview={},f=>f.task.media={},
    f=>f.report.evidence.captureIncomplete=true,f=>f.report.evidence.execution.cleanupConfirmed=false,
    f=>f.report.evidence.commands[0].stepId='other',f=>f.report.evidence.steps[0].originRunId='old',
    f=>f.report.evidence.commands[0].exitCode=1,f=>f.report.evidence.steps[0].status='failed',
    f=>f.report.evidence.checks=[{status:'failed',exitCode:1}],f=>f.report.evidence.commands[0].command='echo ok.py',
    f=>f.task.inputFiles=['ok.py'],f=>f.task.inputSnapshot={files:[{path:'other.py',sha256:f.file.sha256}]},
    f=>f.task.transferInputs=[{name:'ok.py'}],f=>f.task.dependencyInputs=[{artifacts:[{sha256:f.file.sha256}]}],
    f=>f.file.sourceStatus='changed',f=>f.file.id='forged',f=>f.file.size++,f=>f.file.path=f.file.sourcePath,
    f=>writeFileSync(f.file.path,'unverified'),f=>writeFileSync(f.file.sourcePath,'unverified'),
    f=>linkSync(f.file.path,join(f.root,'other')),f=>{rmSync(f.file.path);symlinkSync(f.file.sourcePath,f.file.path);},
    f=>{const dir=dirname(f.file.path);renameSync(dir,dir+'.moved');symlinkSync(dir+'.moved',dir);},
  ];
  for(const change of cases){
    const f=fixture(t);f.file=f.add('ok.py');f.success('python3 ok.py',[f.file]);
    assert.equal(f.collect().length,1);change(f);assert.deepEqual(f.collect(),[],String(change));
  }
});

test('no credentials, local paths, binary blobs, oversized files or excess sets',t=>{
  const f=fixture(t);
  for(const text of ['api_key="example"','AUTH_TOKEN=123','print("name@domain.com")','print("/Users/person/file")','print("https://example.test/private")',
    Buffer.from([255,254]),Buffer.from([0,1,2]),'x'.repeat(MAX_PROGRAM_BYTES+1)]){
    const name='script'+f.report.artifacts.length+'.py',file=f.add(name,text);f.success('python3 '+name,[file]);
  }
  assert.deepEqual(f.collect(),[]);
  for(let i=0;i<=MAX_PROGRAM_FILES;i++){
    const name='job'+i+'.py',file=f.add(name);f.success('python3 '+name,[file]);
  }
  assert.deepEqual(f.collect(),[]);
});

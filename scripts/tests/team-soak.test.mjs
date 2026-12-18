import test from 'node:test';
import assert from 'node:assert/strict';
import {realpathSync,openSync,closeSync,copyFileSync,mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn,spawnSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {ROOT} from '../../services/runtime/sources.mjs';
import {EIGHT_HOURS,parseSoakArgs,observationGap,runTeamSoak} from '../team-soak.mjs';
import {inspectTeamSoakLock,acquireTeamSoak,assertNoTeamSoak,recoverTeamSoakLock,teamSoakLock} from '../team-soak-lock.mjs';

function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'nova-soak-test-')));
  t.after(()=>{
    if(t.passed)rmSync(root,{recursive:true,force:true});
    else t.diagnostic('Retained isolated fixture '+root);
  });
  return root;
}

// Stream both runner channels into the private fixture, even if it dies before
// writing status.json. Keep the directory until every test assertion has passed.
function launch(t,args,project=ROOT,parent=tmpdir()){
  const root=mkdtempSync(join(parent,'nova-soak-runner-')),home=join(root,'run');
  let child,exited;
  t.after(async()=>{
    try{
      if(child?.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');
      await exited;
    }finally{
      if(t.passed)rmSync(root,{recursive:true,force:true});
      else t.diagnostic('Retained '+root+' (exit.json, runner.log, run/{owner.json,status.json,result.json,host.log} when available). Inspect with node scripts/team-soak-lock.mjs --inspect. Only if recoverable, use node scripts/team-soak-lock.mjs --recover <runId>.');
    }
  });
  const fd=openSync(join(root,'runner.log'),'wx',0o600);
  try{
    child=spawn(process.execPath,[join(project,'scripts/team-soak.mjs'),'--home',home,...args],{cwd:project,stdio:['ignore',fd,fd]});
  }finally{closeSync(fd);}
  exited=new Promise(resolve=>{
    let spawnError;
    child.once('error',error=>{spawnError=error.code;});
    child.once('close',(code,signal)=>resolve({pid:child.pid,code,signal,spawnError}));
  }).then(exit=>{
    writeFileSync(join(root,'exit.json'),JSON.stringify(exit),{mode:0o600});
    return exit.code;
  });
  return {root,home,child,exited};
}

test('endurance CLI defaults to eight actual hours and validates explicit short checks',()=>{
  const options=parseSoakArgs(['--home','/tmp/new-soak']);assert.equal(options.durationMs,EIGHT_HOURS);assert.equal(options.intervalMs,60000);assert.equal(options.restartEvery,60);
  assert.equal(parseSoakArgs(['--home','/tmp/new-soak','--duration-ms','1000']).durationMs,1000);
  for(const args of [[],['--home','relative'],['--home','/tmp/new','--duration-ms','0'],['--home','/tmp/new','--interval-ms','-1'],['--home','/tmp/new','--sample-ms','1'],['--home','/tmp/new','--unknown','1']])assert.throws(()=>parseSoakArgs(args));
  assert.equal(observationGap(1000,6000,5000),0);assert.equal(observationGap(1000,32000,5000),31000,'sleep or unobserved gaps cannot count as continuous coverage');
});
test('build ownership excludes duplicate runners and release checks run identity',t=>{
  const root=fixture(t),owner={runId:'a',pid:process.pid,home:root},release=acquireTeamSoak(root,owner);
  assert.throws(()=>acquireTeamSoak(root,{...owner,runId:'b'}),/already_locked/);assert.throws(()=>assertNoTeamSoak(root),/owns_build/);
  const path=join(teamSoakLock(root),'owner.json');writeFileSync(path,JSON.stringify({...owner,runId:'changed'}));assert.throws(release,/owner_changed/);
  writeFileSync(path,JSON.stringify(owner));assert.throws(release,/owner_changed/);
  writeFileSync(path,JSON.stringify(release.owner));release();assert.doesNotThrow(()=>assertNoTeamSoak(root));
});
test('a run refuses existing state or a directory inside the project before reserving it',async t=>{
  const root=fixture(t);writeFileSync(join(root,'preserve.txt'),'original');
  await assert.rejects(runTeamSoak(parseSoakArgs(['--home',root,'--duration-ms','1000'])),/home_already_exists/);
  await assert.rejects(runTeamSoak(parseSoakArgs(['--home',join(ROOT,'output','forbidden-soak-'+Date.now()),'--duration-ms','1000'])),/outside_repository/);
  assert.equal(readFileSync(join(root,'preserve.txt'),'utf8'),'original');assert.equal(existsSync(join(root,'status.json')),false);
});
test('stale-lock recovery requires a matching completed cleanup proof and rejects a live owner',t=>{
  const root=fixture(t),home=join(root,'state');mkdirSync(home);
  acquireTeamSoak(root,{runId:'a',pid:process.pid,home});const proof={runId:'a',pid:process.pid,finishedAt:Date.now(),cleanupConfirmed:true};writeFileSync(join(home,'result.json'),JSON.stringify(proof));
  assert.throws(()=>recoverTeamSoakLock(root,'wrong'),/cleanup_not_proven/);assert.throws(()=>recoverTeamSoakLock(root,'a'),/still_alive/);
  const path=join(teamSoakLock(root),'owner.json'),owner=JSON.parse(readFileSync(path));owner.processStarted='Mon Jan  1 00:00:00 2001';writeFileSync(path,JSON.stringify(owner));
  assert.equal(inspectTeamSoakLock(root).recoverable,true);
  for(const changed of [{purpose:'build'},{purpose:undefined},{processStarted:undefined},{processStarted:42},{processStarted:'invalid'}]){
    writeFileSync(path,JSON.stringify({...owner,...changed}));
    assert.throws(()=>recoverTeamSoakLock(root,'a'),/cleanup_not_proven/);
  }
  writeFileSync(path,JSON.stringify(owner));
  for(const changed of [{cleanupConfirmed:false},{runId:'b'},{pid:0},{finishedAt:null},{home:root},{hostPid:process.pid},{status:'running'}]){
    writeFileSync(join(home,'result.json'),JSON.stringify({...proof,...changed}));
    assert.throws(()=>recoverTeamSoakLock(root,'a'),/cleanup_not_proven/);
  }
  rmSync(join(home,'result.json'));
  assert.throws(()=>recoverTeamSoakLock(root,'a'),/cleanup_not_proven/);
  assert.equal(inspectTeamSoakLock(root).detail,'result_unavailable');
  writeFileSync(path,'invalid owner');
  assert.throws(()=>recoverTeamSoakLock(root,'a'),/cleanup_not_proven/);
  assert.equal(readFileSync(path,'utf8'),'invalid owner');
  writeFileSync(path,JSON.stringify(owner));
  writeFileSync(join(home,'result.json'),JSON.stringify(proof));
  mkdirSync(join(teamSoakLock(root),'.recovering'));
  assert.equal(inspectTeamSoakLock(root).recoverable,false);
  assert.throws(()=>recoverTeamSoakLock(root,'a'),/recovery_in_progress/);
  assert.ok(existsSync(path));
  rmSync(join(teamSoakLock(root),'.recovering'),{recursive:true});
  const tool=join(root,'scripts/team-soak-lock.mjs');
  mkdirSync(dirname(tool));copyFileSync(join(ROOT,'scripts/team-soak-lock.mjs'),tool);
  const run=spawnSync(process.execPath,[tool,'--recover','a'],{cwd:root,encoding:'utf8'});
  assert.equal(run.status,0,run.stderr);
  assert.equal(existsSync(teamSoakLock(root)),false,'PID reuse is distinguished by process start identity and completed run proof');
});

test('isolated host startup failure retains runner and lock evidence and refuses unsafe recovery',{timeout:15000},async t=>{
  const outer=fixture(t),project=join(outer,'project');
  function write(path,content){
    mkdirSync(dirname(join(project,path)),{recursive:true});
    writeFileSync(join(project,path),content);
  }
  for(const path of ['scripts/team-soak.mjs','scripts/team-soak-lock.mjs','scripts/build-record.mjs','services/bot/tasks/agent-files.mjs'])
    write(path,readFileSync(join(ROOT,path)));
  write('services/runtime/sources.mjs',`export const ROOT=process.cwd(),runtimeSources=()=>({}),requireBuiltHarness=()=>({harnessRoot:ROOT,botRoot:ROOT});`);
  write('services/bot/settings.mjs',`export const botSettings=()=>({url:'data:application/json,%7B%7D#',webPort:12345});`);
  write('services/bot/configuration.mjs',`export const runtimePatch=()=>[{insert:[{id:'opennova-chatgpt'},{id:'opennova-bot',config:{}}]}];`);
  write('services/bot/resolve.mjs','');
  write('apps/cli/lib/bin.js',`console.error('private native extension load error');process.exitCode=42;`);
  const tool=(...args)=>spawnSync(process.execPath,['scripts/team-soak-lock.mjs',...args],{cwd:project,encoding:'utf8'});
  let teardown,diagnostic;
  const failed={passed:false,after:fn=>{teardown=fn;},diagnostic:value=>{diagnostic=value;}};
  const {root,home,exited}=launch(failed,['--duration-ms','1000'],project,outer);
  try{assert.equal(await exited,1);}finally{await teardown();}
  assert.ok(diagnostic.includes(root));assert.match(diagnostic,/--inspect/);assert.doesNotMatch(diagnostic,/private native/);
  const read=file=>JSON.parse(readFileSync(file,'utf8'));
  const owner=read(join(teamSoakLock(project),'owner.json')),result=read(join(home,'result.json'));
  assert.deepEqual(read(join(home,'owner.json')),owner);
  assert.deepEqual(read(join(root,'exit.json')),{pid:owner.pid,code:1,signal:null});
  assert.equal(result.runId,owner.runId);assert.equal(result.status,'failed');assert.equal(result.cleanupConfirmed,false);
  assert.equal(result.hostExit.code,42);assert.equal(result.hostExit.expected,false);
  assert.match(readFileSync(join(home,'host.log'),'utf8'),/private native/);
  assert.match(readFileSync(join(root,'runner.log'),'utf8'),/cleanup_unconfirmed/);
  const inspection=tool('--inspect');
  assert.equal(inspection.status,0);assert.equal(JSON.parse(inspection.stdout).recoverable,false);
  assert.equal(JSON.parse(inspection.stdout).detail,'cleanup_unconfirmed');
  assert.doesNotMatch(inspection.stdout,/private native/);
  assert.equal(tool('--recover',owner.runId).status,1);
  assert.deepEqual(read(join(teamSoakLock(project),'owner.json')),owner);
  assert.throws(()=>assertNoTeamSoak(project),/owns_build/);
});
test('short real Bot/Harness exercise measures work, deduplication, cancellation, restart and cleanup',{timeout:90000},async t=>{
  const {root,home,exited}=launch(t,['--duration-ms','1000','--interval-ms','0','--restart-every','1','--sample-ms','1000']);
  assert.equal(await exited,0);
  const logs=readFileSync(join(root,'runner.log'),'utf8');
  const result=JSON.parse(readFileSync(join(home,'result.json'),'utf8'));
  assert.equal(result.status,'passed');assert.equal(result.eightHourComplete,false);assert.equal(result.mode,'smoke');assert.ok(result.elapsedMs>=1000);
  assert.equal(result.cycles,1);assert.equal(result.restarts,1);assert.equal(result.foregroundReplies,2);assert.equal(result.cancellations,1);assert.equal(result.commandExecutions,1);assert.equal(result.duplicateExecutions,0);
  assert.equal(result.skillExtractions,1);assert.equal(result.chiefCommandReviews,1);assert.equal(result.database.tasks,7);assert.equal(result.database.runs,8);assert.equal(result.database.managementTasks,4);assert.equal(result.database.reports,4);assert.equal(result.database.pendingDelivery,0);assert.equal(result.database.events,result.database.delivered);
  assert.ok(result.resource.samples>0);assert.ok(result.resource.peakTreeRssKb>0);assert.equal(result.cleanupConfirmed,true);assert.deepEqual(result.observationGaps,[]);
  const cycles=logs.split('\n').filter(line=>line.startsWith('{')).map(line=>JSON.parse(line)).filter(line=>line.requestedDurationMs);
  const samples=readFileSync(join(home,'samples.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  assert.ok(samples.at(-1).elapsedMs>=cycles.at(-1).elapsedMs,'coverage includes the tail after the final work cycle, even when the next sampling timer has not fired');
  assert.equal(existsSync(teamSoakLock(ROOT)),false);
});

test('SIGTERM stops an in-progress observation, proves cleanup, and never claims eight hours',{timeout:45000},async t=>{
  const {home,child,exited}=launch(t,['--duration-ms','60000','--interval-ms','60000','--sample-ms','1000']);
  const deadline=Date.now()+30000;let status;
  while(Date.now()<deadline){
    if(existsSync(join(home,'status.json')))status=JSON.parse(readFileSync(join(home,'status.json'),'utf8'));
    if(status?.cycles>=1)break;
    if(child.exitCode!==null||child.signalCode!==null)throw Error('soak_runner_exited_before_interrupt');await delay(100);
  }
  assert.equal(status?.cycles,1);child.kill('SIGTERM');assert.equal(await exited,1);
  const result=JSON.parse(readFileSync(join(home,'result.json'),'utf8'));assert.equal(result.status,'interrupted');assert.equal(result.eightHourComplete,false);assert.equal(result.cleanupConfirmed,true);assert.equal(result.hostPid,null);assert.ok(result.elapsedMs<60000);assert.equal(existsSync(teamSoakLock(ROOT)),false);
});

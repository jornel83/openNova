#!/usr/bin/env node
import {spawn,spawnSync} from 'node:child_process';
import {join,dirname} from 'node:path';
import {globSync,existsSync,readFileSync} from 'node:fs';
import {ROOT,checkEngineSources,runtimeSources} from '../services/runtime/sources.mjs';
import {recordBuild,checkBuild,sourceDigest,invalidateBuild} from './build-record.mjs';
import {acquireBuild,assertNoTeamSoak,buildGroupAlive,teamSoakLock,waitForBuild} from './team-soak-lock.mjs';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {imageLockName,installedImagePython} from '../services/bot/images/runtime-path.mjs';

const HELP=`OpenNova (Node 24, pnpm 11.28.5)
  pnpm run setup                 Install locked dependencies, no account required
  pnpm run setup -- --chatgpt     Also prepare the optional Keychain helper (macOS)
  pnpm run setup -- --image-only  Prepare just the locked image/GIF Python environment
  pnpm run build                 Build included Harness, Bot, SIWC and OpenNova web
  pnpm test                      Offline product regression tests
  pnpm run test:bot               Included upstream Bot tests
  pnpm start                     Start the shared Bot and web interface
  pnpm run start:voice -- [args]  Start shared Bot voice on macOS
  pnpm run doctor                Inspect sources and build, no login or model request
Configure your own model authorization before starting the assistant.
`;

export function commandPlan(command,args=[],root=ROOT) {
  const sources=runtimeSources(root),harness=sources.harnessRoot,bot=sources.botRoot,siwc=sources.siwcRoot;
  const clean=args.filter(a=>a!=='--');
  if(!['setup','build','test:bot','start','start:voice'].includes(command))throw Error('unknown_command: '+command);
  if((command==='setup'&&(clean.some(a=>!['--chatgpt','--image-only'].includes(a))||clean.includes('--image-only')&&clean.length!==1))||(['build','test:bot'].includes(command)&&clean.length))throw Error('unknown_option');
  const step=(command,args,cwd=root,env={})=>({command,args,cwd,env:{CI:'true',...env}});
  const image=()=>step(process.env.OPENNOVA_PYTHON||'python3.11',[join(root,'tools/setup/image-runtime.py')]);
  if(command==='setup'&&clean.includes('--image-only'))return [image()];
  if(command==='setup')return [step('pnpm',['install','--frozen-lockfile']),step('pnpm',['install','--frozen-lockfile'],harness),
    step('npm',['ci','--no-audit','--no-fund'],bot),step('npm',['ci','--no-audit','--no-fund'],join(root,'services/bot/desktop')),step('npm',['ci','--ignore-scripts','--no-audit','--no-fund','--workspace','@siwc/local','--include-workspace-root'],siwc),
    image(),
    ...(clean.includes('--chatgpt')?[step(process.env.OPENNOVA_PYTHON||'python3.11',[join(root,'tools/setup/bootstrap.py'),'--install','--web'])]:[])];
  if(command==='build')return [step('pnpm',['run','build'],harness),step('npm',['run','build'],bot),step('npm',['run','build','-w','@siwc/local'],siwc),step(process.execPath,[join(root,'services/bot/web/build.mjs')]),
    ...(process.platform==='darwin'?[step(process.env.OPENNOVA_PYTHON||'python3.11',[join(root,'tools/setup/bootstrap.py'),'--install'])]:[])];
  if(command==='test:bot')return [step(process.execPath,['--import',join(root,'services/bot/resolve.mjs'),'--test',...[...globSync('test/*.test.js',{cwd:bot})].sort()],bot,
    {DSH_HARNESS:harness,OPENNOVA_HARNESS_ROOT:harness,OPENNOVA_BOT_PLUGIN:bot})];
  const portraitLock=join(root,'skills/aesthetic-video-workflow/requirements.lock.txt');
  const portraitPython=process.env.OPENNOVA_PORTRAIT_PYTHON||
    (existsSync(portraitLock)?installedImagePython(readFileSync(portraitLock),root):undefined);
  const portraitEnv=portraitPython&&existsSync(portraitPython)?{OPENNOVA_PORTRAIT_PYTHON:portraitPython}:{};
  if(command==='start')return [step(process.execPath,[join(root,'services/bot/launch.mjs'),...clean],root,portraitEnv)];
  return [step(process.execPath,[join(root,'tools/voice/start.mjs'),...clean],root,portraitEnv)];
}

export function requiresBuild(command,options) {
  if(options.some(option=>['--help','-h'].includes(option)))return false;
  if(command==='start')return !options.some(option=>['--check','--stop'].includes(option));
  return command==='start:voice'&&!options.includes('--list-devices');
}

export function doctor(root=ROOT) {
  const sources=checkEngineSources(root);
  const imageLock=join(root,imageLockName);
  const imagePython=existsSync(imageLock)?installedImagePython(undefined,root):null;
  return {sources:true,node:process.versions.node,requiredNodeMajor:24,
    engines:{harness:sources.harnessRoot,bot:sources.botRoot,siwc:sources.siwcRoot},build:checkBuild(root),
    ...(imagePython?{imageRuntime:{configured:!!process.env.OPENNOVA_IMAGE_PYTHON||existsSync(imagePython)}}:{})};
}

function sourceIdentity(root) {
  const git=spawnSync('git',['rev-parse','HEAD'],{cwd:root,encoding:'utf8',stdio:['ignore','pipe','ignore']});
  return git.status===0?git.stdout.trim():sourceDigest(root).slice(0,40);
}

function stepEnvironment(step){
  return {...process.env,...step.env,OPENNOVA_NODE:process.execPath,PATH:dirname(process.execPath)+(process.platform==='win32'?';':':')+(process.env.PATH||'')};
}

export async function executeSteps(steps,{root=ROOT,processGroups=false,beforeSpawn=()=>{},onChild=()=>{},onChildExit=()=>{}}={}) {
  for(const step of steps) {
    const env=stepEnvironment(step);
    if(step.command==='pnpm'&&step.args.includes('build'))env.DSH_CLIENT_COMMIT_HASH=sourceIdentity(root);
    let command=step.command,args=step.args;
    if(command==='pnpm'&&process.env.npm_execpath?.includes('pnpm')){command=process.execPath;args=[process.env.npm_execpath,...args];}
    console.log(`OpenNova: ${step.command} ${step.args.join(' ')} (${step.cwd})`);
    beforeSpawn();
    await new Promise((resolve,reject)=>{
      const child=spawn(command,args,{cwd:step.cwd,env,stdio:'inherit',detached:processGroups&&process.platform!=='win32'});
      let stopped=false,escalation;
      const signal=value=>{stopped=true;try{processGroups&&process.platform!=='win32'&&child.pid?process.kill(-child.pid,value):child.kill(value);}catch(error){if(error.code!=='ESRCH')reject(error);}
        if(processGroups&&!escalation)escalation=setTimeout(()=>{try{child.pid&&process.kill(process.platform==='win32'?child.pid:-child.pid,'SIGKILL');}catch(error){if(error.code!=='ESRCH')reject(error);}},3000);
      };
      const interrupt=()=>signal('SIGINT'),terminate=()=>signal('SIGTERM');
      process.on('SIGINT',interrupt);process.on('SIGTERM',terminate);
      const cleanup=()=>{clearTimeout(escalation);process.off('SIGINT',interrupt);process.off('SIGTERM',terminate);};
      child.once('error',error=>{cleanup();reject(error);});
      child.once('exit',async(code,signal)=>{cleanup();try{await onChildExit(child);}catch(error){reject(error);return;}code===0&&!stopped?resolve():reject(Error(`${step.command} failed (${signal||stopped&&'interrupted'||code})`));});
      try{onChild(child);}catch(error){signal('SIGTERM');reject(error);}
    });
  }
}

export async function executeBuild(steps,{root=ROOT,record=()=>recordBuild(root),ifNeeded=false}={}){
  const owner={runId:randomUUID(),pid:process.pid,startedAt:Date.now()},unlock=acquireBuild(root,owner),children=[];
  let error,complete=false,verified;
  async function cleanGroups(){
    for(const child of children)if(!child.cleanupConfirmed){
      // The direct child may exit just before its process group disappears.
      // Give normal teardown a brief grace period before attempting termination.
      for(let i=0;i<4&&buildGroupAlive(child.pid);i++)await delay(50);
      if(buildGroupAlive(child.pid)){
        try{process.kill(process.platform==='win32'?child.pid:-child.pid,'SIGTERM');}catch(value){if(!['ESRCH','EPERM'].includes(value.code))throw value;}
        for(let i=0;i<30&&buildGroupAlive(child.pid);i++)await delay(100);
        if(buildGroupAlive(child.pid))throw Error('build_cleanup_unconfirmed: inspect output/team-soak.lock before recovery');
      }
      child.cleanupConfirmed=true;
    }
  }
  try{
    // A previous launcher may have finished between our check and acquiring the lock.
    if(ifNeeded)verified=checkBuild(root,{includeGeneration:true});
    if(!verified?.ready){
      invalidateBuild(root);
      if(ifNeeded)console.log('构建缺失或已过期，正在自动构建 OpenNova……');
      await executeSteps(steps,{root,processGroups:true,beforeSpawn:()=>unlock.update({spawning:true}),onChild:child=>{
        if(child.pid)children.push({pid:child.pid});unlock.update({children,spawning:false});
      },onChildExit:async child=>{
        const entry=children.find(item=>item.pid===child.pid);if(entry&&!buildGroupAlive(child.pid))entry.cleanupConfirmed=true;unlock.update({children});
        await cleanGroups();unlock.update({children});
      }});
      await cleanGroups();
      await record();
      if(ifNeeded){
        verified=checkBuild(root,{includeGeneration:true});
        if(!verified.ready)throw Error('构建校验未通过，请检查上方的构建输出。');
      }
    }
    complete=true;
  }catch(value){error=value;}
  finally{
    try{
      await cleanGroups();
      unlock.update({children,spawning:false,finishedAt:Date.now(),cleanupConfirmed:true,status:complete?'completed':'failed'});unlock();
    }catch(value){error??=value;try{unlock.update({finishedAt:Date.now(),cleanupConfirmed:false,status:'cleanup_unconfirmed'});}catch{}}
  }
  if(error)throw error;
  return verified?.generation;
}

// Readers must also work in a read-only app bundle. Never take a snapshot
// during a build, or hand an in-progress build to the host.
export async function requireStartupBuild({autoBuild=false,root=ROOT}={}){
  let waited=false;
  for(;;){
    if(existsSync(teamSoakLock(root))){
      if(await waitForBuild(root))waited=true;
      assertNoTeamSoak(root);
    }
    const result=checkBuild(root,{includeGeneration:true});
    if(existsSync(teamSoakLock(root)))continue;
    if(result.ready)return result.generation;
    break;
  }
  if(waited)throw Error('并行构建结束后校验未通过，请查看执行构建的终端输出。');
  if(!autoBuild)throw Error('build_missing_or_stale: run pnpm run build');
  try{
    const generation=await executeBuild(commandPlan('build',[],root),{root,ifNeeded:true});
    console.log('构建已就绪，继续启动 OpenNova。');
    return generation;
  }catch(error){
    if(error.code!=='BUILD_LOCKED')throw error;
    return requireStartupBuild({root});
  }
}

export async function main(args=process.argv.slice(2)) {
  const [command,...options]=args;
  if(!command||['help','--help','-h'].includes(command)){console.log(HELP);return;}
  const [major,minor,patch]=process.versions.node.split('.').map(Number);
  if(major!==24||minor<22||(minor===22&&patch<3))throw Error('OpenNova requires Node >=24.22.3 <25');
  if(command==='doctor'){
    if(options.length)throw Error('unknown_option');
    const info=doctor();console.log(JSON.stringify(info,null,2));
    if(!info.build.ready){console.log('Run pnpm run setup, then pnpm run build.');process.exitCode=1;}
    return;
  }
  const steps=commandPlan(command,options);checkEngineSources();
  // Text launches validate in launch.mjs, including direct invocations.
  // For one-command voice, keep validation and host creation in one process.
  if(command==='start:voice'&&requiresBuild(command,options)){
    const {parseArgs,main:voiceMain}=await import('../tools/voice/start.mjs');
    const parsed=parseArgs(steps[0].args.slice(1));
    // A build can take longer than the voice lock and health probe timeouts.
    const generation=await requireStartupBuild({autoBuild:true});
    return voiceMain(parsed,{env:stepEnvironment(steps[0]),botCommand:async env=>{
      const {hostCommand}=await import('../services/bot/host-command.mjs');
      return hostCommand(env,generation);
    }});
  }
  if(command==='build'){await executeBuild(steps);console.log('OpenNova build ready.');}
  else await executeSteps(steps);
}
if(process.argv[1]===import.meta.filename)main().catch(error=>{console.error(error.message);process.exitCode=1;});

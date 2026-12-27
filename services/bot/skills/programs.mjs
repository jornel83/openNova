/** Keep only small source files backed by successful, same-run execution evidence. */
import {closeSync,constants,fstatSync,lstatSync,openSync,readSync,realpathSync} from 'node:fs';
import {basename,isAbsolute,join} from 'node:path';
import {assignmentWorkspaceId,digest} from '../tasks/workspace.mjs';
import {signature} from '../tasks/artifact-hash.mjs';
import {hasFullFilesystemAccess} from '../tasks/execution.mjs';
import {reportReadiness} from '../team/report-readiness.mjs';

export const MAX_PROGRAM_BYTES=256*1024,MAX_PROGRAM_FILES=16,MAX_PROGRAM_TOTAL_BYTES=2*1024*1024;
const pathValid=path=>typeof path==='string'&&path.length<=(path.startsWith('skill-work/')?256:205)&&path.split('/').every(part=>
  /^[\p{L}\p{N}_][\p{L}\p{M}\p{N}._+-]{0,79}$/u.test(part)&&
  !/^(?:inputs?|node_modules|__pycache__|credentials?|secrets?|private)(?:\.|$)/i.test(part));
const compiled=/\.(?:cpp|cc|cxx|c)$/i;
export const programNameValid=name=>pathValid(name)&&(compiled.test(name)||/\.(?:py|[cm]?js|ts)$/i.test(name));

// Deliberately a subset, not an evaluator. Do not infer an execution from
// quoted shell code, a filename in a log, an option or the output of a build.
function sourceOperands([tool,...args]){
  if(/^(?:python(?:3(?:\.\d+)?)?|node|tsx)$/.test(tool)){
    const python=tool.startsWith('python');
    while(python&&/^-[IBOSsu]+$/.test(args[0]))args.shift();
    if(args[0]==='--')args.shift();
    return (python?/\.py$/i:/\.(?:[cm]?js|ts)$/i).test(args[0])?[args[0]]:[];
  }
  if(!/^(?:clang\+\+|clang|cc|c\+\+|gcc|g\+\+)$/.test(tool))return [];
  const sources=[];
  for(let i=0;i<args.length;i++){
    const arg=args[i];
    if(/[<>]/.test(arg))break;
    if(['-o','-I','-L','-D','-x','-isystem','-include','-MF','-MT','-framework'].includes(arg)){i++;continue;}
    if(arg.startsWith('-')){
      if(!/^-(?:O[0-3gsz]|std=[+\w.-]+|ffast-math|fopenmp|fPIC|march=[\w.-]+|pthread|c|g|W[\w-]*|[DILl]\S+)$/.test(arg))return [];
    }else if(compiled.test(arg))sources.push(arg);
  }
  return sources;
}

// Only simple commands whose status contributed to the successful shell
// result. With "set -e", an earlier && list can still short-circuit silently.
export function commandPrograms(command,workdir='.'){
  if(typeof command!=='string'||!command.length||command.length>16000||
    workdir!=='.'&&!pathValid(workdir))return [];
  const lines=command.replace(/\\\n/g,'').split('\n').flatMap(row=>row.replace(/(?:^|[ \t])#.*/,'').split(';'))
    .map(line=>line.trim()).filter(Boolean);
  let cwd=workdir,errexit=false,pipefail=false;
  const names=new Set();
  // Stop at the first unsupported construct (including heredocs). Earlier
  // independent lines are usable only if their failures would have aborted.
  statements:for(const [i,line] of lines.entries()){
    if(/^set -[euE]*o pipefail$/.test(line)||/^set -[euE]+$/.test(line)){
      errexit||=line.split(' ')[1].includes('e');pipefail||=line.endsWith(' pipefail');continue;
    }
    if(/[\x00-\x08\r#$`\\(){}!]|\|\||<</.test(line))break;
    const found=[],chain=line.split('&&'),required=i===lines.length-1||errexit&&chain.length===1;
    for(const group of chain){
      if(group.includes('&'))break statements;
      const pipeline=group.split('|');
      for(const [j,segment] of pipeline.entries()){
        const words=segment.trim().split(/\s+/);
        if(!words[0]||words.some(w=>!/^('[^']*'|"[^"]*"|[^'"]+)$/.test(w)))break statements;
        const args=words.map(word=>/^['"]/.test(word)?word.slice(1,-1):word);
        const tool=args[0];
        if(!/^(?:[A-Za-z_]|\.?\/)[\p{L}\p{N}_.+/-]*$/u.test(tool)||
          /^(?:if|then|else|case|while|until|for|function|exec|eval|exit|return|source|alias|set|trap|pushd|popd)$/.test(tool))break statements;
        if(tool==='cd'){
          if(!required||pipeline.length!==1||args.length!==2)break statements;
          cwd=join(cwd,args[1]).replace(/\/$/,'');
          if(isAbsolute(args[1])||args[1].split('/').includes('..')||!pathValid(cwd))break statements;
        }else if(required&&(pipefail||j===pipeline.length-1)){
          for(const path of sourceOperands(args)){
            const name=join(cwd,path);
            if(!isAbsolute(path)&&!path.split('/').includes('..')&&programNameValid(name))found.push(name);
          }
        }
      }
    }
    for(const name of found)names.add(name);
  }
  return names.size>MAX_PROGRAM_FILES?[]:[...names];
}

// Read the file the host actually captured. Never follow a workspace link
// (even to another file with the right digest) or take bytes from the model.
function readRegular(path,limit){
  const stat=lstatSync(path);
  if(!stat.isFile()||stat.nlink!==1||stat.size<1||stat.size>limit||realpathSync(path)!==path)return;
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{
    const bytes=Buffer.alloc(stat.size),stamp=signature(stat);
    if(signature(fstatSync(fd))!==stamp||readSync(fd,bytes)!==bytes.length||
      signature(fstatSync(fd))!==stamp||signature(lstatSync(path))!==stamp||realpathSync(path)!==path)return;
    return {bytes,mtimeMs:stat.mtimeMs};
  }finally{closeSync(fd);}
}

// A conservative local-only filter. Don't rewrite a source to redact it:
// doing so would sever the binding to the version that actually ran.
export function portable(bytes){
  const text=bytes.toString('utf8');
  if(!Buffer.from(text).equals(bytes)||!text.trim()||/[\x00-\x08\x0b\x0c\x0e-\x1f\u202a-\u202e\u2066-\u2069]/u.test(text))return false;
  if(/(?:https?|ftp|file|ssh):\/\/|\/(?:Users|home|Volumes|private|var|tmp|root|mnt|opt|etc)\/|[A-Za-z]:[\\/]|~\/|\.\.\/\.\.\/|[\w.+-]{1,64}@[\w.-]{1,252}\.[a-z]{2,}(?![a-z(])/i.test(text))return false;
  if(/-----BEGIN [\w ]*PRIVATE KEY|(?:pass(?:word|wd)|api[_-]?key|secret|token|authorization|credentials?|private[_-]?key|cookie)(?:\b|_)|Bearer\s+[\w.-]+|(?:sk-|gh[pousr]_|AKIA|ASIA)[\w-]{12,}|密钥|口令|密码/i.test(text))return false;
  return !/[A-Za-z\d+/=_-]{128}/.test(text);
}

// Older accepted reports predate programInputs. Require both original worker
// records and reject a file last edited after the successful launch.
const idValid=id=>typeof id==='string'&&/^[\w-]{1,128}$/.test(id);
function legacyStart(root,run,command){
  if(!idValid(run.jobId)||!idValid(command.stepId))return;
  const job=join(root,run.jobId);
  try{
    const record=JSON.parse(readRegular(join(job,'steps',command.stepId+'.json'),256*1024).bytes);
    const worker=JSON.parse(readRegular(join(job,'commands',command.stepId,'result.json'),16384).bytes);
    if(record.id!==command.stepId||record.taskId!==run.taskId||record.runId!==run.id||record.tool!=='task_command'||
      record.status!=='completed'||record.exitCode!==0||record.programInputs!==undefined||record.arguments?.command!==command.command||
      (record.arguments.workdir||'.')!==(command.workdir||'.')||!Number.isSafeInteger(record.createdAt)||
      worker.jobId!==command.stepId||worker.runId!==run.id||worker.status!=='completed'||worker.exitCode!==0||
      worker.cleanupConfirmed!==true||!(worker.finishedAt>=record.createdAt))return;
    return record.createdAt;
  }catch{return;}
}

function successfulUses(root,run,{steps,commands}){
  const uses=new Map(),byId=new Map(steps.map(step=>[step.id,step]));
  if(byId.size!==steps.length||new Set(commands.map(c=>c.stepId)).size!==commands.length)return uses;
  for(const command of commands){
    const step=byId.get(command.stepId);
    if(!idValid(command.stepId)||step?.tool!=='task_command'||step.originRunId||command.originRunId||
      step.status!=='completed'||step.exitCode!==0||command.status!=='completed'||command.exitCode!==0)continue;
    const legacy=command.programInputs===undefined;
    if(!legacy&&!Array.isArray(command.programInputs))continue;
    const names=commandPrograms(command.command,legacy?command.workdir:command.programWorkdir);
    if(!names.length)continue;
    const started=legacy&&legacyStart(root,run,command);
    for(const name of names){
      const input=command.programInputs?.find(f=>f.path===name);
      if(!input&&!started)continue;
      if(!uses.has(name))uses.set(name,[]);
      uses.get(name).push({stepId:step.id,input,started});
    }
  }
  return uses;
}

/** The caller (SkillStore) verifies the current acceptance decision first. */
export function collectPrograms({task,report,run,root}){
  const e=report?.evidence;
  if(!root||task?.kind!=='agent'||!hasFullFilesystemAccess(task)||task.workspaceMode!=='general'||task.media||
    task.documentResearch||task.candidateReview||task.filmProduction||run?.summaryRecovery||report?.recovery||
    task.status!=='completed'||report?.status!=='completed'||run?.status!=='completed'||
    report.taskId!==task.id||run.taskId!==task.id||task.runId!==run.id||report.runId!==run.id||
    report.assignmentVersion!==(task.assignmentVersion??1)||report.assignmentVersion!==(run.assignmentVersion??1)||
    report.projectId!==task.projectId||run.projectId!==task.projectId||!/^report-[a-f0-9]{64}$/.test(report.id)||
    e?.execution?.status!=='completed'||e.execution.cleanupConfirmed!==true||e.execution.exitCode!==0||
    !Array.isArray(e.steps)||!Array.isArray(e.commands)||!Array.isArray(report.artifacts))return [];
  const {verificationFailed,evidenceChanged}=reportReadiness(report,null,true);
  if(verificationFailed||evidenceChanged)return [];
  const inputs=[...(task.inputSnapshot?.files??[]),...(task.transferInputs??[]),
    ...(task.dependencyInputs??[]).flatMap(input=>input.artifacts??[])];
  const excluded=new Set([...(task.inputFiles??[]),...inputs.map(input=>input.name??input.path)]);
  const inputHashes=new Set(inputs.map(f=>f.sha256));
  const realRoot=realpathSync(root),workspace=join(realRoot,'agents',assignmentWorkspaceId(task.id,task.assignmentVersion),'workspace');
  const uses=successfulUses(realRoot,run,e),files=[];
  let total=0;
  for(const {name,id:artifactId,size,sha256,path,sourcePath,status,sourceStatus} of report.artifacts){
    if(!uses.has(name)||!programNameValid(name)||excluded.has(name)||inputHashes.has(sha256)||
      status!=='available'||sourceStatus&&!['available','unchanged'].includes(sourceStatus)||
      !Number.isSafeInteger(size)||size<1||size>MAX_PROGRAM_BYTES||artifactId!=='artifact-'+digest('file:'+name))continue;
    const archive=join('reports',report.id,'artifacts',artifactId+'-'+basename(name));
    if(path!==join(root,archive)||sourcePath!==join(workspace,name))continue;
    try{
      const archived=readRegular(join(realRoot,archive),size),source=readRegular(sourcePath,size);
      if(!archived||!source||archived.bytes.length!==size||digest(archived.bytes)!==sha256||
        !source.bytes.equals(archived.bytes)||!portable(archived.bytes))continue;
      const stepIds=uses.get(name).filter(({input,started})=>input?
        input.sha256===sha256&&input.size===size:source.mtimeMs<=started).map(use=>use.stepId);
      if(!stepIds.length)continue;
      if(files.length>=MAX_PROGRAM_FILES||(total+=size)>MAX_PROGRAM_TOTAL_BYTES)return [];
      files.push({name,artifactId,size,sha256,stepIds,bytes:archived.bytes});
    }catch{ /* Missing or altered sources cannot contribute to a skill. */ }
  }
  return files;
}

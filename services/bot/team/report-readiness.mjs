import {analysisSupportIds} from './analysis-support.mjs';

// Review snapshots made before the host classified decoded audio still contain
// that file. Recompute its role from the frozen evidence without rewriting it.
export function deliveryArtifacts(report) {
  const files=report.artifacts??[];
  if(!report.evidence?.commandVideos?.length||!files.some(file=>file.deliveryRole==='primary'))return files;
  const analysis=analysisSupportIds(report);
  return files.filter(file=>file.deliveryRole!=='supporting'&&!analysis.has(file.id));
}

// Recognize a complete, bounded dependency query, never a substring of a build
// or test command. Legacy immutable snapshots have the command and stderr tail.
const lookup=/^(?:which|command[ \t]+-v)(?:[ \t]+[\w.+-]+)+$/;
function dependencyProbe(command){
  const {command:text,log}=command;
  const failed=command.status==='failed'&&command.exitCode===1;
  if(!failed&&(command.status!=='completed'||command.exitCode!==0))return false;
  if(typeof text!=='string'||text.length>=16000||/[\r\n]/.test(text)||
    failed&&(command.logMissing||command.logTruncated||typeof log!=='string'))return false;
  const parts=text.split(';').map(part=>part.trim()),last=parts.pop();
  if(!parts.every(part=>part==='pwd'||lookup.test(part)||/^ffprobe(?:[ \t]+-hide_banner)?[ \t]+inputs\/[\p{L}\p{N}_.-]+$/u.test(part)))return false;
  if(lookup.test(last)||!failed&&last==='pwd')return true;
  const query=/^python(?:3(?:\.\d+)?)?[ \t]+-c[ \t]+(['"])import[ \t]+([\w., \t]+)\1$/.exec(last);
  if(!query)return false;
  const modules=query[2].split(',').map(name=>name.trim());
  if(!modules.every(name=>/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(name)))return false;
  if(!failed)return true;
  const missing=/File "<string>", line 1, in <module>\r?\nModuleNotFoundError: No module named '([\w.]+)'\s*$/.exec(log);
  return !!missing&&modules.includes(missing[1]);
}

// Match an entire fail-fast check. A command that only mentions the movie,
// masks a pipeline failure, or runs additional work is not a retry.
const relativeFile=name=>typeof name==='string'&&name.length<=512&&name.split('/').every(part=>/^[\p{L}\p{N}_][\p{L}\p{N}\p{M}.+_-]*$/u.test(part));
function verificationCommand(cmd){
  if(typeof cmd.command!=='string'||cmd.command.length>=16000||cmd.workdir!==cmd.programWorkdir||
    cmd.workdir!=='.'&&!relativeFile(cmd.workdir))return;
  const lines=cmd.command.split('\n').map(line=>line.trim().replace(/[ \t]+/g,' ')).filter(Boolean);
  if(lines.length!==3&&lines.length!==4)return;
  const flags=lines[0],decode=lines[1],check=lines.at(-1);
  if(!/^set -[Eu]*e[Eu]*(?:o pipefail)?$/.test(flags))return;
  const video=/^ffmpeg (?:-hide_banner )?(?:-nostdin )?(?:-v error |-loglevel error )?-xerror -i (['"]?)(\S+?)\1 -map 0:v(?::0)? -map 0:a(?::0)? -f null -$/.exec(decode);
  const run=/^python(?:3(?:\.\d+)?)?(?: -[IBSsu]+)*(?: --)? (['"]?)(\S+?\.py)\1(?: (['"]?)(\S+?)\3)?(?: \| tee (\S+))?$/.exec(check);
  if(!video||!run||!relativeFile(video[2])||!relativeFile(run[2])||
    run[4]&&run[4]!==video[2]||
    run[5]&&(!flags.endsWith('o pipefail')||!relativeFile(run[5])||!/\.(?:txt|log)$/.test(run[5])))return;
  // A read-only MP4 layout query may have already completed before the
  // parser error. Do not accept arbitrary inline Python or skip a failed check.
  const layout=lines.length===4;
  if(layout){
    const query=/^python(?:3(?:\.\d+)?)? -c 'b=open\("([^"]+)","rb"\)\.read\(\);print\(b\.index\(b"moov"\),b\.index\(b"mdat"\)\)'$/.exec(lines[2]);
    if(!query||query[1]!==video[2])return;
  }
  const prefix=cmd.workdir==='.'?'':cmd.workdir+'/';
  return {movie:prefix+video[2],script:prefix+run[2],operand:run[2],check,decode,layout};
}

function workerReceipt(step,cmd,runId){
  if(cmd.logMissing||cmd.logTruncated!==false||typeof cmd.log!=='string'||!cmd.log.trim())return;
  let data;
  try{data=JSON.parse(step.output);}catch{return;}
  if(data?.jobId===cmd.stepId&&data.runId===runId&&data.cleanupConfirmed===true&&
    data.status===cmd.status&&data.exitCode===cmd.exitCode&&!data.truncated&&data.output===cmd.log&&
    typeof data.cwd==='string'&&data.cwd.startsWith('/'))return data;
}

function verificationLog(cmd,check,size){
  let log=cmd.log;
  if(check.layout){
    const offsets=/^(\d+) (\d+)\n/.exec(log);
    if(!offsets||!(+offsets[1]>0&&+offsets[1]<+offsets[2]&&+offsets[2]<size))return;
    log=log.slice(offsets[0].length);
  }
  return log;
}

function editsScript(step,script,path){
  if(step.tool!=='edit')return false;
  if(step.editPath!==undefined)return step.editPath===script;
  // Existing frozen snapshots have only the file tool's receipt.
  return step.output==='The file '+path+' has been updated successfully.'||
    step.output==='The file '+path+' has been updated. All occurrences were successfully replaced.';
}

function verificationRetry(report,positions,failed,retry,primary){
  if(failed.exitCode!==1||retry?.status!=='completed'||retry.exitCode!==0||failed.workdir!==retry.workdir)return false;
  const before=verificationCommand(failed),after=verificationCommand(retry);
  if(!before||!after||before.decode!==after.decode||before.check!==after.check)return false;
  const {steps,commandVideos}=report.evidence;
  const start=positions.get(failed.stepId),end=positions.get(retry.stepId);
  const videos=commandVideos.filter(v=>v.name===before.movie);
  const video=videos[0];
  if(videos.length!==1||!video.audioCodec||!primary.some(f=>f.id===video.artifactId)||positions.get(video.stepId)>=start)return false;
  const error=workerReceipt(steps[start],failed,report.runId),success=workerReceipt(steps[end],retry,report.runId);
  if(!error||!success||error.cwd!==success.cwd)return false;
  const path=error.cwd+'/'+before.operand;
  // Only a top-level parse error in the called script is superseded. An
  // assertion, import failure, failed decode or earlier diagnostic stays open.
  const diagnostic=/^  File "([^"\n]+)", line \d+\n(?:[ \t][^\n]*\n){0,2}(?:SyntaxError|TabError|IndentationError): [^\n]+\n?$/.exec(verificationLog(failed,before,video.size));
  const result=verificationLog(retry,after,video.size);
  if(diagnostic?.[1]!==path||!result?.trim()||/^(?:Traceback \(most recent call last\)|\w*Error:|FAIL(?:ED)?\b)/m.test(result))return false;
  let repaired=false;
  for(const step of steps.slice(start+1,end)){
    if(step.status!=='completed')return false;
    if(['read','grep','glob'].includes(step.tool))continue;
    if(!editsScript(step,before.script,path))return false;
    repaired=true;
  }
  // programInputs is a host observation of a source file that was stable
  // before and after a successful command in this task workspace.
  const source=retry.programInputs?.[0];
  if(!repaired||!Array.isArray(retry.programInputs)||retry.programInputs.length!==1||source?.path!==before.script||
    !Number.isSafeInteger(source.size)||source.size<=0||!/^[a-f0-9]{64}$/.test(source.sha256))return false;
  if(source.skillStepId||before.script.startsWith('skill-work/')){
    const index=positions.get(source.skillStepId),load=steps[index];
    if(!load||index>=start||load.tool!=='skill'||load.status!=='completed'||
      !Array.isArray(load.skillPrograms?.files)||!load.skillPrograms.files.some(file=>file.path===source.path&&
        file.path===load.skillPrograms.directory+'/'+file.name))return false;
  }
  return true;
}

// This is recomputed in the reviewer, at host commit and in the UI. A model
// cannot designate a failed step as covered. observeVideos has independently
// probed and decoded the export and bound its bytes to the producing command.
export function commandRecoveries(report){
  const e=report?.evidence,none={probes:new Set(),verifications:new Map()};
  if(!Array.isArray(e?.commandVideos)||!e.commandVideos.length||e.candidateReview||e.captureIncomplete||report.status!=='completed'||
    !report.taskId||!report.runId||!Number.isInteger(report.assignmentVersion)||
    e.execution?.status!=='completed'||e.execution.exitCode!==0||e.execution.cleanupConfirmed!==true||
    !Array.isArray(e.steps)||!Array.isArray(e.commands)||!e.commands.some(c=>c.status==='failed'))return none;
  const probes=new Set(),verifications=new Map(),successful=new Set(),positions=new Map();
  let probing=true,index=0;
  for(const step of e.steps){
    if(typeof step?.id!=='string'||!/^[\w-]{1,128}$/.test(step.id)||positions.has(step.id)||step.originRunId)return none;
    positions.set(step.id,positions.size);
    if(step.tool!=='task_command'){
      if(!['skill','glob','grep','read'].includes(step.tool))probing=false;
      continue;
    }
    const cmd=e.commands[index++];
    if(!cmd||cmd.stepId!==step.id||cmd.originRunId||cmd.status!==step.status||cmd.exitCode!==step.exitCode)return none;
    if(probing&&dependencyProbe(cmd)){
      if(cmd.status==='failed')probes.add(step.id);
    }
    else{
      probing=false;
      if(cmd.status==='completed'&&cmd.exitCode===0)successful.add(step.id);
    }
  }
  if(index!==e.commands.length)return none;
  const primary=report.artifacts?.filter(file=>file.deliveryRole==='primary');
  if(!primary?.length)return none;
  for(const file of primary){
    const matches=e.commandVideos.filter(v=>v.artifactId===file.id);
    const v=matches[0];
    if(matches.length!==1||!file.id||file.status!=='available'||file.sourceStatus&&!['available','unchanged'].includes(file.sourceStatus)||
      v.taskId!==report.taskId||v.runId!==report.runId||v.assignmentVersion!==report.assignmentVersion||!successful.has(v.stepId)||
      v.name!==file.name||!/\.mp4$/i.test(file.name)||v.sha256!==file.sha256||!/^[a-f0-9]{64}$/.test(v.sha256)||
      v.size!==file.size||!Number.isSafeInteger(v.size)||v.size<=0||!v.videoCodec||!(v.width>0&&v.height>0&&v.duration>0&&Number.isFinite(v.duration)))return none;
  }
  for(const [i,cmd] of e.commands.entries()){
    if(cmd.status==='failed'&&!probes.has(cmd.stepId)&&verificationRetry(report,positions,cmd,e.commands[i+1],primary))
      verifications.set(cmd.stepId,e.commands[i+1].stepId);
  }
  return {probes,verifications};
}

export function recoveredCommandIds(report){
  const {probes,verifications}=commandRecoveries(report);
  return new Set([...probes,...verifications.keys()]);
}

// Frozen reports have read receipts but no arguments. Match only directories
// that share the workbench's root manifest. Desktop and dependencies have
// independent manifests, and a successful read of the root cannot cover them.
const workbenchPackageDirs=['services','services/bot','services/bot/web','services/bot/tests'];
function readRootManifest(output,root){
  const prefix='<path>'+root+'/package.json</path>\n<type>file</type>\n<content>\n';
  if(!output.startsWith(prefix))return false;
  const body=output.slice(prefix.length).split('\n\n',1)[0].split('\n');
  if(!body.every((line,i)=>line.startsWith((i+1)+': ')))return false;
  try{return JSON.parse(body.map(line=>line.slice(line.indexOf(': ')+2)).join('\n'))?.name==='opennova';}
  catch{return false;}
}
export function manifestReadRecoveries(report){
  const e=report?.evidence,gate=e?.candidateReview,found=new Map();
  if(gate?.kind!=='workbench-feature'||gate.status!=='passed'||gate.patchCurrent===false||
    report.status!=='completed'||e.captureIncomplete||e.execution?.cleanupConfirmed!==true||
    e.execution.status!=='completed'||e.execution.exitCode!==0||!report.runId||!report.taskId||
    gate.reportId!==(report.id??report.reportId)||gate.runId!==report.runId||gate.taskId!==report.taskId||
    gate.assignmentVersion!==report.assignmentVersion||!Array.isArray(e.steps)||!Array.isArray(e.commands))return found;
  const root=gate.workspacePath,final=e.commands.at(-1),end=e.steps.findIndex(s=>s.id===gate.stepId);
  if(typeof root!=='string'||!root.startsWith('/')||/["\r\n\0]/.test(root)||end<2||
    !gate.stepId||final?.stepId!==gate.stepId||final.originRunId||final.command!=='opennova verify-feature'||
    final.status!=='completed'||final.exitCode!==0||e.steps[end].tool!=='task_command'||
    e.steps[end].status!=='completed'||e.steps[end].exitCode!==0||
    workerReceipt(e.steps[end],final,report.runId)?.cwd!==root)return found;
  const ids=new Set(),misses=new Set(workbenchPackageDirs.map(dir=>'Error: cannot read "'+root+'/'+dir+'/package.json": not found'));
  let probe;
  for(const [i,step] of e.steps.entries()){
    if(!step.id||ids.has(step.id)||step.originRunId)return new Map();
    ids.add(step.id);
    if(i>=end)continue;
    if(step.tool==='read'&&!step.error&&step.exitCode==null&&typeof step.output==='string'){
      if(step.status==='failed'&&misses.has(step.output)){
        probe=step.id;
        continue;
      }
      if(probe&&step.status==='completed'&&readRootManifest(step.output,root)){
        found.set(probe,step.id);
        probe=undefined;
      }
    }
    if(step.status!=='completed'||!['read','grep','glob'].includes(step.tool))probe=undefined;
  }
  return found;
}

export function unresolvedStep(steps,covered,manifestReads){
  return steps?.some(step=>step.status!=='completed'&&
    !(step.tool==='task_command'&&covered.has(step.id))&&
    !(step.tool==='read'&&manifestReads.has(step.id)));
}

/** Same evidence checks for the whole-run controls in task details and project chat. */
export function reportReadiness(report, review, latest) {
  const evidence=report?.evidence??{},candidate=evidence.candidateReview;
  const {probes,verifications}=commandRecoveries(report);
  const recovered=new Set([...probes,...verifications.keys()]);
  const covered=new Set(candidate?.status==='passed'?candidate.coveredStepIds:recovered);
  const failed=item=>item.status!=='completed'||(candidate||recovered.size||item.exitCode!=null)&&item.exitCode!==0;
  const candidateChanged=candidate&&(candidate.patchCurrent===false||latest&&review?.status==='stale');
  const evidenceChanged=!!report&&(!!candidateChanged||evidence.captureIncomplete||deliveryArtifacts(report).some(file=>file.status!=='available'||file.sourceStatus&&!['available','unchanged'].includes(file.sourceStatus)));
  const manifestReads=manifestReadRecoveries(report);
  const verificationFailed=!!(candidate&&candidate.status!=='passed'||
    (candidate||evidence.commandVideos?.length)&&unresolvedStep(evidence.steps,covered,manifestReads)||
    evidence.execution?.exitCode!=null&&evidence.execution.exitCode!==0||
    evidence.commands?.some(item=>failed(item)&&!covered.has(item.stepId))||evidence.checks?.some(failed));
  return {covered,recovered,verifications,manifestReads,evidenceChanged,verificationFailed};
}

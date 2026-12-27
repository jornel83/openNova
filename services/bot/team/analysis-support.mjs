// Pure so that stored reports, frozen review inputs and the workbench apply
// the same rule. A name is only a cheap prefilter, never sufficient evidence.
const scratch=/^(?:analysis|samples|audio[-_]analysis|analysis[-_]audio|分析音频)\.f(32|64)(?:le)?$/i;
export const isAnalysisCandidate=file=>file?.deliveryRole==null&&scratch.test(file?.name);

const digest=/^[a-f0-9]{64}$/;
const audioInput=/^inputs\/[\p{L}\p{N}_.-]+\.(?:mp3|wav|m4a|aac|flac|ogg|opus|aiff?)$/iu;
const decoder=/^ffmpeg (?:(?:-(?:v|loglevel) error|-(?:y|nostdin|xerror|hide_banner)) )*-i (\S+) (?:-vn )?-f f(32|64)le (\S+)$/;
const available=file=>file?.id&&file.status==='available'&&(!file.sourceStatus||['available','unchanged'].includes(file.sourceStatus))&&
  Number.isSafeInteger(file.size)&&file.size>0&&digest.test(file.sha256);
const linesOf=command=>command.command.trim().split('\n').map(line=>line.trim().replace(/[ \t]+/g,' '));

function measuredDecode(command,file){
  if(command.logTruncated!==false||command.logMissing||typeof command.log!=='string')return;
  const lines=linesOf(command);
  if(!/^set -(?:e|eo pipefail)$/.test(lines[0])||lines.at(-1)!=='wc -c '+file.name)return;
  const match=decoder.exec(lines.at(-2));
  if(!match||!audioInput.test(match[1])||match[3]!==file.name||match[2]!==scratch.exec(file.name)[1]||
    file.size%(Number(match[2])/8)!==0)return;
  const measured=command.log.trim().split('\n').at(-1).trim().split(/\s+/);
  if(measured.length===2&&measured[0]===String(file.size)&&measured[1]===file.name)return match[1];
}

function soundtrack(command,movie){
  for(const line of linesOf(command)){
    const parts=line.split(' | ');
    const render=parts.at(-1);
    if(!render.startsWith('ffmpeg ')||!render.endsWith(' '+movie.name)||/[;&|<>'"$()]/.test(render))continue;
    const tokens=render.split(' '),inputs=tokens.filter((_,i)=>tokens[i-1]==='-i');
    const maps=tokens.filter((_,i)=>tokens[i-1]==='-map');
    const index=inputs.findIndex(input=>audioInput.test(input));
    if(index>=0&&maps.length===2&&maps.includes(index+':a'))return inputs[index];
  }
}

// Only demote the measured analysis copy when the *same input* was subsequently
// muxed into the host-observed sound export. Keep ambiguous and requested data.
export function analysisSupportIds(report){
  const ids=new Set(),files=report?.artifacts,e=report?.evidence,context=report?.taskContext;
  if(!Array.isArray(files)||!files.some(isAnalysisCandidate)||!report.taskId||!report.runId||!Number.isInteger(report.assignmentVersion)||
    report.status!=='completed'||e?.candidateReview||e?.captureIncomplete||e?.execution?.status!=='completed'||
    e.execution.exitCode!==0||e.execution.cleanupConfirmed!==true||!Array.isArray(e.commands)||!Array.isArray(e.steps)||
    !Array.isArray(e.commandVideos)||e.commandVideos.length!==1||context?.truncated||context?.omittedEvents)return ids;
  if(context&&(!Array.isArray(context.events)||context.events.some(event=>event.textTruncated)))return ids;
  const request=[report.goal,report.constraints,report.acceptanceCriteria,...(context?.events??[]).map(event=>event.text)].join('\n');
  if(!/视频|成片|短片|动画|灯光秀|\b(?:mp4|video|animation)\b/i.test(request)||
    /原始音频|音频文件|音频数据|采样数据|分析文件|分析数据|浮点|中间文件|工程文件|全部文件|独立音频|(?:单独|另交|附上|提供|交付).{0,8}音频|\b(?:f(?:32|64)(?:le)?|pcm|float(?:32|64)?|raw audio|audio files?|analysis files?|all files|samples)\b/i.test(request))return ids;
  const [video]=e.commandVideos,primary=files.filter(f=>f.deliveryRole==='primary'),[movie]=primary;
  if(primary.length!==1||!available(movie)||video?.artifactId!==movie.id||video.taskId!==report.taskId||video.runId!==report.runId||
    video.assignmentVersion!==report.assignmentVersion||video.name!==movie.name||!/\.mp4$/i.test(movie.name)||
    !(video.width>0&&video.height>0&&video.duration>0&&Number.isFinite(video.duration))||
    video.size!==movie.size||video.sha256!==movie.sha256||!video.audioCodec||!video.videoCodec)return ids;
  const steps=e.steps.filter(s=>s.tool==='task_command');
  const valid=(command,index)=>command.stepId&&steps[index]?.id===command.stepId&&!command.originRunId&&!steps[index].originRunId&&
    command.status==='completed'&&steps[index].status==='completed'&&command.exitCode===0&&steps[index].exitCode===0&&
    command.workdir==='.'&&(command.programWorkdir??'.')==='.'&&typeof command.command==='string'&&command.command.length<16000;
  const exportIndex=e.commands.findIndex(c=>c.stepId===video.stepId);
  if(exportIndex<1||steps.length!==e.commands.length||!valid(e.commands[exportIndex],exportIndex))return ids;
  const input=soundtrack(e.commands[exportIndex],movie);
  if(!input)return ids;
  for(const file of files.filter(isAnalysisCandidate)){
    if(!available(file)||request.toLowerCase().includes(file.name.toLowerCase())||
      files.some(other=>other!==file&&(other.name===file.name||other.id===file.id)))continue;
    for(let i=0;i<exportIndex;i++){
      const command=e.commands[i];
      if(valid(command,i)&&input===measuredDecode(command,file))ids.add(file.id);
    }
  }
  return ids;
}

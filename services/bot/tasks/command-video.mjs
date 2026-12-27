/** Independently observe exports by ordinary commands in a private general workspace. */
import {spawnSync} from 'node:child_process';
import {lstatSync,realpathSync,readdirSync} from 'node:fs';
import {join,relative,extname,basename} from 'node:path';
import {hasFullFilesystemAccess} from './execution.mjs';
import {readJson} from './agent-files.mjs';
import {signature,fileHash} from './artifact-hash.mjs';

const eligible=t=>t.workspaceMode==='general'&&hasFullFilesystemAccess(t)&&!t.media&&!t.documentResearch&&!t.filmProduction&&!t.candidateReview&&!t.summaryRecovery;
const bin=name=>process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,name):name;
const mp4=name=>extname(name).toLowerCase()==='.mp4';
const maxBytes=512*1024*1024;

// Scanning metadata only keeps repeated checks cheap. Never walk a link, staged input,
// hidden directory or dependency tree. A bounded scan can miss an export, never grant one.
function candidates(config){
  if(!eligible(config))return;
  try{
    const root=config.workspace;
    if(realpathSync(root)!==root||root!==join(realpathSync(config.agentHome),'workspace'))return;
    const files=new Map(),pending=[root];let remaining=8192;
    for(const dir of pending){
      if(realpathSync(dir)!==dir)continue;
      for(const entry of readdirSync(dir,{withFileTypes:true})){
        if(--remaining<0)return files;
        if(entry.name.startsWith('.')||entry.isSymbolicLink()||['node_modules','__pycache__'].includes(entry.name))continue;
        const path=join(dir,entry.name),name=relative(root,path);
        if(entry.isDirectory()&&name.split('/').length<6)pending.push(path);
        if(!entry.isFile()||!mp4(name)||config.inputFiles?.includes(name)||config.transferInputs?.some(f=>f.name===name))continue;
        const stat=lstatSync(path);
        if(stat.isFile()&&stat.nlink===1&&stat.size>0&&stat.size<=maxBytes&&realpathSync(path)===path)
          files.set(path,{name,size:stat.size,signature:signature(stat)});
      }
    }
    return files;
  }catch{return;}
}

// Compare bytes as well as timestamps. A touch or chmod of an older export
// cannot make it this command's output. Cache only within the current agent.
const knownVersions=new WeakMap();
export function videoBaseline(config){
  const files=candidates(config);
  if(!files)return;
  const previous=knownVersions.get(config);
  let budget=2*maxBytes;
  for(const [path,file] of files){
    const old=previous?.get(path);
    if(old?.signature===file.signature)file.sha256=old.sha256;
    else if(file.size<=budget){
      budget-=file.size;
      try{file.sha256=fileHash(path);}catch{ /* Unknown baseline cannot prove a same-size change. */ }
    }
  }
  knownVersions.set(config,files);
  return files;
}

function inspectVideo(path){
  const options={encoding:'utf8',timeout:5000,maxBuffer:128*1024};
  const local=['-v','error','-protocol_whitelist','file','-format_whitelist','mov'];
  const result=spawnSync(bin('ffprobe'),[...local,'-show_entries',
    'stream=index,codec_type,codec_name,width,height,duration:stream_disposition=attached_pic:format=duration','-of','json',path],options);
  if(result.status!==0)return;
  const {streams,format}=JSON.parse(result.stdout);
  const video=streams.find(s=>s.codec_type==='video'&&!s.disposition?.attached_pic);
  const duration=Number(video?.duration??format?.duration);
  if(!video?.codec_name||!(video.width>0&&video.height>0&&duration>0&&Number.isFinite(duration)))return;
  const sample=spawnSync(bin('ffmpeg'),['-nostdin','-xerror',...local,'-i',path,'-map','0:'+video.index,'-frames:v','1','-f','null','-'],options);
  if(sample.status!==0)return;
  return {duration,width:video.width,height:video.height,videoCodec:video.codec_name,audioCodec:streams.find(s=>s.codec_type==='audio')?.codec_name};
}

// Runs in the agent process after the command's entire process group has exited.
// A later command re-exporting the same path produces a fresh receipt.
export function observeVideos(config,before,worker){
  if(!before||worker.status!=='completed'||worker.exitCode!==0||!worker.cleanupConfirmed||worker.runId!==config.runId)return [];
  const exports=[];let budget=2*maxBytes,probes=0;
  for(const [path,file] of candidates(config)??[]){
    if(before.get(path)?.signature===file.signature||file.size>budget)continue;
    if(++probes>8)break;
    try{
      const metadata=inspectVideo(path);
      if(!metadata)continue;
      budget-=file.size;
      const sha256=fileHash(path),old=before.get(path);
      if(old?.size===file.size&&(!old.sha256||old.sha256===sha256))continue;
      if(signature(lstatSync(path))!==file.signature||realpathSync(path)!==path)continue;
      exports.push({...file,...metadata,sha256,taskId:config.taskId,runId:config.runId,stepId:worker.jobId,assignmentVersion:config.assignmentVersion??1});
    }catch{ /* Invalid or changing files retain ordinary reporting rules. */ }
  }
  return exports;
}

export function commandVideos({task,run,job,jobDir,workspace,agentHome,steps}){
  const files=new Map();
  if(task.kind!=='agent'||!eligible(task)||run.summaryRecovery||job.status!=='completed'||!job.cleanupConfirmed||
    workspace?.kind!=='general'||!steps.some(step=>step.videoExports?.length))return files;
  const actual=candidates({...task,workspace:workspace.path,agentHome});
  if(!actual)return files;
  for(const step of steps){
    if(step.tool!=='task_command'||step.status!=='completed'||step.exitCode!==0||step.taskId!==task.id||step.runId!==run.id||
      !/^[\w-]+$/.test(step.id)||!Array.isArray(step.videoExports))continue;
    const worker=readJson(join(jobDir,'commands',step.id,'result.json'));
    if(worker?.jobId!==step.id||worker.runId!==run.id||worker.status!=='completed'||worker.exitCode!==0||!worker.cleanupConfirmed)continue;
    for(const file of step.videoExports){
      if(file?.taskId!==task.id||file.runId!==run.id||file.assignmentVersion!==(task.assignmentVersion??1)||file.stepId!==step.id||
        typeof file.name!=='string'||!mp4(file.name)||!file.videoCodec||!(file.duration>0&&file.width>0&&file.height>0)||!/^[a-f0-9]{64}$/.test(file.sha256??''))continue;
      const path=join(workspace.path,file.name),current=actual.get(path);
      if(current?.name===file.name&&current.signature===file.signature&&current.size===file.size)files.set(path,file);
    }
  }
  return files;
}

// Do not drop explicitly requested source, data or still images from acceptance.
export function videoSupport(task,run,name){
  const request=[task.goal,task.constraints,task.acceptanceCriteria,run.instruction].join('\n');
  if(!/视频|成片|动画|短片|灯光|可视化|影像|音乐|媒体|\b(mp4|mv|video|animation|visuali[sz]ation)\b/i.test(request))return false;
  if(/源码|源代码|源文件|工程文件|脚本文件|程序文件|完整代码|可执行文件|(?:交付|提供|给我|附上|提交|写一个)[^。；，\n]{0,12}(代码|程序|脚本)|代码.{0,5}(交付|给我)|source code|(?:deliver|include|provide|write).{0,15}(script|code|program)/i.test(request))return false;
  if((extname(name)&&request.includes(name))||task.inputFiles?.includes(name))return false;
  if(/\.(png|jpe?g|webp)$/i.test(name))return !/封面|截图|图片|海报|关键帧|剧照|poster|screenshot|thumbnail/i.test(request);
  if(/\.(txt|csv|json|log|tsv)$/i.test(name))return !/文档|报告文件|数据文件|表格|时间码|字幕|歌词|\b(txt|csv|json|tsv)\b/i.test(request);
  return !extname(name)||/\.(py|pyc|cpp|c|cc|cxx|h|hpp|o|rs|swift|metal|glsl|frag|vert|sh|js|mjs|ts|html|css|bin|dat|npy|npz|raw|pcm|wav)$/i.test(name);
}

// A silent render or preview is optional only beside one unambiguous sound export.
export function intermediateVideos(task,run,local){
  if(local.size<2)return [];
  const request=[task.goal,task.constraints,task.acceptanceCriteria,run.instruction].join('\n');
  if(/样片|试片|预览|无声|静音|临时|分别|各一|多[个版种条份]|[两二三四五六七八九2-9][个种份套条版]|preview|silent|versions|variants|draft|both|multiple/i.test(request))return [];
  const files=[...local.values()];
  const draft=file=>/(?:^|[-_. ])(?:preview|silent)(?:[-_. ]|$)|临时|无声/i.test(basename(file.name));
  const final=files.filter(file=>!draft(file));
  if(final.length!==1||!final[0].audioCodec)return [];
  return files.filter(file=>draft(file)&&!request.includes(basename(file.name))).map(file=>file.name);
}

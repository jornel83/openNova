/** Private, resumable H3, HappyWan and Seedance jobs. Only the host supplies providers, IDs and directories. */
import {execFile} from 'node:child_process';
import {randomInt,randomUUID} from 'node:crypto';
import {constants,copyFileSync,linkSync,lstatSync,mkdirSync,readFileSync,realpathSync,unlinkSync} from 'node:fs';
import {dirname,extname,isAbsolute,join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {isDeepStrictEqual,promisify} from 'node:util';
import {ROOT} from '../../runtime/sources.mjs';
import {bailianCredentials} from '../images/ark-credentials.mjs';
import {sparkVeda,happywan} from '../aesthetic-video-models.mjs';
import {checkedMediaFile,complete,projectPath} from '../images/generator.mjs';
import {hasSparkImageJob,sparkImageModel} from '../images/providers.mjs';
import {inspectStill} from '../images/ai-edit-files.mjs';
import {validSparkSource} from '../images/ai-edit-spec.mjs';
import {h3AdditionalReference,h3Capabilities,h3Mode,h3ReceiptMatches,sameRatio} from '../images/h3-native.mjs';
import {sparkH3Image} from '../images/spark-api.mjs';
import {runImageGenerator} from '../images/runner.mjs';
import {imageRuntimeEnv} from '../images/runtime.mjs';
import {archiveBundle,captureBundle,digest} from '../skills/bundle.mjs';
import {createVideoTransport,SEEDANCE_2_5_MODEL as seedanceModel} from '../skills/video.mjs';
import {arkSubmissionRejection} from '../skills/video-submission.mjs';
import {sparkErrors} from '../spark-messages.mjs';
import {fileHash} from '../tasks/artifact-hash.mjs';
import {productionPrompt} from './short-video-script.mjs';
import {readFilmReceipt} from '../tasks/film-production.mjs';

const MB=1024*1024;
const exec=promisify(execFile);
const active=new Set();
const entry=path=>lstatSync(path,{throwIfNoEntry:false});
const videoId=id=>typeof id==='string'&&/^veda_[a-f0-9]{32}$/.test(id);
const sha=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const reasons=new Set(['bailian_credentials_unavailable','happywan_submit_unconfirmed','happywan_credentials',
  'video_credentials_unavailable','seedance_credentials','seedance_submit_unconfirmed','seedance_first_frame','seedance_reference_rejected',
  'happywan_upload','happywan_workspace','happywan_download','happywan_invalid_task','happywan_invalid_response',
  ...Object.keys(sparkErrors),'spark_veda_oom','spark_veda_killed','video_receipt_invalid',
  'spark_image_submit_unconfirmed','spark_image_status_unavailable','spark_image_download_pending',
  'spark_image_generation_failed','spark_image_output_empty','image_recovery_not_submitted',
  'image_python_unavailable','image_executor_unavailable','image_runtime_incompatible',
  'spark_frame_size','spark_frame_result','spark_image_capabilities_unavailable',
  'invalid_spark_image_reference_count','invalid_host_context','invalid_image_executor_snapshot',
  'invalid_image_file','invalid_project_media_path','image_file_changed','invalid_veda_memory']);
const fault=(status,reason)=>{
  const code='short_video_media_'+status;
  // Keep subprocess output, credentials and paths out of errors.
  const details=reasons.has(reason)?{reason}:{};
  return Object.assign(Error(code),{code,...details});
};
function check(ok,code='changed'){
  if(!ok)throw fault(code);
}
function checked(path,proof){
  const f=entry(path);
  check(f?.isFile()&&realpathSync(path)===path&&f.size>0&&f.size===proof.bytes&&
    sha(proof.sha256)&&fileHash(path)===proof.sha256);
}
function privateDir(path,create){
  if(create)mkdirSync(path,{mode:0o700});
  const stat=entry(path);
  check(stat?.isDirectory()&&realpathSync(path)===path&&stat.uid===process.getuid()&&!(stat.mode&0o077));
}
function validate({workspace,output,kind,references,prompt,ratio,seconds,onReceipt,method,quality,cloud,ark,firstFrame}){
  check(isAbsolute(workspace)&&realpathSync(workspace)===workspace&&isAbsolute(output)&&
    projectPath(workspace,output)===output&&realpathSync(dirname(output))===dirname(output)&&
    (method==='h3'||cloud&&kind==='video'&&[720,1080].includes(quality))&&
    ['image','video'].includes(kind)&&extname(output)===(kind==='image'?'.png':'.mp4')&&
    typeof prompt==='string'&&prompt.trim()&&prompt.isWellFormed()&&!prompt.includes('\0')&&prompt.length<=(cloud&&!ark?25000:30000)&&
    ['9:16','16:9'].includes(ratio)&&typeof onReceipt==='function'&&
    (kind==='image'||Number.isFinite(seconds)&&seconds>=1&&seconds<=15)&&
    Array.isArray(references)&&references.length<=16&&references.every(path=>
      isAbsolute(path)&&projectPath(workspace,path)===path&&/\.(jpe?g|png|webp)$/i.test(path)),'invalid');
  if(ark&&firstFrame!==undefined&&(typeof firstFrame!=='boolean'||firstFrame&&references.length!==1))
    throw fault('invalid','seedance_first_frame');
}
function freeze(references,files,cloud){
  let bytes=0;
  return references.map((path,index)=>{
    const source=checkedMediaFile(path,(cloud?30:index?8:20)*MB);
    bytes+=source.version.size;
    check(bytes<=64*MB,'invalid');
    copyFileSync(path,files[index],constants.COPYFILE_EXCL);
    checked(files[index],{bytes:source.version.size,sha256:source.sha256});
    return source.sha256;
  });
}
// Stage on the project volume, then link without overwriting a file or symlink.
function publish(source,output,proof){
  if(entry(output)){checked(output,proof);return;}
  checked(source,proof);
  const tmp=output+'.'+randomUUID()+'.tmp';
  copyFileSync(source,tmp,constants.COPYFILE_EXCL);
  try{checked(tmp,proof);linkSync(tmp,output);}
  finally{unlinkSync(tmp);}
  checked(output,proof);
}
const imageSize=ratio=>ratio==='9:16'?{width:864,height:1536}:{width:1536,height:864};
const imageRunner=ctx=>ctx.runImage??runImageGenerator;
function imageSnapshot(ctx){
  if(ctx.runImage)return ctx.snapshot;
  return ctx.snapshot??=archiveBundle(ctx.home,captureBundle(join(ROOT,'skills/image-production'),
    {root:ROOT,source:'bundled'}));
}
function imageContext(ctx,id,paths,hashes){
  return {operationId:id,workspace:ctx.dir,stateDir:join(ctx.home,'image-generations'),
    binding:{projectId:ctx.projectId,requestId:ctx.job.requestId},
    expectedReferenceHashes:Object.fromEntries(paths.map((p,i)=>[p,hashes[i]]))};
}
// A new H3 frame uses one verified native canvas. A frozen request never
// consults the current deployment and never changes its operation ID.
async function frameSizes(ctx){
  try{
    // An implicit first frame is a separate paid operation. Do not start
    // one without both grants. Existing image receipts bypass this path.
    const capabilities=await (ctx.readH3Image??sparkH3Image)(ctx.home,{signal:ctx.signal,requireVideo:ctx.kind==='video'});
    const mode=h3Mode(ctx.files.length),[w,h]=ctx.ratio.split(':').map(Number);
    const sizes=h3Capabilities(capabilities)?.[mode].filter(size=>sameRatio(w,h,size));
    if(sizes?.length)return sizes;
  }catch(error){
    ctx.signal.throwIfAborted();
    if(Object.hasOwn(sparkErrors,error.message))throw fault('invalid',error.message);
    throw fault('invalid','spark_image_capabilities_unavailable');
  }
  throw fault('invalid','spark_frame_size');
}
async function nativeFrame(ctx){
  let sizes=await frameSizes(ctx);
  for(const [i,path] of ctx.files.entries()){
    check(realpathSync(path)===path&&fileHash(path)===ctx.job.hashes[i]);
    let image;
    try{
      image=await inspectStill(readFileSync(path,{flag:constants.O_RDONLY|constants.O_NOFOLLOW}),ctx.signal);
    }catch{
      ctx.signal.throwIfAborted();
      throw fault('invalid','spark_frame_size');
    }
    if(!validSparkSource(image))throw fault('invalid','spark_frame_size');
    sizes=sizes.filter(size=>i?h3AdditionalReference(image.width,image.height,size):sameRatio(image.width,image.height,size));
    if(!sizes.length)throw fault('invalid','spark_frame_size');
  }
  return sizes[0];
}

async function generateFrame(ctx,frame){
  const {job,files,ratio,kind,prompt,signal,save,home,wait}=ctx;
  const edit=files.length>0;
  if(job.image?.artifact){
    checked(frame,job.image.artifact);
    return job.image.artifact;
  }
  const snapshot=imageSnapshot(ctx);
  let recoverOnly=!!job.image;
  if(!job.image){
    const size=await nativeFrame(ctx);
    if(!(await frameSizes(ctx)).includes(size))throw fault('invalid','spark_frame_size');
    signal.throwIfAborted();
    job.image={operationId:job.id+'-image',seed:randomInt(1,2147483645),size};
    save(kind==='video'?'first_frame':'image');
  }
  const operation=job.image;
  const legacy=operation.size===undefined;
  const [x,y]=ratio.split(':').map(Number);
  if(!legacy)check(sameRatio(x,y,operation.size));
  const native=legacy&&!edit?join(ctx.dir,'square.png'):frame;
  const [width,height]=(operation.size??'').split('x').map(Number);
  const size=legacy?imageSize(ratio):{width,height};
  const context=imageContext(ctx,operation.operationId,files,job.hashes);
  if(edit)Object.assign(context,{sparkEditFrame:true,sparkSeed:operation.seed});
  const framing=legacy?'最终画幅 '+ratio+'，主体及关键细节放在中心取景范围内，画面自然延伸至边缘，不加边框。':
    '最终画幅 '+ratio+'，保留完整构图与画面边缘细节。';
  const guide=kind==='video'?'将以下各张参考图按镜头要求合为一张连续构图的起始画面，保留各角色身份与场景，不做拼贴、字幕或分格。只表现动作开始时的一瞬间。':'';
  const labels=files.map((_,i)=>'图'+(i+1)+' = <Picture '+(i+1)+'>').join('，');
  // Images, including implicit H3 first frames, must never receive the voice script.
  const visual=job.cleanPrompts?productionPrompt(prompt,'image'):prompt;
  const args={mode:edit?'edit':'create',model:sparkImageModel,provider:'spark',references:files,
    prompt:[guide,labels,visual,framing].filter(Boolean).join('\n'),outputPath:native,
    size:operation.size??(edit&&ratio==='9:16'?'864x1536':'2048x2048'),...(edit?size:{})};
  const envelope={tool:'image_generate',arguments:args,context};
  for(;;){
    signal.throwIfAborted();
    const r=await imageRunner(ctx)(envelope,{signal,home,snapshot,recoverOnly});
    check(r?.operationId===context.operationId&&r.tool===envelope.tool&&
      r.binding?.projectId===ctx.projectId&&r.binding.requestId===job.requestId);
    const g=r.generation,reason=r.error?.code;
    if(hasSparkImageJob(g)){
      check(!operation.taskId||operation.taskId===g.taskId);
      if(!operation.taskId){operation.taskId=g.taskId;save(job.phase);}
    }
    if(['failed','cancelled'].includes(r.status)&&['not_submitted','failed','cancelled'].includes(g?.status))
      throw fault('failed',reason);
    if(r.status==='unknown'||!hasSparkImageJob(g))throw fault('unconfirmed',reason);
    if(r.status==='completed'){
      if(g.frameIntegrity==='empty')throw fault('failed','spark_image_output_empty');
      const {artifact:a}=complete({id:operation.operationId,...context.binding,workspace:ctx.dir,targetPath:native},r);
      if(a.width!==size.width||a.height!==size.height||!legacy&&!h3ReceiptMatches(r,operation.size)||native!==frame){
        // A retrieved legacy square cannot be cropped into a portrait. Keep
        // the original file and receipt, but do not start a video from it.
        throw fault('changed','spark_frame_result');
      }
      operation.artifact={sha256:a.sha256,bytes:a.bytes,...size};
      save('frame_ready');
      return operation.artifact;
    }
    if(r.status!=='pending'||reason)throw fault(reason==='spark_image_submit_unconfirmed'?'unconfirmed':'pending',reason);
    recoverOnly=true;
    await wait();
  }
}

function recoverVideo({job,dir,prompt,seconds,ratio},frame){
  const path=join(dir,'task.json');
  if(!entry(path))return;
  const {value:task}=readFilmReceipt(path);
  const video=job.video;
  check(videoId(task.id)&&task.provider===sparkVeda.id&&(!video.taskId||video.taskId===task.id));
  video.taskId=task.id;
  // Resume an incomplete first-frame transfer only under an explicit
  // recovery call. An ambiguous generation PUT is handled by lookup only.
  if(frame&&task.status==='submission_not_confirmed'&&task.not_accepted===false&&
      task.error_code==='spark_upload_interrupted'){
    const {value:config,sha256}=readFilmReceipt(join(dir,'config.json'));
    check(config.model===sparkVeda.id&&config.prompt===prompt&&config.seed===video.seed&&config.ratio===ratio&&
      config.duration===Math.max(4,Math.ceil(seconds))&&config.first_frame_path===frame&&
      realpathSync(frame)===frame&&fileHash(frame)===video.frameHash);
    return {taskId:task.id,configSha256:sha256,frameSha256:video.frameHash};
  }
}
// Validate the upright frame locally. H3 requires an exact ratio. Keep
// Ark’s existing ratio tolerance. Only WebP and rotated images need a new PNG.
const frameProgram=String.raw`
import sys, warnings
from PIL import Image, ImageOps
warnings.simplefilter('error', Image.DecompressionBombWarning)
source, target, ratio, mode = sys.argv[1:]
with Image.open(source, formats=['PNG', 'JPEG', 'WEBP']) as im:
    orientation = im.getexif().get(274, 1)
    if getattr(im, 'is_animated', False) or orientation not in range(1, 9):
        raise ValueError()
    im.load()
    upright = ImageOps.exif_transpose(im) if orientation != 1 else im
    w, h = map(int, ratio.split(':'))
    if mode == 'h3' and upright.width * h != upright.height * w:
        raise ValueError()
    if abs(upright.width * h / (upright.height * w) - 1) > .01:
        raise ValueError()
    if im.format == 'WEBP' or upright is not im:
        with open(target, 'xb') as out:
            upright.convert('RGB').save(out, format='PNG')
`;
async function prepareFirstFrame({files,dir,ratio,signal},mode){
  const frame=join(dir,'frame.png');
  try{
    await exec(process.env.OPENNOVA_IMAGE_PYTHON||process.env.OPENNOVA_PYTHON||'python3',
      ['-I','-B','-c',frameProgram,files[0],frame,ratio,mode],
      {cwd:dir,env:imageRuntimeEnv({credentials:false}),signal,timeout:20000,maxBuffer:8192});
    return entry(frame)?{frameHash:checkedMediaFile(frame,30*MB).sha256}:{};
  }catch{
    signal.throwIfAborted();
    throw fault('invalid',mode==='h3'?'spark_frame_size':'seedance_first_frame');
  }
}
// Both cloud providers assign IDs remotely. A missing acknowledgement can only be
// reconciled from the executor journal. Never create a second cloud POST.
const cloudId=id=>typeof id==='string'&&/^(?!sk-)[\w-]{1,128}$/.test(id);
function checkArkTask(ctx,task,config){
  const {dir,job:{video}}=ctx;
  // Ark's initial task.json has only id/status. The CLI writes the exact
  // request to config.json and pins its id in generate.json after the POST.
  check((task.provider===undefined||task.provider==='ark')&&(task.model===undefined||task.model===seedanceModel)&&
    !Object.hasOwn(task,'workspace_id')&&!task.id.startsWith('veda_'));
  const {value:saved}=readFilmReceipt(join(dir,'config.json'));
  const {value:journal}=readFilmReceipt(join(dir,'generate.json'));
  check(isDeepStrictEqual(saved,{reference_images:[],...config})&&journal.filename==='video.mp4'&&
    (!journal.task_id||journal.task_id===task.id)&&sha(journal.fingerprint)&&
    (!video.fingerprint||video.fingerprint===journal.fingerprint));
  video.fingerprint=journal.fingerprint;
}
function checkCloudTask(ctx,credential,config){
  const {dir,job:{video}}=ctx;
  const path=join(dir,'task.json');
  if(!entry(path)){
    // Real queries must use the pinned local workspace, model and task.
    if((!ctx.runVideo||video.fingerprint)&&video.taskId)throw fault('changed','video_receipt_invalid');
    return;
  }
  const {value:task}=readFilmReceipt(path);
  if(!task?.id)throw fault('unconfirmed',ctx.ark?arkError(task?.error)??'seedance_submit_unconfirmed':'happywan_submit_unconfirmed');
  check(cloudId(task.id)&&!task.id.includes(credential)&&(!video.taskId||video.taskId===task.id));
  if(ctx.ark){
    checkArkTask(ctx,task,config);
    video.taskId=task.id;
    return;
  }
  check(task.provider==='bailian'&&task.model===happywan.id&&
    typeof task.workspace_id==='string'&&/^(ws-[A-Za-z0-9]{16}|llm-[A-Za-z0-9]{1,59})$/.test(task.workspace_id));
  const workspaceHash=digest(task.workspace_id);
  check(!video.workspaceHash||video.workspaceHash===workspaceHash);
  Object.assign(video,{taskId:task.id,workspaceHash});
}
function arkError(reason){
  if(typeof reason==='string'&&/^(?:HTTP (?:401|403):|Set ARK_API_KEY\b|seedance_credentials$)/.test(reason))
    return 'seedance_credentials';
}
async function cloudCredential(ctx){
  try{
    // Only the host can inject the video key. Never use the image key or
    // fall back to a different provider, even when polling an old receipt.
    const value=ctx.ark?await ctx.arkCredential?.():ctx.bailianCredential?await ctx.bailianCredential():
      ctx.runVideo?null:bailianCredentials(ctx.home).read();
    if(typeof value==='string'&&/^[!-~]+$/.test(value))return value;
  }catch{/* The credential store's diagnostics stay private. */}
  throw fault(ctx.job.video?'pending':'failed',ctx.ark?'video_credentials_unavailable':'bailian_credentials_unavailable');
}
function cloudConfig({files,prompt,ratio,quality,ark,firstFrame,job,dir},duration){
  const settings={prompt,ratio,resolution:quality+'p',duration,generate_audio:true,watermark:false};
  if(ark){
    const source=firstFrame?{first_frame_path:job.video.frameHash?join(dir,'frame.png'):files[0],ratio:'adaptive'}:
      files.length?{reference_images:files}:{};
    return {model:seedanceModel,...settings,...source};
  }
  const source=files.length>1?{reference_task_type:'reference',reference_images:files}:
    files.length?{first_frame_path:files[0]}:{};
  return {model:happywan.id,...settings,...source};
}
function clipProof(result,path,ctx,duration){
  const {ratio,cloud,quality,ark}=ctx;
  const side=cloud?quality:576,long=side*16/9;
  const [width,height]=ratio==='9:16'?[side,long]:[long,side];
  const m=result.metadata;
  check(result.path===path&&Number.isFinite(m?.duration));
  // Adaptive output can be aligned to encoder blocks. Do not accept a
  // different resolution class, a swapped orientation or a different crop.
  if(ark)check(Number.isInteger(m.width)&&Number.isInteger(m.height)&&
    Math.abs(m.width/width-1)<=.03&&Math.abs(m.height/height-1)<=.03&&
    Math.abs(m.width*height/(m.height*width)-1)<=.03);
  else check(m.width===width&&m.height===height);
  // Allow up to one frame of mux timing variance on cloud clips. The final cut
  // uses the planned duration and the local composer's frame clock.
  if(cloud)check(Number.isFinite(m.fps)&&m.fps>0&&Math.abs(m.duration-duration)<=1/m.fps+0.002);
  else check(m.fps===24&&Math.abs(m.duration-duration)<=0.002);
  const proof={sha256:result.sha256,bytes:result.size_bytes,width:m.width,height:m.height,duration};
  checked(path,proof);
  return proof;
}
async function generateClip(ctx,frame,path){
  const {home,job,dir,prompt,ratio,seconds,signal,save,wait,cloud,ark}=ctx;
  const duration=Math.max(cloud&&!ark?2:4,Math.ceil(seconds));
  const provider=ark?'ark':cloud?'bailian':sparkVeda.id;
  const validId=cloud?cloudId:videoId;
  const unknown=ark?'seedance_submit_unconfirmed':cloud?'happywan_submit_unconfirmed':'spark_submit_unconfirmed';
  const fresh=!job.video;
  let uploadResume;
  let credential=cloud?await cloudCredential(ctx):'';
  signal.throwIfAborted();
  if(fresh){
    check(!entry(join(dir,'generate.json'))&&!entry(join(dir,'task.json'))&&!entry(join(dir,'dispatch')),'unconfirmed');
    if(cloud)check(!prompt.includes(credential),'invalid');
    const prepared=ark&&ctx.firstFrame?await prepareFirstFrame(ctx,'ark'):{};
    // No video reservation exists until the exact first frame has passed the
    // host's local check. The frame receipt can still be recovered or retired.
    const first=cloud?(ark?ctx.firstFrame:ctx.files.length===1)?
      (prepared.frameHash?join(dir,'frame.png'):ctx.files[0]):null:frame;
    if(first&&ctx.checkFrame){
      const hash=prepared.frameHash??job.image?.artifact?.sha256??fileHash(first);
      await ctx.checkFrame(first);
      check(realpathSync(first)===first&&fileHash(first)===hash);
    }
    signal.throwIfAborted();
    job.video=cloud?{model:ark?seedanceModel:happywan.id,...prepared}:
      {seed:randomInt(1,2147483645),...(frame?{frameHash:fileHash(frame)}:{}),
        ...(!job.image&&frame===join(dir,'frame.png')&&{convertedInput:true})};
    job.video.cleanPrompts=true;
    save('video');
    signal.throwIfAborted();
    // Also reserve on disk. The CLI owns task.json and generate.json. Never
    // pass config on a second invocation, even with an older host receipt.
    mkdirSync(join(dir,'dispatch'),{mode:0o700});
  }
  const video=job.video;
  const config=cloud?cloudConfig(ctx,duration):
    {model:sparkVeda.id,prompt,duration,ratio,seed:video.seed,...(frame?{first_frame_path:frame}:{})};
  if(!fresh){
    if(cloud)checkCloudTask(ctx,credential,config);
    else{
      const pinned=recoverVideo(ctx,frame);
      // An interrupted legacy transfer has not submitted a video yet. Poll
      // the old task only: do not upload an uninspected frame or dirty prompt.
      if(video.cleanPrompts)uploadResume=pinned;
    }
    if(!validId(video.taskId))throw fault('unconfirmed',unknown);
    save('video');
  }
  video.submissionAt??=Date.now();
  const runVideo=ctx.runVideo??createVideoTransport({home,pinSpark:()=>save('video')});
  for(;;){
    signal.throwIfAborted();
    if(cloud&&!video.taskId){
      ctx.files.forEach((p,i)=>check(realpathSync(p)===p&&fileHash(p)===job.hashes[i]));
      if(ark){
        if(video.frameHash)check(checkedMediaFile(config.first_frame_path,30*MB).sha256===video.frameHash);
        // readFilmReceipt bounds JSON to 64 KiB. Never launch a request we
        // could not authenticate again after a lost acknowledgement.
        if(Buffer.byteLength(JSON.stringify({reference_images:[],...config},null,2))>65536)throw fault('failed');
      }
    }
    const args={output_dir:dir,filename:'video.mp4',timeout_seconds:0,
      ...(video.taskId?{task_id:video.taskId}:{config})};
    let result;
    try{
      result=await runVideo({name:'video_generate',args,workspace:dir,home,signal,provider,
        spark:!cloud,...(cloud?{credential}:{record:video,uploadResume})});
    }catch(error){
      const reason=(ark?arkError(error.message):undefined)??error.resumeCode??error.message;
      if(error.beforeSubmit&&!video.taskId)throw fault('failed',reason);
      if(!video.taskId){
        if(cloud)checkCloudTask(ctx,credential,config);
        else recoverVideo(ctx,frame);
        if(video.taskId)save('video');
      }
      throw fault(video.taskId&&reason!==unknown?'pending':'unconfirmed',
        ark&&!video.taskId&&!reasons.has(reason)?unknown:reason);
    }
    uploadResume=undefined;
    if(ark&&arkSubmissionRejection(result,{provider,outputDir:dir,remoteTaskId:video.taskId}))
      throw fault('failed','seedance_reference_rejected');
    check(validId(result?.task_id)&&(!cloud||!result.task_id.includes(credential))&&
      (!ark||!result.task_id.startsWith('veda_'))&&
      (!video.taskId||video.taskId===result.task_id)&&(!result.output_dir||result.output_dir===dir),'unconfirmed');
    if(!video.taskId){
      video.taskId=result.task_id;
      save('video');
      if(cloud){
        checkCloudTask(ctx,credential,config);
        if(video.workspaceHash||video.fingerprint)save('video');
      }
    }
    const reason=(ark?arkError(result.error):undefined)??result.error_code??result.error;
    if(cloud&&result.status==='expired')throw fault('unconfirmed',unknown);
    if(['failed','expired','cancelled'].includes(result.status))throw fault('failed',reason);
    const now=Date.now();
    if(['submitted','queued','pending'].includes(result.status)&&!video.runningAt)video.lastQueuedAt=now;
    if(['running','processing'].includes(result.status)&&!video.runningAt){video.runningAt=now;save('video');}
    if(result.status==='succeeded'){
      const proof=clipProof(result,path,ctx,duration);
      video.deliveredAt=now;
      if(!cloud&&entry(join(dir,'task.json'))){
        const {value:task}=readFilmReceipt(join(dir,'task.json'));
        check(task.id===video.taskId);
        if(Number.isFinite(task.inference_time_s)&&task.inference_time_s>0)video.inference=task.inference_time_s;
      }
      return proof;
    }
    if(!['queued','submitted','pending','running','processing'].includes(result.status))throw fault('unconfirmed');
    if(reason)throw fault(reason===unknown?'unconfirmed':'pending',reason);
    await wait();
    if(cloud){
      credential=await cloudCredential(ctx);
      checkCloudTask(ctx,credential,config);
    }
  }
}

// video_generate publishes a duration-constrained preview. Fetch the full master
// by the same verified task ID. No configuration or submit path is used here.
async function preserveMaster(ctx){
  const {dir,home,job,signal,rawOutput}=ctx;
  if(!rawOutput||ctx.cloud||!videoId(job.video?.taskId))return;
  check(dirname(rawOutput)===dirname(ctx.output)&&extname(rawOutput)==='.mp4'&&rawOutput!==ctx.output);
  if(!job.master){
    try{
      const {value:task}=readFilmReceipt(join(dir,'task.json'));
      check(task.id===job.video.taskId&&task.provider===sparkVeda.id&&sha(task.sha256));
      if(task.sha256===job.artifact.sha256)return;
      const raw=join(dir,'original.mp4');
      if(!entry(raw)){
        const runVideo=ctx.runVideo??createVideoTransport({home});
        const result=await runVideo({name:'video_download',args:{output_dir:dir,task_id:job.video.taskId,filename:'original.mp4'},
          workspace:dir,home,signal,provider:sparkVeda.id,spark:true,record:job.video});
        check(result.status==='succeeded'&&result.path===raw&&result.task_id===job.video.taskId);
      }
      // Original SSH Veda receipts only contain a digest. The API also supplies a byte count.
      const proof={bytes:task.bytes??entry(raw)?.size,sha256:task.sha256};
      checked(raw,proof);job.master=proof;delete job.noMaster;
    }catch{
      signal.throwIfAborted();
      // A missing optional master must not invalidate the completed paid task.
      job.noMaster=true;return;
    }
  }
  publish(join(dir,'original.mp4'),rawOutput,job.master);
}
async function run(ctx){
  const {job,dir,files,output,kind,signal,save}=ctx;
  const frame=join(dir,'frame.png'),target=kind==='image'?frame:join(dir,'video.mp4');
  if(!job.artifact){
    signal.throwIfAborted();
    const needsFrame=kind==='image'||files.length>1||ctx.composeFrame===true;
    let first;
    if(!ctx.cloud&&!job.video){
      if(needsFrame){
        const proof=await generateFrame(ctx,frame);
        if(kind==='image')job.artifact=proof;
        first=frame;
      }else if(files.length){
        first=files[0];
        check(realpathSync(first)===first&&fileHash(first)===job.hashes[0]);
        const prepared=await prepareFirstFrame(ctx,'h3');
        if(prepared.frameHash)first=frame;
      }
    }else if(!ctx.cloud&&files.length){
      first=needsFrame||job.video.convertedInput||extname(files[0])==='.webp'?frame:files[0];
    }
    signal.throwIfAborted();
    if(kind==='video'){
      // A legacy image-only reservation may continue into a *new* video.
      // Only requests already reserved on the old adapter keep their exact prompt.
      if(!job.video||job.video.cleanPrompts)ctx.prompt=productionPrompt(ctx.prompt);
      job.artifact=await generateClip(ctx,first,target);
    }
    save('publishing');
  }
  signal.throwIfAborted();
  const parent=entry(dirname(output));
  check(parent?.isDirectory()&&parent.dev===job.parent.dev&&parent.ino===job.parent.ino&&
    realpathSync(dirname(output))===dirname(output));
  publish(target,output,job.artifact);
  if(kind==='video')await preserveMaster(ctx);
  save('completed');
  return {path:output,...job.artifact,receipt:structuredClone(job),...(job.master?{rawPath:ctx.rawOutput}:{})};
}

/**
 * Explicit happywan and seedance methods use Bailian and Ark at 720 or 1080.
 * Omitted method preserves the original Spark route and H3 receipt format.
 * onReceipt must synchronously commit each entire snapshot before returning.
 * A new generation requires a new destination. Recover using the original
 * options and last receipt. The host, never the browser, supplies the receipt.
 */
export async function generateShortVideoMedia(input){
  const ctx={...input};
  ctx.method??='h3';
  ctx.quality??=720;
  ctx.ark=ctx.method==='seedance';
  ctx.cloud=ctx.ark||ctx.method===happywan.id;
  ctx.signal??=new AbortController().signal;
  ctx.pollMs??=4000;
  ctx.timeoutMs??=3_600_000;
  if(ctx.references===undefined)ctx.references=[];
  const {workspace,output,kind,prompt,ratio,references,seconds,receipt,onReceipt,signal}=ctx;
  if(active.has(output))throw fault('pending');
  active.add(output);
  try{
    validate(ctx);
    signal.throwIfAborted();
    const home=ctx.home=realpathSync(ctx.home);
    const projectId=ctx.projectId??='sv-'+digest(workspace).slice(0,32);
    const id='sv-'+digest(JSON.stringify([projectId,workspace,output])).slice(0,40);
    // Preserve the existing H3 signature. An explicit cloud route and its
    // native resolution must match the saved request on every recovery.
    const signature=digest(JSON.stringify([id,prompt,kind,ratio,references,seconds,...(ctx.cloud?[ctx.method,ctx.quality]:[]),
      ...(ctx.ark?[seedanceModel,!!ctx.firstFrame]:[]),...(ctx.composeFrame?['composeFrame']:[])]));
    const dir=ctx.dir=join(home,'short-video-media',id);
    const files=ctx.files=references.map((path,i)=>join(dir,'input-'+i+extname(path).toLowerCase()));
    const root=dirname(dir);
    if(!entry(root))mkdirSync(root,{mode:0o700});
    privateDir(root,false);
    if(receipt!=null){
      check(ctx.cloud?receipt.method===ctx.method&&receipt.video?.model===(ctx.ark?seedanceModel:happywan.id)&&!receipt.image:
        (receipt.method??'h3')==='h3'&&!receipt.video?.model);
      check(receipt.version===1&&receipt.id===id&&receipt.signature===signature&&
        Array.isArray(receipt.hashes)&&receipt.hashes.length===files.length&&receipt.hashes.every(sha)&&
        (!receipt.image||receipt.image.operationId===id+'-image')&&
        (receipt.image||receipt.video||receipt.artifact));
      privateDir(dir,false);
      ctx.job=structuredClone(receipt);
    }else{
      check(!entry(output));
      check(!entry(dir),'unconfirmed');
      privateDir(dir,true);
      const {dev,ino}=lstatSync(dirname(output));
      ctx.job={version:1,id,signature,cleanPrompts:true,method:ctx.method,requestId:ctx.requestId??id,parent:{dev,ino},
        hashes:freeze(references,files,ctx.cloud)};
    }
    const deadline=Date.now()+ctx.timeoutMs;
    ctx.save=phase=>{
      ctx.job.phase=phase;
      onReceipt(structuredClone(ctx.job));
    };
    ctx.wait=async()=>{
      if(Date.now()>=deadline)throw fault('pending');
      await delay(ctx.pollMs,undefined,{signal});
    };
    return await run(ctx);
  }catch(error){
    if(signal?.aborted)signal.throwIfAborted();
    if(typeof error?.code==='string'&&error.code.startsWith('short_video_media_'))throw error;
    if(!ctx.job?.video&&['short_video_frame_unknown','short_video_frame_text'].includes(error?.message))throw error;
    if(!ctx.job)throw fault('invalid',error?.message);
    if(error?.message==='generated_image_changed'||error?.message==='invalid_image_executor_receipt')
      throw fault('changed');
    if(['image_python_unavailable','image_executor_unavailable','image_recovery_not_submitted',
      'invalid_spark_image_reference_count','invalid_host_context','invalid_image_executor_snapshot',
      'image_runtime_incompatible'].includes(error?.message)&&!ctx.job.image?.taskId)throw fault('failed',error.message);
    const submitted=ctx.job.video?.taskId||ctx.job.image?.taskId||ctx.job.artifact;
    throw fault(submitted?'pending':ctx.job.video||ctx.job.image?'unconfirmed':'failed',error?.message);
  }finally{active.delete(output);}
}

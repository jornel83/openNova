/** Task-bound video tools and resumable remote jobs. Python owns media work. */
import {observeSpark,withSparkVideo} from '../spark-connection.mjs';
import {isFixedRecast} from '../fixed-recast-policy.mjs';
import {createHash} from 'node:crypto';
import {spawn as nodeSpawn} from 'node:child_process';
import {readFileSync,existsSync,realpathSync,lstatSync,statSync,createReadStream,mkdtempSync,writeFileSync} from 'node:fs';
import {mkdir,rm} from 'node:fs/promises';
import {stageFilmEditFiles} from '../tasks/film-edit-files.mjs';
import {prepareFilmEdit} from '../tasks/film-edit-plan.mjs';
import {allocateFilmCandidate,discardFilmCandidate,preparePublication,publishFilmCandidate} from '../tasks/film-edit-publication.mjs';
import {dirname,join,basename} from 'node:path';
import {ROOT} from '../../runtime/sources.mjs';
import {readJson} from '../tasks/agent-files.mjs';
import {resolveTaskPath,hasFullFilesystemAccess} from '../tasks/filesystem.mjs';
import {readPreviewBytes} from '../images/preview.mjs';
import {verifySkillSnapshot} from './bundle.mjs';
import {approvedHappyWanConfig,authorizeFilmTool,checkFilmFirstFrame,effectiveFilmScope,filmProjectPath,isCurrentFilmVideo,readFilmReceipt} from '../tasks/film-production.mjs';
import {withoutMediaCredentials} from '../launch-environment.mjs';
import {bailianCredentials} from '../images/ark-credentials.mjs';
import {arkSubmissionRejection} from './video-submission.mjs';
import {verifyFilmExport} from '../tasks/film-production-evidence.mjs';
import {seedanceFast,sparkVeda,recastMedia,isHappyWanModel,recastTaskModel} from '../aesthetic-video-models.mjs';
import {vedaMemoryGiB} from './veda.mjs';
import {sparkVideoPause,videoSparkConnection} from './video-spark.mjs';
import {validateRecastSources,reviewRecastClip} from '../tasks/recast-quality.mjs';
import {overlayError,renderRecastOverlay} from '../tasks/recast-overlay-render.mjs';
import {normalizeOverlay} from '../tasks/recast-route.mjs';
import {noteRecastFailure,retryDelay,preflightMessage} from '../tasks/recast-recovery.mjs';

export const SEEDANCE_2_5_MODEL='doubao-seedance-2-5-260628';
export const VIDEO_TOOL_NAMES=['video_validate','video_submit','video_status','video_wait','video_download','video_edit','video_generate'];
const remoteTools=new Set(['video_submit','video_status','video_wait','video_download','video_generate']);
const sparkModels=new Set(['minimax-h3-spark',sparkVeda.id]);
const videoProvider=model=>sparkModels.has(model)?model:isHappyWanModel(model)?'bailian':'ark';
const remoteProvider=record=>record?.provider??(sparkModels.has(record?.model)?record.model:undefined);
const pendingStates=new Set(['submitted','queued','pending','running','processing']);
const terminalStates=new Set(['succeeded','failed','expired','cancelled']);
const idOk=value=>typeof value==='string'&&/^[\w-]{1,100}$/.test(value);
const hash=value=>createHash('sha256').update(value).digest('hex');
const stable=value=>Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,stable(value[k])])):value;

// Routing is a property of the host-approved take. Never accept a base path,
// rendering instructions or a route override from the video tool arguments.
function recastIntent({task,run,workspace},outputDir){
  if(!task.recastStoryboard)return;
  const shot=task.filmProduction?.shots.find(s=>s.firstFrame&&join(workspace,s.outputDir)===outputDir);
  if(!shot)return;
  const retake=run.recastRetake;
  if(retake&&(retake.shotId!==shot.id||retake.outputDir!==shot.outputDir||retake.revision!==task.filmRevision))
    throw Error('film_shot_not_authorized');
  const intent=retake??task.recastStoryboard.motions?.find(m=>m.id===shot.id&&m.sha256===shot.firstFrame.sha256);
  if(!intent&&task.recastStoryboard.motions)throw Error('recast_storyboard_changed');
  if(!intent||(!Object.hasOwn(intent,'route')||intent.route==='veda')&&!intent.overlay&&!intent.base)return;
  const {route,base}=intent;
  const overlay=normalizeOverlay(intent.overlay,intent.visibleSeconds??intent.overlay?.visibleSeconds);
  if(!run.recastGeneration||!['local','hybrid'].includes(route)||!overlay||
      (route==='local'?!base:!!base)||base?.still&&
      (base.path!==join(workspace,shot.firstFrame.path)||base.sha256!==shot.firstFrame.sha256))
    throw Error('recast_overlay_invalid');
  const digest=hash(JSON.stringify(stable({route,overlay,base,shot:shot.id,frame:shot.firstFrame.sha256})));
  return {route,overlay,base,digest,shotId:shot.id};
}

function savedDownload(record){
  if(record.route!=='hybrid'||!record.overlayBase)return;
  const {path,size,sha256}=record.overlayBase;
  return {task_id:record.remoteTaskId,status:'succeeded',path,size_bytes:size,sha256};
}
export const videoConfigHash=config=>hash(JSON.stringify(stable(config)));
// The frozen submission config references the host's immutable first-frame copy.
// Restore its project path only for comparison with the original approved hash.
export function verifiedVedaUpload(task,record,agentHome,shotId){
  const shot=task.filmProduction.shots.find(s=>s.id===shotId);
  try{
    if(!task.recastStoryboard||!shot?.firstFrame||shot.model!==sparkVeda.id||record.provider!==sparkVeda.id||
        record.taskId!==task.id||record.artifact||record.overlayBase||!/^veda_[a-f0-9]{32}$/.test(record.remoteTaskId)||
        record.outputDir!==filmProjectPath(task,shot.outputDir))throw Error();
    const {value:config,sha256:configSha256}=readFilmReceipt(join(record.outputDir,'config.json'));
    const {value:receipt}=readFilmReceipt(join(record.outputDir,'task.json'));
    const frameSha256=shot.firstFrame.sha256,original=filmProjectPath(task,shot.firstFrame.path);
    const path=config.first_frame_path;
    if(config.model!==sparkVeda.id||receipt.id!==record.remoteTaskId||receipt.provider!==record.provider||
        receipt.status!=='submission_not_confirmed'||receipt.not_accepted!==false||
        (record.sparkApiDigest||receipt.sparkApi||receipt.transport==='api')&&receipt.error_code!=='spark_upload_interrupted'||
        !['spark_submit_unconfirmed','spark_upload_interrupted'].includes(receipt.error_code)||
        !/^first-frame-[a-zA-Z0-9]{6}$/.test(basename(dirname(path)))||basename(path)!==frameSha256+'.png'||
        dirname(dirname(path))!==agentHome||realpathSync(path)!==path||
        videoConfigHash({...config,first_frame_path:original})!==record.configHash||
        hash(JSON.stringify([[original,frameSha256]]))!==record.referenceDigest)throw Error();
    checkFilmFirstFrame(task,shot);
    return {taskId:record.remoteTaskId,frameSha256,configSha256};
  }catch{throw Object.assign(Error('spark_upload_conflict'),{resumeCode:'spark_upload_conflict'});}
}
const copy=value=>JSON.parse(JSON.stringify(value));
const argumentKeys={video_generate:['config','config_path','output_dir','task_id','filename','poll_seconds','timeout_seconds'],video_validate:['config','config_path'],video_submit:['config','config_path','output_dir'],video_status:['task_id','output_dir'],video_wait:['task_id','output_dir','poll_seconds','timeout_seconds'],video_download:['task_id','output_dir','filename'],video_edit:['config','config_path','dry_run']};
const allowedResultKeys=new Set(['status','task_id','output_dir','path','size_bytes','metadata','settings','reference_count','video_reference_count','audio_reference_count','usage','generation_mode','first_frame','asset_validation','plan','timed_out','phase','error','sha256','submission_rejection',
  'error_code','memory_limit_gib','memory_peak_bytes','exit_code','oom_killed','oom_source']);
async function referenceDigest(config){
  const files=[...(config.reference_images??[]),...(config.reference_videos??[]),...(config.first_frame_path?[config.first_frame_path]:[]),
    ...(config.reference_audios??[]),...(config.last_frame_path?[config.last_frame_path]:[])];
  if(!files.length)return null;
  const references=[];
  for(const file of new Set(files)){
    const stat=statSync(file),limit=config.reference_audios?.includes(file)?15:config.reference_videos?.includes(file)?200:30;
    if(!stat.isFile()||!stat.size||stat.size>limit*1024*1024)throw Error('invalid_video_reference');
    const sha=createHash('sha256');
    for await(const chunk of createReadStream(file))sha.update(chunk);
    references.push([file,sha.digest('hex')]);
  }
  return hash(JSON.stringify(references));
}

const canonicalPath=path=>{let parent=path;const parts=[];while(!existsSync(parent)&&dirname(parent)!==parent){parts.unshift(basename(parent));parent=dirname(parent);}return join(realpathSync(parent),...parts);};

function harnessSchema(schema){
  const value=Object.fromEntries(['type','title','description','default','examples','enum','const'].filter(key=>Object.hasOwn(schema,key)).map(key=>[key,schema[key]]));
  const limits=['minimum','maximum','exclusiveMinimum','exclusiveMaximum','multipleOf','minItems','maxItems','minLength','maxLength','pattern'].filter(key=>Object.hasOwn(schema,key)).map(key=>key+'='+JSON.stringify(schema[key]));
  if(limits.length)value.description=[value.description,limits.join('; ')].filter(Boolean).join(' ');
  if(schema.type==='object'){
    value.additionalProperties=schema.additionalProperties!==false;
    value.properties=Object.fromEntries(Object.entries(schema.properties??{}).map(([key,property])=>[key,{...harnessSchema(property),...schema.required?.includes(key)?{required:true}:{}}]));
  }
  if(schema.type==='array'&&schema.items)value.items=harnessSchema(schema.items);
  return value;
}

/** Harness parameters use required on each property, not a root required array. */
export function videoToolDefinitions(root=ROOT){
  return JSON.parse(readFileSync(join(root,'tools/video/tool-definitions.json'),'utf8')).map(({function:definition})=>{
    const parameters=Object.fromEntries(Object.entries(definition.parameters.properties).map(([name,value])=>[name,{...harnessSchema(value),...definition.parameters.required?.includes(name)&&name!=='output_dir'?{required:true}:{}}]));
    if(parameters.output_dir)parameters.output_dir={...parameters.output_dir,description:'本任务视频目录；提交时省略会按配置生成稳定目录。后续操作使用之前返回的 output_dir。'};
    if(definition.name==='video_wait')return [definition.name,'等待已有视频生成。先查询一次，未完成则登记后台跟进并让出执行位置；不会重新提交。',parameters];
    return [definition.name,definition.description,parameters];
  });
}

function validateSchema(value,schema){
  if(schema.type==='object'){
    if(!value||typeof value!=='object'||Array.isArray(value))throw Error('invalid_video_arguments');
    if(schema.additionalProperties===false&&Object.keys(value).some(k=>!Object.hasOwn(schema.properties??{},k)))throw Error('invalid_video_arguments');
    for(const key of schema.required??[])if(!Object.hasOwn(value,key))throw Error('invalid_video_arguments');
    for(const [key,item] of Object.entries(value))if(schema.properties?.[key])validateSchema(item,schema.properties[key]);
  }else if(schema.type==='array'){
    if(!Array.isArray(value)||value.length<(schema.minItems??0)||value.length>(schema.maxItems??10000))throw Error('invalid_video_arguments');
    for(const item of value)validateSchema(item,schema.items??{});
  }else if(schema.type==='string'){
    if(typeof value!=='string'||value.includes('\0')||value.length<(schema.minLength??0)||value.length>(schema.maxLength??64000)||schema.pattern&&!new RegExp(schema.pattern).test(value))throw Error('invalid_video_arguments');
  }else if(schema.type==='number'||schema.type==='integer'){
    if(typeof value!=='number'||!Number.isFinite(value)||schema.type==='integer'&&!Number.isInteger(value)||value<(schema.minimum??-Infinity)||value>(schema.maximum??Infinity)||schema.exclusiveMinimum!==undefined&&value<=schema.exclusiveMinimum||schema.multipleOf&&value%schema.multipleOf!==0)throw Error('invalid_video_arguments');
  }else if(schema.type==='boolean'&&typeof value!=='boolean')throw Error('invalid_video_arguments');
  if(schema.enum&&!schema.enum.includes(value))throw Error('invalid_video_arguments');
  if(Object.hasOwn(schema,'const')&&value!==schema.const)throw Error('invalid_video_arguments');
}

// Older frozen catalogs also have a local first_frame_path, but only declare P2.
function catalogModelRules(schema,id){
  return (schema.allOf??[]).filter(rule=>{
    const model=rule.if?.properties?.model;
    return model?.const===id||model?.enum?.includes(id);
  });
}

function validateGenerationMode(config,schema,extended){
  if(isHappyWanModel(config.model)){
    if(!catalogModelRules(schema,config.model).length)throw Error('video_schema_unavailable');
    const {reference_images:images=[],reference_videos:videos=[],reference_audios:audios=[]}=config;
    const frames=config.first_frame_path||config.last_frame_path,refs=images.length+videos.length+audios.length;
    const mode=config.reference_task_type??(refs?'reference':'auto'),ratio=config.ratio??'adaptive';
    const fourK=config.resolution?.toUpperCase()==='4K';
    if(['first_frame','seed','omni_reference_task_type','return_last_frame'].some(k=>Object.hasOwn(config,k))||
        !config.prompt?.trim()||[...config.prompt].length>25000||
        config.duration!==undefined&&config.duration!==-1&&config.duration<2||
        frames&&refs||!refs&&mode!=='auto'||
        ['edit','extend'].includes(mode)&&(!videos.length||ratio!=='adaptive')||
        mode==='edit'&&(config.duration??-1)!==-1||mode==='extend'&&(images.length||audios.length)||
        (fourK?config.model!=='happywan-prime'||frames&&['UHD','DCI','16:9'].includes(ratio):
          config.dynamic_range==='hdr'||['UHD','DCI'].includes(ratio)))throw Error('invalid_video_arguments');
    return;
  }
  // The common catalog also describes Bailian. Preserve the existing Ark and Spark limits.
  if(/^happywan/i.test(config.model?.trim())||
      ['reference_audios','last_frame_path','dynamic_range','reference_task_type'].some(k=>Object.hasOwn(config,k))||
      config.duration<4||config.duration>30||config.reference_images?.length>30||
      ['UHD','DCI'].includes(config.ratio)||!['480p','720p','1080p'].includes(config.resolution??'720p'))throw Error('invalid_video_arguments');
  if(sparkModels.has(config.model)){
    const supported=['model','prompt','duration','ratio','seed','first_frame_path'];
    const rules=catalogModelRules(schema,config.model);
    if(!rules.length||Object.keys(config).some(key=>!supported.includes(key)))throw Error('invalid_video_arguments');
    // Older snapshots limit both Spark models to portrait in their common rule.
    const duration=config.duration??4;
    for(const {then:profile} of rules){
      if(profile.required?.includes('first_frame_path')&&!config.first_frame_path)throw Error('invalid_video_arguments');
      validateSchema(config.ratio??'9:16',{type:'string',...profile.properties?.ratio});
      validateSchema(duration,{type:'integer',...profile.properties?.duration});
      if(config.first_frame_path&&profile.if?.required?.includes('first_frame_path')){
        validateSchema(duration,{type:'integer',...profile.then.properties?.duration});
      }
    }
    return;
  }
  const localFrame=Object.hasOwn(config,'first_frame_path');
  if(Object.hasOwn(config,'seed')||localFrame&&(!extended||!config.first_frame_path||Object.hasOwn(config,'first_frame')))throw Error('invalid_video_arguments');
  if(!Object.hasOwn(config,'first_frame')&&!localFrame)return;
  // Asset identifiers are provider references, never local paths. Keep this
  // check before dispatch/reservation, including when config came from a file.
  if(!localFrame&&(typeof config.first_frame!=='string'||!/^asset:\/\/asset-[A-Za-z0-9_-]+$/.test(config.first_frame)||config.first_frame!==config.first_frame.trim())||
    (!localFrame||Object.hasOwn(config,'model'))&&(typeof config.model!=='string'||!config.model.trim())||config.reference_images?.length||config.reference_videos?.length||Object.hasOwn(config,'omni_reference_task_type'))throw Error('invalid_video_arguments');
  const model=config.model??SEEDANCE_2_5_MODEL;
  if(model.startsWith('doubao-seedance-2-0-')&&(config.duration??10)>15||
    model.startsWith('doubao-seedance-2-0-fast-')&&!['480p','720p'].includes(config.resolution??'720p')||
    model.startsWith('doubao-seedance-2-5-')&&(config.ratio??'adaptive')!=='adaptive')throw Error('invalid_video_arguments');
}

function safeResult(value,key=''){
  const clean=text=>String(text).replaceAll(key||'\0','[redacted]').replace(/https?:\/\/[^\s"<>]+/g,'[remote URL]').slice(0,2000);
  const visit=item=>typeof item==='string'?clean(item):Array.isArray(item)?item.slice(0,100).map(visit):item&&typeof item==='object'?Object.fromEntries(Object.entries(item).filter(([name])=>!/(secret|token|credential|api.?key|authorization|download_url|video_url)/i.test(name)).slice(0,80).map(([name,v])=>[name,visit(v)])):item;
  const result=Object.fromEntries(Object.entries(value??{}).filter(([name])=>allowedResultKeys.has(name)).map(([name,item])=>[name,visit(item)]));
  if(Buffer.byteLength(JSON.stringify(result))>64000)throw Error('video_result_too_large');
  return result;
}

/** Spark credentials travel only through the isolated executor's one-use FD. */
export function createVideoTransport({root=ROOT,home:profileHome,spawn=nodeSpawn,python=process.env.OPENNOVA_PYTHON||'python3',timeoutMs,pinSpark}={}){
  return ({name,args,workspace,home=profileHome,credential='',signal,toolRoot=root,supervisedEdit=false,
    provider=videoProvider(args.config?.model),spark=sparkModels.has(provider),onSparkProgress,uploadResume,record,localReplay})=>new Promise((resolveDone,reject)=>{
    const uploading=spark&&(uploadResume||args.config?.model===sparkVeda.id&&args.config.first_frame_path&&
      ['video_submit','video_generate'].includes(name));
    const limit=timeoutMs??(uploading?930000:spark?170000:provider==='bailian'?600000:120000);
    const controller=new AbortController(),combined=AbortSignal.any([controller.signal,...(supervisedEdit?[]:[AbortSignal.timeout(limit)]),...(signal?[signal]:[])]);
    if(combined.aborted){reject(Error('video_cancelled'));return;}
    let child,stdout='',bytes=0,settled=false,killTimer;
    const finish=(error,result)=>{if(settled)return;settled=true;clearTimeout(killTimer);combined.removeEventListener('abort',abort);error?reject(error):resolveDone(result);};
    const kill=signal=>{try{if(child?.pid&&process.platform!=='win32')process.kill(-child.pid,signal);else child?.kill(signal);}catch(error){if(error.code!=='ESRCH')child?.kill(signal);}};
    const abort=()=>{kill('SIGTERM');killTimer=setTimeout(()=>kill('SIGKILL'),1000);killTimer.unref();};
    let api;
    try{
      if(spark&&remoteTools.has(name)){
        const route=videoSparkConnection({home,toolRoot,provider,args,record,uploadResume,localReplay});
        if(route&&args.config&&record){
          record.sparkApiDigest=route.digest;
          pinSpark?.(record);
        }
        api=route?.api;
      }
    }catch(error){
      const code=/^(spark_api_[a-z_]+|video_receipt_invalid|spark_upload_conflict)$/.test(error.message)?error.message:'spark_api_config_invalid';
      finish(Object.assign(Error(code),{beforeSubmit:!!args.config,resumeCode:code}));return;
    }
    try{
      // Only a checked historical SSH receipt may use the original launcher.
      // Local validation needs neither a connected account nor SSH credentials.
      const legacySSH=spark&&remoteTools.has(name)&&args.task_id&&!api&&!record?.sparkApiDigest&&!localReplay;
      const isolated=api||localReplay&&record?.sparkApiDigest;
      const env=isolated?Object.fromEntries(['PATH','HOME','TMPDIR','LANG','SSL_CERT_FILE','SSL_CERT_DIR','FFMPEG_BIN','FFPROBE_BIN']
        .filter(key=>process.env[key]).map(key=>[key,process.env[key]])):withoutMediaCredentials(process.env);
      env.PYTHONDONTWRITEBYTECODE='1';
      delete env.OPENNOVA_SPARK_API_FD;
      delete env.OPENNOVA_SPARK_API_ONLY;
      if(!legacySSH){
        delete env.SSH_AUTH_SOCK;
        delete env.OPENNOVA_SPARK_SSH_HOST;
        env.OPENNOVA_SPARK_API_ONLY='1';
      }
      if(api)env.OPENNOVA_SPARK_API_FD='3';
      if(credential&&!spark)env[provider==='bailian'?'DASHSCOPE_API_KEY':'ARK_API_KEY']=credential;
      // A shell variable, polling request, or model-authored tool argument must
      // never opt a read-only retrieval into a dispatch.
      delete env.OPENNOVA_VEDA_RESUME_UPLOAD;
      delete env.OPENNOVA_VEDA_RESUME_FRAME_SHA256;
      delete env.OPENNOVA_VEDA_RESUME_CONFIG_SHA256;
      if(uploadResume){
        if(!spark||name!=='video_generate'||args.config||args.task_id!==uploadResume.taskId||
            !/^veda_[a-f0-9]{32}$/.test(args.task_id)||
            ![uploadResume.configSha256,uploadResume.frameSha256].every(h=>typeof h==='string'&&/^[a-f0-9]{64}$/.test(h))){
          finish(Error('invalid_video_arguments'));return;
        }
        env.OPENNOVA_VEDA_RESUME_UPLOAD=uploadResume.taskId;
        env.OPENNOVA_VEDA_RESUME_FRAME_SHA256=uploadResume.frameSha256;
        env.OPENNOVA_VEDA_RESUME_CONFIG_SHA256=uploadResume.configSha256;
      }
      if(spark)env.OPENNOVA_SPARK_BRIDGE='1';
      if(uploadResume||args.config?.model===sparkVeda.id&&['video_submit','video_generate','video_validate'].includes(name)){
        try{env.OPENNOVA_VEDA_MEMORY_GIB=String(api||name==='video_validate'&&home?64:vedaMemoryGiB(env));}
        catch(error){error.beforeSubmit=true;finish(error);return;}
      }
      const argv=[...(isolated?['-I','-B']:[]),join(toolRoot,'tools/video/tool.py'),'--request','-'];
      child=spawn(python,argv,{cwd:workspace,env,shell:false,detached:process.platform!=='win32',stdio:['pipe','pipe','pipe',...(api?['pipe']:[])]});
      if(api){
        child.stdio[3].on('error',()=>{});
        child.stdio[3].end(JSON.stringify(api));
      }
      combined.addEventListener('abort',abort,{once:true});
      child.stdout.on('data',chunk=>{bytes+=chunk.length;if(bytes>1024*1024){controller.abort();return;}stdout+=chunk.toString('utf8');});
      // stderr can contain provider diagnostics; it is intentionally not surfaced.
      observeSpark(child.stderr,spark?onSparkProgress:null);child.on('error',()=>finish(Error('video_process_unavailable')));
      child.stdin.on('error',()=>{});
      child.on('close',code=>{
        // FFmpeg belongs to the same group; a cancelled Python parent must not leave it behind.
        if(combined.aborted)kill('SIGKILL');
        if(combined.aborted){finish(Error(bytes>1024*1024?'video_result_too_large':'video_cancelled'));return;}
        let value;try{value=JSON.parse(stdout);}catch{finish(Error('video_invalid_response'));return;}
        if(code!==0||value?.ok!==true){
          const sparkCode=api&&typeof value?.error_code==='string'&&/^spark_[a-z_]{1,80}$/.test(value.error_code)&&
            !value.error_code.includes(api.token)&&value.error_code;
          const failure=Error(String(sparkCode||value?.error||'video_tool_failed').replaceAll(api?.token||credential||'\0','[redacted]').replace(/https?:\/\/[^\s"<>]+/g,'[remote URL]').slice(0,500));
          // Only an explicit bundled-CLI preflight outcome proves no dispatch.
          failure.beforeSubmit=(name==='video_generate'||name==='video_submit'&&(api||provider==='bailian'))&&args.config&&value?.ok===false&&value.before_submit===true&&
            !existsSync(join(args.output_dir,'generate.json'))&&!existsSync(join(args.output_dir,'task.json'));
          // P2 assigns IDs remotely. A failed connection probe has its
          // own receipt, distinct from a lost acknowledgement after a POST.
          if(args.config?.model==='minimax-h3-spark'&&value?.ok===false&&value.before_submit===true&&
              /^spark_[a-z_]+$/.test(value.error_code??''))failure.sparkNotAccepted=value.error_code;
          if(api&&sparkCode)failure.resumeCode=sparkCode;
          else if((name==='video_generate'||provider==='bailian')&&typeof value?.resume_code==='string'&&/^[a-z][a-z_]{1,80}$/.test(value.resume_code)&&
              !(api&&value.resume_code.includes(api.token)))failure.resumeCode=value.resume_code;
          finish(failure);return;
        }
        try{finish(null,api?safeResult(value.result,api.token):value.result);}
        catch(error){finish(error);}
      });
      child.stdin.end(JSON.stringify({...args,action:name.slice(6)}));
    }catch{finish(Error('video_process_unavailable'));}
  });
}

export class VideoService {
  constructor({db,home,root=ROOT,tasks,events,credential=()=>process.env.ARK_API_KEY,bailianCredential=()=>bailianCredentials(home).read(),transport,spawn,python,onReady,now=Date.now,pollMs=15000}={}){
    Object.assign(this,{db,home,root,tasks,events,credential,bailianCredential,onReady,now,pollMs});
    this.transport=transport??createVideoTransport({root,home,spawn,python,pinSpark:record=>this.put('remote',record)});
    this.inflight=new Map();this.controllers=new Set();this.closed=false;this.polling=null;
    this.schemas=new Map(JSON.parse(readFileSync(join(root,'tools/video/tool-definitions.json'),'utf8')).map(d=>[d.function.name,d.function.parameters]));
    db.exec(`CREATE TABLE IF NOT EXISTS task_video_action (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS task_video_remote (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TEMP TABLE IF NOT EXISTS active_video_poll (record_id TEXT PRIMARY KEY);
      CREATE INDEX IF NOT EXISTS task_video_action_task ON task_video_action(json_extract(body,'$.taskId'),json_extract(body,'$.runId'));
      CREATE INDEX IF NOT EXISTS task_video_remote_task ON task_video_remote(json_extract(body,'$.taskId'));
      CREATE INDEX IF NOT EXISTS task_video_remote_follow ON task_video_remote(json_extract(body,'$.following'),json_extract(body,'$.nextPollAt'))`);
    for(const row of db.prepare("SELECT body FROM task_video_action WHERE json_extract(body,'$.status')='running'").all()){
      const action=JSON.parse(row.body);
      if(!this.currentAction(action))continue;
      let result={status:'unknown',error:'video_host_restarted_after_dispatch'};
      if(action.filmEdit&&action.publication){
        try{
          const task=tasks.row('task',action.taskId),run=tasks.row('run',action.runId);
          result=publishFilmCandidate(task,run,action.publication,{recover:true});
        }catch(error){result={status:'failed',error:error.message};}
      }
      this.put('action',{...action,status:'settled',finishedAt:now(),result});
    }
    for(const row of db.prepare("SELECT body FROM task_video_remote WHERE json_extract(body,'$.remoteStatus')='submitting'").all()){
      const record=JSON.parse(row.body);
      if(!this.currentFilmRecord(record))continue;
      const disk=this.diskState(record);
      const remoteTaskId=record.remoteTaskId??disk?.id;
      this.put('remote',{...record,remoteTaskId,remoteStatus:remoteTaskId?'submitted':'submission_not_confirmed',
        following:!!(remoteTaskId&&record.autoGenerate&&record.resumeIntent),updatedAt:now()});
    }
  }
  get(kind,id){const row=this.db.prepare(`SELECT body FROM task_video_${kind} WHERE id=?`).get(id);return row?JSON.parse(row.body):null;}
  put(kind,value){this.db.prepare(`INSERT INTO task_video_${kind} VALUES (?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(value.id,JSON.stringify(value));return value;}
  changed(taskId){this.events?.publish('task.updated',{id:taskId});}
  diskState(record){
    try{
      const path=join(record.outputDir,'task.json'),stat=lstatSync(path);
      if(!stat.isFile()||stat.size>65536)return null;
      const value=readJson(path);
      if(record.provider==='bailian'&&(value?.provider!==record.provider||value?.model!==record.model||
          record.remoteTaskId&&value.id!==record.remoteTaskId))return null;
      return idOk(value?.id)?{id:value.id,status:value.status}:null;
    }catch{return null;}
  }
  checkRemoteReceipt(record){
    if(record.provider==='bailian'&&existsSync(join(record.outputDir,'task.json'))&&!this.diskState(record))
      throw Object.assign(Error('video_receipt_invalid'),{resumeCode:'video_receipt_invalid'});
    if(!sparkModels.has(remoteProvider(record))&&existsSync(join(record.outputDir,'task.json'))){
      let receipt;
      try{receipt=readFilmReceipt(join(record.outputDir,'task.json')).value;}catch{}
      if(sparkModels.has(receipt?.provider)||receipt?.sparkApi||receipt?.transport==='api')
        throw Object.assign(Error('video_receipt_invalid'),{resumeCode:'video_receipt_invalid'});
    }
  }
  binding(taskId,runId,{waiting=false}={}){
    if(this.closed)throw Error('video_service_closed');
    if(!idOk(taskId)||!idOk(runId))throw Error('invalid_video_binding');
    const task=this.tasks.row('task',taskId),run=this.tasks.row('run',runId),statuses=waiting?['running','waiting_event']:['running'];
    if(task.runId!==runId||run.taskId!==taskId||!statuses.includes(task.status)||!statuses.includes(run.status)||(task.assignmentVersion??1)!==(run.assignmentVersion??1)||task.closure?.status||task.managementReview)throw Error('video_actor_stale');
    if(!hasFullFilesystemAccess(task))throw Error('video_permission_denied');
    if(!task.recastStoryboard&&isFixedRecast(this.tasks.projects,task))throw Error('recast_storyboard_confirmation_required');
    const skills=run.skills??run.employee?.skills??[],skill=skills.find(skill=>(typeof skill==='string'?skill:skill.name)==='video-production');
    if(!skill)throw Error('video_skill_required');
    // The root is selected from the host-owned Run snapshot, never tool arguments.
    // Trusted test adapters and legacy stubs may omit an archive; new Runs pin one.
    // A button-dispatched local edit uses the host editor and its matching schema.
    const toolRoot=skill.archiveRoot&&!run.filmEditPlan?verifySkillSnapshot(skill).archiveRoot:this.root;
    if(this.tasks.team&&(!this.tasks.team.profile(task.assignedBotId).enabled||task.assignedBotId!==this.tasks.team.chiefId&&!this.tasks.team.enabled()))throw Error('video_actor_disabled');
    const workspace=readJson(join(this.tasks.agentHome(task),'workspace.json'))?.path;
    if(!workspace&&!run.filmEditPlan&&!run.recastGeneration)throw Error('task_workspace_not_ready');
    // Film plan paths belong to the bound project, including archived jobs whose agent workspace is a separate copy.
    const videoWorkspace=task.filmProduction?(task.sourceWorkspace??task.cwd):workspace;
    return {task,run,workspace:realpathSync(videoWorkspace),toolRoot};
  }
  normalize(name,input,binding){
    if(!VIDEO_TOOL_NAMES.includes(name)||!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!argumentKeys[name].includes(k)))throw Error('invalid_video_arguments');
    if(Buffer.byteLength(JSON.stringify(input))>128000)throw Error('invalid_video_arguments');
    const catalog=binding.toolRoot===this.root?this.schemas:new Map(JSON.parse(readFileSync(join(binding.toolRoot,'tools/video/tool-definitions.json'),'utf8')).map(d=>[d.function.name,d.function.parameters]));
    if(!catalog.has(name))throw Error('video_schema_unavailable');
    const schema=copy(catalog.get(name));schema.required=(schema.required??[]).filter(k=>k!=='output_dir');validateSchema(input,schema);
    const args=copy(input),config={...binding.task,workspace:binding.workspace};
    const hasConfig=Object.hasOwn(args,'config')||Object.hasOwn(args,'config_path');
    if(name==='video_generate'&&(args.task_id&&hasConfig||!hasConfig&&!args.output_dir&&!args.task_id))throw Error('invalid_video_arguments');
    if(['video_validate','video_submit','video_edit'].includes(name)||name==='video_generate'&&hasConfig){
      if(Object.hasOwn(args,'config')===Object.hasOwn(args,'config_path'))throw Error('invalid_video_arguments');
      let frameBase=config;
      if(args.config_path){
        const path=realpathSync(resolveTaskPath(config,args.config_path));if(statSync(path).size>128000)throw Error('video_config_too_large');
        frameBase={...config,workspace:dirname(path)};
        const value=JSON.parse(readFileSync(path,'utf8'));validateSchema(value,schema.properties.config);args.config=value;delete args.config_path;
      }
      const localReference=path=>{
        if(!path.trim()||path.includes('://')||/^data:/i.test(path))throw Error('invalid_video_arguments');
        return resolveTaskPath(frameBase,path);
      };
      for(const field of ['reference_images','reference_videos','reference_audios'])
        if(args.config[field])args.config[field]=args.config[field].map(localReference);
      if(args.config.output)args.config.output=resolveTaskPath(frameBase,args.config.output);
      if(args.config.soundtrack)args.config.soundtrack=resolveTaskPath(frameBase,args.config.soundtrack);
      if(args.config.clips)args.config.clips=args.config.clips.map(clip=>({
        ...clip,path:resolveTaskPath(frameBase,clip.path),
        ...(clip.overlay?{overlay:{path:resolveTaskPath(frameBase,clip.overlay.path)}}:{}),
        ...(clip.right?{right:{...clip.right,path:resolveTaskPath(frameBase,clip.right.path)}}:{}),
        ...(clip.bottom?{bottom:{...clip.bottom,path:resolveTaskPath(frameBase,clip.bottom.path)}}:{})
      }));
      if(name==='video_edit'&&schema.properties.config.properties.aesthetic_timeline){
        if(Object.hasOwn(args.config,'clips')===Object.hasOwn(args.config,'aesthetic_timeline'))throw Error('invalid_video_arguments');
        if(args.config.aesthetic_timeline){
          for(const field of ['template','before','after','wrap','tape','card'])
            args.config.aesthetic_timeline[field]=resolveTaskPath(frameBase,args.config.aesthetic_timeline[field]);
        }
      }
      if(name!=='video_edit'){
        const generationSchema=schema.properties.config;
        const skills=binding.run.skills??binding.run.employee?.skills??[];
        const legacyAesthetic=!Object.hasOwn(binding.task,'aestheticVideoModel')&&
          skills.some(skill=>(typeof skill==='string'?skill:skill.name)==='aesthetic-video-workflow');
        if(binding.task.aestheticVideoModel){
          const model=binding.task.aestheticVideoModel;
          if(!Object.hasOwn(args.config,'model'))args.config.model=model;
          if(args.config.model!==model)throw Error(binding.task.recastStoryboard?'recast_video_model_conflict':'aesthetic_video_requires_minimax_h3_veda');
          if(!catalogModelRules(generationSchema,model).length)throw Error('video_schema_unavailable');
        }else if(legacyAesthetic&&catalogModelRules(generationSchema,sparkVeda.id).length){
          if(!Object.hasOwn(args.config,'model'))args.config.model=seedanceFast.id;
          if(!args.config.model?.trim())throw Error('invalid_video_arguments');
        }
        if(args.config.model===sparkVeda.id&&(binding.task.aestheticVideoModel||binding.task.recastStoryboard||legacyAesthetic)&&
            args.config.ratio!==undefined&&args.config.ratio!==recastMedia.motion.ratio)throw Error('invalid_video_arguments');
        validateGenerationMode(args.config,generationSchema,catalog.has('video_generate'));
      }
      for(const field of ['first_frame_path','last_frame_path'])
        if(args.config[field])args.config[field]=localReference(args.config[field]);
    }
    if(args.output_dir)args.output_dir=canonicalPath(resolveTaskPath(config,args.output_dir));
    if((name==='video_submit'||name==='video_generate'&&hasConfig)&&!args.output_dir)args.output_dir=canonicalPath(join(binding.workspace,'output','video',videoConfigHash(args.config).slice(0,16)));
    return args;
  }
  currentFilmRecord(record){
    try{return isCurrentFilmVideo(this.db,this.tasks.row('task',record.taskId),record);}
    catch(error){if(error.message==='unknown_task')return false;throw error;}
  }
  // Older generation actions predate the direct videoRecordId binding.
  actionRecord(action){
    const recordId=action.videoRecordId??action.result?.videoRecordId;
    if(recordId)return this.get('remote',recordId);
    if(remoteTools.has(action.name)&&action.result?.output_dir){
      const record=this.get('remote','video-'+hash(action.result.output_dir));
      if(record?.taskId===action.taskId)return record;
    }
    if(action.name!=='video_generate')return null;
    const row=this.db.prepare("SELECT body FROM task_video_remote WHERE json_extract(body,'$.taskId')=? AND json_extract(body,'$.generationActionId')=?").get(action.taskId,action.id);
    return row?JSON.parse(row.body):null;
  }
  currentAction(action){
    const remote=this.actionRecord(action);
    return !remote||remote.taskId===action.taskId&&this.currentFilmRecord(remote);
  }
  requireCurrentRecord(record,binding){
    if(!isCurrentFilmVideo(this.db,binding.task,record))throw Error('film_shot_attempt_replaced');
    const plan=binding.task.filmProduction;
    if(!plan)return;
    const shot=plan.shots.find(s=>s.kind==='generate'&&join(binding.task.sourceWorkspace??binding.task.cwd,s.outputDir)===record.outputDir);
    if(!shot||!effectiveFilmScope(this.db,binding.task,binding.run).generateShots.includes(shot.id))
      throw Error('film_shot_not_authorized');
  }
  remoteFor(taskId,args){
    let records=this.db.prepare("SELECT body FROM task_video_remote WHERE json_extract(body,'$.taskId')=? ORDER BY rowid DESC").all(taskId).map(row=>JSON.parse(row.body));
    if(args.output_dir)records=records.filter(r=>r.outputDir===args.output_dir);
    if(args.task_id)records=records.filter(r=>r.remoteTaskId===args.task_id);
    if(records.length!==1)throw Error(records.length?'video_task_ambiguous':'video_task_not_owned');
    return records[0];
  }
  async key(name,provider){
    if(!remoteTools.has(name)||sparkModels.has(provider))return '';
    const bailian=provider==='bailian',value=bailian?await this.bailianCredential():await this.credential();
    if(typeof value!=='string'||!value.trim())throw Error(bailian?'bailian_credentials_unavailable':'video_credentials_unavailable');
    return value;
  }
  async executeRecastShots(task,run,signal){
    const {workspace}=this.binding(task.id,run.id);
    if(!run.recastGeneration||!task.recastStoryboard)throw Error('task_tool_denied');
    const model=recastTaskModel(task);
    const retake=run.recastRetake;
    let recipes=task.recastStoryboard.recipes;
    if(retake){
      const {scope}=task.filmProduction;
      recipes=recipes.filter(r=>r.id===retake.shotId);
      if(recipes.length!==1||task.filmRevision!==retake.revision||scope.allowEdit||scope.generateShots.length!==1||
          scope.generateShots[0]!==retake.shotId||task.filmAutoCompose?.revision===task.filmRevision)
        throw Error('film_shot_not_authorized');
    }else if(task.filmAutoCompose?.revision!==task.filmRevision)throw Error('task_tool_denied');
    for(const recipe of recipes){
      signal.throwIfAborted();
      const current=this.tasks.filmStatus(task.id),shot=current.shots.find(s=>s.id===recipe.id);
      if(!shot||shot.model!==model||!current.scope.generateShots.includes(shot.id)||
          (retake?current.revision!==retake.revision||shot.outputDir!==retake.outputDir:!current.autoCompose))throw Error('film_shot_not_authorized');
      if(shot.status==='succeeded'&&shot.fileStatus==='available')continue;
      const resume=run.recastResume?.shotId===shot.id?run.recastResume:null;
      if(resume&&(!shot.recoveryCode&&!resume.afterStop||shot.recordId!==resume.recordId||shot.remoteTaskId!==resume.remoteTaskId||shot.following))
        throw Error('recast_retry_stale');
      if(!resume&&shot.status!=='planned')return {status:'failed',error:shot.recoveryCode||'film_generation_needs_review:'+shot.id,
        failureMessage:shot.failureMessage??(shot.id+' 暂无可复用的视频，请核对原任务的生成状态。')};
      const motions=task.recastStoryboard.motions;
      const motion=motions?.find(m=>m.id===shot.id&&m.sha256===shot.firstFrame.sha256);
      if(!retake&&motions&&!motion?.prompt&&motion?.route!=='local')throw Error('recast_storyboard_changed');
      // Only a pre-upgrade run can lack a saved rewrite. Its submitted
      // configuration must remain byte-compatible when recovering a receipt.
      const prompt=retake?.prompt??(retake?'本镜从首帧到结束都要符合以下修改要求，冲突处以本次要求为准。\n'+retake.text+
        '\n保留原首帧及未要求修改的画面和动作。\n'+recipe.prompt:motion?.prompt??recipe.prompt);
      const config=isHappyWanModel(model)?approvedHappyWanConfig(task,shot,retake):{model,first_frame_path:join(workspace,shot.firstFrame.path),
        prompt:prompt||recipe.prompt,duration:recipe.duration,ratio:task.recastStoryboard.mediaProfile?.motion?.ratio??recastMedia.motion.ratio,...(retake?.seed!==undefined?{seed:retake.seed}:{})};
      let receipt;
      try{
        if(!resume||resume.uploadResume)await validateRecastSources(task,signal);
        receipt=await this.execute({taskId:task.id,runId:run.id,stepId:'recast-'+hash(shot.id).slice(0,32),name:'video_generate',
          args:{...(resume?{task_id:resume.remoteTaskId}:{config}),output_dir:join(workspace,shot.outputDir)},signal});
      }catch(error){
        if(resume&&isHappyWanModel(model)&&error.message==='bailian_credentials_unavailable'&&!signal.aborted){
          // The key may have been removed while this take was paused. Preserve its
          // original receipt and allow retrieval after the credential is restored.
          const live=this.binding(task.id,run.id),record=this.get('remote',resume.recordId);
          if(record?.provider==='bailian'&&record.model===model&&record.taskId===task.id&&!record.following&&
              record.remoteTaskId===resume.remoteTaskId&&record.outputDir===join(workspace,shot.outputDir)){
            this.requireCurrentRecord(record,live);
            this.put('remote',{...record,resumeCode:error.message,lastError:error.message,updatedAt:this.now()});
            this.changed(task.id);
          }
        }
        // A receipt or a pending dispatch always takes precedence over the
        // worker's exception. Only an untouched destination can be rechecked.
        if(resume||signal?.aborted||this.get('remote','video-'+hash(join(workspace,shot.outputDir))))throw error;
        receipt={status:'failed',beforeSubmit:true,error:error.message};
      }
      if(receipt.beforeSubmit){
        const live=this.binding(task.id,run.id);
        this.tasks.put('run',{...live.run,recastPreflight:{shotId:shot.id,outputDir:shot.outputDir}});
        return {status:'failed',error:receipt.error,failureMessage:preflightMessage(shot.id,receipt.error)};
      }
      if(receipt.waitingForVideo)return receipt;
      if(receipt.status!=='succeeded'){
        const failed=this.tasks.filmStatus(task.id).shots.find(s=>s.id===shot.id);
        return {status:'failed',error:failed?.failureCode||receipt.error||'film_generation_needs_review:'+shot.id,
          failureMessage:failed?.failureMessage};
      }
    }
    const verified=this.tasks.filmStatus(task.id).shots.every(s=>s.kind==='local'||(s.status==='succeeded'&&s.fileStatus==='available'));
    if(!verified)throw Error('film_source_unavailable');
    return {status:'completed',...(retake?{retakenShot:retake.shotId}:{})};
  }
  executeFilmEdit(task,run,signal){
    const key='local-edit:'+run.id;
    const pending=this.inflight.get(key);
    if(pending)return pending.promise;
    const promise=this.renderFilmEdit(task,run,signal).finally(()=>this.inflight.delete(key));
    this.inflight.set(key,{promise,runId:run.id});return promise;
  }
  async renderFilmEdit(task,run,signal){
    const binding=this.binding(task.id,run.id);
    let plan=binding.run.filmEditPlan;
    if(!plan)throw Error('task_tool_denied');
    const controller=new AbortController();
    this.controllers.add(controller);
    const combined=AbortSignal.any([controller.signal,...(signal?[signal]:[])]);
    const directory=join(this.tasks.directory(this.tasks.row('job',run.jobId)),'film-inputs');
    let created=false;
    try{
      if(plan.pendingInputs){
        const snapshot=await prepareFilmEdit(binding.task,this.tasks.filmStatus(task.id));
        if(snapshot.timelineSha256!==plan.timelineSha256)throw Error('film_edit_timeline_changed');
        for(const file of binding.task.recastStoryboard?.localInputs??[]){
          if(!snapshot.inputs.some(input=>input.path===file.path&&input.sha256===file.sha256))throw Error('film_edit_input_changed:'+file.shotId);
        }
        combined.throwIfAborted();
        const live=this.binding(task.id,run.id);
        if(live.task.filmAutoCompose?.runId!==run.id||live.task.filmAutoCompose.revision!==live.task.filmRevision)
          throw Error('film_edit_not_authorized');
        plan=snapshot;
        this.tasks.put('run',{...live.run,filmEditPlan:snapshot});
      }
      await mkdir(directory,{mode:0o700});
      created=true;
      const config=await stageFilmEditFiles(binding.workspace,directory,plan,combined);
      const request={taskId:task.id,runId:run.id,name:'video_edit',signal:combined,frozenEdit:true};
      const check=await this.execute({...request,stepId:'film-edit-check',args:{config,dry_run:true}});
      if(check?.status!=='validated')throw Error(check?.error||'film_edit_plan_invalid');
      const output=await this.execute({...request,stepId:'film-edit-export',args:{config}});
      if(output?.status!=='completed')throw Error(output?.error||'film_export_receipt_invalid');
      if(!output.filmExport?.withinTarget)throw Error('film_export_spec_mismatch');
      return output;
    }finally{
      this.controllers.delete(controller);
      if(created)await rm(directory,{recursive:true,force:true});
    }
  }
  async execute({taskId,runId,stepId,name,args={},signal,frozenEdit=false}){
    if(!idOk(stepId))throw Error('invalid_video_action');
    const binding=this.binding(taskId,runId);
    if(Boolean(binding.run.filmEditPlan)!==frozenEdit||frozenEdit&&name!=='video_edit')throw Error('task_tool_denied');
    const normalized=this.normalize(name,args,binding),fingerprint=hash(JSON.stringify(stable({name,args}))),id='video-action-'+hash([taskId,runId,stepId].join('\0'));
    const pending=this.inflight.get(id);if(pending){if(pending.fingerprint!==fingerprint)throw Error('video_action_conflict');return pending.promise;}
    const old=this.get('action',id);
    if(old){
      if(old.fingerprint!==fingerprint)throw Error('video_action_conflict');
      if(!this.currentAction(old))throw Error('film_shot_attempt_replaced');
      return copy(old.result);
    }
    const input={id,taskId,runId,stepId,name,args:normalized,fingerprint,binding,signal};
    const promise=name==='video_generate'?this.generate(input):this.perform(input);this.inflight.set(id,{promise,fingerprint,runId});
    try{return await promise;}finally{this.inflight.delete(id);}
  }
  submissionRefusal(record,result,signal){
    const proof=arkSubmissionRejection(result,record);
    if(!proof||signal.aborted||this.diskState(record)?.id)return;
    Object.assign(record,{remoteStatus:'failed',lastError:result.error,submissionRejection:proof,following:false,resumeIntent:false});
    return {status:'failed',error:result.error,submission_rejection:proof,output_dir:record.outputDir,videoRecordId:record.id};
  }
  generationReceipt(record,result){
    if(!idOk(result.task_id)||record.remoteTaskId&&record.remoteTaskId!==result.task_id)throw Error('video_response_task_mismatch');
    if(!pendingStates.has(result.status)&&!terminalStates.has(result.status))throw Error('video_response_status_invalid');
    delete result.timed_out;
    if(result.status==='succeeded'){
      if(result.path!==join(record.outputDir,record.filename)||!Number.isSafeInteger(result.size_bytes)||result.size_bytes<=0||!/^[a-f0-9]{64}$/.test(result.sha256??''))throw Error('video_artifact_invalid');
      result.artifacts=[{name:record.filename,path:result.path,size:result.size_bytes,sha256:result.sha256}];
    }
    return {...result,task_id:result.task_id,output_dir:record.outputDir,videoRecordId:record.id};
  }
  runInFlight(runId){
    return this.activePollRun===runId||[...this.inflight.values()].some(item=>item.runId===runId);
  }
  async submitRecast(request,taskId,runId){
    // Once dispatch has begun, killing the CLI before its receipt arrives can
    // strand a paid remote job without an ID. Drain this request only. The
    // ordinary CLI deadline and host shutdown still interrupt the transport.
    const controller=new AbortController();
    const abort=()=>{
      try{
        const task=this.tasks.row('task',taskId);
        if(!this.closed&&task.runId===runId&&task.recastStop?.runId===runId&&!task.closure?.status&&
            ['pausing','paused','cancelling','cancelled'].includes(task.status))return;
      }catch{}
      controller.abort(request.signal.reason);
    };
    this.controllers.add(controller);
    request.signal.addEventListener('abort',abort,{once:true});
    try{
      request.signal.throwIfAborted();
      return await this.transport({...request,signal:controller.signal});
    }finally{
      this.controllers.delete(controller);
      request.signal.removeEventListener('abort',abort);
    }
  }
  async finishOverlay(record,binding,signal,{waiting=false,localAction}={}){
    const {taskId,runId,outputDir}=record,local=record.route==='local';
    const intent=recastIntent(binding,outputDir);
    const guard=()=>{
      const live=this.binding(taskId,runId,{waiting});
      const current=this.get('remote',record.id);
      if(!intent||intent.digest!==record.overlayDigest||recastIntent(live,outputDir)?.digest!==record.overlayDigest||
          record.assignmentVersion!==(live.task.assignmentVersion??1)||
          !effectiveFilmScope(this.db,live.task,live.run).generateShots.includes(intent.shotId)||
          (local?!!current:current?.generationActionId!==record.generationActionId||
            !this.currentFilmRecord(current)||waiting&&!current.following))throw Error('film_shot_attempt_replaced');
    };
    const publish=({artifact,metadata,overlayStats,overlayBase})=>{
      const result={status:'succeeded',videoRecordId:record.id,output_dir:outputDir,...(local?{}:{task_id:record.remoteTaskId}),
        path:artifact.path,size_bytes:artifact.size,sha256:artifact.sha256,metadata,artifacts:[artifact]};
      const delivery={filename:artifact.name,artifact,overlayBase,overlayStats,remoteStatus:'succeeded',lastError:null,updatedAt:this.now()};
      // A restart during optional visual review must recover the published
      // clip, not restart the encoder or promote the unmarked download.
      const action=localAction??this.get('action',record.generationActionId);
      this.tasks.atomic(()=>{
        guard();
        if(!action||action.videoRecordId!==record.id||action.runId!==runId)throw Error('film_shot_attempt_replaced');
        this.put('remote',{...record,...delivery});
        this.put('action',{...action,result,status:'settled',finishedAt:this.now()});
      });
      Object.assign(record,delivery);
      return result;
    };
    const controller=new AbortController(),combined=AbortSignal.any([controller.signal,signal]);
    const watch=setInterval(()=>{try{guard();}catch(error){controller.abort(error);}},250);
    watch.unref();
    try{
      return await renderRecastOverlay({task:binding.task,outputDir,base:local?intent?.base:record.overlayBase,
        overlay:intent?.overlay,signal:combined,guard,publish});
    }finally{clearInterval(watch);}
  }
  async hybridReceipt(record,result,binding,signal,waiting=false){
    if(record.route!=='hybrid'||!result.artifacts)return result;
    record.remoteTaskId=result.task_id;
    const {path,size,sha256}=result.artifacts[0];
    record.overlayBase={path,size,sha256};
    // Checkpoint the base *before* encoding. A restart or a pause can resume
    // from the exact bytes already downloaded, without querying Spark again.
    const current=this.get('remote',record.id);
    if(current?.generationActionId!==record.generationActionId||!this.currentFilmRecord(current))
      throw Error('film_shot_attempt_replaced');
    this.put('remote',{...current,remoteTaskId:record.remoteTaskId,overlayBase:record.overlayBase});
    try{return await this.finishOverlay(record,binding,signal,{waiting});}
    catch(error){
      // A successful download is not a successful sample. Keep its original
      // job ID and hash so the next explicit retry runs only the local pass.
      const code=overlayError(error);
      record.resumeCode=code;
      return {status:'running',task_id:record.remoteTaskId,output_dir:record.outputDir,videoRecordId:record.id,error:code};
    }
  }
  async generate({id,taskId,runId,stepId,name,args,fingerprint,binding,signal}){
    const configHash=args.config&&videoConfigHash(args.config);
    let frameDigest=args.config&&await referenceDigest(args.config);
    const operationId=args.config?'video-'+hash(args.output_dir):this.remoteFor(taskId,args).id;
    const previous=this.get('remote',operationId);
    if(previous&&previous.taskId!==taskId)throw Error('video_task_not_owned');
    if(previous?.route==='local')throw Error('video_output_config_conflict');
    if(previous&&!args.config)this.requireCurrentRecord(previous,binding);
    const provider=args.config?videoProvider(args.config.model):remoteProvider(previous);
    const localReplay=previous?.autoGenerate&&previous.remoteStatus==='succeeded'&&previous.artifact?.sha256&&
      previous.artifact.path===join(previous.outputDir,previous.filename)&&existsSync(previous.artifact.path);
    const localOverlay=savedDownload(previous??{})||recastIntent(binding,args.output_dir??previous?.outputDir)?.route==='local';
    const credential=localReplay||localOverlay?'':await this.key(name,provider);
    const live=this.binding(taskId,runId);signal?.throwIfAborted();
    authorizeFilmTool(this.db,live.task,live.run,name,args);
    let record=this.get('remote',operationId);
    const intent=recastIntent(live,args.output_dir??record?.outputDir);
    if(record&&(record.overlayDigest!==intent?.digest||record.route==='local'||record.route==='hybrid'&&record.artifact))
      throw Error('video_output_config_conflict');
    const fresh=!record,filename=args.filename??record?.filename??(intent?.route==='hybrid'?'base.mp4':'video.mp4');
    let submitConfig=args.config;
    if(filename!==basename(filename)||!filename.endsWith('.mp4'))throw Error('invalid_video_arguments');
    if(record){
      if(record.taskId!==taskId)throw Error('video_task_not_owned');
      this.requireCurrentRecord(record,live);
      if((remoteProvider(record)??'ark')!==(provider??'ark'))throw Error('video_output_provider_mismatch');
      if(configHash&&(configHash!==record.configHash||frameDigest!==(record.referenceDigest??null))||record.filename&&filename!==record.filename)throw Error('video_output_config_conflict');
      if(!idOk(record.remoteTaskId))throw Error('video_submission_not_confirmed');
    }else{
      if(!args.config)throw Error('video_task_not_owned');
      if(intent&&filename!==(intent.route==='hybrid'?'base.mp4':'video.mp4'))throw Error('video_output_config_conflict');
      if(intent?.route==='hybrid'&&['base.mp4','video.mp4'].some(file=>
        lstatSync(join(args.output_dir,file),{throwIfNoEntry:false})))throw Error('video_file_conflict');
      if(existsSync(join(args.output_dir,'task.json')))throw Error('video_directory_has_existing_task');
      const shot=live.task.filmProduction?.shots.find(s=>s.firstFrame&&join(live.task.sourceWorkspace??live.task.cwd,s.outputDir)===args.output_dir);
      if(shot){
        // The worker reads its own verified copy. Project edits after validation cannot change the submitted pixels.
        const bytes=checkFilmFirstFrame(live.task,shot);
        frameDigest=hash(JSON.stringify([[args.config.first_frame_path,shot.firstFrame.sha256]]));
        if(intent?.route!=='local'){
          const directory=mkdtempSync(join(this.tasks.agentHome(live.task),'first-frame-'));
          const path=join(directory,shot.firstFrame.sha256+'.png');
          writeFileSync(path,bytes,{mode:0o400,flag:'wx'});
          submitConfig={...args.config,first_frame_path:path};
        }
      }
      record={id:operationId,taskId,provider,configHash,referenceDigest:frameDigest,model:args.config.model,outputDir:args.output_dir,remoteStatus:'submitting',createdAt:this.now()};
      if(intent)Object.assign(record,{route:intent.route,overlayDigest:intent.digest});
    }
    const pollMs=args.poll_seconds===undefined?this.pollMs:args.poll_seconds*1000;
    // A production shot returns control immediately and keeps its durable follower.
    // Its default window accommodates long queues; only a requested positive timeout bounds it.
    const film=!!live.task.filmProduction;
    const recast=!!live.task.recastStoryboard;
    if((recast||provider==='bailian'||record.sparkApiDigest)&&!fresh&&record.resumeCode){
      delete record.resumeCode;
      delete record.followFailures;
      record.remoteStatus='submitting';
    }
    const shouldFollow=film||args.timeout_seconds!==0;
    Object.assign(record,{runId,assignmentVersion:binding.task.assignmentVersion??1,autoGenerate:true,generationActionId:id,filename,
      pollMs,followUntil:film&&!args.timeout_seconds?null:this.now()+(args.timeout_seconds??(provider==='bailian'?3600:900))*1000,nextPollAt:this.now()+pollMs,waitingTimedOut:false,
      deliveredAt:null,stoppedAt:null,following:false,resumeIntent:shouldFollow,updatedAt:this.now()});
    const action={id,taskId,runId,stepId,name,fingerprint,videoRecordId:record.id,assignmentVersion:record.assignmentVersion,status:'running',createdAt:this.now()};
    const controller=new AbortController(),combined=AbortSignal.any([controller.signal,...signal?[signal]:[]]);
    this.controllers.add(controller);
    if(record.route==='local'){
      // A stopped local encoder leaves the take planned, with no phantom
      // remote submission to reconcile and no changes to the previous take.
      record.provider='local-overlay';
      record.resumeIntent=false;
      try{
        const result=await this.finishOverlay(record,live,combined,{localAction:action});
        record.recastQuality=await reviewRecastClip(this.tasks,record,record.artifact,combined).catch(()=>undefined);
        if(this.currentFilmRecord(record)&&this.get('remote',record.id)?.generationActionId===id)this.put('remote',record);
        this.changed(taskId);
        return copy(result);
      }catch(error){
        combined.throwIfAborted();
        const code=overlayError(error);
        // Before a first delivery, recheck the existing plan. A failed
        // retake needs its own settled version so feedback and "restore"
        // still point at the preceding successful sample.
        if(!live.run.recastRetake)throw Error(code);
        const result={status:'failed',error:code,output_dir:record.outputDir,videoRecordId:record.id};
        this.tasks.atomic(()=>{
          const current=this.binding(taskId,runId);
          if(this.get('remote',record.id)||recastIntent(current,record.outputDir)?.digest!==intent.digest)
            throw Error('film_shot_attempt_replaced');
          this.put('remote',{...record,overlayBase:intent.base,remoteStatus:'failed',lastError:code,updatedAt:this.now()});
          this.put('action',{...action,status:'settled',result,finishedAt:this.now()});
        });
        this.changed(taskId);
        return result;
      }
      finally{this.controllers.delete(controller);}
    }
    this.put('remote',record);
    this.put('action',action);
    const watch=setInterval(()=>{try{this.binding(taskId,runId);}catch(error){controller.abort(error);}},100);watch.unref();
    let result,observedId,beforeSubmit=false;
    try{
      const callArgs={output_dir:record.outputDir,filename,timeout_seconds:0,...fresh?{config:submitConfig}:{task_id:record.remoteTaskId}};
      const resume=live.run.recastResume;
      let uploadResume;
      if(recast&&!fresh&&resume?.uploadResume&&resume.recordId===record.id){
        if(!live.run.recastGeneration||resume.remoteTaskId!==record.remoteTaskId||
            !live.task.filmActions?.some(a=>a.kind==='recastRetry'&&a.uploadResume===true&&
              a.shotId===resume.shotId&&a.resultRunId===runId&&a.revision===live.task.filmRevision))
          throw Error('recast_retry_stale');
        uploadResume=verifiedVedaUpload(live.task,record,this.tasks.agentHome(live.task),resume.shotId);
      }
      if(!fresh&&!savedDownload(record)&&!localReplay)this.checkRemoteReceipt(record);
      const raw=savedDownload(record)??safeResult(await withSparkVideo(this.db,record,progress=>{
        const request={name,provider,args:callArgs,home:this.home,workspace:binding.workspace,toolRoot:binding.toolRoot,credential,signal:combined,...progress,record,localReplay,
          ...(uploadResume?{uploadResume}:{})};
        return recast&&(fresh||uploadResume)?this.submitRecast(request,taskId,runId):this.transport(request);
      }),credential);
      if(idOk(raw.task_id))observedId=raw.task_id;
      result=fresh?this.submissionRefusal(record,raw,combined):undefined;
      if(!result){
        if(raw.submission_rejection)throw Error(raw.error||'video_response_status_invalid');
        result=this.generationReceipt(record,raw);
        if(record.route==='hybrid')result=await this.hybridReceipt(record,result,live,combined);
        record.remoteTaskId=result.task_id;record.remoteStatus=result.status;record.lastError=result.error??null;
        if(result.artifacts){
          record.artifact=result.artifacts[0];
          if(recast)record.recastQuality=await reviewRecastClip(this.tasks,record,record.artifact,combined).catch(()=>undefined);
        }
        if((recast||record.sparkApiDigest)&&!record.resumeCode&&(result.error||result.error_code)&&pendingStates.has(record.remoteStatus))
          record=noteRecastFailure(record,result.error_code??result.error,result.phase);
      }
    }catch(error){
      const remoteId=record.remoteTaskId??observedId??this.diskState(record)?.id;
      const message=safeResult({error:error.message},credential).error;
      beforeSubmit=fresh&&!remoteId&&error.beforeSubmit===true;
      record.remoteTaskId=remoteId;
      record.lastError=message;
      if(error.sparkNotAccepted&&fresh&&!remoteId&&provider==='minimax-h3-spark'){
        record.remoteStatus='failed';
        beforeSubmit=false;
        result={status:'failed',error:message,error_code:error.sparkNotAccepted,videoRecordId:record.id,output_dir:record.outputDir};
      }else if(beforeSubmit){
        result={status:'failed',error:message,...(recast?{beforeSubmit:true}:{})};
      }else{
        // A verified local replay only reads the saved receipt and file. A broken
        // copy cannot become successful by repeatedly polling the upstream task.
        record.remoteStatus=localReplay?'failed':remoteId?'running':'submission_not_confirmed';
        if(provider==='bailian'&&remoteId&&error.resumeCode)record.resumeCode=error.resumeCode;
        if(localReplay)delete record.artifact;
        result={status:localReplay?'failed':remoteId?'running':'unknown',output_dir:record.outputDir,videoRecordId:record.id};
        if(remoteId)result.task_id=remoteId;
        if(!remoteId||localReplay)result.error=message;
        if((recast||record.sparkApiDigest)&&remoteId&&!localReplay&&!combined.aborted)record=noteRecastFailure(record,error);
      }
    }finally{clearInterval(watch);this.controllers.delete(controller);}
    // The transport may finish after the project has replaced this attempt.
    if(!this.currentFilmRecord(record)||this.get('remote',record.id)?.generationActionId!==id)throw Error('film_shot_attempt_replaced');
    if(record.resumeCode)result={...result,status:'unknown',error:record.resumeCode};
    if(shouldFollow&&pendingStates.has(record.remoteStatus)&&!record.resumeCode&&!combined.aborted){
      try{
        const {task}=this.binding(taskId,runId);
        if(task.automationPaused&&!task.followSubmittedFilmVideo)record.stoppedAt=this.now();
        else{
          record.following=true;
          result.waitingForVideo=true;
        }
      }catch{record.stoppedAt=this.now();}
      if(result.error){record.lastError=result.error;delete result.error;}
    }
    if(beforeSubmit)this.db.prepare('DELETE FROM task_video_remote WHERE id=?').run(record.id);
    else this.put('remote',record);
    this.put('action',{...action,status:'settled',result,finishedAt:this.now()});
    this.changed(taskId);
    return copy(result);
  }
  async perform({id,taskId,runId,stepId,name,args,fingerprint,binding,signal}){
    let remote=remoteTools.has(name)&&name!=='video_submit'?this.remoteFor(taskId,args):null;
    if(remote?.overlayDigest)throw Error('film_use_video_generate');
    if(remote)this.requireCurrentRecord(remote,binding);
    const provider=name==='video_submit'?videoProvider(args.config.model):remoteProvider(remote);
    const key=await this.key(name,provider),live=this.binding(taskId,runId);signal?.throwIfAborted();
    authorizeFilmTool(this.db,live.task,live.run,name,args);
    if(name==='video_submit'){
      const directoryKey=hash(args.output_dir),stored=this.get('remote','video-'+directoryKey);
      if(stored){
        if(stored.taskId!==taskId)throw Error('video_task_not_owned');
        if((stored.provider??'ark')!==provider)throw Error('video_output_provider_mismatch');
        if((provider==='bailian'||provider===sparkVeda.id)&&stored.configHash!==videoConfigHash(args.config))throw Error('video_output_config_conflict');
        return {status:stored.remoteStatus,task_id:stored.remoteTaskId,output_dir:stored.outputDir,videoRecordId:stored.id,alreadySubmitted:true};
      }
      if(existsSync(join(args.output_dir,'task.json')))throw Error('video_directory_has_existing_task');
      remote={id:'video-'+directoryKey,taskId,runId,provider,configHash:videoConfigHash(args.config),...(args.config.model?{model:args.config.model}:{}),assignmentVersion:binding.task.assignmentVersion??1,outputDir:args.output_dir,remoteStatus:'submitting',following:false,createdAt:this.now(),updatedAt:this.now()};this.put('remote',remote);
    }else if(remote){
      remote=this.remoteFor(taskId,args);
      this.requireCurrentRecord(remote,live);
      if(!remote.remoteTaskId)throw Error('video_submission_not_confirmed');
      args={...args,output_dir:remote.outputDir,task_id:remote.remoteTaskId};
    }
    const controller=new AbortController(),combined=AbortSignal.any([controller.signal,...signal?[signal]:[]]);this.controllers.add(controller);
    const action={id,taskId,runId,stepId,assignmentVersion:binding.task.assignmentVersion??1,name,fingerprint,status:'running',createdAt:this.now(),
      ...(remote?{videoRecordId:remote.id}:{}),
      ...(name==='video_edit'&&live.task.filmProduction&&!args.dry_run?{filmEdit:true}:{})};this.put('action',action);
    if(action.filmEdit)this.changed(taskId);
    const watch=setInterval(()=>{try{this.binding(taskId,runId);}catch(error){controller.abort(error);}},100);watch.unref();
    let result,candidate,observedId;
    try{
      if(remote&&name!=='video_submit')this.checkRemoteReceipt(remote);
      const callName=name==='video_wait'?'video_status':name;
      let callArgs=name==='video_wait'?{output_dir:remote.outputDir,task_id:remote.remoteTaskId}:args;
      if(action.filmEdit&&live.run.filmEditPlan){
        candidate=allocateFilmCandidate(live.task,live.run);
        callArgs={...args,config:{...args.config,output:candidate}};
      }
      result=safeResult(await withSparkVideo(this.db,remote,progress=>this.transport({name:callName,provider,args:callArgs,
        home:this.home,workspace:binding.workspace,toolRoot:binding.toolRoot,credential:key,signal:combined,
        supervisedEdit:Boolean(live.run.filmEditPlan),record:remote,...progress})),key);
      if(remote&&!this.currentFilmRecord(remote))throw Error('film_shot_attempt_replaced');
      const submitting=name==='video_submit';
      if(submitting&&idOk(result.task_id))observedId=result.task_id;
      const refusal=submitting?this.submissionRefusal(remote,result,combined):undefined;
      if(refusal){
        result=refusal;
        this.put('remote',{...remote,updatedAt:this.now()});
      }else if(remote){
        const vedaFailure=submitting&&provider===sparkVeda.id&&result.status==='failed'&&observedId;
        if(submitting&&!vedaFailure&&(!observedId||!pendingStates.has(result.status)||result.submission_rejection))throw Error(result.error||'video_submission_not_confirmed');
        if(result.task_id&&remote.remoteTaskId&&result.task_id!==remote.remoteTaskId)throw Error('video_response_task_mismatch');
        remote={...remote,remoteTaskId:result.task_id??remote.remoteTaskId,remoteStatus:result.status??'unknown',updatedAt:this.now(),...(vedaFailure?{lastError:result.error??result.error_code}:{}),...result.path?{artifact:{name:basename(result.path),path:result.path,size:result.size_bytes}}:{}};
        if(remote.sparkApiDigest){
          delete remote.resumeCode;
          const pause=sparkVideoPause(remote,result.error_code??result.error);
          if(pause&&pendingStates.has(remote.remoteStatus)){
            Object.assign(remote,{resumeCode:pause,lastError:pause,following:false});
            result={...result,status:'unknown',error:pause};
          }
        }
        if(name==='video_wait'&&pendingStates.has(remote.remoteStatus)&&!remote.resumeCode){
          const pollMs=args.poll_seconds===undefined?this.pollMs:args.poll_seconds*1000;
          this.binding(taskId,runId);remote={...remote,runId,assignmentVersion:binding.task.assignmentVersion??1,following:true,resumeIntent:true,waitingTimedOut:false,stoppedAt:null,deliveredAt:null,pollMs,followUntil:this.now()+(args.timeout_seconds??60)*1000,nextPollAt:this.now()+pollMs};
          result={...result,waitingForVideo:true,videoRecordId:remote.id};
        }
        this.put('remote',remote);result={...result,output_dir:remote.outputDir,videoRecordId:remote.id};
      }
      if(name==='video_edit'&&live.task.filmProduction&&!args.dry_run&&result.status==='completed'){
        if(candidate){
          action.publication=await preparePublication(live.task,live.run,candidate,result);
          combined.throwIfAborted();
          this.binding(taskId,runId);
          this.put('action',action); // Durable evidence before the exclusive final link.
          result=publishFilmCandidate(live.task,live.run,action.publication);
        }else result.filmExport=await verifyFilmExport(live.task,live.task.filmProduction,result);
      }
      if(result.path)result.artifacts=[{name:basename(result.path),path:result.path,size:result.size_bytes,...result.filmExport?{sha256:result.filmExport.sha256}:{}}];
    }catch(error){
      if(remote&&!this.currentFilmRecord(remote))throw Error('film_shot_attempt_replaced');
      result={status:name==='video_submit'?'unknown':combined.aborted?'cancelled':'failed',error:String(error.message).replaceAll(key||'\0','[redacted]').replace(/https?:\/\/[^\s"<>]+/g,'[remote URL]').slice(0,500)};
      if(remote&&name==='video_submit'&&(provider==='bailian'||sparkModels.has(provider))&&error.beforeSubmit&&!observedId&&!this.diskState(remote)?.id){
        this.db.prepare('DELETE FROM task_video_remote WHERE id=?').run(remote.id);
        result.status='failed';
      }else if(remote&&name==='video_submit'){
        const remoteTaskId=observedId??this.diskState(remote)?.id;
        const notAccepted=!remoteTaskId&&provider==='minimax-h3-spark'&&error.sparkNotAccepted;
        if(notAccepted)Object.assign(result,{status:'failed',error_code:error.sparkNotAccepted});
        remote={...remote,remoteTaskId,remoteStatus:remoteTaskId?'submitted':notAccepted?'failed':'submission_not_confirmed',lastError:result.error,updatedAt:this.now()};
        this.put('remote',remote);
        Object.assign(result,{videoRecordId:remote.id,output_dir:remote.outputDir,...remoteTaskId?{task_id:remoteTaskId,status:'submitted'}:{}});
      }
    }finally{clearInterval(watch);this.controllers.delete(controller);discardFilmCandidate(candidate);}
    this.put('action',{...action,status:'settled',result,finishedAt:this.now()});this.changed(taskId);return copy(result);
  }
  /** Returns task-local records and receipts, excluding prompts and credentials. */
  view(taskId){
    if(!idOk(taskId))throw Error('invalid_video_binding');
    const records=this.db.prepare("SELECT body FROM task_video_remote WHERE json_extract(body,'$.taskId')=? ORDER BY rowid DESC LIMIT 100").all(taskId).map(row=>JSON.parse(row.body));
    return {records:records.map(({sparkApiDigest,...r})=>({...r,localStatus:r.following?'following':r.deliveredAt?'delivered':r.stoppedAt?'stopped':'idle'})),artifacts:this.artifacts(taskId)};
  }
  async preview(taskId,recordId,expectedSha256){
    if(!idOk(taskId)||!idOk(recordId))throw Error('invalid_video_binding');
    const record=this.get('remote',recordId);
    if(!record||record.taskId!==taskId)throw Error('video_task_not_owned');
    const artifact=record.artifact;
    if(!record.autoGenerate||record.remoteStatus!=='succeeded'||!artifact?.sha256||artifact.path!==join(record.outputDir,record.filename))throw Error('video_preview_unavailable');
    if(expectedSha256!==undefined&&artifact.sha256!==expectedSha256)throw Error('film_artifact_changed');
    return {bytes:await readPreviewBytes(artifact,'video_artifact_changed'),contentType:'video/mp4'};
  }
  // A continuation may report the file delivered by the immediately preceding video event.
  generationActionForEvent(taskId,runId){
    if(!runId)return null;
    const run=this.tasks.row('run',runId),event=run.eventContext;
    if(run.taskId!==taskId||event?.kind!=='video'||!event.recordId)return null;
    const remote=this.get('remote',event.recordId);
    if(!remote?.autoGenerate||!remote.artifact||!this.currentFilmRecord(remote)||remote.taskId!==taskId||remote.runId!==run.instructionSource?.previousRunId||remote.assignmentVersion!==(run.assignmentVersion??1))return null;
    const action=this.get('action',remote.generationActionId);
    return action?.result?.status==='succeeded'&&action.result.path===remote.artifact.path?action:null;
  }
  evidence(taskId,runId){
    const rows=this.db.prepare("SELECT body FROM task_video_action WHERE json_extract(body,'$.taskId')=? AND json_extract(body,'$.runId')=? ORDER BY rowid LIMIT 100").all(taskId,runId);
    const actions=rows.map(row=>JSON.parse(row.body)).filter(action=>this.currentAction(action)),delivered=this.generationActionForEvent(taskId,runId);
    if(delivered)actions.push(delivered);
    return actions.map(a=>({id:a.id,stepId:a.stepId,tool:a.name,status:a.result?.status??a.status,result:a.result,createdAt:a.createdAt,finishedAt:a.finishedAt}));
  }
  artifacts(taskId,runId){
    const rows=this.db.prepare("SELECT body FROM task_video_action WHERE json_extract(body,'$.taskId')=? AND (? IS NULL OR json_extract(body,'$.runId')=?) ORDER BY rowid DESC LIMIT 100").all(taskId,runId??null,runId??null);
    const artifacts=rows.flatMap(({body})=>{
      const action=JSON.parse(body);
      if(runId&&!this.currentAction(action))return [];
      return action.result?.artifacts??[];
    });
    artifacts.push(...this.generationActionForEvent(taskId,runId)?.result.artifacts??[]);
    return [...new Map(artifacts.map(artifact=>[artifact.path,artifact])).values()];
  }
  stop(taskId){
    const rows=this.db.prepare("SELECT body FROM task_video_remote WHERE json_extract(body,'$.taskId')=? AND json_extract(body,'$.following')=1").all(taskId);
    for(const {body} of rows){
      const record=JSON.parse(body);
      if(this.currentFilmRecord(record))this.put('remote',{...record,following:false,stoppedAt:this.now(),updatedAt:this.now()});
    }
    this.changed(taskId);
    return this.view(taskId);
  }
  followsAttempt(record,{allowStopped=false}={}){
    const current=this.get('remote',record.id);
    return current&&this.currentFilmRecord(current)&&current.runId===record.runId&&
      current.assignmentVersion===record.assignmentVersion&&current.generationActionId===record.generationActionId&&
      current.remoteTaskId===record.remoteTaskId&&(allowStopped||current.following);
  }
  tick(){if(this.closed)return Promise.resolve();return this.polling??=(this.poll().finally(()=>{this.polling=null;}));}
  async poll(){
    const due=this.db.prepare("SELECT body FROM task_video_remote WHERE json_extract(body,'$.following')=1 AND coalesce(json_extract(body,'$.nextPollAt'),0)<=? ORDER BY coalesce(json_extract(body,'$.nextPollAt'),0),id");
    const records=[];
    for(const {body} of due.iterate(this.now())){
      const record=JSON.parse(body);
      if(this.currentFilmRecord(record))records.push(record);
      if(records.length===4)break;
    }
    for(let record of records){
      if(this.closed)return;
      if(!this.followsAttempt(record))continue;
      let task=this.tasks.row('task',record.taskId);
      if(task.filmProduction&&task.status==='interrupted'&&task.runId===record.runId){
        this.tasks.recoverFilmWait?.(record);task=this.tasks.row('task',record.taskId);
      }
      if(task.closure?.status||['paused','cancelled','cancelling','pausing'].includes(task.status)||
        task.automationPaused&&!task.followSubmittedFilmVideo){this.stop(record.taskId);continue;}
      this.activePollRun=record.runId;
      try{
        if((!terminalStates.has(record.remoteStatus)||record.autoGenerate&&record.remoteStatus==='succeeded'&&!record.artifact?.sha256)&&!record.waitingTimedOut&&!record.resumeCode){
          const binding=this.binding(record.taskId,record.runId,{waiting:true});
          if(binding.task.status!=='waiting_event'){this.put('remote',{...record,nextPollAt:this.now()+(record.pollMs??this.pollMs)});continue;}
          if(record.followUntil&&this.now()>=record.followUntil){
            record={...record,waitingTimedOut:true,updatedAt:this.now()};
            if(record.autoGenerate){
              const action=this.get('action',record.generationActionId);
              const result={status:record.remoteStatus,timed_out:true,task_id:record.remoteTaskId,output_dir:record.outputDir,videoRecordId:record.id};
              if(action)this.put('action',{...action,result,status:'settled',finishedAt:this.now()});
            }
          }else{
            if(!savedDownload(record))this.checkRemoteReceipt(record);
            const provider=remoteProvider(record);
            const key=savedDownload(record)?'':await this.key('video_status',provider);
            if(!this.followsAttempt(record))continue;
            // The local CLI may still be writing the old directory after stop().
            // Keep the attempt current until its transport has actually exited.
            const lock=this.db.prepare('INSERT OR IGNORE INTO temp.active_video_poll VALUES (?)').run(record.id);
            if(!lock.changes)continue;
            const controller=new AbortController();this.controllers.add(controller);
            const name=record.autoGenerate?'video_generate':'video_status';
            const args={output_dir:record.outputDir,task_id:record.remoteTaskId,...record.autoGenerate?{filename:record.filename,timeout_seconds:0}:{}};
            let result;
            try{
              result=savedDownload(record)??safeResult(await withSparkVideo(this.db,record,progress=>this.transport({name,args,provider,record,
                home:this.home,workspace:binding.workspace,toolRoot:binding.toolRoot,credential:key,signal:controller.signal,...progress})),key);
              if(record.autoGenerate&&record.route==='hybrid'){
                if(!this.followsAttempt(record,{allowStopped:true}))continue;
                result=await this.hybridReceipt(record,this.generationReceipt(record,result),binding,controller.signal,true);
              }
            }finally{
              this.controllers.delete(controller);
              this.db.prepare('DELETE FROM temp.active_video_poll WHERE record_id=?').run(record.id);
            }
            if(!this.followsAttempt(record,{allowStopped:true}))continue;
            if(result.task_id&&result.task_id!==record.remoteTaskId)throw Error('video_response_task_mismatch');
            if(record.autoGenerate){
              if(record.route!=='hybrid')result=this.generationReceipt(record,result);
              if(result.artifacts){
                record.artifact=result.artifacts[0];
                if(task.recastStoryboard){
                  record.recastQuality=await reviewRecastClip(this.tasks,record,record.artifact,this.tasks.recastSignal).catch(()=>undefined);
                  if(!this.followsAttempt(record,{allowStopped:true}))continue;
                }
              }
              if(terminalStates.has(result.status)||record.resumeCode){
                const action=this.get('action',record.generationActionId);
                if(action)this.put('action',{...action,result:record.resumeCode?{...result,status:'unknown'}:result,status:'settled',finishedAt:this.now()});
              }
            }
            record={...record,remoteStatus:result.status??'unknown',lastError:result.error??null,updatedAt:this.now()};
            if((task.recastStoryboard||record.sparkApiDigest)&&!record.resumeCode&&(result.error||result.error_code)&&pendingStates.has(record.remoteStatus))
              record=noteRecastFailure(record,result.error_code??result.error,result.phase);
            else delete record.followFailures;
          }
        }
        const current=this.get('remote',record.id);
        record={...record,...current?.following===false?{following:false,stoppedAt:current.stoppedAt,deliveredAt:current.deliveredAt}:{},nextPollAt:this.now()+retryDelay(record,record.pollMs??this.pollMs)};this.put('remote',record);this.changed(record.taskId);
        if(!record.following)continue;
        if((terminalStates.has(record.remoteStatus)||record.waitingTimedOut||record.resumeCode)&&record.resumeIntent&&this.onReady){
          if(!this.followsAttempt(record))continue;
          const delivered=await this.onReady(copy(record));
          if((delivered===true||delivered?.delivered===true)&&this.followsAttempt(record))this.put('remote',{...record,following:false,deliveredAt:this.now(),updatedAt:this.now()});
        }
      }catch(error){
        if(!this.followsAttempt(record,{allowStopped:true}))continue;
        const current=this.get('remote',record.id);
        const bailianIssue=current.provider==='bailian'&&(error.resumeCode||
          (error.message==='bailian_credentials_unavailable'&&error.message));
        if(bailianIssue&&current.following&&!current.resumeCode&&!this.closed){
          this.put('remote',{...current,resumeCode:bailianIssue,lastError:bailianIssue,nextPollAt:this.now(),updatedAt:this.now()});
          this.changed(record.taskId);
        }else if((task.recastStoryboard||current.sparkApiDigest)&&current.following&&!terminalStates.has(current.remoteStatus)&&!current.resumeCode&&!this.closed){
          const next=noteRecastFailure(current,error);
          this.put('remote',{...next,nextPollAt:this.now()+(next.resumeCode?0:retryDelay(next,this.pollMs)),updatedAt:this.now()});
          this.changed(record.taskId);
        }else if(!current.resumeCode)this.put('remote',{...current,nextPollAt:this.now()+this.pollMs,updatedAt:this.now(),
          lastError:/credential/.test(error.message)?(record.provider==='bailian'?'bailian_credentials_unavailable':'video_credentials_unavailable'):'video_followup_retry'});
      }finally{
        this.activePollRun=null;
      }
    }
  }
  async close(){this.closed=true;for(const controller of this.controllers)controller.abort(Error('video_service_closed'));await Promise.allSettled([...this.inflight.values()].map(v=>v.promise).concat(this.polling?[this.polling]:[]));}
}

/** A project edition owns one production task. Shot jobs remain owned by the task that submitted them. */
import {createHash} from 'node:crypto';
import {closeSync,constants,fstatSync,lstatSync,openSync,readdirSync,readFileSync,readSync,realpathSync} from 'node:fs';
import {dirname,isAbsolute,join,normalize} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {enrichFilmStatus,initFilmEvidence} from './film-production-evidence.mjs';
import {filmProgress} from './film-progress.mjs';
import {filmEditErrorText} from '../film-edit-messages.mjs';
import {recastReceiptMatches,recoveryMessage} from './recast-recovery.mjs';
import {filmTimelineIdentity} from './film-edit-plan.mjs';
import {legacyArkRejection} from '../skills/video-submission.mjs';
import {videoConnection} from '../spark-connection.mjs';
import {vedaFailure} from '../skills/veda.mjs';
import {isHappyWanModel,recastMediaFor,recastTaskModel,seedanceFast,sparkVeda} from '../aesthetic-video-models.mjs';
import {isFilmNativeSpecAnswer,isFilmNativeSpecQuestion} from '../film-spec-answer.mjs';
import {supportsSparkVideoApi,verifySkillSnapshot} from '../skills/bundle.mjs';
import {hasSparkApiProfile} from '../images/spark-api.mjs';
import {ROOT} from '../../runtime/sources.mjs';

const text=(v,n)=>typeof v==='string'&&v.length>0&&v.length<=n&&v.trim()===v&&!/[\u0000-\u001f]/.test(v);
const identifier=v=>text(v,64)&&/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u.test(v);
const members=(v,keys)=>v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).every(k=>keys.includes(k));
const relativePath=v=>text(v,600)&&!isAbsolute(v)&&!v.includes('\\')&&v!=='.'&&normalize(v)===v&&!v.endsWith('/')&&!v.split('/').some(p=>p==='..'||p==='.git'||p.startsWith('~'));
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const invalid=()=>{throw Error('invalid_film_production');};
const openTask=r=>r&&!r.managementReview&&!r.parentTaskId&&r.kind==='agent'&&!r.media&&!r.documentResearch&&r.permission==='full';
const noGeneration={generateShots:[],allowEdit:false};
const row=(db,kind,id)=>{const value=db.prepare('SELECT body FROM '+kind+' WHERE id=?').get(id);return value&&JSON.parse(value.body);};
const hasTable=(db,name)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);

const pathParameter={type:'string',description:'当前项目内的相对路径。'};
export const filmScopeParameter={type:'object',additionalProperties:false,description:'本轮用户明确授权的全部生成镜号及本地拼片许可。仅查询时用 film_production_status。',properties:{
  generateShots:{type:'array',required:true,items:{type:'string'}},allowEdit:{type:'boolean',required:true},
  retries:{type:'array',description:'仅用于用户明确要求重新生成某镜。保留旧尝试，并指定该镜新目录。未知接单状态不能重投。',items:{type:'object',additionalProperties:false,properties:{shotId:{type:'string',required:true},outputDir:{...pathParameter,required:true},model:{type:'string',description:'仅在用户明确指定换模时填写受支持的模型 ID；省略则沿用此镜当前模型。'}}}},
}};
export const filmPlanParameter={type:'object',additionalProperties:false,description:'项目内一个制作版次仅创建一个主任务。列全片计划及当前获准镜号，实际本地拼片需另有授权与输出路径。',properties:{
  version:{type:'string',required:true},shots:{type:'array',required:true,items:{type:'object',additionalProperties:false,properties:{
    id:{type:'string',required:true},label:{type:'string'},kind:{type:'string',enum:['generate','local']},model:{type:'string'},outputDir:pathParameter,start:{type:'number'},end:{type:'number'},
    firstFrame:{type:'object',additionalProperties:false,description:'医美整片生成镜已定稿并复核的本地首帧 PNG。',properties:{path:{...pathParameter,required:true},sha256:{type:'string',required:true}}},
  }}},scope:{...filmScopeParameter,required:true},timelinePath:pathParameter,exportPath:pathParameter,
  target:{type:'object',additionalProperties:false,properties:{duration:{type:'number',required:true},width:{type:'integer',required:true},height:{type:'integer',required:true},fps:{type:'number',required:true}}},
}};

export function normalizeFilmScope(value,plan){
  if(!members(value,['generateShots','allowEdit','retries'])||typeof value.allowEdit!=='boolean'||!Array.isArray(value.generateShots)||
      value.generateShots.length>plan.shots.length||new Set(value.generateShots).size!==value.generateShots.length||
      value.generateShots.some(id=>!plan.shots.some(s=>s.id===id&&s.kind==='generate'))||
      (value.allowEdit&&(!plan.exportPath||!plan.timelinePath||!plan.target)))throw Error('invalid_film_scope');
  return {generateShots:[...value.generateShots].sort(),allowEdit:value.allowEdit};
}
export function normalizeFilmPlan(value){
  if(!members(value,['version','shots','scope','target','timelinePath','exportPath'])||!identifier(value.version)||!Array.isArray(value.shots)||
      !value.shots.length||value.shots.length>50||value.scope?.retries!==undefined)invalid();
  const shots=value.shots.map(s=>{
    if(!members(s,['id','kind','label','outputDir','model','start','end','firstFrame'])||!identifier(s.id)||(s.label!==undefined&&!text(s.label,160)))invalid();
    const kind=s.kind??'generate';
    if(kind==='generate'){if(!relativePath(s.outputDir)||!text(s.model,160))invalid();}
    else if(kind!=='local'||s.model!==undefined||s.outputDir!==undefined)invalid();
    const shot={id:s.id,kind,...s.label?{label:s.label}:{},...kind==='generate'?{model:s.model,outputDir:s.outputDir}:{}};
    if(s.firstFrame!==undefined){
      const frame=s.firstFrame;
      if(kind!=='generate'||!members(frame,['path','sha256'])||!relativePath(frame.path)||!frame.path.toLowerCase().endsWith('.png')||
          !/^[a-f0-9]{64}$/.test(frame.sha256))invalid();
      shot.firstFrame={path:frame.path,sha256:frame.sha256};
    }
    if(s.start!==undefined||s.end!==undefined){
      if(!Number.isFinite(s.start)||!Number.isFinite(s.end)||s.start<0||s.end<=s.start)invalid();
      Object.assign(shot,{start:s.start,end:s.end});
    }
    return shot;
  });
  const dirs=shots.filter(s=>s.kind==='generate').map(s=>s.outputDir);
  if(new Set(shots.map(s=>s.id)).size!==shots.length||new Set(dirs).size!==dirs.length)invalid();
  const plan={version:value.version,shots};
  if(value.target!==undefined){
    const t=value.target;
    if(!members(t,['duration','width','height','fps'])||!Number.isInteger(t.width)||!Number.isInteger(t.height)||
      ![t.duration,t.width,t.height,t.fps].every(n=>Number.isFinite(n)&&n>0))invalid();
    plan.target={duration:t.duration,width:t.width,height:t.height,fps:t.fps};
  }
  for(const k of ['timelinePath','exportPath'])if(value[k]!==undefined){if(!relativePath(value[k]))invalid();plan[k]=value[k];}
  if(plan.exportPath&&(!plan.exportPath.endsWith('.mp4')||plan.timelinePath===plan.exportPath||dirs.some(d=>plan.exportPath.startsWith(d+'/'))))invalid();
  plan.scope=normalizeFilmScope(value.scope,plan);
  return plan;
}
export function initFilmProduction(db){
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS film_task_edition ON background_task(json_extract(body,'$.projectId'),json_extract(body,'$.filmProduction.version')) WHERE json_extract(body,'$.filmProduction.version') IS NOT NULL");
  initFilmEvidence(db);
}
export const filmPlanFingerprint=digest;
export function filmOverview(db,task,{cache,status=filmStatus(db,task,{cache})}={}){
  const generated=status.shots.filter(s=>s.kind==='generate');
  const ready=generated.filter(s=>s.status==='succeeded'&&s.fileStatus==='available');
  const reviewItems=[];
  if(!status.closure&&task.projectId){
    const identity={projectId:task.projectId,taskId:task.id,version:status.version};
    for(const shot of ready){
      const sha256=shot.artifact.sha256;
      reviewItems.push({...identity,shotId:shot.id,sha256,createdAt:shot.readyAt,
        accepted:shot.review?.status==='accepted'&&shot.review.sha256===sha256});
    }
    if(status.outputStatus==='available'){
      const {sha256,review,readyAt}=status.output;
      reviewItems.push({...identity,sha256,createdAt:readyAt,accepted:review?.status==='accepted'&&review.sha256===sha256});
    }
  }
  return {version:status.version,totalGenerated:generated.length,generated:ready.length,progress:status.progress,reviewItems,
    ...(status.outputStatus?{outputStatus:status.outputStatus}:{})};
}
export function filmByVersion(db,projectId,version){
  if(!projectId||!identifier(version))throw Error('invalid_film_production');
  const value=db.prepare("SELECT body FROM background_task WHERE json_extract(body,'$.projectId')=? AND json_extract(body,'$.filmProduction.version')=?").get(projectId,version);
  return value&&JSON.parse(value.body);
}
export function filmMastersForSource(db,task){
  if(!task.projectId)return [];
  const rows=db.prepare(`SELECT master.id AS taskId,json_extract(master.body,'$.filmProduction.version') AS version,
      json_group_array(json_extract(link.value,'$.shotId') ORDER BY link.key) AS shotIds
    FROM background_task AS master JOIN json_each(master.body,'$.filmHistory') AS link
    WHERE json_extract(master.body,'$.projectId')=? AND json_extract(master.body,'$.filmProduction.version') IS NOT NULL
      AND master.id<>? AND coalesce(json_extract(master.body,'$.closure.status'),'') NOT IN ('closing','closed')
      AND json_extract(link.value,'$.taskId')=?
    GROUP BY master.id ORDER BY master.rowid DESC`).all(task.projectId,task.id,task.id);
  return rows.map(({taskId,version,shotIds})=>({taskId,version,shotIds:JSON.parse(shotIds)}));
}
export function filmProjectPath(task,value){
  if(!relativePath(value))invalid();
  const root=realpathSync(task.sourceWorkspace??task.cwd),path=join(root,value);
  let existing=path;
  while(existing!==root){
    try{lstatSync(existing);break;}catch(error){if(error.code!=='ENOENT')throw error;}
    existing=dirname(existing);
  }
  if(realpathSync(existing)!==existing)throw Error('film_path_changed');
  return path;
}
export function checkFilmFirstFrame(task,shot){
  if(!shot.firstFrame)throw Error('film_first_frame_required:'+shot.id);
  const path=filmProjectPath(task,shot.firstFrame.path);
  const info=lstatSync(path,{throwIfNoEntry:false});
  if(!info?.isFile()||!info.size||info.size>30*1024*1024)throw Error('film_first_frame_unavailable:'+shot.id);
  const bytes=readFileSync(path);
  if(!bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))||
      createHash('sha256').update(bytes).digest('hex')!==shot.firstFrame.sha256)
    throw Error('film_first_frame_changed:'+shot.id);
  return bytes;
}

function recordAt(db,task,shot){
  if(!hasTable(db,'task_video_remote')||!shot.outputDir)return;
  const absolute=join(task.sourceWorkspace??task.cwd,shot.outputDir);
  const id='video-'+createHash('sha256').update(absolute).digest('hex');
  const record=row(db,'task_video_remote',id);
  if(record?.taskId===task.id)return record;
  const link=task.filmHistory?.find(h=>h.shotId===shot.id&&h.recordId===id);
  if(link&&record?.taskId===link.taskId)return record;
}
const approvedRetake=(task,shot)=>task.filmActions?.findLast(a=>a.kind==='recastRetake'&&
  a.retake.shotId===shot.id&&a.retake.outputDir===shot.outputDir)?.retake;

// A cloud take can only use the confirmed frame, timing and host-planned motion.
// Use the same construction for dispatch and for the final live authorization.
export function approvedHappyWanConfig(task,shot,retake=approvedRetake(task,shot)){
  const model=recastTaskModel(task);
  if(!isHappyWanModel(model)||shot.model!==model||!shot.firstFrame)throw Error('film_shot_not_authorized');
  const {recipes,motions}=task.recastStoryboard;
  const recipe=recipes?.find(r=>r.id===shot.id);
  const motion=motions?.find(m=>m.id===shot.id&&m.sha256===shot.firstFrame.sha256);
  const policy=recastMediaFor(model).motion;
  const intent=retake??motion;
  const prompt=intent?.prompt??(intent?.route==='local'?recipe?.prompt:undefined);
  if(!Number.isInteger(recipe?.duration)||recipe.duration<policy.minSeconds||recipe.duration>policy.maxSeconds||
      typeof prompt!=='string'||!prompt.trim()||!motion||
      !isDeepStrictEqual(retake,approvedRetake(task,shot)))throw Error('recast_storyboard_changed');
  return {model,first_frame_path:filmProjectPath(task,shot.firstFrame.path),prompt,duration:recipe.duration,
    ratio:policy.ratio,resolution:policy.resolution,generate_audio:policy.audio,watermark:policy.watermark};
}

export function matchingTake(task,shot,record){
  if(!record)return false;
  if(!task.recastStoryboard)return true;
  try{if(recastTaskModel(task)!==shot.model)return false;}
  catch{return false;}
  if(!recastReceiptMatches(record,shot.model))return false;
  if(!isHappyWanModel(shot.model))return true;
  const motion=task.recastStoryboard.motions?.find(m=>m.id===shot.id&&m.sha256===shot.firstFrame?.sha256);
  const intent=approvedRetake(task,shot)??motion;
  if(!motion||!record.autoGenerate||record.taskId!==task.id||
      record.outputDir!==join(task.sourceWorkspace??task.cwd,shot.outputDir)||
      (record.route??'veda')!==intent.route)return false;
  // A hybrid base.mp4 is never a finished sample, even after the remote
  // provider reports success. Only the host-published video can be edited.
  return !record.artifact||(record.filename==='video.mp4'&&record.artifact.path===join(record.outputDir,'video.mp4')&&
    (record.route==='local'||!!record.remoteTaskId));
}
export function filmArtifactFileStatus(artifact,{cache}={}){
  if(!artifact?.path||!/^[0-9a-f]{64}$/.test(artifact.sha256??''))return 'unverified';
  let fd;
  try{
    if(realpathSync(artifact.path)!==artifact.path)return 'changed';
    fd=openSync(artifact.path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
    const s=fstatSync(fd,{bigint:true});
    if(!s.isFile()||s.size!==BigInt(artifact.size)||s.size<=0n)return 'changed';
    const key=v=>[v.dev,v.ino,v.size,v.mtimeNs,v.ctimeNs].join(':');
    const signature=key(s)+':'+artifact.sha256;
    if(cache?.get(artifact.path)===signature)return 'available';
    const hash=createHash('sha256'),chunk=Buffer.allocUnsafe(128*1024);let remaining=artifact.size;
    while(remaining>0){const n=readSync(fd,chunk,0,Math.min(remaining,chunk.length),null);if(!n)return 'changed';hash.update(chunk.subarray(0,n));remaining-=n;}
    if(hash.digest('hex')!==artifact.sha256||key(lstatSync(artifact.path,{bigint:true}))!==key(s)||realpathSync(artifact.path)!==artifact.path)return 'changed';
    if(cache?.size>=300)cache.clear();
    cache?.set(artifact.path,signature);return 'available';
  }catch(e){return e.code==='ENOENT'?'missing':'changed';}finally{if(fd!==undefined)closeSync(fd);}
}
function editPlanState(task){
  const {target,timelinePath,exportPath}=task.filmProduction;
  if(!target||!timelinePath||!exportPath)return 'incomplete';
  try{
    if(lstatSync(filmProjectPath(task,exportPath),{throwIfNoEntry:false}))return 'occupied';
    return lstatSync(filmProjectPath(task,timelinePath),{throwIfNoEntry:false})?.isFile()?'ready':'unavailable';
  }catch{return 'unavailable';}
}

// Older clients sent a fixed /ask message and could record a decision before dispatch failed.
// Only surface that exact click for the same unchanged edition. It never grants edit scope.
function previousComposeRequest(db,task,run,status){
  if(!hasTable(db,'opennova_project_record')||!hasTable(db,'records'))return;
  const text=`我授权继续制作主任务 ${task.id}（制作版本 ${status.version}）。按这个版本已确认的分镜，仅用现有素材在本地剪辑、合成并导出成片。不要重新生成镜头或发布。`;
  const request=db.prepare(`SELECT r.id, json_extract(r.body,'$.createdAt') AS clicked
    FROM opennova_project_record d JOIN records r ON r.id=json_extract(d.body,'$.sourceRequestId')
    WHERE d.project_id=? AND d.status='active' AND json_extract(d.body,'$.type')='decision'
    AND json_extract(d.body,'$.source.kind')='user' AND json_extract(d.body,'$.source.quote')=?
    AND r.kind='request' AND json_extract(r.body,'$.source')='web' AND json_extract(r.body,'$.projectId')=d.project_id
    AND json_extract(r.body,'$.input')=? ORDER BY clicked DESC LIMIT 1`).get(task.projectId,text,text);
  if(!Number.isFinite(request?.clicked))return;
  if(run?.createdAt>request.clicked||task.filmActions?.some(action=>action.at>request.clicked)||
      status.shots.some(shot=>shot.updatedAt>request.clicked||shot.review?.at>request.clicked))return;
  try{
    const timeline=lstatSync(filmProjectPath(task,status.timelinePath));
    if(timeline.mtimeMs<=request.clicked)return request.id;
  }catch{} // The timeline can be removed between polling and the filesystem check.
}

// Build 42 reserved an ID before uploading, then lost the distinction between
// an unconfirmed handoff and a slow running job after five failed polls.
// This is a read-only projection. Only the locked Spark check can permit start.
function shotRecoveryCode(task,shot,record,action){
  const code=record.resumeCode;
  if(!task.recastStoryboard||!shot.firstFrame||record.provider!==sparkVeda.id||
      !/^veda_[a-f0-9]{32}$/.test(record.remoteTaskId)||record.following||record.artifact||record.overlayBase||
      code!=='video_poll_stalled'||record.taskId!==task.id)return code;
  const result=action?.result;
  try{
    if(record.outputDir!==filmProjectPath(task,shot.outputDir))return code;
    const {value}=readFilmReceipt(join(record.outputDir,'task.json'));
    // Only an interruption before the first job PUT permits an API upload retry.
    if((record.sparkApiDigest||value.sparkApi||value.transport==='api')&&value.error_code!=='spark_upload_interrupted')return code;
    if(value.id===record.remoteTaskId&&value.provider===record.provider&&value.not_accepted===false&&
        value.status==='submission_not_confirmed'&&['spark_submit_unconfirmed','spark_upload_interrupted'].includes(value.error_code)&&
        action?.videoRecordId===record.id&&result?.task_id===value.id&&
        (!result.error_code||['spark_submit_unconfirmed','spark_upload_interrupted'].includes(result.error_code)))
      return 'spark_upload_interrupted';
  }catch{} // Keep the original read-only recovery if evidence is incomplete.
  return code;
}

// Only describe the delivered take. Legacy receipts have no tracking mode,
// and renderer diagnostics and landmark coordinates do not belong in the UI.
function overlayTracking(stats){
  if(!stats||stats.tracked===false)return;
  const {trackingMode,landmarkCount,meshFallback}=stats;
  if(trackingMode==='face_mesh')return {trackingMode,...(Number.isSafeInteger(landmarkCount)&&landmarkCount>0?{landmarkCount}:{})};
  if(trackingMode==='optical_flow')return {trackingMode,meshFallback:meshFallback===true};
}

export function filmStatus(db,task,{verify=true,cache}={}){
  const plan=task.filmProduction;
  if(!plan)throw Error('film_production_not_found');
  const shots=plan.shots.map(shot=>{
    const r=recordAt(db,task,shot);
    // The first receipt also anchors the immutable initial plan. A restored
    // take remains in that ledger, but is not a previous take in this view.
    const seen=new Set([r?.id]);
    const prior=(task.filmAttempts??[]).filter(a=>{
      if(a.shotId!==shot.id||seen.has(a.recordId))return false;
      seen.add(a.recordId);
      return true;
    }).map(a=>{
      const old=hasTable(db,'task_video_remote')&&row(db,'task_video_remote',a.recordId);
      return {recordId:a.recordId,sourceTaskId:a.taskId,outputDir:a.outputDir,model:a.model??old?.model,
        ...(old?.submissionCorrection?{submissionCorrection:old.submissionCorrection}:{})};
    });
    const attempts=prior.length?{previousAttempts:prior}:{};
    if(task.recastStoryboard&&shot.kind==='generate'){
      const retake=approvedRetake(task,shot);
      const route=r?.route??(retake??task.recastStoryboard.motions?.find(m=>m.id===shot.id))?.route;
      if(route)attempts.route=route;
    }
    if(!r)return {...shot,...attempts,status:'planned'};
    if(!matchingTake(task,shot,r))return {...shot,...attempts,status:'unknown',recordId:r.id,
      failureMessage:shot.id+' 的生成回执与已确认的镜头不一致，请核对原任务。'};
    const status=r.remoteStatus;
    const connection=r.runId===task.runId&&['running','waiting_event'].includes(task.status)?videoConnection(db,r):undefined;
    const projected=r.resumeCode||status==='running'&&r.lastError?'unknown':['succeeded','failed','running'].includes(status)?status:['expired','cancelled'].includes(status)?'failed':['pending','submitted','queued','processing'].includes(status)?'pending':'unknown';
    const artifact=r.artifact;
    const overlayStats=projected==='succeeded'&&artifact&&overlayTracking(r.overlayStats);
    const action=r.generationActionId&&hasTable(db,'task_video_action')?row(db,'task_video_action',r.generationActionId):undefined;
    const recoveryCode=shotRecoveryCode(task,shot,r,action);
    const metadata=action?.result?.metadata;
    const measurements=metadata&&Number.isFinite(metadata.duration)?{metadata:{duration:metadata.duration,width:metadata.width,height:metadata.height,fps:metadata.fps,has_audio:metadata.has_audio}}:{};
    return {...shot,...attempts,...measurements,status:projected,recordId:r.id,sourceTaskId:r.taskId,remoteTaskId:r.remoteTaskId,following:!!r.following,
      ...(connection?{connection}:{}),
      ...(overlayStats?{overlayStats}:{}),
      ...(r.recastQuality?{quality:r.recastQuality}:{}),
      ...(recoveryCode?{recoveryCode,failureMessage:recoveryMessage(shot.id,recoveryCode,shot.model)}:{}),
      ...(projected==='failed'&&r.route==='local'?{failureMessage:shot.id+' '+(filmEditErrorText(r.lastError)||'本地图形合成失败。')}:
        projected==='failed'&&shot.model===sparkVeda.id?vedaFailure(shot.id,action?.result,r.lastError):
        task.recastStoryboard&&r.provider==='bailian'&&status==='submission_not_confirmed'?
          {failureMessage:shot.id+' 百炼尚未返回任务编号，请先核对百炼任务记录，避免重复提交。'}:{}),
      ...(r.submissionCorrection?{submissionCorrection:r.submissionCorrection}:{}),...(r.submissionRejection?{submissionRejection:r.submissionRejection}:{}),
      updatedAt:r.updatedAt,...r.following?{nextPollAt:r.nextPollAt,followUntil:r.followUntil}:{},waitingTimedOut:!!r.waitingTimedOut,
      ...(artifact?{artifact:{path:artifact.path,size:artifact.size,sha256:artifact.sha256},fileStatus:verify?filmArtifactFileStatus(artifact,{cache}):'unverified',
        readyAt:r.deliveredAt??action?.finishedAt??r.updatedAt??r.createdAt??task.createdAt??0}:{})};
  });
  const run=task.runId&&hasTable(db,'background_run')&&row(db,'background_run',task.runId);
  const job=run&&hasTable(db,'background_job')&&row(db,'background_job',run.jobId);
  const interruptedShot=job?.cleanupAfterReboot&&run.recastGeneration&&task.status==='interrupted'&&
    shots.find(shot=>shot.kind==='generate'&&shot.status!=='succeeded');
  const preflight=run?.recastPreflight?.shotId??(interruptedShot?.status==='planned'?interruptedShot.id:undefined);
  const status={taskId:task.id,runId:task.runId,projectId:task.projectId,title:task.title,taskStatus:task.status,revision:task.filmRevision??1,
    ...(preflight?{preflightShotId:preflight}:{}),
    ...plan,shots,...task.aestheticVideoModel?{aestheticVideoModel:task.aestheticVideoModel}:{},...task.closure?.status?{closure:task.closure.status}:{},error:job?.agentResult?.error??job?.error??undefined};
  if(task.runId&&hasTable(db,'team_review')){
    status.reviewStatus=db.prepare(`SELECT json_extract(body,'$.status') AS status FROM team_review
      WHERE json_extract(body,'$.taskId')=? AND json_extract(body,'$.runId')=? ORDER BY rowid DESC LIMIT 1`).get(task.id,task.runId)?.status;
  }
  if(task.filmAutoCompose&&task.filmAutoCompose.revision===task.filmRevision)status.autoCompose=true;
  const timeline=filmTimelineIdentity(task);
  status.timelineSha256=timeline?.digest??null;
  if(run?.filmEditPlan){
    const action=task.filmActions?.find(item=>item.kind==='compose'&&item.resultRunId===run.id);
    if(action)status.composeReceipt={taskId:task.id,runId:run.id,version:plan.version,revision:action.revision,status:run.status,
      actionId:action.id,timelineSha256:action.timelineSha256};
  }
  enrichFilmStatus(db,task,status,timeline);
  const editAction=task.runId&&plan.scope?.allowEdit&&hasTable(db,'task_video_action')&&db.prepare(`
    SELECT json_extract(body,'$.status') AS status FROM task_video_action WHERE json_extract(body,'$.taskId')=?
    AND json_extract(body,'$.runId')=? AND json_extract(body,'$.filmEdit')=1 ORDER BY rowid DESC LIMIT 1`).get(task.id,task.runId);
  const canResume=task.kind==='agent'&&!task.closure?.status&&job?.cleanupConfirmed===true&&
    ['completed','failed','cancelled','interrupted','paused','waiting_input'].includes(task.status);
  const editPlan=editPlanState(task);
  if(canResume&&editPlan==='ready'&&status.timelineSha256&&!status.output&&!plan.scope?.allowEdit){
    const prior=previousComposeRequest(db,task,run,status);
    if(prior)status.previousComposeRequestId=prior;
  }
  const newExport=task.recastStoryboard&&status.outputStatus==='outdated'&&
    task.filmActions?.some(a=>a.kind==='recastRetake'&&a.exportPath===plan.exportPath)&&
    task.filmAutoCompose?.timelineSha256===status.timelineSha256;
  status.progress=filmProgress(status,{canResume,newExport,editAction,editPlan:editPlan==='ready'&&!status.timelineSha256?'unavailable':editPlan});
  if(task.recastStoryboard&&(run?.recastGeneration||run?.filmEditPlan)){
    const label=({pausing:'正在暂停制作',paused:'制作已暂停',cancelling:'正在取消制作',cancelled:'本轮制作已取消'})[task.status];
    if(label)status.progress={...status.progress,phase:task.status,label,hideFromDock:false,canRequestEdit:false,
      summary:run.filmEditPlan?'已生成的镜头会保留。':isHappyWanModel(task.aestheticVideoModel)?
        '已生成的镜头会保留，已提交到百炼的任务可能仍在运行。':'已生成的镜头会保留，已提交到 Spark 的任务可能仍在运行。'};
  }
  return status;
}

// Caller owns the transaction. Importing attaches observed receipts, without starting work or granting permissions.
export function importFilm(db,{id,projectId,filmProduction,history=[]}){
  const task=row(db,'background_task',id);
  if(!openTask(task)||!projectId||task.projectId!==projectId||['queued','running','pausing','cancelling','blocked','waiting_event'].includes(task.status))throw Error('film_import_unavailable');
  const plan=normalizeFilmPlan({...filmProduction,scope:noGeneration}),existing=filmByVersion(db,projectId,plan.version);
  if(existing&&existing.id!==id)throw Error('film_version_conflict');
  if(!Array.isArray(history)||history.length>plan.shots.length||new Set(history.map(h=>h.shotId)).size!==history.length)throw Error('invalid_film_history');
  for(const h of history){
    if(!members(h,['shotId','taskId','recordId']))throw Error('invalid_film_history');
    const src=row(db,'background_task',h.taskId),r=row(db,'task_video_remote',h.recordId),shot=plan.shots.find(s=>s.id===h.shotId);
    if(!src||!shot?.outputDir||src.projectId!==projectId||src.sourceWorkspace!==task.sourceWorkspace||r?.taskId!==h.taskId||
        r.outputDir!==filmProjectPath(task,shot.outputDir)||r.model!==shot.model)throw Error('invalid_film_history');
  }
  const signature=digest({plan,history});
  if(task.filmProduction){if(task.filmImportFingerprint!==signature)throw Error('film_version_conflict');return id;}
  Object.assign(task,{filmProduction:plan,filmRevision:1,filmHistory:history,filmImportFingerprint:signature,filmInitialFingerprint:digest(plan)});
  db.prepare('UPDATE background_task SET body=? WHERE id=?').run(JSON.stringify(task),id);
  return id;
}

export function readFilmReceipt(path){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
  try{
    const st=fstatSync(fd,{bigint:true});
    if(!st.isFile()||st.size<1n||st.size>65536n)throw Error('film_correction_evidence_mismatch');
    const bytes=Buffer.alloc(Number(st.size)+1);
    const n=readSync(fd,bytes);
    const after=lstatSync(path,{bigint:true});
    if(n!==Number(st.size)||['dev','ino','size','mtimeNs','ctimeNs'].some(k=>st[k]!==after[k]))throw Error('film_correction_evidence_mismatch');
    const data=bytes.subarray(0,n);
    return {value:JSON.parse(data),sha256:createHash('sha256').update(data).digest('hex')};
  }finally{closeSync(fd);}
}

/** Exact, operator-only history repair. Caller owns a transaction and quiesces the host before applying. */
export function correctFilmSubmission(db,input,{apply=false,now=Date.now}={}){
  if(!members(input,['id','projectId','version','filmRevision','runId','shotId','recordId','receiptSha256','reason'])||
      ![input.id,input.projectId,input.runId].every(v=>text(v,120)&&/^[\w-]+$/.test(v))||
      !identifier(input.version)||!identifier(input.shotId)||!Number.isSafeInteger(input.filmRevision)||input.filmRevision<1||
      !/^video-[a-f0-9]{64}$/.test(input.recordId??'')||!/^[a-f0-9]{64}$/.test(input.receiptSha256??'')||!text(input.reason,500))throw Error('invalid_film_correction');
  const task=row(db,'background_task',input.id),run=row(db,'background_run',input.runId);
  const job=run&&row(db,'background_job',run.jobId),shot=task?.filmProduction?.shots.find(s=>s.id===input.shotId);
  const stopped=['completed','failed','cancelled','interrupted','paused','waiting_input'];
  if(!openTask(task)||task.closure?.status||task.projectId!==input.projectId||task.filmProduction?.version!==input.version||
      task.runId!==input.runId||run?.taskId!==task.id||run.projectId!==task.projectId||job?.taskId!==task.id||job.runId!==run.id||
      ![task.status,run.status,job.status].every(s=>stopped.includes(s))||job.cleanupConfirmed!==true||shot?.kind!=='generate')throw Error('film_correction_binding_changed');
  if(!hasTable(db,'task_video_remote')||!hasTable(db,'task_video_action'))throw Error('film_correction_evidence_mismatch');
  const record=recordAt(db,task,shot),prior=record?.submissionCorrection;
  if(!record||record.id!==input.recordId||record.taskId!==task.id||record.runId!==run.id||
      record.outputDir!==filmProjectPath(task,shot.outputDir)||record.model!==shot.model||record.provider!=='ark'||
      (record.assignmentVersion??1)!==(task.assignmentVersion??1)||(record.assignmentVersion??1)!==(run.assignmentVersion??1)||
      task.filmRevision!==input.filmRevision+(prior?1:0))throw Error('film_correction_attempt_changed');
  if(record.remoteTaskId!=null||record.artifact||db.prepare(`SELECT 1 FROM task_video_remote WHERE json_extract(body,'$.taskId')=?
      AND (json_extract(body,'$.following')=1 OR json_extract(body,'$.remoteStatus')='submitting') LIMIT 1`).get(task.id)||
      db.prepare(`SELECT 1 FROM task_video_action WHERE json_extract(body,'$.taskId')=? AND json_extract(body,'$.status')='running' LIMIT 1`).get(task.id))throw Error('film_correction_active');
  if(record.remoteStatus!==(prior?'failed':'submission_not_confirmed')||record.following!==false)throw Error('film_correction_attempt_changed');
  const action=record.generationActionId&&row(db,'task_video_action',record.generationActionId),result=action?.result;
  const proof=legacyArkRejection(result?.error);
  const dispatches=db.prepare(`SELECT body FROM task_video_action WHERE json_extract(body,'$.taskId')=?
    AND json_extract(body,'$.runId')=? AND json_extract(body,'$.name') IN ('video_generate','video_submit')`).all(task.id,run.id)
    .map(r=>JSON.parse(r.body)).filter(a=>!a.result?.output_dir||a.result.output_dir===record.outputDir||a.result.videoRecordId===record.id);
  if(!proof||record.lastError!==result.error||action.name!=='video_generate'||action.taskId!==task.id||action.runId!==run.id||
      action.status!=='settled'||(action.assignmentVersion??1)!==(record.assignmentVersion??1)||!Number.isFinite(action.finishedAt)||
      dispatches.length!==1||dispatches[0].id!==action.id||result.status!=='unknown'||result.task_id!=null||result.videoRecordId!==record.id||
      result.output_dir!==record.outputDir)throw Error('film_correction_evidence_mismatch');
  const relativeReceipt=join(shot.outputDir,'task.json');
  let disk;
  try{
    disk=readFilmReceipt(filmProjectPath(task,relativeReceipt));
    const journal=filmProjectPath(task,join(shot.outputDir,'generate.json'));
    if(lstatSync(journal,{throwIfNoEntry:false})){const {value}=readFilmReceipt(journal);if(!value||value.id!=null||value.task_id!=null||value.artifact)throw Error();}
  }catch{throw Error('film_correction_evidence_mismatch');}
  if(disk.sha256!==input.receiptSha256||disk.value?.status!=='submission_not_confirmed'||disk.value.id!=null||disk.value.task_id!=null||
      disk.value.error!==result.error)throw Error('film_correction_evidence_mismatch');
  const evidence={...proof,actionId:action.id,hostError:record.lastError,receiptPath:relativeReceipt,receiptSha256:disk.sha256};
  const correction={projectId:input.projectId,version:input.version,taskId:task.id,runId:run.id,shotId:shot.id,recordId:record.id,
    from:'submission_not_confirmed',to:'failed',previousRevision:input.filmRevision,revision:input.filmRevision+1,reason:input.reason,evidence};
  if(prior){
    const {at,...saved}=prior;
    if(digest(saved)!==digest(correction))throw Error('film_correction_attempt_changed');
    return {changed:false,alreadyCorrected:true,correction:prior};
  }
  if(apply){
    const at=now();
    Object.assign(record,{remoteStatus:'failed',resumeIntent:false,updatedAt:at,submissionCorrection:{...correction,at}});
    task.filmRevision=correction.revision;
    for(const [table,item] of [['task_video_remote',record],['background_task',task]])db.prepare(`UPDATE ${table} SET body=? WHERE id=?`).run(JSON.stringify(item),item.id);
  }
  return {changed:apply,alreadyCorrected:false,correction:record.submissionCorrection??correction};
}

const switchModels=[seedanceFast,sparkVeda,
  {id:'doubao-seedance-2-0-260128',label:'Seedance 2.0'},
  {id:'doubao-seedance-2-5-260628',label:'Seedance 2.5'},
  {id:'minimax-h3-spark',label:'MiniMax H3（旧版 Spark 路线）'}];
const retryableStatuses=new Set(['failed','expired','cancelled','succeeded']);

export function retryDirectory(db,task,shotId){
  const shot=task.filmProduction.shots.find(s=>s.id===shotId);
  const prefix=join(dirname(shot.outputDir),shotId+'-r'+(task.filmRevision+1));
  let outputDir=prefix;
  for(let i=2;retryDirectoryUsed(db,task,outputDir);i++){
    if(i>100)return;
    outputDir=prefix+'-'+i;
  }
  return outputDir;
}
function retryDirectoryUsed(db,task,outputDir){
  if(task.filmProduction.shots.some(s=>s.outputDir===outputDir)||task.filmAttempts?.some(a=>a.outputDir===outputDir))return true;
  const path=filmProjectPath(task,outputDir);
  return Boolean(lstatSync(path,{throwIfNoEntry:false})||db.prepare("SELECT 1 FROM task_video_remote WHERE json_extract(body,'$.outputDir')=?").get(path));
}

// The retry must have a new path at authorization. Before dispatch the worker
// may have saved shot-specific inputs and verification notes there. Generation
// writes its own journals, provider files and an MP4, never these names.
function retryDirectoryReady(path,shotId,recheck=false){
  const stat=lstatSync(path,{throwIfNoEntry:false});
  if(!stat)return true;
  if(!stat.isDirectory())return false;
  const allowed=new Set(['generation_input.json','verification.md','native_generation_input.json','native_preflight.md']
    .map(suffix=>shotId+'_'+suffix));
  const entries=readdirSync(path);
  if(recheck)allowed.add('.generate.lock');
  return entries.length>0&&entries.length<=allowed.size&&entries.every(name=>{
    if(!allowed.has(name))return false;
    const file=lstatSync(join(path,name),{throwIfNoEntry:false});
    return file?.isFile()&&file.nlink===1&&(name!=='.generate.lock'||file.size===0);
  });
}

function receiptBusy(db,record){
  return hasTable(db,'task_video_action')&&Boolean(db.prepare(`SELECT 1 FROM task_video_action WHERE json_extract(body,'$.status')='running'
    AND (id=? OR json_extract(body,'$.videoRecordId')=?) LIMIT 1`).get(record.generationActionId??null,record.id));
}

function supportedSwitchModels(task,run,home){
  if(task.recastStoryboard)return [];
  const skill=(run?.skills??run?.employee?.skills??[]).find(s=>(typeof s==='string'?s:s.name)==='video-production');
  if(!skill)return [];
  try{
    if(skill.archiveRoot&&!skill.resources?.some(item=>item.path==='tools/video/tool-definitions.json'))return [];
    const root=skill.archiveRoot?verifySkillSnapshot(skill).archiveRoot:ROOT;
    const schema=JSON.parse(readFileSync(join(root,'tools/video/tool-definitions.json'),'utf8'))
      .find(d=>d.function.name==='video_generate')?.function.parameters.properties.config;
    const field=schema?.properties?.model;
    if(field?.type!=='string')return [];
    const api=hasSparkApiProfile(home);
    return switchModels.filter(({id})=>(!task.aestheticVideoModel||id===task.aestheticVideoModel)&&(!field.enum||field.enum.includes(id))&&
      (!api||id!=='minimax-h3-spark'&&(id!==sparkVeda.id||supportsSparkVideoApi(root)))&&
      (![sparkVeda.id,'minimax-h3-spark'].includes(id)||
        schema.allOf?.some(rule=>rule.if?.properties?.model?.const===id||rule.if?.properties?.model?.enum?.includes(id))));
  }catch{return [];}
}

// The short code binds the readable choice to one task, revision, run and destination.
export function filmModelSwitchCommand({projectId,id,version,runId,revision,shotId,model,outputDir}){
  const code=digest([projectId,id,version,runId,revision,shotId,model,outputDir]).slice(0,16);
  const label=switchModels.find(item=>item.id===model)?.label??model;
  return `确认仅用 ${label} 重做 ${version} 的 ${shotId}（${code}）`;
}

export const isFilmModelSwitchCommand=input=>typeof input==='string'&&/^确认仅用 .+ 重做 .+ 的 .+（[0-9a-f]{16}）$/u.test(input);

export function firstSubmissionAvailable(db,task,shot){
  if(task.filmAttempts?.some(a=>a.shotId===shot.id)||task.filmHistory?.some(h=>h.shotId===shot.id))return false;
  return unsubmittedDestination(db,task,shot);
}

// An already approved retake can fail validation before its first submission.
// Its earlier attempts do not own this new path. Check both the DB and disk.
export function unsubmittedDestination(db,task,shot){
  const outputDir=filmProjectPath(task,shot.outputDir);
  if(task.filmAttempts?.some(a=>a.outputDir===shot.outputDir))return false;
  if(task.filmAttempts?.some(a=>a.shotId===shot.id)&&!retryDirectoryReady(outputDir,shot.id,true))return false;
  // A receipt owned by another task, or an on-disk submission journal that
  // has not yet reached the host, is still an existing attempt.
  if(hasTable(db,'task_video_remote')&&db.prepare("SELECT 1 FROM task_video_remote WHERE id=?").get(
    'video-'+createHash('sha256').update(outputDir).digest('hex')))return false;
  return !['task.json','generate.json','video.mp4','base.mp4'].some(name=>lstatSync(join(outputDir,name),{throwIfNoEntry:false}));
}

export function filmModelSwitchOptions(db,task,shotId,home){
  const shot=task.filmProduction?.shots.find(s=>s.id===shotId&&s.kind==='generate');
  if(!shot)throw Error('film_shot_not_found');
  const record=recordAt(db,task,shot);
  if(task.closure?.status)return [];
  const run=row(db,'background_run',task.runId);
  if(!run)return [];
  if(!record){
    if(!firstSubmissionAvailable(db,task,shot))return [];
    return supportedSwitchModels(task,run,home).filter(option=>option.id!==shot.model)
      .map(({id:model,label})=>({kind:'planned',model,label}));
  }
  if(record.following||!retryableStatuses.has(record.remoteStatus)||receiptBusy(db,record))return [];
  const outputDir=retryDirectory(db,task,shotId);
  if(!outputDir)return [];
  return supportedSwitchModels(task,run,home).filter(({id})=>id!==shot.model).map(({id:model,label})=>{
    const confirmation=filmModelSwitchCommand({projectId:task.projectId,id:task.id,version:task.filmProduction.version,
      runId:run.id,revision:task.filmRevision,shotId,model,outputDir});
    return {model,label,outputDir,confirmation};
  });
}

export function setPlannedFilmModel(tasks,{id,version,runId,filmRevision,shotIds,model,projectId}){
  const task=tasks.atomic(()=>{
    const task=tasks.row('task',id),plan=task.filmProduction;
    tasks.assertOpen(task);
    if(!projectId||task.projectId!==projectId||!plan)throw Error('film_production_not_found');
    if(plan.version!==version)throw Error('film_revision_changed');
    if(task.runId!==runId)throw Error('task_run_changed');
    if(!Array.isArray(shotIds)||!shotIds.length||shotIds.length>plan.shots.length||
        new Set(shotIds).size!==shotIds.length||!shotIds.every(identifier))throw Error('film_shot_not_found');
    const shots=shotIds.map(id=>plan.shots.find(s=>s.id===id&&s.kind==='generate'));
    if(shots.some(s=>!s))throw Error('film_shot_not_found');
    const last=task.filmActions?.at(-1);
    const actionId='plan-model-'+digest([id,version,runId,filmRevision,[...shotIds].sort(),model]);
    if(last?.id===actionId&&last.revision===task.filmRevision)return;
    if(task.filmRevision!==filmRevision)throw Error('film_revision_changed');
    if(shots.some(shot=>!firstSubmissionAvailable(tasks.db,task,shot)))throw Error('film_shot_already_attempted');
    if(!supportedSwitchModels(task,tasks.row('run',runId),tasks.home).some(m=>m.id===model))throw Error('film_retry_model_unsupported');
    const changed=shots.filter(shot=>shot.model!==model);
    if(!changed.length)return;
    for(const shot of changed)shot.model=model;
    // Only the previous model had permission. A subsequent generation
    // request can authorize these shots with their newly saved model.
    plan.scope={...plan.scope,generateShots:plan.scope.generateShots.filter(id=>!changed.some(shot=>shot.id===id))};
    task.filmRevision++;
    task.updatedAt=Date.now();
    (task.filmActions??=[]).push({kind:'planned_model',id:actionId,at:task.updatedAt,runId,revision:task.filmRevision,
      shotIds:changed.map(shot=>shot.id),model,scope:plan.scope});
    tasks.put('task',task);
    return task;
  });
  if(task)tasks.changed(task);
  return tasks.filmStatus(id);
}

export function updateFilmScope(db,task,value,revision,run,confirmation,home){
  const plan=task.filmProduction;
  if(!plan||revision!==task.filmRevision)throw Error('film_revision_changed');
  const scope=normalizeFilmScope(value,plan);
  const retries=value.retries??[];
  if(!Array.isArray(retries)||retries.length>scope.generateShots.length||new Set(retries.map(r=>r?.shotId)).size!==retries.length)throw Error('invalid_film_retry');
  let switched;
  for(const retry of retries){
    if(!members(retry,['shotId','outputDir','model'])||!scope.generateShots.includes(retry.shotId)||!relativePath(retry.outputDir))throw Error('invalid_film_retry');
    const shot=plan.shots.find(s=>s.id===retry.shotId),record=recordAt(db,task,shot);
    if(!record||record.following||!retryableStatuses.has(record.remoteStatus)||retryDirectoryUsed(db,task,retry.outputDir))throw Error('invalid_film_retry');
    if(receiptBusy(db,record))throw Error('film_shot_in_progress');
    if(retry.model!==undefined&&retry.model!==shot.model){
      if(scope.allowEdit||scope.generateShots.length!==1||retries.length!==1)throw Error('film_model_switch_single_shot_required');
      if(!text(retry.model,160)||!supportedSwitchModels(task,run,home).some(item=>item.id===retry.model))throw Error('film_retry_model_unsupported');
      if(confirmation!==filmModelSwitchCommand({projectId:task.projectId,id:task.id,version:plan.version,runId:run.id,revision,
        shotId:shot.id,model:retry.model,outputDir:retry.outputDir}))throw Error('film_model_switch_user_confirmation_required');
      switched={shotId:shot.id,previousRecordId:record.id,previousModel:shot.model,model:retry.model,outputDir:retry.outputDir,version:plan.version,previousRevision:revision};
    }
    if(db.prepare("SELECT 1 FROM sqlite_temp_master WHERE type='table' AND name='active_video_poll'").get()&&
        db.prepare('SELECT 1 FROM temp.active_video_poll WHERE record_id=?').get(record.id))throw Error('film_shot_in_progress');
    if(!task.filmAttempts?.some(a=>a.shotId===shot.id&&a.recordId===record.id))
      (task.filmAttempts??=[]).push({shotId:shot.id,outputDir:shot.outputDir,model:shot.model,recordId:record.id,taskId:record.taskId});
    shot.outputDir=retry.outputDir;
    if(retry.model!==undefined)shot.model=retry.model;
  }
  plan.scope=scope;task.filmRevision++;
  return switched;
}

const onlyShot=(scope,id)=>scope?.allowEdit===false&&scope.generateShots?.length===1&&scope.generateShots[0]===id;
function currentFilmSwitch(task){
  const plan=task.filmProduction,action=task.filmActions?.at(-1),sw=action?.modelSwitch;
  if(!plan||!sw||!action.id||!action.runId||!Number.isSafeInteger(task.filmRevision)||
      !['foreground','workbench'].includes(sw.source)||sw.version!==plan.version||
      action.revision!==task.filmRevision||sw.previousRevision!==action.revision-1||
      !onlyShot(plan.scope,sw.shotId)||!onlyShot(action.scope,sw.shotId))return null;
  const shot=plan.shots.find(s=>s.kind==='generate'&&s.id===sw.shotId);
  return shot&&shot.model===sw.model&&shot.outputDir===sw.outputDir?{action,shot}:null;
}

// A report may ask about using a model's native settings. It cannot grant
// authority. Match the host's prior single-shot switch and validation receipt.
export function filmNativeSpecChoice(task,run,report){
  if(!task?.filmProduction||!run||!report||task.closure?.status||task.managementReview||
      run.managementTrigger||run.managementReview||run.summaryRecovery||run.trigger||
      [task,run,report].some(item=>item.status!=='waiting_input')||
      !task.projectId||run.projectId!==task.projectId||report.projectId!==task.projectId||
      !run.id||!report.id||run.taskId!==task.id||report.taskId!==task.id||task.runId!==run.id||
      report.runId!==run.id||report.assignmentVersion!==task.assignmentVersion||run.assignmentVersion!==task.assignmentVersion)return null;
  const live=currentFilmSwitch(task);
  if(!live)return null;
  const {action,shot}=live,origin=run.instructionSource,e=report.evidence;
  if(action.runId!==run.id&&!(origin?.kind==='user'&&origin.actionId===action.id&&origin.previousRunId===action.runId))return null;
  if(!Number.isFinite(action.at)||!Number.isFinite(report.createdAt)||action.at>report.createdAt||
      !isFilmNativeSpecQuestion(report.question,shot.id)||!onlyShot(e?.filmScope,shot.id)||e.captureIncomplete||
      e.execution?.cleanupConfirmed!==true||!Array.isArray(e.video)||e.video.some(v=>v.tool!=='video_validate')||
      !e.video.some(v=>v.status==='validated'&&v.result?.status==='validated'&&v.result.settings?.model===shot.model)||
      e.steps?.some(s=>['video_generate','video_submit'].includes(s.tool)))return null;
  return {taskId:task.id,projectId:task.projectId,assignmentVersion:task.assignmentVersion,previousRunId:run.id,reportId:report.id,
    switchActionId:action.id,version:task.filmProduction.version,revision:action.revision,shotId:shot.id,model:shot.model,outputDir:shot.outputDir};
}

export function effectiveFilmScope(db,task,run){
  if(run.managementReview||run.summaryRecovery||run.filmReceiptOnly)return noGeneration;
  const trigger=run.managementTrigger,choice=run.filmSpecConfirmation;
  if(!trigger&&!choice)return task.filmProduction.scope;
  if(!trigger||!choice||task.runId!==run.id||task.closure?.status||run.trigger||
      choice.taskId!==task.id||choice.projectId!==task.projectId||run.projectId!==task.projectId||run.taskId!==task.id||
      choice.assignmentVersion!==task.assignmentVersion||choice.assignmentVersion!==run.assignmentVersion||
      choice.reportId!==trigger.reportId||choice.version!==task.filmProduction.version||choice.revision!==task.filmRevision)return noGeneration;
  const live=currentFilmSwitch(task);
  if(!live||choice.switchActionId!==live.action.id||choice.shotId!==live.shot.id||
      choice.model!==live.shot.model||choice.outputDir!==live.shot.outputDir)return noGeneration;
  const review=row(db,'team_review',trigger.reviewId);
  return review?.source==='user'&&review.nativeSpecAnswer===true&&review.status==='answered'&&review.decision?.action==='answer'&&
    isFilmNativeSpecAnswer(review.decision.instruction)&&review.decision.instruction===review.decision.summary&&
    review.taskId===task.id&&review.projectId===task.projectId&&review.assignmentVersion===task.assignmentVersion&&
    review.reportId===choice.reportId&&review.runId===choice.previousRunId&&review.nextRunId===run.id
    ?{generateShots:[choice.shotId],allowEdit:false}:noGeneration;
}

/** Verify against the live scope immediately before dispatch, after any credential / reference reads. */
export function authorizeFilmTool(db,task,run,name,args){
  const plan=task.filmProduction;if(!plan)return;
  const scope=effectiveFilmScope(db,task,run);
  const cloud=task.recastStoryboard&&isHappyWanModel(recastTaskModel(task));
  if(name==='video_edit'&&!args.dry_run){
    if(!scope.allowEdit||!plan.exportPath||args.config.output!==filmProjectPath(task,plan.exportPath))throw Error('film_edit_not_authorized');
    if(task.filmAutoCompose&&task.filmAutoCompose.revision===task.filmRevision&&!run.filmEditPlan)throw Error('film_edit_host_scheduled');
    // The host editor consumes private copies checked against the queued input
    // hashes. A later change to the editable timeline cannot change this run.
    if(run.filmEditPlan)return;
    if(cloud)throw Error('film_edit_not_authorized');
    if(!lstatSync(filmProjectPath(task,plan.timelinePath),{throwIfNoEntry:false})?.isFile())throw Error('film_timeline_missing');
    for(const shot of plan.shots.filter(s=>s.kind==='generate')){
      const record=recordAt(db,task,shot);
      if(record?.remoteStatus!=='succeeded'||filmArtifactFileStatus(record.artifact)!=='available')throw Error('film_source_unavailable');
    }
  }
  if(cloud&&['video_status','video_download','video_wait','video_submit'].includes(name))throw Error('film_use_video_generate');
  if(!['video_generate','video_submit'].includes(name)||!args.config&&!cloud)return;
  const shot=plan.shots.find(s=>s.outputDir&&filmProjectPath(task,s.outputDir)===args.output_dir);
  if(!shot||args.config&&shot.model!==args.config.model||!scope.generateShots.includes(shot.id))throw Error('film_shot_not_authorized');
  if(args.config&&shot.firstFrame&&args.config.first_frame_path!==filmProjectPath(task,shot.firstFrame.path))
    throw Error('film_first_frame_mismatch:'+shot.id);
  if(name!=='video_generate')throw Error('film_use_video_generate');
  const record=recordAt(db,task,shot);
  if(record&&record.taskId!==task.id)throw Error('film_reuse_existing_shot');
  if(record?.following)throw Error('film_shot_in_progress');
  if(cloud){
    const retake=run.recastRetake,resume=run.recastResume;
    if(!run.recastGeneration||task.runId!==run.id||
        (retake?retake.shotId!==shot.id||retake.revision!==task.filmRevision||!onlyShot(scope,shot.id):
          !scope.allowEdit||!task.filmAutoCompose||task.filmAutoCompose.revision!==task.filmRevision||task.filmAutoCompose.runId))
      throw Error('film_shot_not_authorized');
    if(args.config){
      if(record||resume?.shotId===shot.id||!members(args,['output_dir','config'])||
          !isDeepStrictEqual(args.config,approvedHappyWanConfig(task,shot,retake)))throw Error('film_shot_not_authorized');
    }else if(!record?.autoGenerate||!record.remoteTaskId||!matchingTake(task,shot,record)||!members(args,['output_dir','task_id'])||
        resume?.shotId!==shot.id||resume.uploadResume||resume.recordId!==record.id||
        resume.remoteTaskId!==record.remoteTaskId||args.task_id!==record.remoteTaskId)throw Error('recast_retry_stale');
  }
  if(!record&&task.filmAttempts?.some(a=>a.shotId===shot.id)&&!retryDirectoryReady(args.output_dir,shot.id,run.recastRecheck===shot.id))throw Error('invalid_film_retry');
  // The agent protocol carries one awaiting record per run. Let the host resume
  // that job before starting a second shot, even if the model issued concurrent calls.
  const active=db.prepare(`SELECT body FROM task_video_remote WHERE json_extract(body,'$.taskId')=?
    AND (json_extract(body,'$.following')=1 OR json_extract(body,'$.remoteStatus')='submitting')`).all(task.id)
    .map(({body})=>JSON.parse(body)).some(r=>r.id!==record?.id&&isCurrentFilmVideo(db,task,r));
  if(active)throw Error('film_shot_in_progress');
}

// A replaced attempt remains readable by its owner. Imported receipts may be
// owned by a legacy task without a plan, so check the master's history as well.
export function isCurrentFilmVideo(db,task,record){
  if(!record||record.taskId!==task.id)return false;
  if(task.filmProduction&&!task.filmProduction.shots.some(shot=>
    shot.kind==='generate'&&recordAt(db,task,shot)?.id===record.id&&matchingTake(task,shot,record)))return false;
  if(!task.projectId||!hasTable(db,'background_task'))return true;
  const archived=db.prepare(`SELECT 1 FROM background_task AS master, json_each(master.body,'$.filmAttempts') AS attempt
    WHERE json_extract(master.body,'$.projectId')=? AND master.id<>?
      AND json_extract(attempt.value,'$.taskId')=? AND json_extract(attempt.value,'$.recordId')=? LIMIT 1`)
    .get(task.projectId,task.id,task.id,record.id);
  return !archived;
}

export function workerVideoWaitIsCurrent(db,task,run,awaiting){
  if(!hasTable(db,'task_video_remote')||typeof awaiting.videoRecordId!=='string')return false;
  const record=row(db,'task_video_remote',awaiting.videoRecordId);
  return record?.following===true&&record.runId===run.id&&record.remoteTaskId===awaiting.task_id&&
    record.outputDir===awaiting.output_dir&&isCurrentFilmVideo(db,task,record);
}

export function filmWaitingReceipt(db,task,run){
  if(!task.filmProduction||task.closure?.status||task.stopIntent||!hasTable(db,'task_video_remote'))return;
  if(!task.followSubmittedFilmVideo&&(task.automationPaused||task.management?.paused))return;
  const rows=db.prepare(`SELECT body FROM task_video_remote WHERE json_extract(body,'$.taskId')=?
    AND json_extract(body,'$.runId')=? AND json_extract(body,'$.following')=1`).all(task.id,run.id);
  const current=rows.map(({body})=>JSON.parse(body)).filter(r=>isCurrentFilmVideo(db,task,r));
  if(current.length!==1)return;
  const [r]=current;
  if(!r.remoteTaskId||!r.autoGenerate||r.assignmentVersion!==(task.assignmentVersion??1))return;
  return {kind:'video',videoRecordId:r.id,task_id:r.remoteTaskId,output_dir:r.outputDir};
}

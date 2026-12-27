import {sparkPhases} from './spark-messages.mjs';
import {recastVideoModelLabel,sparkVeda} from './aesthetic-video-models.mjs';

// The chat composer and native host agree on which stages own the project.
// A remote job may still exist when local follow-up is explicitly paused.
const activeStatuses=new Set(['queued','blocked','running','waiting_event','pausing','cancelling']);
export const isRecastTaskBusy=status=>activeStatuses.has(status);

// Both the assistant's guidance and the native reply button must refer to
// the exact saved request for the current sample, never to a shot name in prose.
export function feedbackRetake(film, request) {
  const target = request?.filmShot;
  if (!target?.taskId || !target.version || !request.id || !request.projectId || film?.projectId !== request.projectId ||
      film.taskId !== target.taskId || film.version !== target.version ||
      !target.shotId || !/^[a-f0-9]{64}$/.test(target.sha256) ||
      film.controls?.busy || isRecastTaskBusy(film.taskStatus)) return;
  return film.retakes?.find(offer => !offer.failed && offer.recordId && offer.feedback &&
    offer.feedbackId === request.id && offer.shotId === target.shotId && offer.sha256 === target.sha256);
}

export function isRecastProductionBusy(board){
  return Boolean(board?.stage==='preparing'||board?.revisionRequest?.stage==='revising'||board?.editionRequest?.stage==='revising'&&board.projectId||
    board?.planning?.running||board?.dispatching||board?.production?.controls?.busy||
    isRecastTaskBusy(board?.production?.taskStatus));
}

const imageLabels={
  ...sparkPhases,
  planning:'正在分析模板并拟写首帧描述',submitting:'正在提交首帧请求',checking:'正在核对原任务',
  memory_check:'正在检查 Spark 可用内存',cooling:'正在等待 Spark 释放内存',
  retry_wait:'正在等待自动重试',retrying:'正在自动重试',
  queued:'Spark 已接单，正在排队',running:'Spark 正在生成首帧',unknown:'正在核对 Spark 回执',
  downloading:'首帧已生成，正在取回',saving:'正在保存首帧',composing:'正在组装分镜预览',
};

const retryReasons={
  spark_image_memory_pressure:'Spark 触发了资源保护',
  spark_image_memory_busy:'Spark 内存未达到启动条件',
  spark_image_memory_unavailable:'暂时无法读取 Spark 内存状态',
  recast_revision_vision_timeout:'视觉模型分析画面超时',
  recast_revision_vision_failed:'视觉模型暂时未能处理画面',
};

export function editionRetryCount({retryAttempt,retryLimit}){
  if(Number.isSafeInteger(retryAttempt)&&retryAttempt>0&&Number.isSafeInteger(retryLimit)&&retryLimit>=retryAttempt)
    return retryAttempt+'/'+retryLimit;
}

// Historical storyboards predate the model field and ran on Spark.
export function recastBoardVideoModel(board){
  return board?.videoModel??board?.production?.aestheticVideoModel??sparkVeda.id;
}

export function recastRouteLabel(route,videoModel=sparkVeda.id){
  if(route==='local')return '本地图形处理';
  if(route==='hybrid')return recastVideoModelLabel(videoModel)+'＋本地叠加';
  if(route==='veda')return recastVideoModelLabel(videoModel);
}

// Only return observable progress, never infer a GPU percentage or completion
// from elapsed time, prompts, output names or the absence of a film task.
export function recastProgress(board){
  if(!board)return;
  const {production,revisionRequest,planning,dispatching}=board;
  const busy=isRecastProductionBusy(board);
  if(board.editionRequest?.stage==='revising'){
    const {shotId,completed,total,imagePhase,retryReason}=board.editionRequest;
    const count=editionRetryCount(board.editionRequest);
    let label=Object.hasOwn(imageLabels,imagePhase)?imageLabels[imagePhase]:'正在准备成片修订版';
    if(imagePhase==='retry_wait'||imagePhase==='retrying'){
      if(Object.hasOwn(retryReasons,retryReason))label=retryReasons[retryReason]+'，'+label;
      if(count)label+=' '+count;
    }else if(count)label+=' · 自动重试 '+count;
    return {kind:'revision',busy:true,stage:'revising',shotId,completed,total,imagePhase,label};
  }
  // A completed edit attempt can remain on a ready board while confirmation
  // starts video planning. Never let its old status mask the new operation.
  const revision=['paused','revising'].includes(revisionRequest?.stage) ||
    (!planning?.running && !dispatching && !production && ['cancelled','failed'].includes(revisionRequest?.stage));
  if(revision||['preparing','paused','cancelled','failed'].includes(board.stage)){
    const current=revision?revisionRequest:board;
    const {stage,shotId,imagePhase}=current;
    const total=revision?1:current.shotIds?.length;
    const completed=revision?0:current.completed;
    const label=({paused:'已暂停跟进',cancelled:'已取消本轮制作',failed:'首帧制作未完成'})[stage]||
      imageLabels[imagePhase]||(shotId?'正在准备首帧':'正在准备分镜');
    return {kind:revision?'revision':'frames',busy,stage,shotId,imagePhase,total,completed,label,
      ...(shotId?{model:'MiniMax H3 Image'}:{})};
  }
  if(dispatching==='revise')return {kind:'revision',busy,stage:'revising',label:'正在核对修改素材'};
  if(planning?.running||dispatching){
    return {kind:'planning',busy,stage:'planning',label:planning?.running?'正在拟写镜头动作':dispatching==='retake'?'正在准备单镜重做':dispatching==='compose'?'正在核对合成素材':'正在核对制作素材',
      ...(planning?.running?{completed:planning.completed,total:board.generateShots.length,
        model:recastVideoModelLabel(planning.videoModel??sparkVeda.id)}:{})};
  }
  if(production){
    const {controls,progress,taskStatus}=production;
    const kind=controls?.stage??'generation';
    const shots=(production.shots??[]).filter(s=>s.kind==='generate'&&
      (kind!=='retake'||!production.scope?.generateShots?.length||production.scope.generateShots.includes(s.id)));
    const current=shots.find(s=>s.id===progress?.shotId)??shots.find(s=>s.status!=='succeeded');
    const route=current?.route??(!current&&shots.every(s=>s.route===shots[0].route)?shots[0]?.route:undefined);
    const videoModel=current?.model??board.videoModel??production.aestheticVideoModel;
    const completed=shots.filter(s=>s.status==='succeeded'&&s.fileStatus==='available').length;
    const label=({paused:'制作已暂停',cancelled:'本轮制作已取消',pausing:'正在暂停制作',cancelling:'正在取消制作'})[taskStatus]
      ??(production.restoredShot?'已用回上一版':progress?.label??'正在核对制作回执');
    return {kind,busy,stage:taskStatus,label,completed,total:shots.length,shotId:progress?.shotId,
      ...(kind!=='compose'&&shots.length&&(current||shots.every(s=>s.route===shots[0].route))?
        route?{route,model:recastRouteLabel(route,videoModel)}:{model:videoModel?recastVideoModelLabel(videoModel):'MiniMax H3 Veda'}:{}),outputStatus:production.outputStatus};
  }
  if(board.stage==='ready')return {kind:'review',stage:'ready',busy:false,label:'分镜已就绪，等待用户确认',shots:board.previews.length,dynamic:board.generateShots.length};
  return {kind:'setup',stage:board.stage,busy,label:board.needsAnalysis?'等待分析模板':'等待准备分镜'};
}

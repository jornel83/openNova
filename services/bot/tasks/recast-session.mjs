import {sparkVeda} from '../aesthetic-video-models.mjs';
import {isRecastTaskBusy,recastProgress} from '../recast-activity.mjs';
import {preparedInputStatus,revisionFlights} from './recast-preparation.mjs';

// Cover the asynchronous interval before a validated confirmation or retake
// becomes a durable background job. Duplicate clicks can share that work.
const flights=new WeakMap();
export const pendingDispatch=(tasks,id)=>flights.get(tasks)?.get(id)?.values().next().value?.kind;
export const pendingVideoModel=(tasks,id)=>[...(flights.get(tasks)?.get(id)??[])].find(e=>e.kind==='confirm')?.videoModel;
export async function trackDispatch(tasks,projectId,kind,run,videoModel=sparkVeda.id){
  let projects=flights.get(tasks);
  if(!projects)flights.set(tasks,projects=new Map());
  if(!projects.has(projectId))projects.set(projectId,new Set());
  const batch=projects.get(projectId),entry={kind,videoModel};
  if(kind==='confirm'&&[...batch].some(item=>item.kind==='confirm'&&item.videoModel!==videoModel))
    throw Error('recast_video_model_conflict');
  batch.add(entry);
  try{return await run();}
  finally{batch.delete(entry);if(!batch.size)projects.delete(projectId);}
}

export function assertRecastChatAllowed(tasks,projects,state){
  if(state?.focus!=='work'||!state.projectId||!projects?.store?.get)return;
  const id=state.projectId,project=projects.store.get(id);
  if(project?.sceneId!=='film')return;
  if(pendingDispatch(tasks,id)||revisionFlights(projects).has(id)||
    (project.recastPreparation?.stage==='preparing'&&preparedInputStatus(projects,project)==='preparing'))
    throw Error('recast_production_busy');
  if(!tasks?.db)return;
  const rows=tasks.db.prepare(`SELECT json_extract(body,'$.status') AS status FROM background_task
    WHERE json_extract(body,'$.projectId')=? AND json_type(body,'$.recastStoryboard')='object'`).iterate(id);
  for(const row of rows)if(isRecastTaskBusy(row.status))throw Error('recast_production_busy');
}

// Model context is a fresh, project-scoped projection. Do not forward paths,
// source images, remote identifiers, private draft feedback or tool input.
export async function recastContext(tasks,projects,projectId,readBoard){
  const state=projects.state();
  if(state.projectId!==projectId||state.focus!=='work')return;
  try{
    const board=await readBoard(tasks,projects,{expectedProject:{projectId,revision:state.revision}});
    if(board.projectId!==projectId)return;
    const progress=recastProgress(board);
    const action=board.editionRequest?.stage==='failed'?'继续修订':board.stage==='ready'?'调整修订版':'创建修订版';
    return {kind:'recast_progress',progress,...(board.videoModel?{videoModel:board.videoModel}:{}),
      ...(board.canCreateEdition&&!progress?.busy?{edition:{action,
        usage:'成片后换角、改服装或造型、重做首帧、切换模板原片、调整镜序、时长、剪辑字幕或音轨时，引导用户在分镜卡点击「'+action+'」。历史版本可回看和继续修订。仅重做指定镜头，内嵌字幕需补填。首帧准备与视频合成分别确认，原成片保留。'}}:{}),
      usage:'本项目实际分镜和制作状态。首帧准备与视频任务分开记录。按已完成数量、当前镜头和阶段回答。暂停或取消只代表本地状态，不能推断生成服务已停止任务。修改已提交的画面要等本轮结束或停止，再通过分镜卡提交。'};
  }catch{return {kind:'recast_progress',usage:'分镜状态暂时无法读取，请用户查看分镜卡。不要推断制作未开始或已失败。'};}
}

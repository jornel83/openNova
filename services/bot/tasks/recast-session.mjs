import {isRecastTaskBusy,recastProgress} from '../recast-activity.mjs';
import {preparedInputStatus,revisionFlights} from './recast-preparation.mjs';

// Cover the asynchronous interval before a validated confirmation or retake
// becomes a durable background job. Duplicate clicks can share that work.
const flights=new WeakMap();
export const pendingDispatch=(tasks,id)=>flights.get(tasks)?.get(id)?.values().next().value?.kind;
export async function trackDispatch(tasks,projectId,kind,run){
  let projects=flights.get(tasks);
  if(!projects)flights.set(tasks,projects=new Map());
  if(!projects.has(projectId))projects.set(projectId,new Set());
  const batch=projects.get(projectId),entry={kind};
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
    return {kind:'recast_progress',progress:recastProgress(board),
      usage:'本项目实际分镜和制作状态。首帧准备与视频任务分开记录。按已完成数量、当前镜头和阶段回答。暂停或取消只代表本地状态，不能推断 Spark 已停机。修改已提交的画面要等本轮结束或停止，再通过分镜卡提交。'};
  }catch{return {kind:'recast_progress',usage:'分镜状态暂时无法读取，请用户查看分镜卡。不要推断制作未开始或已失败。'};}
}

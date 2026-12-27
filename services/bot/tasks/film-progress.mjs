import {sparkPhases,uploadLabel} from '../spark-messages.mjs';
import {filmEditErrorText} from '../film-edit-messages.mjs';
import {preflightMessage} from './recast-recovery.mjs';

function size(bytes){
  if(bytes<1024)return bytes+' B';
  if(bytes<1024**2)return Number((bytes/1024).toFixed(1))+' KiB';
  return Number((bytes/1024**2).toFixed(2))+' MiB';
}

/** Project the current edition from host receipts, file checks and the user's recorded reviews. */
export function filmProgress(status,{canResume=false,newExport=false,editAction,editPlan}={}){
  const shots=status.shots.filter(s=>s.kind==='generate');
  const ready=s=>s.status==='succeeded'&&s.fileStatus==='available';
  const accepted=s=>ready(s)&&s.review?.status==='accepted'&&s.review.sha256===s.artifact?.sha256;
  const acceptedShotIds=shots.filter(accepted).map(s=>s.id);
  const reviewShots=shots.filter(s=>ready(s)&&!accepted(s));
  const reviewShotIds=reviewShots.map(s=>s.id);
  const allReady=shots.every(ready);
  const canRequestEdit=canResume&&allReady&&editPlan==='ready'&&(!status.output||status.outputStatus==='missing'||newExport);
  const phase=(phase,label,summary,shotId)=>({phase,label,summary,...shotId?{shotId}:{},
    acceptedShotIds,reviewShotIds,hideFromDock:phase==='accepted',canRequestEdit});
  const shotName=s=>s.id+(s.previousAttempts?.length?' 新版':'');
  // A retake keeps the previous export. Its review state is not the progress
  // of the current upload, and no byte count says the GPU accepted a job.
  const transfer=shots.find(uploadLabel);
  if(transfer){
    const label=shotName(transfer)+' '+uploadLabel(transfer);
    if(transfer.recoveryCode)return phase('generation_attention',label,transfer.failureMessage,transfer.id);
    const {phase:step,uploadedBytes,totalBytes,bytesPerSecond}=transfer.connection;
    const rate=bytesPerSecond>0?' · 上段平均 '+size(bytesPerSecond)+'/s':'';
    const detail=step==='verifying'?'正在比对首帧文件，请等待 Spark 回执。':
      '已传 '+size(uploadedBytes)+' / '+size(totalBytes)+rate+'。接单状态以 Spark 回执为准。';
    return {...phase('generating',label,detail,transfer.id),upload:true};
  }
  if(status.outputStatus==='available'){
    if(status.output?.review?.status==='accepted'&&status.output.review.sha256===status.output.sha256)
      return phase('accepted','成片已认可','已保存你对当前成片文件的认可。');
    return phase('review_export','成片待审阅','本地导出已完成，可播放成片并认可这一版。');
  }
  if(status.composeReceipt){
    if(status.taskStatus==='queued'||status.taskStatus==='blocked')
      return phase('edit_queued','本地合成已排队','后台已接单，按本次提交的剪辑方案执行。');
    if(status.taskStatus==='running'){
      if(editAction?.status==='running')return phase('editing','正在本地合成','剪辑工具正在执行本次提交的方案。');
      return phase('edit_preparing','正在核对合成文件','后台已接单，正在准备素材并核对导出回执。');
    }
    if(['failed','interrupted','paused','cancelled','completed'].includes(status.taskStatus)&&(!status.output||newExport)){
      const detail=filmEditErrorText(status.error)||({
        cancelled:'本轮合成已取消。',interrupted:'后台执行中断。',paused:'本轮合成已暂停。',
      }[status.taskStatus]??'本轮尚无可用成片，请查看本轮执行记录。');
      return phase('edit_attention','本地合成未完成',detail);
    }
  }
  if(status.output&&status.outputStatus!=='outdated'){
    const messages={changed:'成片文件已被替换，需核对当前文件与导出回执。',missing:'导出回执仍在，原路径的文件已缺失。',
      mismatch:'导出文件的实测规格与本版目标不一致。',unverified:'导出文件的目标规格尚未核实。'};
    return phase('file_attention','成片文件待核对',messages[status.outputStatus]??'请核对本版成片的导出回执。');
  }
  const recovery=shots.find(s=>s.recoveryCode);
  if(recovery)return phase('generation_attention',shotName(recovery)+(recovery.recoveryCode.startsWith('recast_overlay_')?' 需复检本地叠加':' 需恢复取回'),recovery.failureMessage,recovery.id);
  const connecting=shots.find(s=>s.connection);
  if(connecting){
    const message=({submitting:'正在提交视频请求',checking:'正在核对 Spark 接单记录'})[connecting.connection]??sparkPhases[connecting.connection];
    if(message)return phase('generating',shotName(connecting)+' '+message,'连接状态只表示通信进度，是否接单以 Spark 回执为准。',connecting.id);
  }
  const active=shots.find(s=>s.following&&!s.waitingTimedOut);
  if(active){
    if(active.status==='succeeded')return phase('generating',shotName(active)+' 待下载','远端已生成，后台正在跟进本地文件。',active.id);
    if(active.status==='unknown')return phase('generating',shotName(active)+' 等待远端回执','后台仍在跟进原任务，最近一次查询未确认生成结果。',active.id);
    return phase('generating',shotName(active)+' 生成中','后台正在跟进同一远端任务，收到生成回执后将核对本地文件。',active.id);
  }
  const broken=shots.find(s=>s.fileStatus&&s.fileStatus!=='available');
  if(broken){
    const reason=broken.fileStatus==='missing'?'原文件已缺失':broken.fileStatus==='changed'?'当前文件与回执不一致':'文件尚未核实';
    return phase('file_attention',shotName(broken)+' 文件待核对',reason+'，请核对该镜头的本地文件。',broken.id);
  }
  const stalled=shots.find(s=>!ready(s)&&s.status!=='planned');
  if(stalled){
    const reason=stalled.failureMessage??(stalled.status==='failed'?'远端记录显示生成失败。':
      stalled.status==='succeeded'?'远端已生成，尚无可播放的本地文件回执。':
      stalled.waitingTimedOut?'后台等待已超时，请核对原远端任务。':'请核对原远端任务的最新结果。');
    return phase('generation_attention',shotName(stalled)+' 生成结果待核对',reason,stalled.id);
  }
  const authorized=shots.find(s=>s.status==='planned'&&status.scope?.generateShots?.includes(s.id));
  if(authorized){
    if(status.preflightShotId===authorized.id&&['failed','interrupted'].includes(status.taskStatus))
      return phase('generation_attention',shotName(authorized)+' 未提交',preflightMessage(authorized.id,status.error),authorized.id);
    if(authorized.route==='local'&&status.taskStatus==='running')
      return phase('generating',shotName(authorized)+' 正在本地处理','按本镜画面定位并合成图形。',authorized.id);
    const retry=Boolean(authorized.previousAttempts?.length);
    return phase(retry?'redo_planned':'generation_planned',shotName(authorized)+' 待生成',
      status.autoCompose?'已确认本版分镜，镜头到齐后将自动合成、导出成片。':
        (retry?'已授权重做此镜。':'已授权生成此镜。')+'当前尚无新生成回执。',authorized.id);
  }
  if(canRequestEdit&&newExport)
    return phase('review_shots','新样片已就绪','原成片已保留。核对新样片后，可用当前镜头另存一版成片。',reviewShotIds[0]);
  if(allReady&&status.outputStatus==='outdated'&&!reviewShots.length)
    return phase('edit_attention','成片需更新','现有导出使用了早先的剪辑方案或镜头。可在项目对话中核对已有导出，或要求另建制作版本并使用新的成片路径。');
  if(allReady&&status.scope?.allowEdit&&editAction?.status==='running')
    return phase('editing','正在本地合成','剪辑工具已开始执行，正在等待成片回执。');
  if(allReady&&status.outputStatus!=='outdated'&&(status.scope?.allowEdit||!reviewShots.length)){
    if(editPlan==='occupied')return phase('file_attention','成片路径已有文件','该路径已有文件，尚无本版导出回执，请核对已有文件。');
    if(editPlan==='unavailable')return phase('file_attention','合成文件待核对','请核对本版时间线文件及成片输出路径。');
  }
  if(allReady&&status.scope?.allowEdit&&status.outputStatus!=='outdated'){
    if(editAction?.status==='settled'||['failed','interrupted','cancelled','completed','paused','waiting_input'].includes(status.taskStatus))
      return phase('edit_attention','本轮合成未交付',canRequestEdit?'本轮尚无成片回执，可使用现有素材继续本地合成。':'本轮尚无成片回执，请核对本轮执行记录和合成文件。');
    return phase('edit_authorized','已授权本地合成','尚无剪辑工具开始导出的回执。');
  }
  if(reviewShots.length){
    const label=reviewShots.length===1?shotName(reviewShots[0])+' 待审阅':'样片待审阅';
    return phase('review_shots',label,reviewShotIds.join('、')+' 的文件已就绪，可播放样片、认可或提出修改意见。',reviewShots.length===1?reviewShots[0].id:undefined);
  }
  const planned=shots.find(s=>s.status==='planned');
  if(planned)return phase('generation_planned',shotName(planned)+' 待生成','此镜已列入计划，当前生成范围尚未包含该镜头。',planned.id);
  if(editPlan==='incomplete')return phase('awaiting_edit',shots.length?'样片已认可':'待完善合成计划','本版还需确定时间线、目标规格及成片输出路径。');
  const readiness=shots.length?shots.length+' 个动态镜头均已认可，'+status.shots.length+' 镜成片待合成。':status.shots.length+' 个本地分镜待合成。';
  if(status.previousComposeRequestId)return phase('edit_pending_dispatch','已记录合成授权，尚未启动',readiness+'可沿用上次授权继续本地合成。');
  return phase('awaiting_edit',shots.length?'样片已认可，待合成':'待合成',readiness+(canRequestEdit?'可授权使用现有素材进行本地合成。':'本版尚未授权合成。'));
}

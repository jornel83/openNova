import React,{useState} from 'react';

const reasons={
  cleanup_pending:'正在等待当前操作结束，核对后会显示可用操作。',
  edition_changed:'制作版本已变化，请核对当前分镜。',
  timeline_changed:'时间线已变化，请核对确认时使用的版本。',
  output_occupied:'导出位置已有文件，请先核对原成片。',
  source_changed:'原镜头文件缺失或已变化，请先恢复原文件。',
  submission_unconfirmed:'原任务是否接单尚未确认。请在制作进度中核对，暂不重复提交。',
};
const titles={frames:'准备首帧',revision:'修改首帧',planning:'准备视频',generation:'生成视频',retake:'重做镜头',compose:'合成成片'};

export function RecastProgress({value,info,disabled,onAction}){
  const [cancelTarget,setCancelTarget]=useState(null);
  if(!info)return null;
  const {kind,busy,stage,completed,total,label,shotId,model}=info;
  const local=info.route==='local';
  const revision=kind==='revision';
  const image=revision||kind==='frames';
  const controlId=(revision?value.revisionRequest:value)?.controlId;
  const p=value.production;
  const actions=p?.controls;
  const paused=stage==='paused';
  const cancelled=stage==='cancelled';
  const canPause=image?controlId&&busy:actions?.canPause;
  const canResume=image?controlId&&(paused||(!revision&&cancelled)):actions?.canResume;
  const canCancel=image?controlId&&(busy||paused):actions?.canCancel;
  const canRestart=actions?.canRestart;
  if(!(busy||paused||cancelled||canRestart||canResume||canCancel))return null;
  const target=image?controlId:JSON.stringify([p?.taskId,p?.runId,p?.revision,stage]);
  const confirming=canCancel&&cancelTarget===target;
  const counted=Number.isInteger(completed)&&Number.isInteger(total)&&total>0&&kind!=='compose'&&!revision;
  const heading=titles[kind]||'制作分镜';
  const stageText=shotId&&!label.includes(shotId)?shotId+' · '+label:label;
  function act(action){setCancelTarget(null);onAction(action,image?{controlId}:{taskId:p.taskId,runId:p.runId,filmRevision:p.revision});}
  return <section className="jr-recast-progress" aria-label="制作进度">
    <div role="status" className="jr-recast-line">
      <strong>{heading}</strong>
      <span>{stageText}</span>
      {counted && <b>{completed} / {total} 镜已完成</b>}
    </div>
    {busy && !image && p?.progress?.upload && !['pausing','cancelling'].includes(stage) && <small>{p.progress.summary}</small>}
    {counted && <progress aria-label={heading+'进度'} value={completed} max={total}/>}
    <div className="jr-recast-line">
      {model && <small>{model}{!info.route&&' · 本地 Spark'}</small>}
      {kind==='planning' && <small>核对通过后自动继续</small>}
      {image && !paused && !cancelled && <small>{revision?'原分镜保留，完成后请核对修改。':'首帧全部就绪后，请在分镜卡核对或提修改意见。'}</small>}
      {paused && revision && <small>继续修改或取消本次修改后，再确认分镜。</small>}
      {(paused||cancelled) && <small>已保留原有文件。{!local&&'已提交的 Spark 任务可能仍在运行。'}</small>}
    </div>
    {reasons[actions?.reason] && <small role="status">{reasons[actions.reason]}</small>}
    {confirming ? <div className="jr-recast-line">
      <span>取消本轮本地跟进和后续安排？{!local&&'正在上传的镜头仍可能启动生成，已提交的 Spark 任务可能继续运行。'}已有文件会保留。</span>
      <button type="button" className="wb-btn-secondary" disabled={disabled} onClick={()=>setCancelTarget(null)}>返回</button>
      <button type="button" className="wb-btn-secondary" disabled={disabled} onClick={()=>act('cancel')}>确认取消本轮</button>
    </div> : (canPause||canResume||canCancel||canRestart) ? <div className="jr-recast-line">
      {canPause && <button type="button" className="wb-btn-secondary" disabled={disabled} onClick={()=>act('pause')}>暂停制作</button>}
      {canResume && <button type="button" className="wb-btn-primary" disabled={disabled} onClick={()=>act('resume')}>{cancelled?'重新开始准备':'继续制作'}</button>}
      {canRestart && <button type="button" className="wb-btn-primary" disabled={disabled} onClick={()=>act('restart')}>重新启动制作</button>}
      {canCancel && <button type="button" className="wb-btn-secondary" disabled={disabled} onClick={()=>setCancelTarget(target)}>{revision?'取消本次修改':'取消本轮制作'}</button>}
      {canPause && !local && <small>暂停本地跟进后，正在上传的镜头仍可能启动生成，已提交的 Spark 任务可能继续运行。</small>}
    </div> : null}
  </section>;
}

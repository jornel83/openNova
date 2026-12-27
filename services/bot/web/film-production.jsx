import React,{useEffect,useRef,useState} from 'react';
import {recastRouteLabel} from '../recast-activity.mjs';
import {recastVideoModelLabel} from '../aesthetic-video-models.mjs';
import {uploadLabel} from '../spark-messages.mjs';
import {errorText} from './api.mjs';
import {VideoPreview,VideoFollowTimes} from './skills.jsx';
import {videoStatusLabel} from './skill-view.mjs';
import {taskUnavailable,validateFeedbackShot} from './task-view.mjs';
import {useRecastRetakes} from './recast-retake.jsx';
import {ShotTracking} from './recast-progress.jsx';

const fileLabels={missing:'文件缺失',changed:'文件已变化，待重新核对',unverified:'文件待核对',mismatch:'导出规格不符',outdated:'这份成片使用了早先的剪辑方案或镜头，当前版本待导出'};
const hasFile=shot=>shot.fileStatus==='available'&&/^[a-f0-9]{64}$/.test(shot.artifact?.sha256??'');
const formatSeconds=value=>Number(value.toFixed(3));
function mediaSpec(meta){
  return meta&&[meta.duration,meta.width,meta.height,meta.fps].every(n=>Number.isFinite(n)&&n>0)
    ?`${formatSeconds(meta.duration)} 秒 · ${meta.width} × ${meta.height} · ${meta.fps} fps`:'';
}
function shotStatus(shot){
  if(hasFile(shot))return shot.kind==='generate'?'已下载':'素材已就绪';
  if(fileLabels[shot.fileStatus])return fileLabels[shot.fileStatus];
  if(shot.kind==='local')return '使用本地素材';
  if(shot.status==='planned')return '待生成';
  if(shot.status==='succeeded')return '远端生成完成，本地文件待核对';
  const upload=uploadLabel(shot);
  if(upload)return upload;
  if(shot.status==='unknown')return '远端状态待核对';
  return videoStatusLabel(shot.status);
}

export function FilmProduction({api,task,production,projects,disabled,busy,onUpdate,onRequestShotChange}){
  const [pending,setPending]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const inFlight=useRef(false);
  const state=projects?.state;
  const bound=state?.focus==='work'&&state.projectId===task.projectId&&Number.isSafeInteger(state.revision);
  const expectedProject=bound?{projectId:task.projectId,revision:state.revision}:null;
  const unavailable=disabled||!bound||Boolean(pending)||taskUnavailable(task);
  const retakes=useRecastRetakes({api,expectedProject,production:task.id===production.taskId?production:null,
    disabled:unavailable||busy,onResult:board=>onUpdate(board.production)});
  const draftBlocked=unavailable||!!retakes.pendingShot;
  const blocked=draftBlocked||busy;
  const draftContext=useRef(null);
  useEffect(()=>{
    draftContext.current=bound&&!taskUnavailable(task)?{projectId:task.projectId,taskId:task.id,version:production.version}:null;
    return ()=>{draftContext.current=null;};
  },[bound,state?.revision,task.projectId,task.id,task.closure?.status,task.parentClosure?.status,production.version]);
  const shots=production.shots;
  const progress=production.progress;
  const sources=shots.filter(shot=>shot.kind==='generate'),downloaded=sources.filter(hasFile).length;
  const outputReady=production.outputStatus==='available'&&/^[a-f0-9]{64}$/.test(production.output?.sha256??'');
  const editPlanned=production.timelinePath&&production.exportPath&&Boolean(mediaSpec(production.target));
  const canCompose=Boolean(progress?.canRequestEdit);
  const [selectedReview,setSelectedReview]=useState('');
  const reviewIds=progress?.reviewShotIds??(progress?.shotId?[progress.shotId]:[]);
  const reviewShots=progress?.phase==='review_shots'?reviewIds.map(id=>sources.find(shot=>shot.id===id&&hasFile(shot))).filter(Boolean):[];
  const reviewShot=reviewShots.find(shot=>shot.id===selectedReview)||reviewShots[0];
  const stageRef=useRef(null);
  const reviewOutput=outputReady&&(!progress||['review_export','accepted'].includes(progress.phase));
  async function act(action,send,unavailable=blocked){
    if(inFlight.current||unavailable)return;
    inFlight.current=true;setPending(action);setError('');setNotice('');
    try{await send();}catch(e){setError(errorText(e));}finally{inFlight.current=false;setPending('');}
  }
  function accept(shot){
    return act(shot?.id||'export',async()=>{
      const artifact=shot?shot.artifact:production.output;
      const updated=await api.call('background-film-production-review',{id:task.id,sha256:artifact.sha256,expectedProject,...(shot?{shotId:shot.id}:{})});
      onUpdate(updated);
      setNotice(shot?shot.id+' 的样片已认可。':'此版成片已认可。');
    });
  }
  function requestShotChange(shot){
    const context=draftContext.current;
    if(!context||!onRequestShotChange)return;
    return act('draft:'+shot.id,async()=>{
      const latest=await api.call('background-film-production-status',{id:task.id,expectedProject});
      if(draftContext.current!==context)return;
      const target={...context,shotId:shot.id,sha256:shot.artifact.sha256};
      try { validateFeedbackShot(latest,target); }
      catch (error) { if(error.message==='film_artifact_changed')onUpdate(latest); throw error; }
      await onRequestShotChange(target);
    },draftBlocked);
  }
  const [switchView,setSwitchView]=useState(null);
  function loadModels(shot){
    return act('models:'+shot.id,async()=>{
      const latest=await api.call('background-film-production-status',{id:task.id,expectedProject,shotId:shot.id});
      setSwitchView({shotId:shot.id,version:latest.version,runId:latest.runId,filmRevision:latest.revision,
        options:latest.modelSwitchOptions??[]});
      onUpdate(latest);
    });
  }
  function switchModel(option){
    return act('switch:'+switchView.shotId,async()=>{
      const {shotId,version,runId,filmRevision}=switchView;
      const payload={id:task.id,expectedProject,version,runId,filmRevision,model:option.model};
      const planned=option.kind==='planned';
      const updated=planned
        ?await api.call('background-film-planned-model',{...payload,shotIds:[shotId]})
        :await api.call('background-film-model-switch',{...payload,shotId,outputDir:option.outputDir,confirmation:option.confirmation});
      setSwitchView(null);onUpdate(updated);
      setNotice(planned?shotId+' 的首次生成模型已保存为 '+option.label+'。':shotId+' 已确认使用 '+option.label+' 重做。');
    });
  }
  function compose(){
    return act('compose',async()=>{
      const {version,runId,revision:filmRevision,timelineSha256}=production;
      // A reload, second tab or lost response must refer to the same dispatch.
      const key=JSON.stringify([task.projectId,task.id,version,runId,filmRevision,timelineSha256]);
      const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key));
      const actionId='compose-'+Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');
      const result=await api.call('background-film-production-compose',{id:task.id,version,runId,filmRevision,timelineSha256,expectedProject,actionId});
      onUpdate(result.production);
      if(result.receipt.runId!==result.production.runId)setNotice('本次提交对应的执行编号为 '+result.receipt.runId+'。');
    },draftBlocked);
  }
  function shotActions(shot){
    const accepted=shot.review?.status==='accepted'&&shot.review.sha256===shot.artifact.sha256;
    return <div className="task-actions">
      {shot.recordId&&<VideoPreview key={shot.artifact.sha256} api={api} taskId={shot.sourceTaskId||task.id} recordId={shot.recordId} label={'预览 '+shot.id}/>}
      {accepted?<span>已认可</span>:<button type="button" disabled={blocked} onClick={()=>void accept(shot)}>{pending===shot.id?'正在保存…':'认可 '+shot.id+' 样片'}</button>}
      {onRequestShotChange&&<button type="button" disabled={draftBlocked} aria-label={shot.id+' 提修改意见'} onClick={()=>void requestShotChange(shot)}>{pending==='draft:'+shot.id?'正在核对版本…':'提修改意见'}</button>}
      {retakes.button(shot.id,{sha256:shot.artifact.sha256})}
    </div>;
  }
  const outputActions=outputReady&&<div className="task-actions">
    {bound&&<VideoPreview key={production.output.sha256} api={api} taskId={task.id} sha256={production.output.sha256} projectId={task.projectId} revision={state.revision} label="预览成片"/>}
    {production.output.review?.status==='accepted'&&production.output.review.sha256===production.output.sha256?<span>此版成片已认可</span>:<button type="button" disabled={blocked} onClick={()=>void accept()}>{pending==='export'?'正在保存…':'认可此版成片'}</button>}
  </div>;
  const composeAction=canCompose&&<div className="task-actions">
    <button type="button" disabled={draftBlocked||!production.timelineSha256} onClick={()=>void compose()}>{pending==='compose'?'正在提交本地合成…':production.outputStatus==='outdated'?'合成并另存新版':['edit_pending_dispatch','edit_attention'].includes(progress?.phase)?'继续本地合成':'仅用现有素材合成成片'}</button>
  </div>;
  return <section className="film-production" aria-label="影片制作进度">
    {retakes.dialog}
    <div className="film-stage" role="region" aria-label="当前制作阶段" tabIndex={-1} ref={stageRef}>
      <h4 className="film-stage-title">{progress?.label||'影片制作进度'}</h4>
      {progress?.summary&&<p>{progress.summary}</p>}
      {production.composeReceipt?.timelineSha256&&production.timelineSha256!==production.composeReceipt.timelineSha256&&
        <p className="subtle">当前时间线已变化。本轮使用提交时保存的剪辑方案。</p>}
      <div className="film-stage-actions">
        {reviewShots.length>1&&<label>选择待审镜头 <select value={reviewShot.id} disabled={Boolean(pending)} onChange={event=>setSelectedReview(event.target.value)}>
          {reviewShots.map(shot=><option key={shot.id} value={shot.id}>{shot.id}{shot.label&&shot.label!==shot.id?' · '+shot.label:''}</option>)}
        </select></label>}
        {reviewShot&&shotActions(reviewShot)}
        {reviewOutput&&outputActions}
        {!reviewShot&&composeAction}
      </div>
      {notice&&<p role="status">{notice}</p>}
      {error&&<p className="error" role="alert">{error}</p>}
      {production.composeReceipt&&<details><summary>本地合成执行记录</summary><small>执行编号 {production.composeReceipt.runId}</small></details>}
    </div>
    <p>{shots.length} 个分镜 · {sources.length} 个生成镜头 · 已下载 {downloaded} / {sources.length}</p>
    {sources.length>0&&production.aestheticVideoModel&&<p className="subtle">本版视频模型 · {recastVideoModelLabel(production.aestheticVideoModel)}</p>}
    {mediaSpec(production.target)&&<p className="subtle">计划成片 {mediaSpec(production.target)}</p>}
    <p className="subtle">本轮生成范围 {production.scope?.generateShots?.join('、')||'无'} · 本地合成{production.scope?.allowEdit?'已授权':progress?.phase==='edit_pending_dispatch'?'待派工':'待授权'}</p>
    {production.restoredShot ? <p role="status">已用回 {production.restoredShot} 上一版，重做失败的记录已保留。</p>
      : production.taskStatus==='failed'&&(downloaded>0||outputReady)&&<p role="status">
      {/^(model|review)/.test(task.failurePhase||'')?'后续模型执行未完成。':'本轮执行失败。'}{outputReady?'已导出的成片可继续审阅。':'已下载的镜头仍可审阅。'}
    </p>}
    {downloaded>0&&!taskUnavailable(task)&&<p className="subtle">{onRequestShotChange
      ?'点击“提修改意见”可在项目对话草稿中填写要调整的画面和时间点。'
      :<a href={'/workbench#/tasks/all/'+encodeURIComponent(task.id)}>到工作台选择镜头，填写修改意见</a>}</p>}
    <ol className="film-shot-list">{shots.map(shot=>{
      return <li key={shot.id}>
        <div className="film-shot-heading"><strong>{shot.id}{shot.label&&shot.label!==shot.id?' · '+shot.label:''}</strong><span>{shotStatus(shot)}</span></div>
        {Number.isFinite(shot.start)&&Number.isFinite(shot.end)&&<small>计划区间 {formatSeconds(shot.start)}–{formatSeconds(shot.end)} 秒</small>}
        {shot.kind==='generate'&&<>
          {shot.model&&<small>{recastRouteLabel(shot.route,shot.model) || recastVideoModelLabel(shot.model)}</small>}
          <ShotTracking shot={shot}/>
          {shot.failureMessage && shot.failureMessage !== progress?.summary && <p className="error">{shot.failureMessage}</p>}
          {!hasFile(shot) && shot.status === 'failed' && retakes.button(shot.id)}
          {shot.remoteTaskId&&<small>远端任务 {shot.remoteTaskId}</small>}
          <VideoFollowTimes record={shot}/>
          {!production.aestheticVideoModel&&['planned','failed','succeeded'].includes(shot.status)&&!shot.following&&
            (switchView?.shotId===shot.id&&switchView.version===production.version&&switchView.runId===production.runId&&
              switchView.filmRevision===production.revision?
              <div className="task-actions">
                {switchView.options.length===0&&<small>当前任务没有可用的替代模型。</small>}
                {switchView.options.map(option=><button type="button" key={option.model} disabled={blocked} onClick={()=>void switchModel(option)}>
                  {option.kind==='planned'?'保存 '+shot.id+' 的首次生成模型为 '+option.label:'确认仅用 '+option.label+' 重做 '+shot.id}
                </button>)}
                <button type="button" disabled={Boolean(pending)} onClick={()=>setSwitchView(null)}>取消</button>
              </div>:
              <button type="button" disabled={blocked} onClick={()=>void loadModels(shot)}>为 {shot.id} 选择其他模型</button>)}
          {hasFile(shot)&&(shot===reviewShot?<button type="button" onClick={()=>stageRef.current?.focus()}>返回 {shot.id} 审阅</button>:shotActions(shot))}
          {!!shot.previousAttempts?.length&&<details><summary>此前的生成记录 · {shot.previousAttempts.length} 次</summary>
            {shot.previousAttempts.map(attempt=><small key={attempt.recordId}>{attempt.outputDir} · 回执 {attempt.recordId}</small>)}
          </details>}
        </>}
      </li>;
    })}</ol>
    <div className="film-output">
      <strong>{outputReady?'成片已导出，规格已核对':(production.outputStatus==='unverified'?'成片规格待核对':fileLabels[production.outputStatus]||'成片尚未导出')}</strong>
      {production.output&&mediaSpec(production.output.metadata)&&<small>导出实测 {mediaSpec(production.output.metadata)}</small>}
      {production.exportPath&&<small>{production.output?'成片位置':'计划导出位置'} {production.exportPath}</small>}
      {!editPlanned&&!production.output&&<small>剪辑时间线、目标规格和导出位置齐备后，可在此发起合成。</small>}
      {!reviewOutput&&outputActions}
      {reviewShot&&composeAction}
      {!bound&&<small>请从所属项目打开任务以审阅样片或合成成片。</small>}
    </div>
  </section>;
}

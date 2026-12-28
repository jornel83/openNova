import React,{useEffect,useRef,useState} from 'react';
import {api} from './workbench-data.mjs';
import {errorText} from './api.mjs';
import {ImageReview,ImageRoute,ReviewPermission} from './image-review.jsx';

// Approval stays bound to the visible project and operation. There is no
// project selection, automatic retry or chat-message replay in this path.
export function ProjectImagePlan({record,Reference,projectId,drafts,disabled,onRefresh}){
  const {imagePlan:plan,id:operationId,visualReview,status}=record;
  const {provider,refs=[],frame,size,modelRevision,analysisModel}=plan;
  const retry=plan.canRetry===true;
  const recover=plan.canRecover===true;
  const confirm=!recover&&(status==='awaiting_confirmation'||retry);
  const repair=status==='completed'&&plan.canRepair===true&&!plan.repairId;
  const key=JSON.stringify([projectId,'project-image-action',operationId,modelRevision,
    recover?'recover':retry?'retry':confirm?'confirm':'repair',record.finishedAt]);
  const active=useRef(false),pending=useRef(false),local=useRef(null);
  const [entry,remember]=useState(()=>drafts?.get(key));
  const [check,setCheck]=useState(entry?.body?.allowReview??true);
  const [waiting,setWaiting]=useState(false),[error,setError]=useState('');
  const locked=disabled||waiting||entry?.accepted||(!recover&&(!modelRevision||!['spark','ark'].includes(provider)));
  useEffect(()=>{
    active.current=true;
    return ()=>{active.current=false;};
  },[]);
  async function run(action,allowReview){
    if(locked||pending.current||!active.current)return;
    pending.current=true;
    setWaiting(true);
    setError('');
    const prior=drafts?.get(key)??local.current;
    let request;
    try{
      if(prior?.accepted){remember(prior);return;}
      if(prior?.pending)throw Error('image_plan_changed');
      const {state}=await api.call('projects',{});
      if(!active.current)return;
      if(state?.focus!=='work'||state.projectId!==projectId||!Number.isSafeInteger(state.revision))
        throw Error('project_state_changed');
      // A project switch advances the workspace revision, not the saved
      // image operation. Rebind only after this explicit click. Consent is
      // part of the server signature, so a changed choice needs a new action
      // ID but still targets the same guarded operation.
      const previous=prior?.body;
      const allowVision=action==='repair'||!!refs.length;
      if(previous&&(previous.operationId!==operationId||previous.action!==action||
          previous.expectedProject.projectId!==projectId||action!=='recover'&&
          (previous.modelRevision!==modelRevision||previous.allowVision!==allowVision)))throw Error('image_plan_changed');
      const actionId=previous&&previous.allowReview===allowReview?previous.actionId:crypto.randomUUID();
      const body={action,operationId,actionId,
        expectedProject:{focus:'work',projectId,revision:state.revision},
        ...action!=='recover'&&{modelRevision,allowGeneration:true,allowVision,allowReview}};
      request={body,pending:true};
      local.current=request;
      drafts?.set(key,request);
      const result=await api.call('project-image-action',body);
      if(!result?.ok||!result.operationId||action!=='repair'&&result.operationId!==operationId)
        throw Error('image_action_invalid');
      if(action==='recover'){
        drafts?.delete(key);
        local.current=null;
      }else{
        request.accepted=true;
        if(active.current)remember(request);
      }
    }catch(cause){
      if(active.current)setError(errorText(cause));
    }finally{
      if(request)request.pending=false;
      pending.current=false;
      if(active.current){
        setWaiting(false);
        onRefresh?.();
      }
    }
  }
  return <div className="wb-image-plan">
    <ImageRoute provider={provider} refs={!!refs.length}/>
    <div>{[frame,plan.quality,size?.replace('x',' × '),plan.sourceId&&'基于上版修改'].filter(Boolean).join(' · ')}</div>
    {plan.reason&&<div>{plan.reason}</div>}
    {recover&&<div className="wb-image-buttons">
      <button type="button" className="wb-btn-secondary" disabled={locked} onClick={()=>run('recover')}>仅取回原结果</button>
      <span>沿用原任务编号，不会重新生成。</span>
    </div>}
    {confirm&&<>
      {plan.text&&<strong>{plan.text}</strong>}
      {!!refs.length&&<div className="wb-image-refs">
        {refs.map((file,index)=><figure key={JSON.stringify([file.id,file.path,file.sha256,index])}>
          <Reference projectId={projectId} file={file}/>
          <figcaption>图 {index+1} · {file.role||'参考图'}<br/>{file.name}</figcaption>
        </figure>)}
      </div>}
      <div>确认后将需求{refs.length?'和以上图片的压缩预览':''}发给{analysisModel||'当前分析模型'}规划，可能使用云端服务。随后生成图片，可能产生费用。</div>
      <ReviewPermission checked={check} onChange={setCheck} disabled={locked} model={analysisModel} refs={!!refs.length}/>
      <div className="wb-image-buttons">
        <button type="button" className="wb-btn-primary" disabled={locked}
          onClick={()=>run('confirm',check)}>{retry?'重新分析并生成':'确认分析并生成'}</button>
      </div>
    </>}
    {!!plan.prompts?.length&&<details><summary>查看图片提示词</summary>
      {plan.prompts.map((prompt,i)=><p key={i}>{prompt}</p>)}</details>}
    <ImageReview review={visualReview} provider={provider} model={analysisModel} allowReview={plan.allowReview}
      disabled={locked} onRepair={repair?value=>run('repair',value):null}/>
    {plan.repairId&&<span>已提交修改，原图保留。</span>}
    {waiting&&<span role="status">正在核对项目和任务…</span>}
    {entry?.accepted&&<span role="status">已确认，等待项目更新。</span>}
    {error&&<div className="wb-error" role="alert">{error}</div>}
  </div>;
}

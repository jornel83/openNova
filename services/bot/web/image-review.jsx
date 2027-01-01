import React,{useState} from 'react';
import {imageModelName} from '../images/static-image-spec.mjs';
import './image-review.css';

export const imageDestination=provider=>provider==='ark'?'火山方舟云端':'已连接的 Spark';
export function ImageRoute({provider,refs=false}){
  return <span className="wb-image-route"><strong>{imageModelName(provider)}</strong> · {refs?'提示词和引用图':'提示词'}发往{imageDestination(provider)}</span>;
}

export function ReviewPermission({checked,onChange,disabled,model,refs}){
  return <label className="wb-image-opt">
    <input type="checkbox" aria-label="成图审阅" checked={checked} disabled={disabled}
      onChange={e=>onChange(e.target.checked)}/>
    <span>成图审阅 · {checked?'将成图'+(refs?'和引用图':'')+'的压缩预览发给'+(model||'当前分析模型')+'检查，可能使用云端服务':'关闭，不发送成图预览'}</span>
  </label>;
}

const statuses={pending:'正在审图',passed:'审阅通过',failed:'审阅未通过',uncertain:'无法判断',not_checked:'未审阅'};
const categories={identity:'主体一致性',action:'动作',framing:'构图边界'};
const verdicts={passed:'通过',failed:'未通过',uncertain:'待核对'};

// A review is advisory. Only a separate explicit confirmation can pay for a new image.
export function ImageReview({review,provider,model,allowReview,offerReview=true,disabled,onRepair}){
  const [confirm,setConfirm]=useState(false),[check,setCheck]=useState(allowReview===true);
  const status=review?.status;
  if(!Object.hasOwn(statuses,status))return null;
  const canRepair=!!onRepair&&['failed','uncertain'].includes(status);
  return <div className="wb-image-review" data-status={status}>
    <strong>{statuses[status]}</strong>{review.model&&<span> · {review.model}</span>}
    {review.checks&&<div>{Object.entries(categories).filter(([key])=>Object.hasOwn(verdicts,review.checks[key]))
      .map(([key,label])=>label+' '+verdicts[review.checks[key]]).join(' · ')}</div>}
    {review.reason&&<div>{review.reason}</div>}
    {!!review.issues?.length&&<ul>{review.issues.map((issue,i)=><li key={i}>{issue}</li>)}</ul>}
    {review.suggestion&&<div>建议 · {review.suggestion}</div>}
    {status==='uncertain'&&!review.suggestion&&<div>请放大核对文字、画面边缘和需保留的细节。发现问题时，可在对话中指明位置和修改要求。</div>}
    {canRepair&&(!confirm?<button type="button" className="wb-btn-secondary" disabled={disabled}
      onClick={()=>{setCheck(allowReview===true);setConfirm(true);}}>按建议再改一版</button>:
      <div role="group" aria-label="确认修改本图" className="wb-image-confirm">
        <div>保留原图，按本图审阅意见再生成 1 张，可能产生费用。</div>
        <div>本图的压缩预览将发给{model||'当前分析模型'}规划修改，可能使用云端服务。</div>
        <ImageRoute provider={provider} refs/>
        {offerReview&&<ReviewPermission checked={check} onChange={setCheck} disabled={disabled} model={model} refs/>}
        <div className="wb-image-buttons">
          <button type="button" className="wb-btn-secondary" disabled={disabled} onClick={()=>setConfirm(false)}>取消</button>
          <button type="button" className="wb-btn-primary" disabled={disabled} onClick={()=>{
            setConfirm(false);onRepair(offerReview&&check);
          }}>确认修改并生成</button>
        </div>
      </div>)}
  </div>;
}

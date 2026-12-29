import React,{useState} from 'react';
import {Btn} from './short-video-shared.jsx';
import {pendingWindowReviews,sameReviewWindow,sourceWindow} from '../projects/short-video-overlays.mjs';
import {contradictoryCells} from '../projects/short-video-audit-vision.mjs';

const names={passed:'审阅通过',failed:'发现问题',uncertain:'无法判断',accepted:'已人工确认'};
const disclosure='仅向当前视觉模型发送本项目相关缩略图、视频抽帧和必要说明，按需附带定妆参考或原版对比。模型可能在云端运行并计费。审阅不会生成或替换素材。';
const textDisclosure='仅向当前视觉模型发送所选画面预览及文字检查要求，不检查角色或动作。模型可能在云端运行并计费。审阅不会生成或替换素材。';
export function VisualBadge({review,legacy}){
  const status=contradictoryCells(review)?'uncertain':review?.status;
  const label=review?.textOnly&&status==='passed'?'文字检查通过':names[status]??(legacy?'旧检测待复核':'未审阅');
  return <small className={'sv-verdict sv-verdict-'+(status||'pending')}>{label}</small>;
}

export function VisualAuto({w,act,disabled}){
  const [consent,ask]=useState(null);
  const asking=consent&&consent.key===w.visualModelKey;
  const enabled=w.visualAuto===true;
  return <div className="sv-vision sv-auto">
    <div className="sv-row">
      <b>自动视觉审阅</b>
      <small className="sv-grow">{w.visualModel===null?'当前模型不支持视觉审阅，可人工确认或切换模型后授权。':
        <>{w.visualModel&&w.visualModel+' · '}{enabled?'新素材预览将发送至此模型，可能使用云端并计费。':'仅在手动审阅时发送画面。'}切换模型后需重新授权。</>}</small>
      <Btn soft={enabled} role="switch" aria-label="自动视觉审阅" aria-checked={enabled} disabled={disabled||!enabled&&w.visualModel===null}
        onClick={()=>enabled?act('visualAuto',{enabled:false}):ask(asking?null:{key:w.visualModelKey})}>{enabled?'已开启':'已关闭'}</Btn>
    </div>
    {asking&&!enabled&&<div className="sv-consent">
      <p>仅对本项目生效。自动审阅新生成或上传的素材，也会在制作、修复和合成时核对相关首帧、原片和修复前后画面。{disclosure}</p>
      <div className="sv-row">
        <Btn onClick={()=>ask(null)}>取消</Btn>
        <Btn soft disabled={disabled} onClick={()=>{ask(null);act('visualAuto',{enabled:true,allowAnalysis:true});}}>同意并开启</Btn>
      </div>
    </div>}
  </div>;
}

// Only send the opaque, current asset identifiers. The server resolves and
// checks every target against the project revision before reading any pixels.
export function VisualActions({act,items,disabled,review,legacy,onSuggest,batch,model,partial}){
  const [action,ask]=useState(null),[picks,choose]=useState([]);
  const [textOnly,limit]=useState(false);
  const request=kind=>{choose(items.slice(0,64).map((_,i)=>i));limit(!!partial);ask(kind);};
  const manual=action==='acceptVisual';
  const canLimit=!manual&&items.every(({target})=>['frame','shot'].includes(target.kind));
  const selected=items.filter((_,i)=>picks.includes(i));
  if(!items.length)return null;
  if(!action)return <div className="sv-row">
    <Btn soft disabled={disabled||model===null} onClick={()=>request('visualReview')}>{partial?'审阅这一段':batch?'批量审阅'+batch:review||legacy?'AI 重新审阅':'AI 审阅'}</Btn>
    {!partial&&(batch||review?.status!=='accepted')&&<Btn disabled={disabled} onClick={()=>request('acceptVisual')}>{batch?'批量确认可用':'确认可用'}</Btn>}
    {onSuggest&&review?.suggestion&&review.status!=='accepted'&&review.status!=='passed'&&
      <Btn disabled={disabled} onClick={()=>onSuggest(review.suggestion)}>按建议修改</Btn>}
  </div>;
  return <div className="sv-consent">
    {batch?<div className="sv-row sv-picks">{items.map(({label},i)=>
      <label key={i}><input type="checkbox" checked={picks.includes(i)} disabled={picks.length>=64&&!picks.includes(i)}
        onChange={e=>choose(e.target.checked?[...picks,i]:picks.filter(j=>j!==i))}/>{label}</label>)}</div>:!partial&&<b>{items[0].label}</b>}
    {items.length>64&&<small>一次最多选择 64 项。</small>}
    {!manual&&model&&<b>本次审阅模型 · {model}</b>}
    {canLimit&&<div className="sv-picks"><label><input type="checkbox" checked={textOnly}
      onChange={e=>limit(e.target.checked)}/>仅检查画面文字，不附定妆参考</label></div>}
    <p>{manual?'请先自行核对画面。确认只对所选素材有效，不会发送画面、修改内容或解锁。':canLimit&&textOnly?textDisclosure:disclosure}</p>
    <div className="sv-row">
      <Btn onClick={()=>ask(null)}>取消</Btn>
      <Btn soft disabled={disabled||!selected.length||!manual&&model===null} onClick={()=>{
        ask(null);
        const targets=selected.map(({target})=>canLimit&&textOnly?{...target,textOnly:true}:target);
        act(action,{targets,...(manual?{confirmed:true}:{allowAnalysis:true})});
      }}>{manual?'我已核对，确认可用':'同意并审阅'}{batch?'（'+selected.length+' 项）':''}</Btn>
    </div>
  </div>;
}

export function VisualResult({review}){
  if(!review)return null;
  if(contradictoryCells(review))return <p>旧审阅结论与问题格号矛盾，请重新审阅或人工复核。</p>;
  const {reason,model,texts,duplicates,suggestion,issues,physicalText,times}=review;
  return <>
    {review.textOnly&&<small>仅检查文字</small>}
    {model&&<small>审阅模型 · {model}</small>}
    {reason&&<p>{reason}</p>}
    {duplicates&&<b>{review.status==='uncertain'?'抽样提示可能重复，请缩小时段复核。':review.status==='accepted'?'此前发现重复字幕，现已人工确认可用。':'发现重复字幕'}</b>}
    {physicalText&&<small>画面包含实物文字，修复时请注意保留。</small>}
    {times?.length>0&&<small>抽查 {times.length} 帧，未抽到的画面请回看确认。</small>}
    {texts?.length>0&&<p>画面文字 · {texts.join('、')}</p>}
    {issues?.map((item,i)=><p key={i}>{item}</p>)}
    {suggestion&&<p>修改建议 · {suggestion}</p>}
  </>;
}

export function VisualReview({label,target,review,legacy,act,disabled,onSuggest,model}){
  return <div className="sv-vision" aria-label={label+'视觉审阅'}>
    <div className="sv-row"><b>{label}</b><VisualBadge review={review} legacy={legacy}/></div>
    {!review&&legacy&&<small>旧版检测结果仅供参考。可重新审阅或人工确认，无需更换素材。</small>}
    {model===null&&<small>当前模型不支持视觉审阅，仍可人工确认。</small>}
    <VisualResult review={review}/>
    <VisualActions act={act} items={[{label,target}]} model={model} disabled={disabled} review={review} legacy={legacy} onSuggest={onSuggest}/>
  </div>;
}

const time=n=>Number(n.toFixed(3));
export function needsVisualReview(shot){
  const report=shot.audit?.visualReview;
  return report?.status==='failed'||report?.partial||contradictoryCells(report)||pendingWindowReviews(shot).length>0;
}
// The nine cells are equally spaced over the selected shot, even when its
// source has a trim or a different playback rate. Only suggest a review window.
function suggestedRange(shot){
  const evidence=shot.audit?.visualReview;
  if(evidence?.times?.length!==9||!evidence.cells?.length||shot.timingPlan||shot.insert)return;
  const cells=evidence.cells.filter(n=>Number.isInteger(n)&&n>=1&&n<=9);
  if(!cells.length)return;
  const {start,end,limit}=sourceWindow(shot);
  const at=n=>Number((shot.seconds*(end-start)/(limit-start)*n/9).toFixed(2));
  const from=at(Math.min(...cells)-1),to=at(Math.max(...cells));
  if(from>0||to<shot.seconds)return {from,to};
}
export function WindowReview({shot,index,begin,act,disabled,model,onSuggest}){
  const {windowReview:review,windowStart,windowEnd}=shot.audit??{};
  const hasRange=review&&sameReviewWindow(shot,shot.audit)&&Number.isFinite(windowStart)&&Number.isFinite(windowEnd)&&
    windowStart>=0&&windowEnd<=shot.seconds&&windowEnd>windowStart;
  const pending=pendingWindowReviews(shot).filter(r=>!hasRange||r.start!==windowStart||r.end!==windowEnd);
  const suggested=!hasRange&&suggestedRange(shot);
  const [from,start]=useState(hasRange?windowStart:suggested?.from??0),[to,end]=useState(hasRange?windowEnd:suggested?.to??shot.seconds);
  const valid=from!==''&&to!==''&&+from>=0&&+to<=shot.seconds&&+to- +from>=.04&&
    (+from>0||+to<shot.seconds);
  const range=(a,b)=>'第 '+(index+1)+' 镜 · 本镜 '+a+'–'+b+' 秒 · 成片 '+time(begin+a)+'–'+time(begin+b)+' 秒';
  const target={kind:'shot',index,image:shot.media,start:+from,end:+to};
  function result({start:a,end:b,review:r},prior){
    return <div className="sv-vision" key={'report/'+a+'/'+b}>
      <b>{range(a,b)}</b>
      {prior?<div className="sv-row"><span>此段仍待复核</span><VisualBadge review={r}/>
        <Btn disabled={disabled} onClick={()=>{start(a);end(b);}}>选用此时段</Btn>
      </div>:<small>仅代表所选时段，不改变整镜结论。</small>}
      <VisualResult review={r}/>
      {onSuggest&&r.suggestion&&r.status!=='passed'&&<div className="sv-row">
        <Btn onClick={()=>onSuggest(index,r.suggestion,{from:time(begin+a),to:time(begin+b),duplicates:r.duplicates})}>
          按此段建议修改</Btn>
      </div>}
    </div>;
  }
  return <details className="sv-plan-notes" open={!!hasRange||!!suggested||pending.length>0}>
    <summary>审阅指定时段{hasRange&&<> · <VisualBadge review={review}/></>}{pending.length>0&&' · 另有 '+pending.length+' 段待复核'}</summary>
    <div className="sv-stack">
      {hasRange&&result({start:windowStart,end:windowEnd,review},false)}
      {pending.map(r=>result(r,true))}
      {suggested&&<small>已根据抽帧位置建议本镜 {suggested.from}–{suggested.to} 秒，可调整后再审阅。</small>}
      {(shot.insert||shot.timingPlan)&&<small>此处只核对主镜原片，不包含后期剪辑或补充画面。</small>}
      <div className="sv-row">
        <label>本镜起点（秒）<input type="number" min="0" max={shot.seconds} step=".01" value={from} onChange={e=>start(e.target.value)}/></label>
        <label>本镜终点（秒）<input type="number" min="0" max={shot.seconds} step=".01" value={to} onChange={e=>end(e.target.value)}/></label>
      </div>
      <small>{valid?range(+from,+to)+'，不含终点。':'请在本镜 0–'+shot.seconds+' 秒内选取至少 0.04 秒的局部片段。'}</small>
      <VisualActions key={from+'/'+to} act={act} model={model} items={[{target,label:range(+from,+to)}]}
        disabled={disabled||!valid} partial/>
    </div>
  </details>;
}

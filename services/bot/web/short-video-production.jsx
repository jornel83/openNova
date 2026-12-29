import React,{useState} from 'react';
import {Btn,Dialog,Media,FileButton,images} from './short-video-shared.jsx';
import {VisualActions,VisualBadge,VisualReview,WindowReview,needsVisualReview} from './short-video-visual.jsx';

export const videoModels=[['h3','MiniMax H3'],['happywan','HappyWan · 阿里云百炼'],['seedance','Seedance']];
export const generated=s=>videoModels.some(([id])=>s.method===id);
const supportsFrame=s=>s.method==='h3'||s.method==='seedance';
export const videoApproval=({cloud,seedance})=>({
  ...(cloud?{allowCloud:true}:{}),...(seedance?{allowSeedance:true}:{}),
});
export function videoJobs(shots){
  const count=method=>shots.filter(s=>s.method===method).length;
  const spark=count('h3'),cloud=count('happywan'),seedance=count('seedance');
  const notices=[
    cloud&&cloud+' 个 HappyWan 镜头的参考图和提示词将发送至阿里云百炼，可能计费。',
    seedance&&seedance+' 个 Seedance 2.5 镜头的参考图和提示词将发送至火山方舟，可能计费。',
  ].filter(Boolean);
  return {spark,cloud,seedance,notices};
}
const duration=t=>t>0?(Math.round(t)>=60?Math.floor(Math.round(t)/60)+' 分 ':'')+Math.round(t)%60+' 秒':'—';
const secondsLabel=t=>Number(t.toFixed(3));
const label=t=>({looks:'定妆',candidate:'改图',frames:'首帧',pickups:'补拍',shots:'主镜',compose:'重做'}[t.kind]||'制作');
export function estimate(w,n){
  const times=(w.timings||[]).filter(t=>t.method==='h3'&&t.inference>0);
  if(!times.length||!n)return '';
  return ' · 预计推理 '+duration(times.reduce((a,t)=>a+t.inference,0)/times.length*n)+'（不含排队）';
}
export function ProductionNotes({shot,looks,set}){
  const cast=Object.keys(looks).filter(k=>k.startsWith('role')).map(k=>looks[k].name);
  const visible=shot.cast??cast.map((_,i)=>i);
  const lines=shot.lines??(shot.dialogue||'').split('\n').filter(Boolean).map(text=>({text,speaker:'',offscreen:false}));
  const patch=(i,p)=>set({lines:lines.map((l,j)=>i===j?{...l,...p}:l)});
  return <details className="sv-plan-notes">
    <summary>拍摄安排 · {visible.map(i=>cast[i]).join('、')||'无人出镜'}{shot.actions?.length?' · '+shot.actions.length+' 个动作':''}</summary>
    <div className="sv-stack">
      {!!cast.length&&<div className="sv-row">出镜
        {cast.map((name,i)=><Btn key={i} soft={visible.includes(i)} aria-pressed={visible.includes(i)} onClick={()=>set({
          cast:visible.includes(i)?visible.filter(j=>j!==i):[...visible,i].sort((a,b)=>a-b)})}>{name}</Btn>)}
        <small>取消全部即为无人画面，画外音仍会保留。</small></div>}
      {lines.map((l,i)=><div key={i} className="sv-row">
        <select aria-label={'第 '+(i+1)+' 句说话人'} value={l.speaker} onChange={e=>patch(i,{speaker:e.target.value})}>
          <option value="">按剧本</option>{[...new Set([...cast,'旁白',l.speaker])].filter(Boolean).map(name=><option key={name}>{name}</option>)}</select>
        <Btn soft={l.offscreen} aria-pressed={l.offscreen} onClick={()=>patch(i,{offscreen:!l.offscreen})}>{l.offscreen?'画外音':'画内对白'}</Btn>
        <span className="sv-grow">{l.text}</span></div>)}
      <label>必拍动作（每行一个）<textarea maxLength={800} rows={3} value={shot.actions?.join('\n')??''}
        onChange={e=>set({actions:e.target.value.split('\n').slice(0,5).map(s=>s.slice(0,160))})}/></label>
      {supportsFrame(shot)&&<div className="sv-row"><label>拍摄秒数<input type="number" min={Math.max(4,shot.seconds)} max="15"
        value={Math.max(4,shot.seconds,shot.generationSeconds??0)} onChange={e=>set({generationSeconds:Number(e.target.value)})}/></label>
        <small>可多拍几秒留作剪辑，成片仍用 {shot.seconds} 秒。</small></div>}
    </div>
  </details>;
}

export function FirstFrames({w,act,dirty,shots=w.board.shots}){
  const [index,show]=useState(null),[request,write]=useState('');
  const s=shots[index],frame=s?.keyframe;
  const rows=shots.map((s,i)=>({s,i})).filter(({s})=>supportsFrame(s)&&(w.stage==='chat'?s.keyframe:!s.media));
  if(!rows.length||!['shots','chat'].includes(w.stage))return null;
  const missing=rows.filter(({s})=>!s.keyframe).map(o=>o.i);
  const ready=rows.filter(({s})=>s.keyframe?.image).map(({s,i})=>({
    label:'第 '+(i+1)+' 镜首帧',target:{kind:'frame',index:i,image:s.keyframe.image},
  }));
  const readOnly=!!s?.media||w.stage==='chat';
  return <section className="sv-card sv-stack">
    <div className="sv-row"><h2 className="sv-grow">分镜首帧</h2><small>已准备 {rows.length-missing.length} / {rows.length}</small>
      {!!missing.length&&w.stage==='shots'&&<Btn soft icon="spark" disabled={dirty} onClick={()=>act('frames',{indices:missing,allowGeneration:true})}>Spark 生成 {missing.length} 张首帧</Btn>}</div>
    <p className="sv-hint">{dirty?'有未保存的分镜修改，请先保存再调整首帧。':'点击首帧可审阅或人工确认，已锁定的首帧也可复核。'}
      {rows.some(({s})=>s.method==='seedance')&&'Seedance 会沿用首帧画幅，请使用与项目一致的 '+w.brief.ratio+' 图片。'}</p>
    {w.stage==='shots'&&!w.visualAuto&&<small>自动审阅已关闭。未确认的首帧需手动审阅或确认可用，才能继续生成视频。新生成的首帧会保留供你核对。</small>}
    {ready.length>1&&<VisualActions key={w.visualModelKey} act={act} items={ready} disabled={dirty} batch="首帧" model={w.visualModel}/>}
    <div className="sv-frame-grid">{rows.map(({s,i})=><button key={i} type="button" disabled={dirty}
      onClick={()=>{write('');show(i);}}>
      <span style={{aspectRatio:w.brief.ratio==='9:16'?'9/14':'16/9'}}>{s.keyframe?<Media w={w} id={s.keyframe.image} alt={s.title}/>:<small>＋ 设定首帧</small>}</span>
      <strong>{i+1} · {s.title}</strong>
      {s.keyframe&&<VisualBadge review={s.keyframe.visualReview} legacy={s.keyframe.textStatus}/>}
      <small>{s.keyframe?.locked?'已锁定':s.keyframe?.source==='upload'?'用户上传':s.keyframe?'AI 生成':s.seconds+' 秒'}</small></button>)}</div>
    {s&&<Dialog title={'镜头 '+(index+1)+' · '+s.title} close={()=>show(null)} footer={readOnly?<Btn onClick={()=>show(null)}>完成</Btn>:<>
      {frame&&<Btn onClick={()=>act('frameLock',{index})}>{frame.locked?'解锁首帧':'锁定首帧'}</Btn>}
      {frame&&!frame.locked&&<Btn onClick={()=>act('frameDrop',{index})}>移除首帧</Btn>}
      <FileButton disabled={frame?.locked} accept={images} choose={([file])=>act('frameUpload',{index},file)}>上传首帧</FileButton>
      <Btn primary icon="spark" disabled={frame?.locked} onClick={()=>act('frames',{indices:[index],request,redo:!!frame,allowGeneration:true})}>Spark 生成 1 张</Btn></>}>
      <div className="sv-stack">{frame&&<div className="sv-full"><Media w={w} id={frame.image} alt={s.title}/></div>}
        {frame?.image&&<VisualReview key={w.visualModelKey} act={act} review={frame.visualReview} legacy={frame.textStatus} model={w.visualModel}
          label={'第 '+(index+1)+' 镜首帧'} target={{kind:'frame',index,image:frame.image}}
          disabled={dirty||!!request} onSuggest={!readOnly&&!frame.locked?value=>write(value.slice(0,900)):null}/>}
        <p>{s.prompt}</p>
        {readOnly?<small>已完成镜头的首帧仅供复核，审阅不会重做镜头。</small>:
          frame?.locked?<small>要修改图片，请先解锁首帧。</small>:<label>调整要求<textarea rows={2} maxLength={900} placeholder="例如拉近镜头，只保留勺子和食物" value={request} onChange={e=>write(e.target.value)}/></label>}
        {!readOnly&&frame?.history?.length>0&&<details><summary>历史首帧</summary><div className="sv-clips">{frame.history.map((f,j)=><div key={j}>
          <Media w={w} id={f.image} alt={'首帧 '+(j+1)}/><Btn disabled={frame.locked} onClick={()=>act('frameRestore',{index,item:j})}>恢复此图</Btn></div>)}</div></details>}
      </div>
    </Dialog>}
  </section>;
}

export function Timings({w}){
  if(!w.timings?.length)return null;
  const sum=w.timings.reduce((n,t)=>n+(t.inference||0),0);
  return <details className="sv-card"><summary>制作耗时 · {w.timings.length} 项{sum>0?' · 已记录推理 '+duration(sum):''}</summary>
    <div className="sv-stack sv-metrics"><small>本项目已取回的任务，含改图和补拍。空值表示服务没有返回该项。排队时间按轮询给出范围。</small>
      {w.timings.map((t,i)=><div className="sv-row" key={i}><b className="sv-grow">{label(t)} {Number.isInteger(t.index)?t.index+1:''}</b>
        {t.queueMax!=null&&<small>排队 {Math.floor(t.queueMin||0)}–{Math.ceil(t.queueMax)} 秒</small>}
        {t.inference>0&&<small>推理 {duration(t.inference)}</small>}<small>总计 {duration(t.elapsed)}</small>
        {t.noMaster&&<small>仅取回默认片段</small>}</div>)}</div>
  </details>;
}

function Pickup({w,act,index,close}){
  const s=w.board.shots[index],take=s.insert;
  const [request,write]=useState(s.audit?.missing?.join('，')||'');
  const [previous,choose]=useState(index>0);
  const [at,position]=useState(take?.at??0),[len,trim]=useState(take?.duration??Math.min(s.seconds*.4,1.5));
  const [offset,seek]=useState(take?.offset??0),[span,range]=useState(take?.span??Math.min(len,take?.sourceDuration??len));
  const [ambience,mix]=useState(take?.ambience===true);
  const bad=at<0||len<.1||at+len>s.seconds+.000001||!Number.isFinite(at+len);
  const item={index,at,duration:len,request,previous};
  return <Dialog close={close} title={'镜头 '+(index+1)+' · '+(take?'调整补充画面':'保留原声补画面')} footer={<>
    <Btn onClick={close}>取消</Btn>
    {take?<><Btn onClick={()=>act('removeInsert',{index})}>恢复原画面</Btn>
      <Btn primary disabled={bad||offset<0||span<=0||offset+span>take.sourceDuration+.00001}
        onClick={()=>act('adjustInsert',{...item,offset,span,ambience})}>应用到下次合成</Btn></>:
      <><FileButton disabled={bad} accept="video/mp4,video/quicktime,video/webm" choose={([file])=>act('insertFile',item,file)}>用已有视频</FileButton>
        <Btn primary disabled={bad||!request.trim()} onClick={()=>act('pickups',{items:[item],allowGeneration:true})}>确认补拍 1 段</Btn></>}
  </>}>
    <div className="sv-stack">
      <p className="sv-tip">只替换本镜部分画面，保留主对白和 {s.seconds} 秒时长。{!take&&'直接使用已有视频不调用生成模型。'}</p>
      <div className="sv-row"><label className="sv-grow">从第几秒开始<input type="number" min={0} max={s.seconds-.1} step=".001" value={secondsLabel(at)} onChange={e=>position(Number(e.target.value))}/></label>
        <label className="sv-grow">替换时长（秒）<input type="number" min=".1" max={s.seconds-at} step=".001" value={secondsLabel(len)} onChange={e=>trim(Number(e.target.value))}/></label></div>
      {bad&&<p className="sv-warning">请把替换范围限制在当前镜头内。</p>}
      {take?<><div className="sv-shot-media"><Media w={w} id={take.raw||take.media} alt="补充画面"/></div>
        <div className="sv-row"><label className="sv-grow">素材起点（秒）<input type="number" step=".001" min="0" value={secondsLabel(offset)} onChange={e=>seek(Number(e.target.value))}/></label>
          <label className="sv-grow">取用长度（秒）<input type="number" step=".001" min=".05" value={secondsLabel(span)} onChange={e=>range(Number(e.target.value))}/></label></div>
        <small>素材共 {take.sourceDuration.toFixed(3)} 秒，画面将按替换时长变速。</small>
        <Btn soft={ambience} aria-pressed={ambience} onClick={()=>mix(!ambience)}>{ambience?'混入补充素材原声':'仅用主镜原声'}</Btn>
        <small>混入前请确认补充声音中没有额外对白。</small></>:
      <><label>需要补充的动作<textarea maxLength={900} value={request} onChange={e=>write(e.target.value)} rows={3} placeholder="例如，补上豆腐从白盘滑入红汤的动作"/></label>
        {index>0&&<div className="sv-row"><Btn soft={previous} onClick={()=>choose(true)}>接上镜末帧</Btn><Btn soft={!previous} onClick={()=>choose(false)}>从本镜开始</Btn></div>}
        <small>本地 Spark · MiniMax H3 · 拍摄 {Math.max(4,Math.min(15,Math.ceil(len+.5)))} 秒{estimate(w,1)}</small></>}
    </div>
  </Dialog>;
}

function TextReview({w,act,index,close}){
  const s=w.board.shots[index],a=s.audit;
  const regions=a.visualReview?.checked?(a.repairs?.length?a.repairs:a.captionCandidates):[];
  const apply=mode=>act('textMode',{index,mode});
  const [confirmed,verify]=useState(false);
  return <Dialog title={'镜头 '+(index+1)+' · 片内文字'} close={close} footer={<>
    <Btn onClick={()=>apply('embedded')}>不重复叠字</Btn><Btn onClick={()=>apply('overlay')}>照常加字幕</Btn>
    {!!regions?.length&&!s.timingPlan&&!s.insert&&!s.manualOffset&&<Btn primary disabled={!confirmed} onClick={()=>apply('repair')}>修复后加字幕</Btn>}
  </>}>
    <div className="sv-stack">
      <div className="sv-player"><Media w={w} id={s.raw||s.media} alt="未修改的素材"/></div>
      <p>“不重复叠字”只影响本镜的画面，SRT 仍保留。修复优先参考相邻画面，条件不足时用区域周围的像素填补。可能出现重影或模糊，请在审阅版复核。原片保持不变。</p>
      {!!regions?.length&&!s.timingPlan&&!s.insert&&!s.manualOffset&&<>
        <p>AI 标注范围可能有偏差，请先回看片段，核对位置、时段和需要保留的实物文字。</p>
        {regions.map((r,i)=><small key={i}>本镜 {r.start}–{r.end} 秒 · 横向 {Math.round(100*r.x)}–{Math.round(100*(r.x+r.w))}% · 纵向 {Math.round(100*r.y)}–{Math.round(100*(r.y+r.h))}%</small>)}
        <Btn soft={confirmed} aria-pressed={confirmed} onClick={()=>verify(!confirmed)}>{confirmed?'已确认区域内仅有对白字幕':'确认所列区域仅有生成的对白字幕'}</Btn>
      </>}
    </div>
  </Dialog>;
}

export function Inspection({w,act,disabled,onSuggest}){
  const [dialog,open]=useState(null),[visual,see]=useState(false),[asr,hear]=useState(false);
  const [pitch,change]=useState(1);
  const rows=w.board.shots.map((s,index)=>({s,index})).filter(({s})=>generated(s)&&s.media);
  const checked=rows.filter(({s})=>s.audit);
  const todo=checked.filter(({s})=>s.audit.warnings?.length||s.audit.missing?.length||needsVisualReview(s)||s.audit.visualReview?.status==='uncertain');
  const available=rows.filter(({s})=>!s.locked);
  const close=()=>open(null);
  if(!rows.length)return null;
  const targets=rows.map(({s,index})=>({label:'第 '+(index+1)+' 镜原片',target:{kind:'shot',index,image:s.media}}));
  return <section className="sv-card sv-stack">
    <div className="sv-row"><h2 className="sv-grow">镜头检查</h2>
      <small>{checked.length} / {rows.length} 已分析 · {todo.length} 个建议复核</small>
      <Btn soft disabled={disabled||!available.length} onClick={()=>open({type:'inspect'})}>检查画面与台词</Btn></div>
    <small>本地根据语音停顿估算字幕和剪点，未转写时不判定台词是否正确。合成时自动校平响度。抽帧未见的动作请回看确认。</small>
    {targets.length>1&&<VisualActions act={act} items={targets} disabled={disabled} batch="原片" model={w.visualModel}/>}
    {checked.some(({s})=>s.audit.burnIn&&!s.fixText)&&<p className="sv-tip">检测到片内字幕，默认不再叠加。无新增字幕版仍可能包含原画面的文字。</p>}
    {rows.map(({s,index:i},row)=>{
      const a=s.audit,block=disabled||s.locked;
      const begin=w.board.shots.slice(0,i).reduce((n,s)=>n+s.seconds,0);
      const times=a?.visualReview?.checked&&!s.timingPlan&&!s.insert?
        [...new Set(a.captionCandidates?.map(c=>secondsLabel(begin+c.start)+'–'+secondsLabel(begin+c.end)+' 秒'))]:[];
      const reviewNeeded=needsVisualReview(s);
      return <details key={i} className="sv-inspection" open={!!a?.missing?.length&&!s.insert||reviewNeeded||!!a?.windowReview}>
        <summary>{i+1} · {s.title}　<VisualBadge review={a?.visualReview}/> <small>{s.insert?'已补入画面':s.locked?'已锁定':a?.missing?.length?'待核对动作':reviewNeeded||a?.warnings?.length?'建议复核':a?'查看剪点':''}</small></summary>
        <div className="sv-stack">
          <VisualReview act={act} {...targets[row]} review={a?.visualReview} model={w.visualModel}
            disabled={disabled} onSuggest={!block&&onSuggest?value=>onSuggest(i,value):null}/>
          <WindowReview act={act} model={w.visualModel} disabled={disabled} shot={s} index={i} begin={begin}
            onSuggest={block?null:onSuggest}/>
          {times.length>0&&<small>片内文字 · 成片时间 {times.join('、')}</small>}
          <small>取用起点 {Number(s.offset||0).toFixed(2)} 秒 · {s.seconds} 秒 · {s.raw?'保留未裁母片':'使用交付素材'}
          {a?.visualChecked?' · 已抽帧检查':''}{a?.transcriptMatched===true?' · 转写匹配原稿':a?.transcriptMatched===false?' · 转写有差异':' · 未核词'}</small>
          {a?.missing?.length>0&&<p>抽样未见 · {a.missing.join('、')}</p>}
          {a?.warnings?.filter(v=>v!==a.visualReview?.reason&&!a.visualReview?.issues?.includes(v)).map((v,k)=><small key={k}>{v}</small>)}
          {s.insert&&<p>从 {secondsLabel(s.insert.at)} 秒起用补充素材替换 {secondsLabel(s.insert.duration)} 秒画面。</p>}
          {!!a?.cues?.length&&!s.manualOffset&&s.subtitle==null&&<div className="sv-cues">{a.cues.map((c,j)=><small key={j}>{c.start.toFixed(2)}–{c.end.toFixed(2)}　{c.speaker&&c.speaker+(c.offscreen?'（画外）':'')+' · '}{c.text}</small>)}</div>}
          <div className="sv-row">
            <Btn disabled={block} onClick={()=>open({type:'pickup',index:i})}>{s.insert?'调整补充画面':'保留原声补画面'}</Btn>
            {(a?.burnIn||a?.captionCandidates?.length>0||a?.embeddedText==='unknown')&&<Btn disabled={block} onClick={()=>open({type:'text',index:i})}>
              {s.fixText?'已选字幕修复':'复核片内文字'}</Btn>}
            <Btn disabled={block} onClick={()=>{change(s.pitchRatio??1);open({type:'voice',index:i});}}>微调音高</Btn>
          </div>
        </div>
      </details>;
    })}
    {dialog?.type==='pickup'&&<Pickup w={w} act={act} index={dialog.index} close={close}/>}
    {dialog?.type==='text'&&<TextReview w={w} act={act} index={dialog.index} close={close}/>}
    {dialog?.type==='voice'&&<Dialog title="微调本镜原声音高" close={close} footer={<>
      <Btn onClick={()=>change(1)}>重置</Btn><Btn primary onClick={()=>act('voice',{index:dialog.index,pitchRatio:pitch})}>应用到下次合成</Btn></>}>
      <label>原声音高 {Math.round(pitch*100)}%<input type="range" min=".8" max="1.25" step=".005" value={pitch} onChange={e=>change(Number(e.target.value))}/></label>
      <small>同时影响本镜的所有声音，保留时长和对白内容。</small></Dialog>}
    {dialog?.type==='inspect'&&<Dialog title="检查画面与台词" close={close} footer={<>
      <Btn onClick={close}>取消</Btn><Btn primary disabled={!visual&&!asr} onClick={()=>act('inspect',{visual,asr,allowAnalysis:true})}>确认检查 {available.length} 镜</Btn></>}>
      <div className="sv-stack"><p>仅检查未锁定的主镜素材，不提交视频生成。以下服务可能按量计费，请选择需要的检查。</p>
        <Btn soft={visual} aria-pressed={visual} disabled={w.visualModel===null} onClick={()=>see(!visual)}>画面与动作 · {visual?'已选':'未选'}</Btn>
        <small>{w.visualModel===null?'当前模型不支持视觉审阅。':'将抽帧拼图和分镜说明发给当前视觉模型'+(w.visualModel?' '+w.visualModel:'')+'，可能使用云端服务。检查人物、动作和片内文字。'}</small>
        <Btn soft={asr} aria-pressed={asr} onClick={()=>hear(!asr)}>对白核词 · {asr?'已选':'未选'}</Btn>
        <small>将镜头音频发给已配置的豆包语音识别服务，对照原稿。不会自动改写台词。</small>
      </div></Dialog>}
  </section>;
}

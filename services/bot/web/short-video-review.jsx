import React,{useLayoutEffect,useRef,useState} from 'react';
import {Btn,Dialog,Media,MediaSource,Segment,total} from './short-video-shared.jsx';
import {ExportFiles} from './short-video-exports.jsx';
import {OverlayEditor,stagedOverlays} from './short-video-overlays.jsx';
import {activeOverlays,embeddedWindows,sidecarOverlays} from '../projects/short-video-overlays.mjs';
import {RepairDetails,RepairResult,inspectionTargets} from './short-video-repair.jsx';
import {captureFrame} from './short-video-frame.mjs';
import {Inspection,Timings,estimate,generated,videoJobs,videoApproval} from './short-video-production.jsx';
import {VisualAuto,needsVisualReview} from './short-video-visual.jsx';

function ReviewPlayer({version,url,fail,onFrame}){
  const ref=useRef(null),receive=useRef(onFrame);
  const [pending,wait]=useState(false),[warning,warn]=useState('');
  useLayoutEffect(()=>{receive.current=onFrame;},[onFrame]);
  async function capture(){
    const player=ref.current;
    if(!player||pending)return;
    wait(true);warn('');
    try{
      const frame=await captureFrame(player,version,url);
      // Encoding can finish after the user switched cuts or reloaded the file.
      if(ref.current===player)receive.current?.(frame);
    }catch(e){
      if(ref.current===player)warn(e.message||'取帧失败，请重试。');
    }finally{
      if(ref.current===player)wait(false);
    }
  }
  return <>
    <div className="sv-player"><video ref={ref} aria-label={'第 '+version.number+' 版'}
      controls playsInline preload="metadata" src={url} onError={fail}/></div>
    {onFrame&&<div className="sv-row sv-feedback">
      <Btn icon="image" soft onClick={capture} disabled={pending}>{pending?'正在取帧…':'对此处提意见'}</Btn>
      <small>暂停并把当前画面放入对话输入框。</small>
    </div>}
    {warning&&<p role="alert" className="sv-warning">{warning}</p>}
  </>;
}

function Version({w,act,disabled,onFrame,onSuggest}){
  const [number,select]=useState(w.currentVersion||w.versions.at(-1)?.number);
  const v=w.versions.find(item=>item.number===number);
  if(!v)return null;
  const previous=w.currentVersion&&number!==w.currentVersion;
  return <article className="sv-card sv-stack">
    <div className="sv-row"><h2>成片审阅</h2>
      <select aria-label="审阅版本" value={number} onChange={e=>select(Number(e.target.value))}>
        {[...w.versions].reverse().map(item=><option key={item.number} value={item.number}>
          第 {item.number} 版{w.final===item.number?' · 已定稿':''}</option>)}</select><span className="sv-grow"/>
      <small>{v.width} × {v.height} · {v.seconds} 秒</small>
    </div>
    {(w.unsavedCut||previous)&&<p className="sv-warning">
      {previous?'正在回看其他版本。当前帧仅供讨论，如需按此版修改，请先恢复此版。':
        '成片尚未包含当前修改。此处取帧仅供讨论，请先合成新的审阅版。'}</p>}
    <MediaSource key={v.video} w={w} id={v.video}>
      {({url,fail})=><ReviewPlayer version={v} url={url} fail={fail} onFrame={onFrame}/>}
    </MediaSource>
    {v.attachments&&<p className="sv-tip">本版仅更新{[v.attachments.subtitles&&'字幕文件（SRT）',v.attachments.cover&&'封面'].filter(Boolean).join('和')}，沿用第 {v.attachments.base} 版的视频和原声。画面没有变化。</p>}
    <RepairResult key={number+'-'+w.visualModelKey} version={v} act={act} onSuggest={onSuggest} model={w.visualModel}
      canReview={!disabled&&!w.unsavedCut&&w.currentVersion===number&&w.canReviewRepair}/>
    {v.request&&<details><summary>本版修改要求</summary><p>{v.request}</p></details>}
    <div className="sv-row"><small className="sv-grow">恢复版本会同步恢复分镜和定妆。</small>
      <Btn disabled={disabled} onClick={()=>act('restore',{number})}>恢复此版</Btn>
      <Btn primary disabled={disabled||w.final===number} onClick={()=>act('export',{number})}>
        {w.final===number?'已定稿导出':'定稿并导出'}</Btn></div>
    {v.saved&&<details className="sv-saved" key={v.saved.mp4}>
      <summary>查看导出文件与位置</summary>
      <ExportFiles w={w} version={v} act={act}/>
    </details>}
  </article>;
}

export function Review({w,act,go,onFrame,initialSettings,initialOutput,onSettingsChange}){
  const {proposal:p,board,pendingRepair}=w,shots=p?.shots??board.shots;
  const repairing=!!(p?.repair||pendingRepair),frozen=!!(p||pendingRepair);
  const [index,select]=useState(null),[change,edit]=useState('');
  const [suggestion,draft]=useState(null);
  const suggest=(i,value,scope)=>{
    const text=('第 '+(i+1)+' 镜，'+(scope?scope.from+'–'+scope.to+' 秒，':'')+value).slice(0,3000);
    draft({index:i,scope,text,original:text});
  };
  const [settings,set]=useState(()=>(repairing?null:initialSettings)??({
    captions:p?.captions??w.captions,music:p?.music??w.music,quality:p?.quality??w.brief.quality,
    ...(p?.subtitles?{subtitles:p.subtitles}:{}),...(p?.overlays?{overlays:p.overlays}:{}),
  }));
  const {captions,music,quality,subtitles,overlays}=settings;
  const staged=stagedOverlays(shots,settings);
  const layers=[],blocked=[],invalid=[],unknown=[];
  for(const [i,s] of staged.entries()){
    try{
      const active=activeOverlays(s,captions);
      if(active.length&&s.audit?.embeddedText==='unknown'&&s.useEmbedded==null)unknown.push(i+1);
      layers.push(...active);
      const sidecar=sidecarOverlays(s);
      if(embeddedWindows(s).some(window=>sidecar.some(row=>
        (captions||row.kind!=='dialogue')&&window.start<row.end&&window.end>row.start)))blocked.push(i+1);
    }catch{invalid.push(i+1);}
  }
  const count=kind=>layers.filter(row=>row.kind===kind).length;
  const [dialog,open]=useState(false);
  const [output,setOutput]=useState(()=>(repairing?null:initialOutput)??{fps:w.fps??24,cover:w.coverAt??''});
  const {fps,cover}=output;
  function configure(patch,format=output){
    const next={...settings,...patch};
    set(next);
    setOutput(format);
    onSettingsChange?.(next,format);
  }
  const missingScore=music&&!w.canReuseScore;
  const blockedMusic=repairing&&missingScore;
  const paid=p?.changed.length||missingScore;
  const [selection,selectRegions]=useState(null);
  const regions=selection&&p?.repair&&selection.id===p.repair.id?selection.rows:[];
  const confirm=p?.repair?{repairId:p.repair.id,...(regions.length?{repairRegions:regions}:{})}:{};
  const chooseRegions=(index,keep)=>selectRegions({id:p.repair.id,rows:[...regions.filter(r=>r.index!==index),{index,keep}]});
  const work=videoJobs(p?.changed.map(i=>shots[i])??[]);
  const compose=()=>act('compose',{music,captions,...confirm,...(paid?{allowGeneration:true}:{}),...(fps!==(w.fps??24)?{fps}:{}),
    ...(cover!==(w.coverAt??'')?{coverAt:cover===''?null:Number(cover)}:{}),...videoApproval(work),
    ...(quality!==w.brief.quality?{quality}:{}),...(subtitles?{subtitles}:{}),...(overlays?{overlays}:{})});
  // Once the user changes a repair target, only a fresh proposal may be approved.
  const [editedRepair,markEdited]=useState(null);
  const stale=!!p?.repair&&editedRepair===p.repair.id;
  const unverified=p?.repair?.tasks.some(t=>t.method==='local'&&!regions.some(r=>r.index===t.index&&r.keep.length));
  const cannotConfirm=unverified||stale||p?.repair?.blocked||blockedMusic||inspectionTargets(w).length>0;
  const [skipped,skip]=useState([]);
  const selected=p?.pickups?.filter(t=>!skipped.includes(t.index)).map(t=>t.index)??[];
  const [compare,showCompare]=useState(false);
  const [clips,showClips]=useState(false);
  const retake=index===null?null:videoJobs([shots[index]]);
  const history=w.history??[];
  const previous=p&&history.at(-1)?.request===p.request?history.slice(0,-1):history;
  const inspection=board.shots.some(s=>generated(s)&&s.media);
  const needsReview=board.shots.flatMap((s,i)=>needsVisualReview(s)?[i+1]:[]);
  const review=<Version key={w.currentVersion} w={w} act={act} disabled={frozen} onFrame={onFrame} onSuggest={suggest}/>;
  return <div className="sv-review sv-stack">
    <RepairDetails w={w} act={act} onScopeChange={markEdited} regions={regions} chooseRegions={chooseRegions}/>
    {stale&&<p className="sv-warning" role="alert">处理范围或方式已调整。请先点击「检查并预览方案」，再确认新方案。</p>}
    {blockedMusic&&<p className="sv-warning" role="alert">无法沿用原配乐，本次修复不能生成新配乐。请先放弃方案或撤回补拍，再单独调整配乐。</p>}
    {!p&&review}
    {p?.pickups?.length?<section className="sv-card sv-stack">
      <h2>确认补拍 · 保留主镜原声</h2>
      <strong>{p.summary}</strong>
      <details><summary>补拍要求</summary><p>{p.request}</p></details>
      {p.pickups.map(t=><div key={t.index} className="sv-row">
        <Btn disabled={!!p.repair} soft={selected.includes(t.index)} aria-pressed={selected.includes(t.index)}
          onClick={()=>skip(selected.includes(t.index)?[...skipped,t.index]:skipped.filter(i=>i!==t.index))}>
          {selected.includes(t.index)?'已选':'跳过'}</Btn>
        <div className="sv-grow"><b>镜头 {t.index+1} · {t.at} 秒起替换 {t.duration} 秒</b><p>{t.request}</p></div></div>)}
      <small>本地 Spark · MiniMax H3{estimate(w,selected.length)} · 补拍后可预览或撤回</small>
      <div className="sv-row"><Btn onClick={()=>act('discard')}>放弃方案</Btn>
        <Btn primary disabled={!selected.length||cannotConfirm} onClick={()=>act('confirmPickups',{indices:selected,allowGeneration:true,...confirm})}>确认补拍 {selected.length} 段</Btn></div>
    </section>:<section className="sv-card sv-stack">
      {(p||!w.versions.length)&&<div className="sv-row"><h2>{p?'确认剪辑方案':'镜头已就绪'}</h2><span className="sv-grow"/>
        <small>{w.brief.ratio} · {quality}p · {total(shots)} 秒</small></div>}
      {p&&<>
        <strong>{p.summary}</strong>
        <details className="sv-tip">
          <summary>逐镜调整{p.changed.length?' · 需重新生成 '+p.changed.length+' 个镜头':''}</summary>
          <div className="sv-stack">
            <p>{p.request}</p>
            {shots.map((s,i)=><div key={i}>
              <b>{i+1} · {s.title} · {s.seconds} 秒</b> {p.changed.includes(i)?'需重新生成':s.locked?'已锁定':s.timingPlan?'局部变速 · 原音不变':'沿用画面'}
              {s.timingPlan&&<div>{s.timingPlan.ranges.map((r,k)=><small key={k} style={{display:'block'}}>
                {r.source==='insert'?'补充画面':'主镜'} {r.start.toFixed(2)}–{r.end.toFixed(2)} 秒 → {r.seconds.toFixed(2)} 秒
              </small>)}</div>}
              {p.changed.includes(i)&&<>
                {!generated(board.shots[i])&&<small>此镜头原为本地制作，确认后将改用 Spark 的 MiniMax H3 重新生成。</small>}
                <p>{s.prompt} {s.dialogue}</p>
              </>}</div>)}
          </div>
        </details>
      </>}
      {repairing?<small>确认后只执行本次修复。如需另改剪辑设置，请先放弃方案或撤回补拍。</small>:<details className="sv-plan-notes sv-options">
        <summary>基础剪辑 <small>{!p&&!!w.versions.length?quality+'p · ':''}对白{captions?'开启':'关闭'} · 教学 {count('teaching')} · 标题 {count('title')} · {music?'自动配乐':'无配乐'}</small></summary>
        <div className="sv-stack">
          {!!w.versions.length&&<div className="sv-row"><b className="sv-grow">导出分辨率</b>
            <Segment label="导出分辨率" value={quality} choices={[[720,'720p'],[1080,'1080p']]} onChange={quality=>configure({quality})}/></div>}
          {quality!==w.brief.quality&&<small>合成新的审阅版后再定稿，已有镜头将直接缩放。</small>}
          <div className="sv-row"><b className="sv-grow">对白字幕</b>
            <Btn onClick={()=>open(true)}>{subtitles||overlays?'已修改字幕':'编辑字幕'}</Btn>
            <Segment label="字幕" value={captions} onChange={captions=>configure({captions})} choices={[[false,'关闭'],[true,'开启']]}/></div>
          <small>教学字幕和标题标注可在「编辑字幕」中单独开启或关闭。</small>
          <div className="sv-row"><b className="sv-grow">配乐</b><Segment label="配乐" value={music} onChange={music=>configure({music})} choices={[[false,'不添加'],[true,'自动搭配']]}/></div>
          {w.fps&&<details className="sv-plan-notes"><summary>成片与封面 · {fps} fps{captions||layers.length?' · 同步导出无新增字幕版':''}</summary>
            <div className="sv-stack">
              <div className="sv-row"><b className="sv-grow">帧率</b><Segment label="帧率" value={fps} onChange={fps=>configure({},{...output,fps})} choices={[[24,'24 fps'],[30,'30 fps']]}/></div>
              <label>封面取帧位置（秒）<input type="number" min="0" max={total(shots)-.01} step=".01" value={cover} placeholder="自动选择" onChange={e=>configure({},{...output,cover:e.target.value})}/></label>
              <small>可在审阅版找到喜欢的画面，填入秒数重新合成。不会额外生成视频。</small>
            </div>
          </details>}
        </div>
      </details>}
      {!!invalid.length&&<p className="sv-warning" role="alert">请检查镜头 {invalid.join('、')} 的后期文字及时段，调整后再合成。</p>}
      {!!unknown.length&&<p className="sv-warning">镜头 {unknown.join('、')} 的原片文字尚未判明。请人工复核，确认无需关闭对应字幕。</p>}
      {!!blocked.length&&<p className="sv-warning">镜头 {blocked.join('、')} 已有或疑似含有片内文字。冲突时段暂不重复叠字，原字幕仍保留在 SRT 中。请复核镜头。</p>}
      <div className="sv-row"><small className="sv-grow">{blockedMusic?'已暂停确认。':paid?
        work.notices.join('')+[work.spark?'Spark 生成 '+work.spark+' 个镜头':'',missingScore?'可用时复用配乐，否则由 Spark 生成':''].filter(Boolean).join(' · '):
        music?'保留原声，沿用已生成的配乐，在本机合成。':'保留原声，在本机合成。'}</small>
        {p&&<Btn onClick={()=>act('discard')}>放弃方案</Btn>}
        <Btn primary disabled={!!invalid.length||cannotConfirm||cover!==''&&(+cover<0||+cover>=total(shots))} onClick={compose}>{p?'确认并合成':'合成审阅版'}</Btn></div>
    </section>}
    {p&&!!w.versions.length&&<details className="sv-card sv-replay"
      onToggle={e=>{if(!e.currentTarget.open)e.currentTarget.querySelector('video')?.pause();}}>
      <summary>回看已合成版本</summary>
      {review}
    </details>}
    <div className="sv-row sv-tools">
      <strong className="sv-grow">{board.shots.length} 个镜头</strong>
      <Btn disabled={frozen} onClick={()=>go('looks')}>查看定妆</Btn><Btn disabled={frozen} onClick={()=>go('shots')}>查看分镜</Btn>
    </div>
    {!frozen&&<VisualAuto w={w} act={act}/>}
    <details className="sv-card sv-more">
      <summary>镜头检查与单独重做{!frozen&&needsReview.length>0?' · 第 '+needsReview.join('、')+' 镜待复核':''}{w.versions.length>1?' · 版本对比':''}{previous.length?' · 历史剪辑意见':''}</summary>
      <div className="sv-stack">
        {inspection&&!frozen&&<Inspection key={w.revision+'-'+w.visualModelKey} w={w} act={act} disabled={false} onSuggest={suggest}/>}
        <Timings w={w}/>
        <details className="sv-plan-notes" onToggle={e=>showClips(e.currentTarget.open)}>
          <summary>镜头预览与单独重做</summary>
          {clips&&<div className="sv-clips">{board.shots.map((s,i)=><div key={i} className="sv-stack">
            <Media w={w} id={s.media} alt={s.title}/><b>{i+1} · {s.title}</b><small>{s.seconds} 秒 · {s.dialogue||'无对白'}</small>
            <div className="sv-row"><Btn disabled={frozen} onClick={()=>act('lock',{index:i})}>{s.locked?'解锁':'锁定'}</Btn>
              <Btn disabled={frozen||s.locked} onClick={()=>act('lock',{index:i,others:true})}>锁定其他镜头</Btn></div>
            <Btn disabled={frozen||s.locked} onClick={()=>{select(i);edit('');}}>{s.locked?'已锁定':'重做此镜头'}</Btn></div>)}</div>}
        </details>
        {w.versions.length>1&&<details className="sv-plan-notes" onToggle={e=>showCompare(e.currentTarget.open)}><summary>对比最近两版</summary>
          <div className="sv-compare">{compare&&w.versions.slice(-2).map(v=><div key={v.number}>
            <small>第 {v.number} 版 · {v.width} × {v.height} · {v.seconds} 秒</small>
            <div className="sv-shot-media"><Media w={w} id={v.video} alt={'对比播放第 '+v.number+' 版'}/></div>
          </div>)}</div></details>}
        {previous.length>0&&<details className="sv-plan-notes"><summary>历史剪辑意见 · {previous.length} 条</summary>
          <div className="sv-stack">{previous.map((item,i)=><div key={i} className="sv-tip"><strong>{item.request}</strong><p>{item.summary}</p></div>)}</div>
        </details>}
      </div>
    </details>
    {dialog&&<OverlayEditor shots={shots} settings={settings} close={()=>open(false)} apply={patch=>{configure(patch);open(false);}}/>}
    {suggestion&&<Dialog title="按审阅建议修改" close={()=>draft(null)} footer={<>
      <Btn onClick={()=>draft(null)}>取消</Btn>
      <Btn primary disabled={!suggestion.text.trim()} onClick={()=>{
        const request=suggestion.text.trim();
        const {index:i,scope}=suggestion;
        if((scope?scope.duplicates:board.shots[i].audit?.visualReview?.duplicates)&&w.currentVersion){
          const from=scope?.from??total(board.shots.slice(0,i));
          // Only the original suggestion can carry its coordinates.
          // Edited text needs a fresh target before it can be confirmed.
          const target=request===suggestion.original.trim()?{index:i,from,to:scope?.to??from+board.shots[i].seconds}:{};
          act('planRepair',{request,...target,strategy:'auto'});
        }else act('edit',{...settings,request});
        draft(null);
      }}>预览修改方案</Btn></>}>
      <label>修改要求<textarea rows={4} maxLength={3000} value={suggestion.text}
        onChange={e=>draft({...suggestion,text:e.target.value})}/></label>
      {suggestion.text.trim()!==suggestion.original.trim()&&<small>将根据修改后的要求重新定位，请写清镜号或时间范围。</small>}
      <small>请核对镜号和要求。预览只制定方案，确认方案后才能修改或生成素材。</small>
    </Dialog>}
    {index!==null&&<Dialog title={'重做镜头 '+(index+1)} close={()=>select(null)} footer={<>
      <small className="sv-grow">{retake.notices[0]||(retake.spark?'本地 Spark · MiniMax H3。':'此镜头原为本地制作，确认后将改用 Spark 的 MiniMax H3 重新生成。')}仅生成这个镜头。</small><Btn onClick={()=>select(null)}>取消</Btn>
      <Btn primary onClick={()=>{select(null);act('redo',{index,request:change,allowGeneration:true,...videoApproval(retake)});}}>确认重新生成</Btn></>}>
      <label>修改要求<textarea rows={4} value={change} maxLength={Math.max(0,Math.min(900,1180-shots[index].prompt.length))}
        placeholder="留空沿用原分镜，例如只调整镜头角度" onChange={e=>edit(e.target.value)}/></label></Dialog>}
  </div>;
}

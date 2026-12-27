import React,{useLayoutEffect,useRef,useState} from 'react';
import {Btn,Dialog,Media,MediaSource,Segment,total} from './short-video-shared.jsx';
import {ExportFiles} from './short-video-exports.jsx';
import {captureFrame} from './short-video-frame.mjs';
import {Inspection,Timings,estimate,generated,videoJobs,videoApproval} from './short-video-production.jsx';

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

function Version({w,act,disabled,onFrame}){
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

export function Review({w,act,go,onFrame,initialSettings,onSettingsChange}){
  const {proposal:p,board}=w,shots=p?.shots??board.shots;
  const [index,select]=useState(null),[change,edit]=useState('');
  const [settings,set]=useState(()=>initialSettings??({
    captions:p?.captions??w.captions,music:p?.music??w.music,quality:p?.quality??w.brief.quality,
    ...(p?.subtitles?{subtitles:p.subtitles}:{}),
  }));
  const {captions,music,quality,subtitles}=settings;
  function configure(patch){
    const next={...settings,...patch};
    set(next);
    onSettingsChange?.(next);
  }
  const [draft,revise]=useState(null);
  const [fps,changeFps]=useState(w.fps??24),[cover,changeCover]=useState(w.coverAt??'');
  const paid=p?.changed.length||music;
  const work=videoJobs(p?.changed.map(i=>shots[i])??[]);
  const compose=()=>act('compose',{music,captions,allowGeneration:true,...(fps!==(w.fps??24)?{fps}:{}),
    ...(cover!==(w.coverAt??'')?{coverAt:cover===''?null:Number(cover)}:{}),...videoApproval(work),
    ...(quality!==w.brief.quality?{quality}:{}),...(subtitles?{subtitles}:{})});
  const [skipped,skip]=useState([]);
  const selected=p?.pickups?.filter(t=>!skipped.includes(t.index)).map(t=>t.index)??[];
  const [compare,showCompare]=useState(false);
  const [clips,showClips]=useState(false);
  const retake=index===null?null:videoJobs([shots[index]]);
  const history=w.history??[];
  const previous=p&&history.at(-1)?.request===p.request?history.slice(0,-1):history;
  const inspection=!!w.timings&&board.shots.some(s=>generated(s)&&s.media);
  const review=<Version key={w.currentVersion} w={w} act={act} disabled={!!p} onFrame={onFrame}/>;
  return <div className="sv-review sv-stack">
    {!p&&review}
    {p?.pickups?.length?<section className="sv-card sv-stack">
      <h2>确认补拍 · 保留主镜原声</h2>
      <strong>{p.summary}</strong>
      <details><summary>补拍要求</summary><p>{p.request}</p></details>
      {p.pickups.map(t=><div key={t.index} className="sv-row">
        <Btn soft={selected.includes(t.index)} aria-pressed={selected.includes(t.index)}
          onClick={()=>skip(selected.includes(t.index)?[...skipped,t.index]:skipped.filter(i=>i!==t.index))}>
          {selected.includes(t.index)?'已选':'跳过'}</Btn>
        <div className="sv-grow"><b>镜头 {t.index+1} · {t.at} 秒起替换 {t.duration} 秒</b><p>{t.request}</p></div></div>)}
      <small>本地 Spark · MiniMax H3{estimate(w,selected.length)} · 补拍后可预览或撤回</small>
      <div className="sv-row"><Btn onClick={()=>act('discard')}>放弃方案</Btn>
        <Btn primary disabled={!selected.length} onClick={()=>act('confirmPickups',{indices:selected,allowGeneration:true})}>确认补拍 {selected.length} 段</Btn></div>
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
      <details className="sv-plan-notes sv-options">
        <summary>基础剪辑 <small>{!p&&!!w.versions.length?quality+'p · ':''}字幕{captions?'开启':'关闭'} · {music?'自动配乐':'无配乐'}</small></summary>
        <div className="sv-stack">
          {!!w.versions.length&&<div className="sv-row"><b className="sv-grow">导出分辨率</b>
            <Segment label="导出分辨率" value={quality} choices={[[720,'720p'],[1080,'1080p']]} onChange={quality=>configure({quality})}/></div>}
          {quality!==w.brief.quality&&<small>合成新的审阅版后再定稿，已有镜头将直接缩放。</small>}
          <div className="sv-row"><b className="sv-grow">字幕</b>
            <Btn onClick={()=>revise(subtitles||shots.map(s=>s.subtitle??s.dialogue??''))}>{subtitles?'已修改字幕':'编辑字幕'}</Btn>
            <Segment label="字幕" value={captions} onChange={captions=>configure({captions})} choices={[[false,'关闭'],[true,'开启']]}/></div>
          <div className="sv-row"><b className="sv-grow">配乐</b><Segment label="配乐" value={music} onChange={music=>configure({music})} choices={[[false,'不添加'],[true,'自动搭配']]}/></div>
          {w.fps&&<details className="sv-plan-notes"><summary>成片与封面 · {fps} fps{captions?' · 同步导出无新增字幕版':''}</summary>
            <div className="sv-stack">
              <div className="sv-row"><b className="sv-grow">帧率</b><Segment label="帧率" value={fps} onChange={changeFps} choices={[[24,'24 fps'],[30,'30 fps']]}/></div>
              <label>封面取帧位置（秒）<input type="number" min="0" max={total(shots)-.01} step=".01" value={cover} placeholder="自动选择" onChange={e=>changeCover(e.target.value)}/></label>
              <small>可在审阅版找到喜欢的画面，填入秒数重新合成。不会额外生成视频。</small>
            </div>
          </details>}
        </div>
      </details>
      <div className="sv-row"><small className="sv-grow">{paid?
        work.notices.join('')+[work.spark?'Spark 生成 '+work.spark+' 个镜头':'',music?'可用时复用配乐，否则由 Spark 生成':''].filter(Boolean).join(' · '):
        '保留原声，在本机合成。'}</small>
        {p&&<Btn onClick={()=>act('discard')}>放弃方案</Btn>}
        <Btn primary disabled={cover!==''&&(+cover<0||+cover>=total(shots))} onClick={compose}>{p?'确认并合成':'合成审阅版'}</Btn></div>
    </section>}
    {p&&!!w.versions.length&&<details className="sv-card sv-replay"
      onToggle={e=>{if(!e.currentTarget.open)e.currentTarget.querySelector('video')?.pause();}}>
      <summary>回看已合成版本</summary>
      {review}
    </details>}
    <div className="sv-row sv-tools">
      <strong className="sv-grow">{board.shots.length} 个镜头</strong>
      <Btn disabled={!!p} onClick={()=>go('looks')}>查看定妆</Btn><Btn disabled={!!p} onClick={()=>go('shots')}>查看分镜</Btn>
    </div>
    <details className="sv-card sv-more">
      <summary>镜头检查与单独重做{w.versions.length>1?' · 版本对比':''}{previous.length?' · 历史剪辑意见':''}</summary>
      <div className="sv-stack">
        {inspection&&!p&&<Inspection w={w} act={act} disabled={false}/>}
        <Timings w={w}/>
        <details className="sv-plan-notes" onToggle={e=>showClips(e.currentTarget.open)}>
          <summary>镜头预览与单独重做</summary>
          {clips&&<div className="sv-clips">{board.shots.map((s,i)=><div key={i} className="sv-stack">
            <Media w={w} id={s.media} alt={s.title}/><b>{i+1} · {s.title}</b><small>{s.seconds} 秒 · {s.dialogue||'无对白'}</small>
            <div className="sv-row"><Btn disabled={!!p} onClick={()=>act('lock',{index:i})}>{s.locked?'解锁':'锁定'}</Btn>
              <Btn disabled={!!p||s.locked} onClick={()=>act('lock',{index:i,others:true})}>锁定其他镜头</Btn></div>
            <Btn disabled={!!p||s.locked} onClick={()=>{select(i);edit('');}}>{s.locked?'已锁定':'重做此镜头'}</Btn></div>)}</div>}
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
    {draft&&<Dialog title="编辑字幕" close={()=>revise(null)} footer={<><Btn onClick={()=>revise(null)}>取消</Btn>
      <Btn primary onClick={()=>{configure({subtitles:draft});revise(null);}}>应用到下次合成</Btn></>}>
      <div className="sv-stack"><small>只调整字幕文字，原声和画面保持不变。每条字幕跟随对应镜头的时长。</small>
        {draft.map((line,i)=><label key={i}>{i+1} · {shots[i].title}
          <textarea rows={2} maxLength={500} value={line} onChange={e=>revise(draft.map((v,j)=>j===i?e.target.value:v))}/></label>)}</div>
    </Dialog>}
    {index!==null&&<Dialog title={'重做镜头 '+(index+1)} close={()=>select(null)} footer={<>
      <small className="sv-grow">{retake.notices[0]||(retake.spark?'本地 Spark · MiniMax H3。':'此镜头原为本地制作，确认后将改用 Spark 的 MiniMax H3 重新生成。')}仅生成这个镜头。</small><Btn onClick={()=>select(null)}>取消</Btn>
      <Btn primary onClick={()=>{select(null);act('redo',{index,request:change,allowGeneration:true,...videoApproval(retake)});}}>确认重新生成</Btn></>}>
      <label>修改要求<textarea rows={4} value={change} maxLength={Math.max(0,Math.min(900,1180-shots[index].prompt.length))}
        placeholder="留空沿用原分镜，例如只调整镜头角度" onChange={e=>edit(e.target.value)}/></label></Dialog>}
  </div>;
}

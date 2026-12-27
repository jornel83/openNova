import React,{useState} from 'react';
import {Btn,Dialog,Media,Segment,total} from './short-video-shared.jsx';

import {Inspection,Timings,estimate,generated,videoJobs,videoApproval} from './short-video-production.jsx';

function Version({w,act,disabled}){
  const [number,select]=useState(w.currentVersion||w.versions.at(-1)?.number);
  const v=w.versions.find(item=>item.number===number);
  if(!v)return null;
  return <article className="sv-card sv-stack">
    {(w.unsavedCut||w.currentVersion&&number!==w.currentVersion)&&<p className="sv-warning">正在回看已合成的版本。当前修改需重新合成后才能在成片中看到。</p>}
    <div className="sv-row"><h2>成片审阅</h2>
      <select aria-label="审阅版本" value={number} onChange={e=>select(Number(e.target.value))}>
        {[...w.versions].reverse().map(item=><option key={item.number} value={item.number}>
          第 {item.number} 版{w.final===item.number?' · 已定稿':''}</option>)}</select><span className="sv-grow"/>
      <small>{v.width} × {v.height} · {v.seconds} 秒</small>
    </div>
    <div className="sv-player"><Media w={w} id={v.video} alt={'第 '+number+' 版'}/></div>
    {v.request&&<p>{v.request}</p>}
    <div className="sv-row"><small className="sv-grow">恢复版本会同步恢复分镜和定妆。</small>
      <Btn disabled={disabled} onClick={()=>act('restore',{number})}>恢复此版</Btn>
      <Btn primary disabled={disabled||w.final===number} onClick={()=>act('export',{number})}>
        {w.final===number?'已定稿导出':'定稿并导出'}</Btn></div>
    {v.saved&&<div className="sv-tip sv-stack"><strong>已保存到项目目录</strong><small>{v.saved.folder}</small>
      <div className="sv-row">{[['mp4','成片 MP4'],['clean','无新增字幕版'],['csv','生成耗时 CSV'],['cover','封面 JPG'],['srt','字幕 SRT'],['plan','制作单 JSON']].filter(([key])=>v.saved[key]).map(([key,name])=>
        <Media key={key} w={w} id={v.saved[key]} download={name}/>)}</div></div>}
  </article>;
}

export function Review({w,act,go}){
  const {proposal:p,board}=w,shots=p?.shots??board.shots;
  const [captions,toggleCaptions]=useState(p?.captions??w.captions);
  const [music,toggleMusic]=useState(p?.music??w.music);
  const [request,write]=useState(''),[index,select]=useState(null),[change,edit]=useState('');
  const send=()=>{if(request.trim()&&!p)act('edit',{request:request.trim(),music,captions,...preferences});};
  const paid=p?.changed.length||music;
  const work=videoJobs(p?.changed.map(i=>shots[i])??[]);
  const [quality,resolve]=useState(p?.quality??w.brief.quality),[subtitles,update]=useState(p?.subtitles??null),[draft,revise]=useState(null);
  const [fps,changeFps]=useState(w.fps??24),[cover,changeCover]=useState(w.coverAt??'');
  const preferences={...(quality!==w.brief.quality?{quality}:{}),...(subtitles?{subtitles}:{})};
  const compose=()=>act('compose',{music,captions,allowGeneration:true,...(fps!==(w.fps??24)?{fps}:{}),
    ...(cover!==(w.coverAt??'')?{coverAt:cover===''?null:Number(cover)}:{}),...videoApproval(work),...preferences});
  const [skipped,skip]=useState([]);
  const selected=p?.pickups?.filter(t=>!skipped.includes(t.index)).map(t=>t.index)??[];
  const [compare,showCompare]=useState(false);
  const retake=index===null?null:videoJobs([shots[index]]);
  return <div className="sv-review sv-stack">
    <div className="sv-row"><b className="sv-avatar">N</b><strong>Nova</strong><small>项目对话</small><span className="sv-grow"/>
      <Btn disabled={!!p} onClick={()=>go('looks')}>查看定妆</Btn><Btn disabled={!!p} onClick={()=>go('shots')}>查看分镜</Btn></div>
    <p>{shots.length} 个镜头已就绪。我会按分镜自动安排节奏，可以直接合成，也可以告诉我想怎么剪。</p>
    {!p&&<Inspection w={w} act={act} disabled={!!p}/>}
    <Timings w={w}/>
    <details className="sv-card"><summary>镜头预览与单独重做</summary>
      <div className="sv-clips">{board.shots.map((s,i)=><div key={i} className="sv-stack">
        <Media w={w} id={s.media} alt={s.title}/><b>{i+1} · {s.title}</b><small>{s.seconds} 秒 · {s.dialogue||'无对白'}</small>
        <div className="sv-row"><Btn disabled={!!p} onClick={()=>act('lock',{index:i})}>{s.locked?'解锁':'锁定'}</Btn>
          <Btn disabled={!!p||s.locked} onClick={()=>act('lock',{index:i,others:true})}>锁定其他镜头</Btn></div>
        <Btn disabled={!!p||s.locked} onClick={()=>{select(i);edit('');}}>{s.locked?'已锁定':'重做此镜头'}</Btn></div>)}</div>
    </details>
    {w.history.map((item,i)=><React.Fragment key={i}><div className="sv-mine">{item.request}</div><p>{item.summary}</p></React.Fragment>)}
    <Version w={w} act={act} disabled={!!p}/>
    {w.versions.length>1&&<details className="sv-card" onToggle={e=>showCompare(e.currentTarget.open)}><summary>对比最近两版</summary>
      <div className="sv-compare">{compare&&w.versions.slice(-2).map(v=><div key={v.number}>
        <small>第 {v.number} 版 · {v.width} × {v.height} · {v.seconds} 秒</small>
        <div className="sv-shot-media"><Media w={w} id={v.video} alt={'对比播放第 '+v.number+' 版'}/></div>
      </div>)}</div></details>}
    {p?.pickups?.length?<section className="sv-card sv-stack">
      <h2>确认补拍 · 保留主镜原声</h2>
      {p.pickups.map(t=><div key={t.index} className="sv-row">
        <Btn soft={selected.includes(t.index)} aria-pressed={selected.includes(t.index)}
          onClick={()=>skip(selected.includes(t.index)?[...skipped,t.index]:skipped.filter(i=>i!==t.index))}>
          {selected.includes(t.index)?'已选':'跳过'}</Btn>
        <div className="sv-grow"><b>镜头 {t.index+1} · {t.at} 秒起替换 {t.duration} 秒</b><p>{t.request}</p></div></div>)}
      <small>本地 Spark · MiniMax H3{estimate(w,selected.length)} · 补拍后可预览或撤回</small>
      <div className="sv-row"><Btn onClick={()=>act('discard')}>放弃方案</Btn>
        <Btn primary disabled={!selected.length} onClick={()=>act('confirmPickups',{indices:selected,allowGeneration:true})}>确认补拍 {selected.length} 段</Btn></div>
    </section>:<section className="sv-card sv-stack">
      <div className="sv-row"><h2>{p?'确认剪辑方案':'基础剪辑'}</h2><span className="sv-grow"/>
        <small>{w.brief.ratio} · {quality}p · {total(shots)} 秒</small></div>
      {p&&<div className="sv-tip sv-stack">{shots.map((s,i)=><div key={i}>
        <b>{i+1} · {s.title} · {s.seconds} 秒</b> {p.changed.includes(i)?'需重新生成':s.locked?'已锁定':s.timingPlan?'局部变速 · 原音不变':'沿用画面'}
        {s.timingPlan&&<div>{s.timingPlan.ranges.map((r,k)=><small key={k} style={{display:'block'}}>
          {r.source==='insert'?'补充画面':'主镜'} {r.start.toFixed(2)}–{r.end.toFixed(2)} 秒 → {r.seconds.toFixed(2)} 秒
        </small>)}</div>}
        {p.changed.includes(i)&&<>
          {!generated(board.shots[i])&&<small>此镜头原为本地制作，确认后将改用 Spark 的 MiniMax H3 重新生成。</small>}
          <p>{s.prompt} {s.dialogue}</p>
        </>}</div>)}</div>}
      {!!w.versions.length&&<div className="sv-row"><b className="sv-grow">导出分辨率</b>
        <Segment label="导出分辨率" value={quality} choices={[[720,'720p'],[1080,'1080p']]} onChange={resolve}/></div>}
      {quality!==w.brief.quality&&<small>合成新的审阅版后再定稿，已有镜头将直接缩放。</small>}
      <div className="sv-row"><b className="sv-grow">字幕</b>
        <Btn onClick={()=>revise(subtitles||shots.map(s=>s.subtitle??s.dialogue??''))}>{subtitles?'已修改字幕':'编辑字幕'}</Btn>
        <Segment label="字幕" value={captions} onChange={toggleCaptions} choices={[[false,'关闭'],[true,'开启']]}/></div>
      <div className="sv-row"><b className="sv-grow">配乐</b><Segment label="配乐" value={music} onChange={toggleMusic} choices={[[false,'不添加'],[true,'自动搭配']]}/></div>
      {w.fps&&<details className="sv-plan-notes"><summary>成片与封面 · {fps} fps{captions?' · 同步导出无新增字幕版':''}</summary>
        <div className="sv-stack">
          <div className="sv-row"><b className="sv-grow">帧率</b><Segment label="帧率" value={fps} onChange={changeFps} choices={[[24,'24 fps'],[30,'30 fps']]}/></div>
          <label>封面取帧位置（秒）<input type="number" min="0" max={total(shots)-.01} step=".01" value={cover} placeholder="自动选择" onChange={e=>changeCover(e.target.value)}/></label>
          <small>可在审阅版找到喜欢的画面，填入秒数重新合成。不会额外生成视频。</small>
        </div>
      </details>}
      <div className="sv-row"><small className="sv-grow">{paid?
        work.notices.join('')+[work.spark?'Spark 生成 '+work.spark+' 个镜头':'',music?'可用时复用配乐，否则由 Spark 生成':''].filter(Boolean).join(' · '):
        '保留原声，在本机合成。'}</small>
        {p&&<Btn onClick={()=>act('discard')}>放弃方案</Btn>}
        <Btn primary disabled={cover!==''&&(+cover<0||+cover>=total(shots))} onClick={compose}>{p?'确认并合成':'合成审阅版'}</Btn></div>
    </section>}
    {!p&&<><div className="sv-row">{['开头快一点','保留原声，不加配乐','结尾多停一秒'].map(s=><Btn key={s} onClick={()=>write(s)}>{s}</Btn>)}</div>
      <div className="sv-entry"><textarea className="sv-idea" rows="3" value={request} aria-label="剪辑要求" placeholder="告诉 Nova 你的剪辑要求…" maxLength={3000}
        onChange={e=>write(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();send();}}}/>
        <div className="sv-row"><small className="sv-grow">先预览修改方案，确认后再合成。</small>
          <Btn primary disabled={!request.trim()} onClick={send}>发送</Btn></div></div></>}
    {draft&&<Dialog title="编辑字幕" close={()=>revise(null)} footer={<><Btn onClick={()=>revise(null)}>取消</Btn>
      <Btn primary onClick={()=>{update(draft);revise(null);}}>应用到下次合成</Btn></>}>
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


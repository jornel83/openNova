import React, {useLayoutEffect, useRef, useState} from 'react';
import {editionRetryCount,recastProgress} from '../recast-activity.mjs';
import {recastVideoModelLabel} from '../aesthetic-video-models.mjs';
import {editionErrorText} from './api.mjs';
import {Icon} from './icons.jsx';
import {VideoPreview} from './skills.jsx';
import './recast-edition.css';

const modes = {keep:'沿用现有画面',template:'使用模板原片',motion:'仅重做动态',frame:'换角或重做首帧'};
const seconds = (frames,fps) => Number((frames/fps).toFixed(3));
const dynamic = row => row.mode === 'motion' || row.mode === 'frame';

function initialDraft(base) {
  const {shots,audio='keep',audioPath=''}=base.initialEdits ?? {};
  const source=shots ?? base.shots.map(({id,frames})=>({id,from:id,mode:'keep',frames}));
  const rows=source.map(edit=>{
    const shot=base.shots.find(s=>s.id===edit.from);
    if (!shot) throw Error('recast_storyboard_changed');
    return {shot, id:edit.id, mode:edit.mode, frames:edit.frames, caption:edit.caption,
      portrait:edit.portrait ?? 'before', frameIndex:edit.frameIndex ?? '',
      feedback:{[edit.mode]:edit.feedback}, removeOverlay:!!edit.removeOverlay};
  });
  return {base,index:0,audio,audioPath,rows};
}

function editsFor({rows,audio,audioPath}) {
  const shots=rows.map(({id,shot,mode,frames,caption,feedback,portrait,frameIndex,removeOverlay})=>({
    id, from:shot.id, mode, frames:Number(frames),
    ...(caption!==undefined ? {caption:caption.trim()} : {}),
    ...(shot.overlay && removeOverlay && mode!=='template' ? {removeOverlay:true} : {}),
    ...(feedback[mode]?.trim() ? {feedback:feedback[mode].trim()} : {}),
    ...(mode==='frame' ? {portrait} : {}),
    ...(mode==='frame' && frameIndex!=='' ? {frameIndex:Number(frameIndex)} : {}),
  }));
  return {shots,audio,...(audio==='replace'?{audioPath:audioPath.trim()}:{})};
}

function validate({rows,base,audio,audioPath}) {
  for (const row of rows) {
    const frames=Number(row.frames);
    if (!Number.isSafeInteger(frames) || frames<1) return row.id+' 的时长至少为 1 帧，请填写整数。';
    if (dynamic(row) && frames/base.fps>15) return row.id+' 的动态视频不能超过 15 秒。';
    if (row.mode==='frame' && row.frameIndex!=='' &&
        (!Number.isSafeInteger(Number(row.frameIndex)) || Number(row.frameIndex)<0))
      return row.id+' 的模板帧号必须是非负整数。';
    if (/[{}\\\p{C}\p{Zl}\p{Zp}]/u.test(row.caption ?? '')) return row.id+' 的字幕含有不支持的字符。';
  }
  if (audio==='replace' && !audioPath.trim()) return '请填写项目内的音轨文件路径。';
}

function Timeline({draft,change,board,Preview}) {
  const {rows,index,base}=draft;
  const row=rows[index], {shot,mode}=row;
  const selected=useRef(null);
  useLayoutEffect(()=>{
    const reveal=()=>selected.current?.scrollIntoView?.({block:'nearest',inline:'nearest'});
    reveal();
    window.addEventListener('resize',reveal);
    return ()=>window.removeEventListener('resize',reveal);
  },[index,row.id]);
  const patch=fields=>change({rows:rows.map(r=>r===row?{...r,...fields}:r)});
  function move(to) {
    const next=rows.slice();
    next.splice(index,1);
    next.splice(to,0,row);
    change({rows:next,index:to});
  }
  function duplicate() {
    const used=new Set([...rows,...base.shots].map(s=>s.id.toUpperCase()));
    let number=1;
    while (used.has('R'+number)) number++;
    const next=rows.slice();
    next.splice(index+1,0,{...row,id:'R'+number});
    change({rows:next,index:index+1});
  }
  const preview=base.taskId===board.taskId && board.previews.find(p=>p.id===shot.id);
  return <div className="jr-edition-timeline">
    <nav aria-label="修订版镜头顺序">
      {rows.map((r,i)=><button type="button" key={r.id} ref={index===i?selected:null} aria-pressed={index===i}
        onClick={()=>change({index:i})}>
        <span>{String(i+1).padStart(2,'0')}</span>
        <strong>{r.id} · {r.shot.label || r.shot.id}</strong>
        <small>{modes[r.mode]} · {seconds(Number(r.frames),base.fps)} 秒</small>
      </button>)}
    </nav>
    <div className="jr-edition-inspector" key={row.id}>
      <div className="jr-edition-current">
        {preview && <div className="jr-media-frame">
          <Preview projectId={board.projectId} path={preview.path} revision={board.manifestSha256} kind="image"
            alt={shot.id+' 原分镜'} imageLabel={'放大 '+shot.id+' 原分镜'}/>
        </div>}
        <div className="jr-recast-line"><strong>{row.id} · {shot.label || shot.id}</strong>
          <span>{row.id!==shot.id && '复制自 '+shot.id+' · '}{shot.template?'模板原片':'现有素材'} · 原长 {shot.frames} 帧</span>
        </div>
        <div className="jr-recast-line">
          <button type="button" className="wb-btn-secondary" disabled={!index} onClick={()=>move(index-1)}>上移</button>
          <button type="button" className="wb-btn-secondary" disabled={index===rows.length-1} onClick={()=>move(index+1)}>下移</button>
          <button type="button" className="wb-btn-secondary" disabled={rows.length>=50} onClick={duplicate}><Icon name="plus"/>复制一镜</button>
          <button type="button" className="wb-btn-secondary" disabled={rows.length===1}
            onClick={()=>change({rows:rows.filter(r=>r!==row),index:Math.min(index,rows.length-2)})}>删除此镜</button>
        </div>
      </div>
      <div className="jr-edition-fields">
        <label>制作方式<select value={mode} onChange={e=>patch({mode:e.target.value})}>
          {Object.entries(modes).map(([value,label])=>value!=='motion'||shot.canMotion
            ? <option key={value} value={value}>{label}</option> : null)}
        </select></label>
        <label>时长（帧）<input type="number" min="1" step="1" value={row.frames}
          onChange={e=>patch({frames:e.target.value})}/></label>
        {mode==='frame' && <label>人物原照<select value={row.portrait} onChange={e=>patch({portrait:e.target.value})}>
          <option value="before">前状态</option><option value="after">后状态</option>
        </select></label>}
        {mode==='frame' && <label>模板帧号（选填）
          <input type="number" min="0" step="1" placeholder="默认取本镜中间帧" value={row.frameIndex}
            onChange={e=>patch({frameIndex:e.target.value})}/></label>}
      </div>
      {dynamic(row) && <label>{mode==='frame'?'首帧要求':'动态要求'}（选填）
        <textarea rows={2} maxLength={1000} value={row.feedback[mode] ?? ''} onChange={e=>patch({feedback:{...row.feedback,[mode]:e.target.value}})}
          placeholder={mode==='frame'?'描述服装、造型或场景':'沿用当前首帧，描述希望看到的动作'}/></label>}
      <div className="jr-edition-caption">
        <label><span>剪辑字幕</span><input value={row.caption ?? (mode==='template'?'':shot.caption ?? '')} maxLength={100}
          placeholder="留空不加字幕" onChange={e=>patch({caption:e.target.value})}/></label>
        {shot.overlay && mode!=='template' && <label className="jr-recast-line"><input type="checkbox"
          checked={row.removeOverlay} onChange={e=>patch({removeOverlay:e.target.checked})}/>移除原叠加图层</label>}
      </div>
      <p>{dynamic(row)?'重做后，原片内嵌字幕需在此补填。':'沿用画面时保留内嵌文字，这里仅调整额外字幕。'}</p>
    </div>
  </div>;
}

function EditionDialog({title,busy,close,children}) {
  const dialog=useRef(null);
  useLayoutEffect(()=>{
    const node=dialog.current;
    node.showModal();
    return ()=>{if (node.open) node.close();};
  },[]);
  return <dialog ref={dialog} aria-label={title} className="jr-recast-dialog jr-edition" onCancel={event=>{
    if (event.target!==event.currentTarget) return;
    event.preventDefault();
    if (!busy) close();
  }}>
    <header className="jr-recast-line"><strong>{title}</strong>
      <button type="button" className="wb-btn-secondary" disabled={busy} onClick={close} aria-label="关闭"><Icon name="close"/></button>
    </header>
    {children}
  </dialog>;
}

function Editor({draft,change,board,Preview,blocked,submit}) {
  const {base,rows,audio,audioPath}=draft;
  const frames=rows.filter(row=>row.mode==='frame').length;
  const videos=rows.filter(dynamic).length;
  const duration=seconds(rows.reduce((total,row)=>total+Number(row.frames),0),base.fps);
  const invalid=validate(draft);
  const edited=audio!=='keep' || rows.length!==base.shots.length || rows.some((row,i)=>
    row.id!==base.shots[i].id || row.mode!=='keep' || row.removeOverlay ||
    Number(row.frames)!==row.shot.frames || (row.caption!==undefined && row.caption.trim()!==(row.shot.caption ?? '')));
  return <>
    <fieldset className="jr-edition-cut" disabled={blocked}>
      <div className="jr-edition-audio">
        <span title={base.version}>基于 {base.version}</span>
        <label>音轨<select value={audio} onChange={e=>change({audio:e.target.value})}>
          <option value="keep">沿用原音轨</option><option value="source">各镜头原声</option>
          <option value="mute">静音</option><option value="replace">替换音轨</option>
        </select></label>
        {audio==='replace' ? <input aria-label="项目内音轨路径" maxLength={600} value={audioPath}
          onChange={e=>change({audioPath:e.target.value})} placeholder="项目相对路径，如 inputs/music.mp3"/>
          : audio==='keep' && <span title={base.audioLabel}>{base.audioLabel}</span>}
      </div>
      <Timeline {...{draft,change,board,Preview}}/>
    </fieldset>
    <footer>
      <strong>{rows.length} 镜 · {duration} 秒 · {base.fps} fps</strong>
      <p>重做 {frames} 张首帧 · 待生成 {videos} 段视频 · 沿用 {rows.length-videos} 段素材</p>
      {invalid && <p role="alert" className="wb-error">{invalid}</p>}
      <p>{frames>0 && '本地 Spark 生成首帧可能消耗额度。遇到暂时性故障，每张首帧最多自动重试一次，可能额外消耗额度。'}原成片保留，{videos?'生成视频和合成':'合成'}需另行确认。</p>
      <button type="button" className="wb-btn-primary" disabled={blocked || !!invalid || !edited}
        onClick={()=>submit(editsFor(draft))}>{frames?'生成 '+frames+' 张首帧并准备分镜':'准备新版分镜'}</button>
    </footer>
  </>;
}

function EditionStatus({request,canContinue}) {
  const {shotId,completed,total,imagePhase,retryAt}=request;
  const shot=typeof shotId==='string' && /^[A-Za-z0-9_-]{1,64}$/.test(shotId) ? ' · 镜头 '+shotId : '';
  const frames=Number.isSafeInteger(total) && total>0 && Number.isSafeInteger(completed) && completed>=0 && completed<=total
    ? ' · 已完成 '+completed+'/'+total+' 张首帧' : '';
  if (request.stage==='failed') {
    const count=editionRetryCount(request);
    return <p role="alert" className="wb-error">修订未完成{shot}{frames}{count && ' · 已安排自动重试 '+count}。原版已保留。
      {editionErrorText({code:request.reason})}
      {canContinue && frames && '点击「继续修订」，相同要求会先核对并复用已完成的首帧。'}</p>;
  }
  const waiting=imagePhase==='retry_wait'||imagePhase==='cooling';
  const next=waiting && Number.isSafeInteger(retryAt) ? new Date(retryAt) : null;
  const time=next && next.getTime()>Date.now() && next.toLocaleTimeString('zh-CN',{hour12:false});
  return <p role="status">正在准备新版分镜{shot}{frames}
    {imagePhase && ' · '+recastProgress({editionRequest:request}).label}
    {time && '，预计 '+time+(imagePhase==='cooling'?' 再次检查':' 重试')}
    {waiting && '，无需重复提交'}。原成片已保留。</p>;
}

// The parent keys this component to the active project, manifest and production run.
// Keep unsent edits in memory across poll refreshes and unsuccessful requests only.
export function RecastEdition({api,board,expectedProject,Preview,disabled,request,onSubmit}) {
  const [panel,setPanel]=useState(null), [draft,setDraft]=useState(null);
  const [past,setPast]=useState(null);
  const [busy,setBusy]=useState(false), [error,setError]=useState('');
  const live=useRef(false),lock=useRef(false);
  useLayoutEffect(()=>{live.current=true;return ()=>{live.current=false;};},[]);
  const {manifestSha256,edition}=board;
  const revising=request?.stage==='revising';
  const unpublished=edition && board.stage==='ready';
  const blocked=disabled || !board.canCreateEdition || revising || busy;
  const title=panel==='history'?'历史版本':panel==='discard'?'放弃修订版':'编辑修订版';
  async function act(send,readOnly=false) {
    if ((!readOnly && blocked) || lock.current) return;
    lock.current=true;
    setBusy(true);
    setError('');
    try { await send(); }
    catch (e) { if (live.current) setError(editionErrorText(e)); }
    finally { lock.current=false; if (live.current) setBusy(false); }
  }
  function show(next,taskId) {
    if (!taskId || draft?.base.taskId===taskId) setPanel(next);
    setError('');
    if (next==='history' && !board.canCreateEdition) {
      return act(async()=>{
        const result=await api.call('recast-edition-options',{expectedProject,manifestSha256,historyOnly:true});
        if (live.current) setPast(result.history);
      },true);
    }
    if (next==='discard' || (draft && (!taskId || draft.base.taskId===taskId))) return;
    return act(async()=>{
      const base=await api.call('recast-edition-options',{expectedProject,manifestSha256,...(taskId?{taskId}:{})});
      if (!live.current) return;
      if (!base?.taskId || (taskId && base.taskId!==taskId) || !base.runId || !base.shots?.length ||
          !base.outputSha256 || !Number.isSafeInteger(base.filmRevision)) throw Error('recast_storyboard_changed');
      setDraft(initialDraft(base));
      setPanel(next);
    });
  }
  function submit(edits) {
    return act(async()=>{
      if (edits) {
        const {taskId,runId,filmRevision,outputSha256}=draft.base;
        await onSubmit({taskId,runId,filmRevision,outputSha256,edits});
      } else await onSubmit(null);
      if (live.current) setPanel(null);
    });
  }
  return <>
    {edition && <p>本版基于 {edition.parentVersion} 修订。{unpublished && '原成片已保留，请确认新版分镜。'}</p>}
    {edition && !board.canCreateEdition && <div className="jr-recast-line">
      <button type="button" className="wb-btn-secondary" aria-haspopup="dialog" disabled={busy}
        onClick={()=>show('history')}>历史版本</button>
    </div>}
    {(revising || request?.stage==='failed') && <EditionStatus request={request} canContinue={board.canCreateEdition}/>}
    {!revising && board.canCreateEdition && <div className="jr-recast-line">
      <button type="button" className="wb-btn-primary" aria-haspopup="dialog" disabled={blocked} onClick={()=>show('edit')}>
        <Icon name="scissors"/>{request?.stage==='failed'?'继续修订':unpublished?'调整修订版':'创建修订版'}</button>
      <button type="button" className="wb-btn-secondary" aria-haspopup="dialog" disabled={blocked}
        onClick={()=>show('history')}>历史版本</button>
      {unpublished && <button type="button" className="wb-btn-secondary" aria-haspopup="dialog" disabled={blocked}
        onClick={()=>show('discard')}>放弃修订版</button>}
    </div>}
    {panel && !revising && <EditionDialog title={title} busy={busy} close={()=>setPanel(null)}>
      {busy && <p role="status">正在核对版本…</p>}
      {error && <p role="alert" className="wb-error">{error}</p>}
      {panel==='discard' ? <>
        <p>返回 {edition.parentVersion}，放弃当前未确认的分镜。历史成片会保留。</p>
        <div className="wb-card-actions">
          <button type="button" className="wb-btn-secondary" disabled={busy} onClick={()=>setPanel(null)}>取消</button>
          <button type="button" className="wb-btn-primary" disabled={blocked} onClick={()=>submit(null)}>确认放弃</button>
        </div>
      </> : panel==='history' && (draft || past) ? <section className="jr-edition-history">
        {draft && <p>切换到其他成片修订时，当前未提交的调整将丢失。</p>}
        {!(draft?.base.history ?? past).length && <p>暂无可预览的历史成片。</p>}
        {(draft?.base.history ?? past).map(({taskId,version,outputSha256,videoModel})=><div key={taskId}>
          <strong>{version}{taskId===board.taskId && ' · 当前版'}{videoModel && ' · '+recastVideoModelLabel(videoModel)}</strong>
          <VideoPreview api={api} taskId={taskId} sha256={outputSha256} projectId={expectedProject.projectId}
            revision={expectedProject.revision} disabled={busy} label={'预览 '+version}/>
          {draft && <button type="button" className="wb-btn-secondary" disabled={blocked} onClick={()=>show('edit',taskId)}>
            以此版修订</button>}
        </div>)}
      </section> : draft && <Editor draft={draft} change={fields=>{setError('');setDraft({...draft,...fields});}}
        {...{board,Preview,blocked,submit}}/>}
    </EditionDialog>}
  </>;
}

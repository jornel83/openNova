import React, {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {Icon} from './icons.jsx';
import {errorText} from './api.mjs';
import {useWorkspaceMediaUrl} from './workbench-conversation.jsx';
import {
  useImageRounds, ready, chosen, label, service, activity, CandidateStatus, Dialog, Download, InputPreview,
} from './ai-edit-conversation.jsx';
import {BeautyPlanCard} from './beauty-studio.jsx';
import './beauty-conversation.css';

export function useBeauty(options) {
  const editor = useImageRounds('beauty', options);
  const {workflow, projectId, round, selected, draft, setDraft, setError, complete, dispatch} = editor;
  const [transferring, setTransferring] = useState(false);
  const busy = editor.pending || editor.running || !!editor.readError || transferring;
  const locked = editor.locked || transferring;
  const latest = workflow?.rounds.at(-1);

  // A dropped response can still leave a persisted round. Return to it without resubmitting.
  useEffect(() => {
    if (draft && latest && latest.version > draft.latest) complete(workflow);
  }, [latest?.version, draft]);

  async function generate(plan, provider) {
    if (busy || workflow?.analysis !== 'ready' || (round && !draft)) return;
    const next = await dispatch({action:'generate', plan, provider, allowGeneration:true,
      ...(draft && {fromVersion:draft.version})});
    if (next) complete(next);
  }

  async function transfer() {
    if (locked || !selected || chosen(workflow, round) !== selected.index) return;
    setTransferring(true);
    setError('');
    try {
      await options.onRecast(workflow, round, selected);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setTransferring(false);
    }
  }

  return {
    ...editor, locked, busy, generate, transfer,
    adjust() {
      if (locked || !round) return;
      setError('');
      setDraft({projectId, version:round.version, latest:latest.version, plan:round.plan});
    },
    cancel() { setDraft(null); setError(''); },
    reanalyze:() => dispatch({action:'reanalyze', allowVision:true}),
  };
}

const clamp = n => Math.min(100, Math.max(0, n));
const beforeLabel = '原照 · 前状态';
const afterLabel = '美化 · 后状态';

function ModeTabs({slide, setSlide}) {
  return <div className="ae-tabs" role="group" aria-label="对比方式">
    <button aria-pressed={!slide} onClick={() => setSlide(false)}>
      <Icon name="layout" width="14" height="14"/>并排
    </button>
    <button aria-pressed={slide} onClick={() => setSlide(true)}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        <path d="M12 2v20M8 5H3v14h5m8-14h5v14h-5M8 12h8"/>
      </svg>滑动
    </button>
  </div>;
}

function Layer({projectId, file, after}) {
  const {url, loading} = useWorkspaceMediaUrl(projectId, file.path, file.sha256);
  const name = after ? afterLabel : beforeLabel;
  return <span className={'bcmp-layer' + (after ? ' bcmp-after' : '')}>
    {url ? <img src={url} alt={name} draggable={false}/> :
      <span className="ie-soft">{loading ? '正在读取…' : '预览不可用，请核对项目文件'}</span>}
    <span className="bcmp-label">{name}</span>
  </span>;
}

function Canvas({editor, slide, split, setSplit, expand}) {
  const {projectId, workflow:{base}, selected} = editor;
  const [zoom, setZoom] = useState(1);
  const [origin, setOrigin] = useState([50, 50]);
  const handle = useRef(null);
  const drag = useRef(null);
  const full = !expand;

  function move(event) {
    const start = drag.current;
    if (!start || event.pointerId !== start.id) return;
    const {left, width, height} = start.rect;
    if (start.divider) {
      setSplit(clamp(Math.round((event.clientX - left) * 100 / width)));
    } else if (zoom > 1) {
      // Both images are framed by the original. Move the same point on both scaled images.
      setOrigin([
        clamp(start.origin[0] - (event.clientX - start.x) * 100 / width / (zoom - 1)),
        clamp(start.origin[1] - (event.clientY - start.y) * 100 / height / (zoom - 1)),
      ]);
    }
  }

  function startMove(event) {
    if (event.button !== 0 || event.isPrimary === false) return;
    const divider = slide && (zoom === 1 || handle.current.contains(event.target));
    if (!divider && zoom === 1) return;
    if (divider) handle.current.focus({preventScroll:true});
    drag.current = {id:event.pointerId, divider, origin, x:event.clientX, y:event.clientY,
      rect:event.currentTarget.getBoundingClientRect()};
    event.currentTarget.setPointerCapture(event.pointerId);
    move(event);
  }

  function keyMove(event) {
    const step = event.shiftKey ? 10 : 1;
    const target = {ArrowLeft:split-step, ArrowDown:split-step, ArrowRight:split+step, ArrowUp:split+step,
      Home:0, End:100, PageDown:split-10, PageUp:split+10};
    if (!Object.hasOwn(target, event.key)) return;
    event.preventDefault();
    setSplit(clamp(target[event.key]));
  }

  function changeZoom(value) {
    setZoom(value);
    if (value === 1) setOrigin([50, 50]);
  }

  const Frame = !full && !slide ? 'button' : 'div';
  return <div className={'bcmp-canvas' + (full ? ' bcmp-full' : '')} data-zoomed={zoom > 1}
    style={{'--bcmp-ratio':base.width / base.height, '--bcmp-split':split + '%',
      '--bcmp-zoom':zoom, '--bcmp-origin':`${origin[0]}% ${origin[1]}%`}}>
    <div className="bcmp-frames">
      {(slide ? [base] : [base, selected]).map((file, index) =>
        <Frame key={index} className={'bcmp-frame' + (slide ? ' bcmp-slide' : '')}
          {...(Frame === 'button' && {onClick:expand, 'aria-label':'放大对比 ' + (index ? afterLabel : beforeLabel)})}
          onPointerDown={startMove} onPointerMove={move} onLostPointerCapture={() => { drag.current = null; }}>
          <Layer projectId={projectId} file={file} after={!!index}/>
          {slide && <>
            <Layer projectId={projectId} file={selected} after/>
            <span ref={handle} className="bcmp-handle" tabIndex={0} role="slider" aria-valuemin="0"
              aria-valuemax="100" aria-valuenow={split} aria-valuetext={`原照 ${split}%，美化 ${100-split}%`}
              aria-label="拖动对比原照与美化图" onKeyDown={keyMove}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
                <path d="M9 7l-5 5 5 5m6-10 5 5-5 5"/>
              </svg>
            </span>
          </>}
        </Frame>
      )}
    </div>
    {full && <div className="ie-actions bcmp-tools">
      <label className="ie-line">同步缩放
        <input aria-label="同步缩放" type="range" min="1" max="4" step="0.1" value={zoom}
          onChange={event => changeZoom(Number(event.target.value))}/>
        <output>{Math.round(zoom * 100)}%</output>
      </label>
      <button className="ie-link" onClick={() => { changeZoom(1); setSplit(50); }}>复位</button>
    </div>}
  </div>;
}

function PlanDetails({round, workflow, close}) {
  const {plan} = round;
  return <Dialog title={label(round.version) + ' · 美化方案'} className="ae-details bt-details" onClose={close}>
    <strong>生成数量 · {round.count} 张</strong>
    {plan.items.filter(item => item.on).map((item, index) =>
      <div className="bt-entry" key={index}>
        <strong>{item.area}</strong>
        <span>{item.description}</span>
        <span className="wb-badge wb-badge-cyan">{['轻微','适中','明显'][item.level]}</span>
      </div>
    )}
    {plan.keep && <><strong>保持不变</strong><p>{plan.keep}</p></>}
    {plan.note && <><strong>补充要求</strong><p>{plan.note}</p></>}
    <strong>项目地址</strong><p>{workflow.directory}</p>
    <span className="ie-soft">{service(round)} · AI 演绎，仅用于画面对比。</span>
  </Dialog>;
}

function Choice({editor, file}) {
  const {projectId, workflow, round, selected, browse} = editor;
  const {url} = useWorkspaceMediaUrl(projectId, file.path, file.sha256);
  const current = selected?.index === file.index;
  const final = chosen(workflow, round) === file.index;
  return <button className="bt-choice" aria-pressed={current} aria-label={`候选图 ${file.index + 1}`}
    onClick={() => browse(round, file.index)}>
    {url && <img alt="" src={url}/>}
    <span><strong>图 {file.index + 1}</strong><small>{final ? '已选后状态' : current ? '当前预览' : ''}</small></span>
    {current && <i><Icon name="check" width="12" height="12"/></i>}
  </button>;
}

function History({editor}) {
  const {workflow, round, browse} = editor;
  const current = useRef(null);
  useLayoutEffect(() => {
    const node = current.current;
    if (node) node.parentElement.scrollLeft = node.offsetLeft - (node.parentElement.clientWidth - node.offsetWidth) / 2;
  }, [round.version, workflow.final]);
  return <div className="ie-line ae-history" role="group" aria-label="美化历史">
    {workflow.rounds.map(item => {
      const active = item.version === round.version;
      const fixed = chosen(workflow, item);
      return <button ref={active ? current : null} key={item.version} aria-pressed={active}
        className="ie-line ae-thumb" onClick={() => browse(item)}>
        {label(item.version)}
        {fixed !== undefined && <span className="ae-final">
          <Icon name="check" width="12" height="12"/>图 {fixed + 1} 已选
        </span>}
      </button>;
    })}
  </div>;
}

function Result({editor, compare, details}) {
  const {workflow, projectId, round, selected, locked, update, browse, perform} = editor;
  const [modal, setModal] = useState(null);
  const isFinal = selected && chosen(workflow, round) === selected.index;
  const close = () => setModal(null);
  const expand = () => setModal({compare:true});
  const tabs = <ModeTabs {...compare}/>;
  const phase = editor.running && activity(round);
  return <section className="wb-gen-card ie-card bt-card bt-result" data-single={round.count === 1} aria-label="前后对比">
    <div className="wb-gen-head">
      <div className="wb-gen-title"><Icon name="beauty"/>前后对比
        <span className="wb-badge wb-badge-cyan">AI 演绎</span>
      </div>
      {selected && <div className="ie-line bt-compare-tools">
        {tabs}
        <button className="ie-link" onClick={expand}><Icon name="fullscreen" width="15" height="15"/>放大对比</button>
      </div>}
    </div>
    <div className="ae-body">
      {update && update.version !== round.version && <button className="ie-link" onClick={() => browse(update)}>
        {label(update.version)}{activity(update) || '已有更新'}，查看
      </button>}
      {phase && <div className="ie-line ie-space ae-progress" role="status">
        <span>{service(round)} · {phase}</span>
        <span>已保存 {round.candidates.filter(ready).length} / {round.count} 张</span>
      </div>}
      {selected && <Canvas editor={editor} {...compare} expand={expand}/>}
      <div className="ie-line ie-space">
        <strong>候选图 · {round.count} 张</strong>
        <button className="ie-link" onClick={() => details(round)}>本轮方案 <Icon name="open" width="13" height="13"/></button>
      </div>
      {(round.count > 1 || !selected) && <div className="bt-options" role="group" aria-label="美化候选图">
        {Array.from({length:round.count}, (_, index) => {
          const item = round.candidates.find(file => file.index === index) || {index, status:'pending'};
          return ready(item) ? <Choice key={index} editor={editor} file={item}/> :
            <CandidateStatus key={index} editor={editor} candidate={item} onRetry={() => setModal({retry:index})}/>;
        })}
      </div>}
      <History editor={editor}/>
    </div>
    <footer className="ie-line ae-footer">
      <div className="ie-line">
        {selected && <>
          <Download projectId={projectId} file={selected} text="保存美化图"/>
          <button className="ie-link" disabled={locked} onClick={() => perform('open', selected.index)}>打开文件夹</button>
        </>}
      </div>
      <button className="wb-btn-secondary" disabled={locked} onClick={editor.adjust}>继续调整</button>
      {isFinal ? <button className="wb-btn-primary" disabled={locked} onClick={editor.transfer}>
        <Icon name="film" width="15" height="15"/>用这组图换角色
      </button> : <button className="wb-btn-primary" disabled={!selected || locked} onClick={() => perform('finalize', selected.index)}>
        <Icon name="check" width="15" height="15"/>选定后状态
      </button>}
    </footer>
    {modal?.compare && selected && <Dialog title="放大对比" className="bt-compare-dialog" tools={tabs} onClose={close}>
      <Canvas editor={editor} {...compare}/>
    </Dialog>}
    {modal?.retry !== undefined && <Dialog title="确认补生成" onClose={close}>
      <p>使用{service(round)}按本轮方案，仅补生成图 {modal.retry + 1}。新的生成请求可能产生额外费用。</p>
      <div className="ie-actions">
        <button className="ie-link" onClick={close}>取消</button>
        <button className="wb-btn-primary" disabled={locked} onClick={() => {
          close();
          void perform('retry', modal.retry);
        }}>确认补生成</button>
      </div>
    </Dialog>}
  </section>;
}

function Analysis({editor}) {
  const {workflow, busy, reanalyze} = editor;
  const replace = workflow.analysis === 'replace';
  return <section className="wb-gen-card ae-body" aria-label="原照分析">
    {workflow.analysis === 'reading' ? <strong role="status">正在整理美化建议…</strong> : <>
      <strong>{replace ? '请更换一张清晰的单人原照' : '未能完成原照分析'}</strong>
      {workflow.reason && <span className="ie-soft">{workflow.reason}</span>}
      <div className="ie-actions">
        <a href="#/work/new/film/beauty" className="ie-link">更换原照</a>
        {!replace && <button className="wb-btn-secondary" disabled={busy} onClick={reanalyze}>重新分析</button>}
      </div>
    </>}
  </section>;
}

export function BeautyConversation({editor}) {
  return editor.workflow ? <PortraitThread key={editor.projectId} editor={editor}/> : null;
}

function PortraitThread({editor}) {
  const {workflow, projectId, round, draft, error, running, busy} = editor;
  const [slide, setSlide] = useState(false);
  const [split, setSplit] = useState(50);
  const [details, setDetails] = useState(null);
  const current = useRef(null);
  const latest = workflow?.rounds.at(-1);
  useEffect(() => {
    current.current?.scrollIntoView?.({block:'nearest'});
  }, [draft, latest?.version, workflow?.analysis]);
  return <div className="jr-stream ie-chat ae-chat">
    <div className="jr-user-wrap">
      <div className="wb-turn-user">
        <div className="ie-originals"><InputPreview projectId={projectId} file={workflow.base} number={1}/></div>
        {workflow.brief || '分析美化建议'}
      </div>
    </div>
    {workflow.rounds.slice(0, -1).map(item =>
      <button className="wb-archive-pill ie-line bt-summary" key={item.version} onClick={() => setDetails(item)}>
        <strong>{label(item.version)}</strong><span>候选图 · {item.count} 张</span>
        <span className="ie-link">查看方案 <Icon name="open" width="13" height="13"/></span>
      </button>
    )}
    <div className="wb-turn-nova" ref={current}>
      <div className="wb-nova-speaker"><span className={'wb-nova-dot' + (running ? ' is-live' : '')}/>Nova</div>
      {workflow.analysis !== 'ready' ? <Analysis editor={editor}/> :
        draft || !round ? <BeautyPlanCard key={draft?.version || 'initial'} workflow={workflow}
          plan={draft?.plan || workflow.plan} editing={!!draft} busy={busy}
          onGenerate={editor.generate} onCancel={draft ? editor.cancel : undefined}/> :
          <Result editor={editor} compare={{slide, setSlide, split, setSplit}} details={setDetails}/>}
    </div>
    {error && <p className="wb-error" role="alert">{error}</p>}
    {details && <PlanDetails round={details} workflow={workflow} close={() => setDetails(null)}/>}
  </div>;
}

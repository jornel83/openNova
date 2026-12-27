import React, {useCallback, useEffect, useLayoutEffect, useRef, useState} from 'react';
import {createPortal} from 'react-dom';
import {api} from './workbench-data.mjs';
import {errorText} from './api.mjs';
import {Icon} from './icons.jsx';
import {ImagePreviewButton} from './image-preview-button.jsx';
import {useWorkspaceMediaUrl} from './workbench-conversation.jsx';
import {AiEditForm} from './ai-edit-studio.jsx';
import {maxRefs} from './ai-edit-draft.mjs';
import {defaultEditQuality, mapAiNumbers} from '../images/ai-edit-spec.mjs';
import './ai-edit-conversation.css';

const label = version => version ? `第 ${version} 版` : '原图';
const title = (round, index) => label(round.version) + (round.count > 1 ? ` · 图 ${index + 1}` : '');
const ready = candidate => candidate?.status === 'ready' && !!candidate.path && !!candidate.sha256;
const chosen = (workflow, round) => workflow.final?.version === round.version ? workflow.final.index : undefined;
const ratioLabel = ratio => !ratio || ratio === 'auto' ? '智能' : ratio;
const service = round => round.provider === 'spark' ? '本地 Spark' : 'MiniMax H3 Image 云端';

function aspect(file, ratio) {
  const [w, h] = (ratio || '').split(':').map(Number);
  return w && h ? w / h : file?.width && file.height ? file.width / file.height : 1;
}

// Branches can start from different split photos. Follow only the selected ancestry.
function lineage(rounds, round) {
  const chain = [round];
  while (['continue', 'original'].includes(chain[0].source?.kind)) {
    const parent = rounds.find(r => r.version === chain[0].source.version);
    if (!parent || parent.version >= chain[0].version) break;
    chain.unshift(parent);
  }
  return chain;
}

function inheritedRefs(chain) {
  const result = [];
  for (const step of chain) {
    mapAiNumbers(step.brief, (number, text) => {
      const ref = step.refs.find(item => item.number === number);
      if (ref && !result.some(f => f.sha256 === ref.sha256)) {
        let slot = number;
        if (result.some(f => f.number === slot)) {
          slot = 2;
          while (result.some(f => f.number === slot)) slot++;
        }
        result.push({...ref, number:slot});
      }
      return text;
    });
  }
  return result.sort((a,b) => a.number - b.number);
}

function selectCandidate(round, preferred) {
  return round.candidates.find(c => c.index === preferred && ready(c)) ||
    round.candidates.filter(ready).sort((a, b) => a.index - b.index)[0];
}

// AI 改图 and 角色美化 share revision checks, read-only polling and candidate selection.
export function useImageRounds(scope, {projectId, enabled, selectProject, onChange}) {
  const [record, setRecord] = useState(null);
  const [draft, setDraft] = useState(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [view, setView] = useState({});
  const seq = useRef(0);
  const loading = enabled && record?.projectId !== projectId;
  const workflow = enabled && !loading ? record.workflow : null;
  const readError = enabled && !loading && record.readError;
  const running = workflow?.status === 'running';
  const activeDraft = enabled && draft?.projectId === projectId ? draft : null;
  const locked = pending || running || loading || !!readError || !!activeDraft;
  const rounds = workflow?.rounds || [];
  const latest = rounds.at(-1);
  const round = rounds.find(r => r.version === view.version) || latest;
  const selected = round && selectCandidate(round, view.indices?.[round.version] ?? chosen(workflow, round));

  const reload = useCallback(async () => {
    const token = ++seq.current;
    try {
      const {workflow} = await api.call(scope + '-state', {projectId});
      if (workflow && workflow.projectId !== projectId) throw Error('project_state_changed');
      if (token === seq.current) setRecord({projectId, workflow});
    } catch (e) {
      if (token === seq.current) setRecord(prev => ({
        projectId, workflow:prev?.projectId === projectId ? prev.workflow : null, readError:errorText(e),
      }));
    }
  }, [scope, projectId]);

  useEffect(() => {
    setDraft(null); setPending(false); setView({}); setError('');
    if (enabled) void reload();
    return () => { seq.current++; };
  }, [enabled, reload]);

  // Recovery after navigation is read-only. Never replay a generation during a refresh.
  useEffect(() => {
    if (!running || pending) return;
    const timer = setTimeout(reload, readError ? 4000 : 1300);
    return () => clearTimeout(timer);
  }, [running, pending, reload, readError, record]);

  function accept(next) {
    if (next?.projectId !== projectId) throw Error('project_state_changed');
    setRecord({projectId, workflow:next});
  }

  async function dispatch(request) {
    if (!workflow || pending || running || readError) return;
    const token = ++seq.current;
    setPending(true);
    setError('');
    try {
      const {state} = await api.call('projects', {});
      if (token !== seq.current) return;
      const expectedProject = await selectProject(projectId, state, onChange);
      if (token !== seq.current) return;
      const result = await api.call(scope + '-action', {
        ...request, actionId:crypto.randomUUID(), expectedProject, revision:workflow.revision,
      });
      if (token === seq.current && result.workflow) {
        accept(result.workflow);
        return result.workflow;
      }
    } catch (e) {
      if (token === seq.current) {
        setError(errorText(e));
        setPending(false);
        void reload();
      }
    } finally {
      if (token === seq.current) setPending(false);
    }
  }

  function perform(action, index) {
    if (!round || locked) return;
    return dispatch({action, version:round.version, index, ...(action === 'retry' && {allowGeneration:true})});
  }

  function complete(next) {
    if (next?.projectId !== projectId) return;
    seq.current++;
    accept(next);
    setView({});
    setDraft(null);
  }

  function browse(target, index, original = false) {
    setError('');
    setView(prev => ({
      version:target.version, original,
      awaiting:running ? rounds.find(r => r.candidates.some(c => ['pending','running'].includes(c.status)))?.version : undefined,
      indices:{...prev.indices, [target.version]:index ?? chosen(workflow, target) ?? prev.indices?.[target.version]},
    }));
  }

  return {
    workflow, projectId, loading, locked, running, pending, readError, error, reload, perform, dispatch,
    draft:activeDraft, selectProject, complete, setDraft, setError, cancel:() => setDraft(null),
    round, selected, original:view.original, update:rounds.find(r => r.version === view.awaiting), browse,
  };
}

export function useAiEdit(options) {
  const {projectId, enabled, directory} = options;
  const editor = useImageRounds('ai-edit', options);
  const {workflow, locked, round, selected, setError, setDraft} = editor;
  const rounds = workflow?.rounds || [];

  function openDraft(input) {
    if (locked || !input?.base || !enabled) return false;
    if (Array.from(input.brief?.trim() || '').length > 1000) {
      setError('请输入 1000 字以内的修改要求。');
      return false;
    }
    const files = rounds.flatMap(r => [r.original, ...r.refs, ...r.candidates.filter(ready)]);
    const assets = [...new Map([...(input.assets || []), ...files].map(f => [f.path, f])).values()];
    setDraft({
      brief:'', refs:[], ratio:'auto', quality:defaultEditQuality, count:1, ...input, assets, id:crypto.randomUUID(),
      projectId, directory:workflow?.directory || input.directory || directory, revision:workflow?.revision ?? 0,
    });
    setError('');
    return true;
  }

  function start(kind, brief = '') {
    if (!round || locked) return false;
    if (kind !== 'reset' && !selected) {
      setError('这一版还没有可用的候选图，请选择其他版本或从原图开始。');
      return false;
    }
    const base = selected && {...selected, ratio:round.ratio};
    const chain = lineage(rounds, round);
    const historyRefs = inheritedRefs(chain);
    return openDraft({
      brief, ratio:round.ratio, quality:round.quality, base:kind === 'continue' ? base : round.original,
      refs:kind === 'original' && historyRefs.length <= maxRefs ? historyRefs : [],
      source:{kind, version:round.version, index:selected?.index ?? 0},
      parent:kind === 'reset' ? undefined : {
        base, original:round.original, brief:round.brief, refs:round.refs,
        inherit:chain.map(r => r.brief).join('\n'), historyRefs, ratio:round.ratio,
      },
    });
  }

  function submitBrief(brief) {
    return !!brief.trim() && start(editor.original ? 'reset' : 'continue', brief.trim());
  }

  return {...editor, openDraft, start, submitBrief};
}

function Dialog({title, onClose, className = '', tools, children}) {
  const dialog = useRef(null);
  useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => { if (node.open) node.close(); };
  }, []);
  return createPortal(
    <dialog ref={dialog} aria-label={title} className={'jr-image-dialog ae-dialog ' + className}
      onClose={event => { if (!event.currentTarget.open) onClose(); }}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <header><strong>{title}</strong>{tools}<button onClick={onClose}>关闭</button></header>
      {children}
    </dialog>, document.body
  );
}

function Photo({projectId, file, ratio, name, tag, children}) {
  const {url, loading} = useWorkspaceMediaUrl(projectId, file.path, file.sha256);
  return <span className="ae-photo" style={{'--ae-ar':aspect(file, ratio)}}>
    {url ? <img src={url} alt={name}/> : <span className="ie-soft">{loading ? '正在读取…' : '预览不可用'}</span>}
    {tag && <span className="ie-tag">{tag}</span>}
    {children}
  </span>;
}

function Download({projectId, file, name, text = '另存为'}) {
  const {url, error} = useWorkspaceMediaUrl(projectId, file.path, file.sha256);
  if (!url) return <span className="ie-soft">{error ? '文件可能已变更' : '正在读取…'}</span>;
  return <a className="ie-link" href={url} download={file.name} aria-label={name ? text + ' · ' + name : text}>{text}</a>;
}

function Viewer({projectId, item, close}) {
  return <Dialog title={item.name} onClose={close} className="ae-viewer">
    <Photo projectId={projectId} {...item}/>
    <div className="ie-actions">
      <span className="ie-soft">{item.file.width > 0 && `${item.file.width} × ${item.file.height}`}</span>
      <Download projectId={projectId} {...item}/>
    </div>
  </Dialog>;
}

function Comparison({projectId, left, right, close}) {
  const [side, setSide] = useState(1);
  const [zoom, setZoom] = useState(1);
  const pair = useRef(null);
  function origin(event) {
    const {left, top, width, height} = event.currentTarget.getBoundingClientRect();
    pair.current.style.setProperty('--ae-origin',
      `${(event.clientX - left) / width * 100}% ${(event.clientY - top) / height * 100}%`);
  }
  return <Dialog title="对比细节" onClose={close} className="ae-compare">
    <div className="ae-pair" ref={pair} style={{'--ae-zoom':zoom}}>
      {[left, right].map((item, i) => <div key={i} className="ae-side" data-visible={side === i}
        style={{'--ae-ar':aspect(item.file, item.ratio)}} onPointerMove={origin} onPointerDown={origin}>
        <Photo projectId={projectId} {...item} tag={item.name}/>
      </div>)}
    </div>
    <div className="ie-actions">
      <div className="ae-tabs">
        {[left, right].map((item, i) => <button key={i} aria-pressed={side === i}
          onClick={() => setSide(i)}>{item.name}</button>)}
      </div>
      <label className="ie-line">同步缩放
        <input type="range" min="1" max="3" step="0.1" value={zoom} aria-label="同步缩放"
          onChange={event => setZoom(Number(event.target.value))}/>
        <output>{Math.round(zoom * 100)}%</output>
      </label>
      <button className="ie-link" onClick={() => {
        setZoom(1);
        pair.current.style.removeProperty('--ae-origin');
      }}>复位</button>
    </div>
  </Dialog>;
}

function InputPreview({projectId, file, number}) {
  const {url} = useWorkspaceMediaUrl(projectId, file.path, file.sha256);
  return <ImagePreviewButton src={url} className="ie-photo" title={`图 ${number} · ${file.name}`}
    placeholder={`图 ${number}`}>
    <img src={url} alt={file.name}/><span className="ie-tag">图 {number}</span>
  </ImagePreviewButton>;
}

function RoundDetails({editor, close}) {
  const {workflow, round, projectId} = editor;
  return <Dialog title={label(round.version) + ' · 本轮详情'} className="ae-details" onClose={close}>
    <strong>本轮底图与参考图</strong>
    <div className="ie-originals">
      <InputPreview projectId={projectId} file={round.base} number={1}/>
      {round.refs.map(ref => <InputPreview key={ref.number} projectId={projectId} file={ref} number={ref.number}/>)}
    </div>
    <strong>本轮修改意见</strong>
    <p>{round.brief}</p>
    {['continue', 'original'].includes(round.source?.kind) &&
      <details><summary>查看历次修改意见</summary><p>{lineage(workflow.rounds, round).map(r => r.brief).join('\n')}</p></details>}
    <strong>项目地址</strong><p>{workflow.directory}</p>
    <strong>本轮设置</strong>
    <p>{service(round)} · 生成比例 {ratioLabel(round.ratio)} · {round.quality} · {round.count} 张</p>
  </Dialog>;
}

const states = {pending:'等待生成', running:'正在生成', failed:'生成失败', unknown:'待核对'};
const activity = round => {
  const active = round.candidates.find(c => c.status === 'running') || round.candidates.find(c => c.status === 'pending');
  return active?.canRecover ? '正在取回结果' : states[active?.status];
};

function CandidateStatus({editor, candidate, onRetry}) {
  const {index, status, reason, canRecover} = candidate;
  return <div className="ae-state">
    <strong>图 {index + 1} · {status === 'running' && canRecover ? '正在取回结果' : states[status]}</strong>
    {reason && <span className="ie-soft">{reason}</span>}
    {status === 'failed' && <button className="ie-link" disabled={editor.locked}
      onClick={() => onRetry(index)}>补生成图 {index + 1}</button>}
    {status === 'unknown' && <>
      {!reason && <span className="ie-soft">请求可能已受理，请先核对，避免重复生成。</span>}
      {canRecover && <button className="ie-link" aria-label={`取回图 ${index + 1} 的结果`}
        disabled={editor.locked} onClick={() => editor.perform('recover', index)}>取回结果</button>}
    </>}
  </div>;
}

function candidatePhoto(round, file) {
  return {file, ratio:round.ratio, name:title(round, file.index)};
}

function Enlarge({projectId, item, tag, view}) {
  return <button className="ae-enlarge" aria-label={'放大 ' + item.name} aria-haspopup="dialog"
    style={{'--ae-ar':aspect(item.file, item.ratio)}} onClick={() => view(item)}>
    <Photo projectId={projectId} {...item} tag={tag || item.name}/>
  </button>;
}

function Gallery({editor, view, onRetry}) {
  const {workflow, round, selected, projectId, browse} = editor;
  const ar = aspect(selected || round.base, round.ratio);
  return <div className="ae-gallery" data-count={round.count} data-portrait={ar < 1} style={{'--ae-ar':ar}}>
    {round.count === 4 && selected &&
      <Enlarge projectId={projectId} item={candidatePhoto(round, selected)} view={view}
        tag={`图 ${selected.index + 1} · 当前预览`}/>}
    <div className="ae-options" role="group" aria-label="本轮候选图">
      {Array.from({length:round.count}, (_, index) => {
        const c = round.candidates.find(item => item.index === index) || {index, status:'pending'};
        if (!ready(c)) return <CandidateStatus key={index} editor={editor} candidate={c} onRetry={onRetry}/>;
        const item = candidatePhoto(round, c);
        const current = selected?.index === index;
        const tag = `图 ${index + 1}${chosen(workflow, round) === index ? ' · 定稿' : ''}`;
        return <div key={index} className="ae-option">
          <button className="ae-choice" aria-pressed={current} aria-label={`预览图 ${index + 1}`}
            onClick={() => browse(round, index)}>
            <Photo projectId={projectId} {...item} tag={tag}>
              {current && <span className="ae-check"><Icon name="check" width="15" height="15"/></span>}
            </Photo>
          </button>
          <button className="ae-zoom" aria-label={`放大候选图 ${index + 1}`} aria-haspopup="dialog"
            onClick={() => view(item)}><Icon name="search" width="14" height="14"/></button>
        </div>;
      })}
    </div>
  </div>;
}

function HistoryItem({editor, round, original}) {
  const {projectId, workflow, browse} = editor;
  const active = original ? !!editor.original : !editor.original && editor.round.version === round.version;
  const fixed = original ? undefined : chosen(workflow, round);
  const file = original ? round.original : selectCandidate(round, fixed);
  const name = original ? '原图' : label(round.version);
  const button = useRef(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') { setVisible(true); return; }
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(button.current);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!active) return;
    const node = button.current, strip = node.parentElement;
    strip.scrollLeft = node.offsetLeft - (strip.clientWidth - node.offsetWidth) / 2;
  }, [active]);

  return <button ref={button} className="ie-line ae-thumb" aria-pressed={active}
    title={original ? file.name : round.brief} onClick={() => browse(round, undefined, original)}>
    <span aria-hidden="true" className="ae-mini">
      {visible && file && <Photo projectId={projectId} file={file} ratio={!original ? round.ratio : undefined} name={name}/>}
    </span>
    {name}
    {fixed !== undefined && <span className="ae-final">
      <Icon name="check" width="12" height="12"/>{round.count > 1 && `图 ${fixed + 1} `}定稿
    </span>}
  </button>;
}

function Result({editor}) {
  const {workflow, round, selected, projectId, browse, original, locked, start, perform, update} = editor;
  const {rounds} = workflow;
  const parent = round.source?.kind === 'continue' && rounds.find(r => r.version === round.source.version);
  const [compareOriginal, setCompareOriginal] = useState(false);
  const [modal, setModal] = useState(null);
  const initial = {name:'原图', file:round.original};
  const base = parent ? {name:title(parent, round.source.index), file:round.base, ratio:parent.ratio} : initial;
  const left = compareOriginal ? initial : base;
  const item = original ? initial : selected && candidatePhoto(round, selected);
  const multi = !original && round.count > 1;
  const isFinal = !original && selected && chosen(workflow, round) === selected.index;
  const view = photo => setModal({photo});
  const close = () => setModal(null);
  const phase = workflow.status === 'running' && activity(round);
  const uncertain = round.candidates.some(c => c.status === 'unknown');
  return <section className="wb-gen-card ie-card ae-result" aria-label="改图结果">
    <div className="wb-gen-head">
      <div className="wb-gen-title"><Icon name="image"/>改图结果
        <span className="wb-badge wb-badge-cyan">{original ? '原图' : <>
          {label(round.version)} · {ratioLabel(round.ratio)} · {round.quality}{multi && ` · ${round.count} 张`}
        </>}</span>
      </div>
      {!original && item && <div className="ie-line ae-tools">
        {parent && <div className="ae-tabs">
          <button aria-pressed={!compareOriginal} onClick={() => setCompareOriginal(false)}>与{base.name}</button>
          <button aria-pressed={compareOriginal} onClick={() => setCompareOriginal(true)}>与原图</button>
        </div>}
        <button className="ie-link" onClick={() => setModal({left, right:item})}>
          <Icon name="search" width="14" height="14"/>{multi && !parent ? '对比原图' : '放大对比'}
        </button>
      </div>}
    </div>
    <div className="ae-body">
      {update && (original || update.version !== round.version) &&
        <button className="ie-link" onClick={() => browse(update)}>
          {label(update.version)}{activity(update) || '已有更新'}，查看
        </button>}
      {!original && phase && <div className="ie-line ie-space ae-progress" role="status">
        <span>{service(round)} · {phase}</span>
        <span>已保存 {round.candidates.filter(ready).length} / {round.count} 张</span>
      </div>}
      {multi ? <Gallery editor={editor} view={view} onRetry={index => setModal({retry:index})}/> :
        <div className="ae-pair">
          {!original && <Enlarge item={left} projectId={projectId} view={view}/>}
          {item ? <Enlarge item={item} projectId={projectId} view={view} tag={item.name + (isFinal ? ' · 定稿' : '')}/> :
            <CandidateStatus editor={editor} candidate={round.candidates[0] || {status:'pending', index:0}}
              onRetry={index => setModal({retry:index})}/>}
        </div>}
      <div className="ie-line ae-caption">
        <span className="ie-truncate" title={original ? initial.file.name : round.brief}>
          {original ? initial.file.name : round.brief}
        </span>
        <button className="ie-link" onClick={() => original ? view(initial) : setModal({details:true})}>
          {original ? '查看原图' : '本轮详情'} <Icon name="open" width="12" height="12"/>
        </button>
      </div>
      <div className="ie-line ae-history" role="group" aria-label="切换图片版本">
        <HistoryItem editor={editor} round={round} original/>
        {rounds.map(r => <HistoryItem key={r.version} editor={editor} round={r}/>)}
      </div>
    </div>
    {item && <footer className="ie-line ae-footer">
      <div className="ie-line">
        <Download projectId={projectId} {...item}/>
        <span className="ie-soft">{multi && `图 ${selected.index + 1} · `}
          {item.file.width > 0 && `${item.file.width} × ${item.file.height}`}
        </span>
        {!original && <button className="ie-link" disabled={locked}
          onClick={() => perform('open', selected.index)}>打开文件夹</button>}
      </div>
      {!original && <button className="ie-link" disabled={locked} onClick={() => start('original')}>用原图重做</button>}
      <button className="wb-btn-secondary" disabled={locked} onClick={() => original && uncertain ?
        setModal({reset:true}) : start(original ? 'reset' : 'continue')}>
        {original ? '从原图开始' : multi ? '接着改这张' : '接着改这版'}
      </button>
      {!original && <button className="wb-btn-primary" disabled={locked || isFinal}
        onClick={() => perform('finalize', selected.index)}>
        <Icon name="check" width="15" height="15"/>
        {isFinal ? '已选定' : multi ? `选定图 ${selected.index + 1}` : '选定这版'}
      </button>}
    </footer>}
    {modal?.photo && <Viewer projectId={projectId} item={modal.photo} close={close}/>}
    {modal?.details && <RoundDetails editor={editor} close={close}/>}
    {modal?.right && <Comparison projectId={projectId} left={modal.left} right={modal.right} close={close}/>}
    {(modal?.retry !== undefined || modal?.reset) && <Dialog title={modal.reset ? '从原图开始' : '确认补生成'} onClose={close}>
      <p>{modal.reset ? '尚有图片的生成状态待核对。' :
        `使用${service(round)}和本轮的输入图片、要求及设置，仅补生成图 ${modal.retry + 1}。`}
        新的生成请求可能产生额外费用。
      </p>
      <div className="ie-actions">
        <button className="ie-link" onClick={close}>取消</button>
        <button className="wb-btn-primary" disabled={locked} onClick={() => {
          close();
          if (modal.reset) start('reset');
          else void perform('retry', modal.retry);
        }}>{modal.reset ? '继续填写要求' : '确认补生成'}</button>
      </div>
    </Dialog>}
  </section>;
}

function InlineEdit({editor}) {
  const {draft, projectId, complete, cancel, selectProject} = editor;
  const node = useRef(null);
  useEffect(() => {
    node.current?.scrollIntoView?.({block:'nearest'});
    node.current?.querySelector('textarea')?.focus({preventScroll:true});
  }, []);
  return <div className="wb-turn-nova" ref={node}>
    <div className="wb-nova-speaker"><span className="wb-nova-dot"/>Nova</div>
    <AiEditForm draft={draft} projectId={projectId} directory={draft.directory} revision={draft.revision}
      selectProject={selectProject} onComplete={complete} onCancel={cancel}/>
  </div>;
}

export function AiEditConversation({editor}) {
  const {workflow, projectId, round, draft, error, running} = editor;
  const latest = workflow?.rounds.at(-1);
  const current = useRef(null);
  useEffect(() => {
    if (!draft) current.current?.scrollIntoView?.({block:'nearest'});
  }, [draft, latest?.version]);

  return <div className="jr-stream ie-chat ae-chat">
    {workflow?.rounds.slice(0,-1).map(r =>
      <details className="wb-archive-pill" key={r.version}>
        <summary><Icon name="image"/><strong>{label(r.version)} · 修改记录</strong>
          <span className="ie-soft ie-truncate">{r.brief}</span><Icon name="caretDown"/>
        </summary>
        <div className="wb-archive-body">
          <span>{r.brief}</span>
          <button className="ie-link" onClick={() => {
            editor.browse(r);
            current.current?.scrollIntoView?.({block:'nearest'});
          }}>查看{label(r.version)}</button>
        </div>
      </details>
    )}
    {latest && <>
      <div className="jr-user-wrap">
        <div className="wb-turn-user">
          <div className="ie-originals">
            <InputPreview projectId={projectId} file={latest.base} number={1}/>
            {latest.refs.map(ref => <InputPreview key={ref.number} projectId={projectId} file={ref} number={ref.number}/>)}
          </div>
          {latest.brief}
        </div>
      </div>
      <div className="wb-turn-nova" ref={current}>
        <div className="wb-nova-speaker"><span className={'wb-nova-dot' + (running ? ' is-live' : '')}/>Nova</div>
        <Result editor={editor} key={round.version}/>
      </div>
    </>}
    {error && <p className="wb-error" role="alert">{error}</p>}
    {draft && <InlineEdit editor={editor} key={draft.id}/>}
  </div>;
}

export {ready, chosen, service, activity, label, Dialog, Download, InputPreview, CandidateStatus};

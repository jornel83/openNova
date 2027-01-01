import React, {useEffect, useId, useRef, useState, useSyncExternalStore} from 'react';
import {api} from './workbench-data.mjs';
import {errorText} from './api.mjs';
import {sparkErrors} from '../spark-messages.mjs';
import {Icon} from './icons.jsx';
import {ImagePreviewButton} from './image-preview-button.jsx';
import {useWorkspaceMediaUrl} from './workbench-conversation.jsx';
import {aiQualities, aiRatios, defaultEditQuality, mapAiNumbers, missingAiNumbers, sparkSpec, validSparkSource} from '../images/ai-edit-spec.mjs';
import {attachRefs, generateRound, maxRefs, mergePrevious, newBase, readImages} from './ai-edit-draft.mjs';
import './ai-edit-studio.css';

// Keep the new-project draft across navigation. Each in-conversation form
// has an independent store, so drafts and upload receipts cannot cross projects.
const empty = {brief:'', refs:[], count:1, quality:defaultEditQuality, ratio:'auto', directory:''};
export function formStore(initial) {
  let value = {...empty,...initial};
  const listeners = new Set();
  function update(fields) {
    value = fields ? {...value,...fields} : empty;
    listeners.forEach(render => render());
  }
  return {
    update, get:() => value,
    subscribe(render) {
      listeners.add(render);
      return () => listeners.delete(render);
    },
  };
}
const newProject = formStore();

// Show only known model dimensions. Other choices display the actual size
// in the result, without predicting a pixel count.
const sizes = {
  '1K':{'1:1':'1024 × 1024'},
  '2K':{'1:1':'2048 × 2048','4:3':'2368 × 1760','3:4':'1760 × 2368','16:9':'2720 × 1536','9:16':'1536 × 2720'},
  '4K':{'1:1':'4096 × 4096','4:3':'4736 × 3552','3:4':'3552 × 4736','16:9':'5472 × 3072','9:16':'3072 × 5472'},
};
function RatioIcon({ratio}) {
  const [w,h] = ratio === 'auto' ? [1,1] : ratio.split(':');
  const width = Math.min(18,14*w/h), height = width*h/w;
  return <svg aria-hidden="true" viewBox="0 0 20 18">
    <rect x={(20-width)/2} y={(18-height)/2} width={width} height={height} rx="2"/>
    {ratio === 'auto' && <path d="M7 6v6h5M9 5h5v5" strokeLinejoin="round"/>}
  </svg>;
}

function Options({title, values, selected, disabled, hint, onSelect, children, kind}) {
  return <section className={'ai-setting ai-' + kind}>
    <div className="ie-line ie-space"><strong>{title}</strong><small className="ie-soft" aria-live="polite">{hint}</small></div>
    <div className="ai-tabs" role="group" aria-label={title}>
      {values.map(value => <button key={value} disabled={disabled} aria-pressed={value === selected}
        onClick={() => onSelect(value)}>{children(value)}</button>)}
    </div>
  </section>;
}

function usePicture(projectId, item) {
  const media = useWorkspaceMediaUrl(projectId, item.path, item.sha256);
  const [local, setLocal] = useState(null);
  useEffect(() => {
    if (!item.file) return;
    const url = URL.createObjectURL(item.file);
    setLocal({url,file:item.file});
    return () => URL.revokeObjectURL(url);
  }, [item.file]);
  return item.file ? (local?.file === item.file ? local : {}) : media;
}

export function Picture({projectId, item, title}) {
  const {url,error} = usePicture(projectId, item);
  return <ImagePreviewButton className="ie-photo" title={title || item.name} src={url}
    placeholder={<span className="ie-soft">{error ? '文件不可用' : '读取中…'}</span>}/>;
}

function AssetOption({projectId, item, selected, disabled, onChoose}) {
  const {url,error} = usePicture(projectId, item);
  return <button aria-pressed={selected} disabled={disabled || !url} onClick={onChoose} title={item.name}>
    {url ? <img src={url} alt=""/> : <span>{error ? '图片已变更' : '读取中…'}</span>}
    <span className="ie-truncate">{item.label || item.name}</span>
  </button>;
}

function AssetPicker({assets, projectId, asBase, remaining, onChoose, onUpload}) {
  const [selected,setSelected] = useState([]);
  return <>
    <div className="ie-line ie-space"><strong>项目图片</strong>
      <button className="ie-link" onClick={onUpload}>从本机选择 <Icon name="plus" width="14" height="14"/></button>
    </div>
    <div className="ai-picker">
      {assets.map(item => <AssetOption key={item.path+item.sha256} projectId={projectId} item={item}
        selected={selected.includes(item)} disabled={!asBase && selected.length >= remaining && !selected.includes(item)}
        onChoose={() => asBase ? onChoose([item]) : setSelected(selected.includes(item)
          ? selected.filter(it => it !== item) : [...selected,item])}/>)}
    </div>
    {!asBase && <div className="ie-actions">
      <span className="ie-soft" role="status">还可选 {remaining - selected.length} 张</span>
      <button className="wb-btn-primary" disabled={!selected.length}
        onClick={() => onChoose(selected)}>添加所选（{selected.length}）</button>
    </div>}
  </>;
}

function PreviousPrompt({draft, projectId, onApply}) {
  const [include,setInclude] = useState(true);
  const [issue,setIssue] = useState('');
  function apply(append) {
    try { onApply(mergePrevious(draft,include,append)); }
    catch(e) { setIssue(e.message); }
  }
  return <>
    <div className="ai-text">{draft.parent.brief}</div>
    {!!draft.parent.refs?.length && <>
      <label className="ie-line"><input type="checkbox" checked={include} onChange={e => setInclude(e.target.checked)}/>
        同时带入这 {draft.parent.refs.length} 张参考图</label>
      <div className="ie-originals">
        {draft.parent.refs.map(item => <Picture key={item.number} projectId={projectId} item={item} title={'图 '+item.number}/>)}
      </div>
    </>}
    {issue && <span role="alert" className="wb-error">{issue}</span>}
    <div className="ie-actions">
      <button className="wb-btn-secondary" onClick={() => apply(true)}>追加到末尾</button>
      <button className="wb-btn-primary" onClick={() => apply(false)}>替换当前想法</button>
    </div>
  </>;
}

export function Dialog({title,children,onClose}) {
  const ref = useRef();
  useEffect(() => {
    const node = ref.current;
    node.showModal();
    return () => { if (node.open) node.close(); };
  },[]);
  return <dialog ref={ref} className="wb-cmd-dialog ai-modal" aria-label={title}
    onCancel={onClose} onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="wb-gen-head"><strong>{title}</strong><button aria-label="关闭" onClick={onClose}>
      <Icon name="close" width="16" height="16"/></button></div>
    <div className="ai-modal-body">{children}</div>
  </dialog>;
}

export function Credentials({config, onUpdate, onClose}) {
  // Never persist credentials in drafts, localStorage, prompts or error text.
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function change(action) {
    if (busy) return;
    if (action === 'clear' && !window.confirm('清除本机保存的 MiniMax 密钥？')) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.call('ai-edit-config', action === 'clear' ? {action} : {action,apiKey:key.trim()});
      onUpdate(result);
      onClose();
    } catch {
      setError('未能更新 MiniMax 配置，请检查密钥或本机服务后重试。');
    } finally {
      setKey('');
      setBusy(false);
    }
  }
  return <>
    <span className="ie-soft">使用 MiniMax H3 Image 云端服务时，点击「生成」会发送本轮图片和要求，可能产生费用。</span>
    {config?.managed ? <p>密钥由环境变量 MINIMAX_API_KEY 提供。</p> : <>
      <label className="wb-field-label">MiniMax API Key
        <input type="password" autoComplete="off" autoCapitalize="none" spellCheck={false}
          className="wb-field-control" value={key} disabled={busy}
          placeholder={config?.cloud ? '已配置，可输入新密钥替换' : '输入密钥，仅保存在本机'}
          onChange={e => setKey(e.target.value)}/>
      </label>
      {error && <span className="wb-error" role="alert">{error}</span>}
      <div className="ie-actions">
        {config?.cloud && <button className="ie-link" disabled={busy} onClick={() => change('clear')}>清除密钥</button>}
        <button className="wb-btn-primary" disabled={busy || !key.trim()} onClick={() => change('set')}>保存到本机</button>
      </div>
    </>}
  </>;
}

function assetFrame(item) {
  const [w,h] = (item?.ratio || '').split(':').map(Number);
  const aspect = w && h ? w / h : item?.width && item?.height ? item.width / item.height : 1;
  return {
    aspect:Math.max(1, item?.ratio ? aspect : 1),
    style:{'--ai-aspect':aspect},
    label:w && h ? item.ratio : item?.width ? `${item.width} × ${item.height}` : '',
  };
}

export function useProvider(cloud,enabled=true) {
  const [config, setConfig] = useState(null);
  const [attempt,setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setConfig(null);
    if (!enabled) return;
    api.call('ai-edit-config',cloud?{}:{action:'h3'}).then(result => {
      if (active) setConfig(result);
    }).catch(error => {
      const code=error?.code||error?.message;
      if (active) setConfig({error:true,...!cloud&&Object.hasOwn(sparkErrors,code)&&{sparkNotice:sparkErrors[code]}});
    });
    return () => { active = false; };
  }, [enabled,cloud,attempt]);
  return {config, setConfig, reload:() => setAttempt(x => x+1)};
}

function inputIssue({base, refs, quality}, cloud) {
  if (!cloud) {
    if (quality === '4K') return '本地 Spark 支持 1K 或 2K。请调整清晰度，或切换到云端使用 4K。';
    if (refs.length > 15) return '本地 Spark 每轮最多支持 15 张参考图。';
    const items = base ? [base,...refs] : refs;
    const invalid = items.find(item => !validSparkSource(item));
    if (invalid) return '图 ' + (invalid === base ? 1 : invalid.number) +
      ' 超出本地 Spark 图片规格。每边需为 15～16384 像素，长边不能超过短边的 16 倍，单张不超过 3600 万像素。';
    const bytes = items.reduce((total,item) => total + (item.file?.size || 0), 0);
    return bytes > 64 * 1024 ** 2 ? '本地 Spark 输入图片合计不能超过 64 MiB，请减少图片或压缩后再试。' : '';
  }
  if (!base) return '';
  const items = [base,...refs];
  const invalid = items.find(({width,height}) =>
    Math.min(width,height) < 128 || Math.max(width,height) > 8192 ||
    Math.max(width,height) > 4 * Math.min(width,height));
  if (invalid) return '图 ' + (invalid === base ? 1 : invalid.number) +
    ' 超出云端图片规格。每边需为 128～8192 像素，长边不能超过短边的 4 倍。';
  const bytes = items.reduce((total,item) => total + (item.file?.size || 0), 0);
  return bytes >= 64 * 1024 ** 2 ? '云端请求总量上限为 64 MiB，请减少图片或压缩后再试。' : '';
}

function ProviderNotice({config, cloud, frame, draft, reload, onSetup, onSwitch}) {
  const {refs,count} = draft;
  if (!cloud) return <span className="ie-soft">
    本地 Spark · MiniMax H3 Image
    {refs.length > 0 && ' · 1 张底图 + '+refs.length+' 张参考图'}
    {frame && ' · 原生 '+frame.size.replace('x',' × ')}
    {!config && ' · 正在读取可用尺寸…'}
    {config&&!frame&&<> · <button className="ie-link" onClick={reload}>刷新服务能力</button></>}
    {count > 1 && ' · 依次生成 '+count+' 张'}
    {' · 将把底图、参考图和修改要求发送到 Spark。'}
    {' '}<button className="ie-link" onClick={onSwitch}>切换到云端</button>
  </span>;
  return <span className="ie-soft">
    {!config ? '正在读取 MiniMax H3 Image 云端配置…'
      : config.error ? <>未能读取云端配置。<button className="ie-link" onClick={reload}>重试</button></>
      : <>
        {config.cloud ? `MiniMax H3 Image 云端 · 生成时发送底图${refs.length ? '、'+refs.length+' 张参考图' : ''}和本轮要求，可能产生费用。`
          : '使用 MiniMax 云端需先配置 API Key。'}
        {' '}<button className="ie-link" onClick={onSetup}>{config.cloud ? '云端设置' : '配置云端'}</button>
      </>}
    {' '}<button className="ie-link" onClick={onSwitch}>切回本地 Spark</button>
  </span>;
}

export function ProjectDirectoryField({draft,update}) {
  const id = useId()+'-dir';
  const pending = !!draft.status;
  function changeDirectory(value) {
    update({directory:value,error:'',...(draft.directory.trim() !== value.trim() && {submission:null})});
  }
  async function pickDirectory() {
    update({status:'正在选择目录…',error:''});
    try {
      const native = window.webkit?.messageHandlers?.openNovaDirectoryPicker;
      const result = native ? await native.postMessage({}) : await api.call('project-directory-pick', {});
      if (result?.directory) changeDirectory(result.directory);
    } catch(e) { update({error:errorText(e)}); }
    finally { update({status:''}); }
  }

  return <div className="wb-field-label ai-path">
    <label htmlFor={id}>项目地址 <small className="ie-soft">（输出保存位置）</small></label>
    <div className="rc-dir-picker" data-has-value={!!draft.directory.trim()}>
      <span className="rc-dir-icon"><Icon name="folder" width="15" height="15"/></span>
      <input className="rc-dir-input" id={id} maxLength={500} placeholder="输入路径或选择本地目录"
        disabled={pending} value={draft.directory} onChange={event => changeDirectory(event.target.value)}/>
      {!!draft.directory && <button className="rc-dir-clear" aria-label="清除目录" disabled={pending}
        onClick={() => changeDirectory('')}>×</button>}
      <button className="rc-dir-btn" disabled={pending} onClick={pickDirectory}>选择目录</button>
    </div>
  </div>;
}

export function AiEditForm({draft:initial, projectId, directory, revision = 0, selectProject, onComplete, onCancel}) {
  const home = !projectId;
  const [store] = useState(() => home ? newProject : formStore({...initial, directory}));
  const {update, get} = store;
  const draft = useSyncExternalStore(store.subscribe,get);
  const {base, refs, removed, source, parent, assets, brief, count, ratio, quality, status, error} = draft;
  const [dialog,setDialog] = useState('');
  const [drag,setDrag] = useState('');
  const [cloud,setCloud] = useState(false);
  const provider = useProvider(cloud);
  const {config} = provider;
  const refPicker = useRef(null), basePicker = useRef(null), target = useRef(null);
  const textarea = useRef(null), mounted = useRef(false);
  const id = useId();
  const missing = missingAiNumbers(brief,refs);
  const frame = assetFrame(base);
  const pending = !!status;
  const restart = source?.kind === 'original';
  const needed = restart && parent?.historyRefs
    ? parent.historyRefs.filter(previous => !refs.some(ref => ref.sha256 === previous.sha256)) : [];
  const title = parent && `第 ${source.version} 版 · 图 ${source.index+1}`;
  const output = !cloud && sparkSpec(draft,config?.h3Image);
  const options = cloud ? aiRatios : aiRatios.filter(value=>value==='auto'||base&&
    sparkSpec({...draft,ratio:value,quality:'1K'},config?.h3Image));
  const qualities = cloud ? aiQualities : aiQualities.filter(value=>value!=='4K'&&
    (!base||sparkSpec({...draft,quality:value,ratio:'auto'},config?.h3Image)));
  const size = cloud ? sizes[quality][ratio] : output && output.width+' × '+output.height;
  const issue = inputIssue(draft,cloud)||(!cloud&&config&&(
    !config.h3Image?config.sparkNotice||'暂时无法核对 Spark 画幅，请刷新服务能力。':
    base&&!output?'本地 Spark 仅支持与底图精确同幅的生成尺寸。请核对底图、参考图和清晰度。':''
  ));
  const canGenerate = base && brief.trim() && !missing.length && !needed.length && !pending && !issue &&
    (!home || draft.directory.trim()) && (cloud ? config?.cloud && !config.error : output);

  async function receive(files, where) {
    const current = get();
    if (current.status || !files.length) return;
    update({status:'正在读取图片…',error:''});
    try { update(await readImages(current,files,where)); }
    finally { update({status:''}); }
  }
  useEffect(() => {
    mounted.current = true;
    function paste(e) {
      if (!e.clipboardData?.files.length || document.querySelector('dialog[open]')) return;
      e.preventDefault();
      void receive([...e.clipboardData.files],'paste');
    }
    document.addEventListener('paste',paste);
    return () => { mounted.current = false; document.removeEventListener('paste',paste); };
  }, [store]);

  function dropzone(where) {
    return {
      'data-drag':drag === where,
      onDragOver:e => { e.preventDefault(); if (!pending) setDrag(where); },
      onDragLeave:() => setDrag(''),
      onDrop:e => { e.preventDefault(); setDrag(''); void receive([...e.dataTransfer.files],where); },
    };
  }
  function pick(where) {
    if (where === 1) basePicker.current.click();
    else {
      target.current = where;
      refPicker.current.multiple = !where;
      refPicker.current.click();
    }
  }
  function picked(e,where) {
    void receive([...e.target.files],where);
    e.target.value = '';
  }
  function insert(number) {
    const box = textarea.current, text = '图 '+number;
    const next = brief.slice(0,box.selectionStart) + text + brief.slice(box.selectionEnd);
    if (next.length > 1000) return update({error:'插入图号后将超过 1000 字，请先精简想法。'});
    const end = box.selectionStart + text.length;
    box.setRangeText(text,box.selectionStart,box.selectionEnd,'end');
    update({brief:next,error:''});
    box.focus();
    box.setSelectionRange(end,end);
  }
  function locateMissing() {
    let found = false;
    mapAiNumbers(brief,(id,match,offset) => {
      if (!found && missing.includes(id)) {
        found = true;
        textarea.current.focus();
        textarea.current.setSelectionRange(offset,offset+match.length);
      }
      return match;
    });
  }
  async function generate() {
    if (!canGenerate || get().status) return;
    try {
      const result = await generateRound(api, draft, update, {
        projectId, revision, selectProject, provider:cloud ? 'cloud' : 'spark',
      });
      if (home) update(null);
      if (mounted.current) onComplete(home ? result.id : result.workflow);
    } catch(e) {
      update({status:'',error:errorText(e)});
      if (['ai_edit_key_required','ai_edit_changed','ai_edit_spark_unsupported'].includes(e.code || e.message)) provider.reload();
    }
  }

  return <section className="wb-gen-card ie-card ai-form" aria-label={home ? 'AI 改图设置' : '核对改图要求'}>
    <div className="wb-gen-head">
      <div className="wb-gen-title"><Icon name="spark" width="17" height="17"/>{home ? '改图设置' : '核对改图要求'}</div>
      {parent && <div className="ai-tabs" role="group" aria-label="本轮底图来源">
        {['continue','original'].map(kind => <button key={kind} disabled={pending} aria-pressed={source.kind === kind}
          onClick={() => update({source:{...source,kind},base:kind === 'continue' ? parent.base : parent.original,error:''})}>
          {kind === 'continue' ? '接着改这版' : '用原图重做'}
        </button>)}
      </div>}
    </div>
    <div className="ai-grid">
      <div className="ai-base">
        <div className="ie-line ie-space">
          <strong>{home ? '底图' : '本轮底图' + (title ? ' · '+(restart ? '原图' : title) : '')}</strong>
          <button className="ie-link" disabled={pending}
            onClick={() => assets?.length ? setDialog('base') : pick(1)}>{base ? '更换' : '选择'}</button>
        </div>
        <div className="ai-mat" style={{aspectRatio:frame.aspect}} {...dropzone(1)}>
          {base ? <>
            <div className="ai-framed" style={frame.style}>
              <Picture projectId={projectId} item={base} title={'本轮底图 · '+base.name}/>
            </div>
            <button className="ie-tag" disabled={pending} aria-label="插入图 1 的编号" onClick={() => insert(1)}>图 1</button>
            <button className="ie-remove" disabled={pending} aria-label="移除底图" onClick={() => update(newBase(null))}>
              <Icon name="close" width="13" height="13"/>
            </button>
          </> : <button className="ai-empty" disabled={pending} onClick={() => pick(1)}>
            <span className="rc-lens-icon"><Icon name="plus" width="18" height="18"/></span>
            <strong>选择底图</strong><span className="ie-soft">可拖放或粘贴</span></button>}
        </div>
        <div className="ie-line ie-space">
          <span className="ie-truncate" title={base?.name}>{base?.name || '还未选择底图'}</span>
          <small className="ie-soft">{frame.label}</small>
        </div>
        <input hidden type="file" accept="image/jpeg,image/png,image/webp" aria-label="底图" disabled={pending}
          ref={basePicker} onChange={e => picked(e,1)}/>
      </div>
      <div className="ai-fields">
        {restart && parent?.inherit && <details className="ai-inherit" open>
          <summary>沿用{title}的要求</summary>
          <div className="ai-text">{parent.inherit}</div>
        </details>}
        {!!needed.length && <div className="ai-ref-status" role="status" data-invalid="true">
          {refs.length + needed.length <= maxRefs ? <>
            这版要求还需 {needed.length} 张历史参考图。
            <button className="ie-link" disabled={pending}
              onClick={() => update({refs:attachRefs(refs,needed),removed:null,error:''})}>带入历史参考图</button>
          </> : '所需参考图合计超过 15 张，请减少新加的图片或接着改这版。'}
        </div>}
        <div className="ie-line ie-space">
          <label htmlFor={id}><strong>输入你的想法</strong></label>
          {parent && <button className="ie-link" disabled={pending} onClick={() => {
            if (brief.trim() || parent.refs?.length) setDialog('previous');
            else { update({brief:parent.brief,error:''}); textarea.current.focus(); }
          }}>带入上次意见</button>}
          <small className="ie-soft">{brief.length} / 1000</small>
        </div>
        <textarea id={id} className="wb-field-control ai-note" rows={3} maxLength={1000} ref={textarea}
          disabled={pending} value={brief} onChange={e => update({brief:e.target.value,error:''})}
          aria-invalid={!!missing.length} aria-describedby={missing.length ? id+'-refs' : undefined}
          placeholder="可以换衣服、换背景、改发型或去掉物件。比如，保留图 1 的人物，换上图 2 的衣服，用图 3 的背景。"/>
        <section className="ai-reference" aria-label="参考图" {...dropzone(0)}>
          <div className="ie-line">
            <strong>参考图</strong><span className="ie-soft">{refs.length} / {maxRefs}</span>
            <span className="ie-soft ai-hint">{refs.length ? '点击图号插入到想法里' : '选填，可多选、拖放或粘贴'}</span>
            {!!assets?.length && <button className="ie-link" disabled={pending || refs.length >= maxRefs}
              onClick={() => setDialog('refs')}>从项目选择</button>}
          </div>
          <div className="ai-ref-strip">
            {refs.map(item => <div className="ai-ref-tile" key={item.number}>
              <Picture projectId={projectId} item={item} title={`图 ${item.number} · ${item.name}`}/>
              <button className="ai-ref-number" disabled={pending} aria-label={`插入图 ${item.number} 的编号`}
                onClick={() => insert(item.number)}>图 {item.number}</button>
              <button className="ie-remove" disabled={pending} aria-label={'移除图 ' + item.number} onClick={() =>
                update({refs:refs.filter(ref => ref !== item),removed:item,error:''})}>
                <Icon name="close" width="12" height="12"/>
              </button>
              <button className="ai-replace" disabled={pending} aria-label={'更换图 ' + item.number} title={item.name}
                onClick={() => pick(item.number)}>更换</button>
            </div>)}
            {refs.length < maxRefs && <button className="ai-ref-add" disabled={pending} onClick={() => pick(0)}>
              <Icon name="plus" width="17" height="17"/>添加参考图
            </button>}
          </div>
          <input hidden type="file" multiple accept="image/jpeg,image/png,image/webp" aria-label="上传参考图"
            ref={refPicker} disabled={pending} onChange={e => picked(e,target.current)}/>
          {(!!missing.length || removed) && <div role="status" id={id+'-refs'} className="ai-ref-status" data-invalid={!!missing.length}>
            {missing.length ? '想法中提到了'+missing.map(n => '图 '+n).join('、')+'，请补图或修改图号。'
              : `已移除图 ${removed.number}，其他图号保持不变。`}
            {!!missing.length && <button className="ie-link" disabled={pending} onClick={locateMissing}>定位图号</button>}
            {removed && <button className="ie-link" disabled={pending} onClick={() => update({
              refs:attachRefs(refs,[removed],removed.number), removed:null,error:'',
            })}>撤销移除</button>}
          </div>}
        </section>
      </div>
      <Options kind="ratio" title="生成比例" disabled={pending} values={options} selected={ratio}
        hint={ratio === 'auto' ? cloud ? '由模型根据图片和描述决定' : '沿用底图比例' : ''}
        onSelect={ratio => update({ratio,error:''})}>
        {value => <><RatioIcon ratio={value}/>{value === 'auto' ? '智能' : value}</>}
      </Options>
      <div className="ai-output">
        <Options kind="quality" title="清晰度" disabled={pending} values={qualities} selected={quality}
          hint={size ? (cloud ? '参考尺寸 ' : '输出 ')+size+' 像素' : ''} onSelect={quality => update({quality,error:''})}>
          {value => <>{value}{value !== '1K' && <svg aria-hidden="true" viewBox="0 0 12 12">
            <path d="M6 0Q7 5 12 6Q7 7 6 12Q5 7 0 6Q5 5 6 0Z"/></svg>}</>}
        </Options>
        <Options kind="count" title="生成数量" disabled={pending} values={[1,2,3,4]} selected={count}
          onSelect={count => update({count,error:''})}>{n => n + ' 张'}</Options>
      </div>
    </div>
    {home && <ProjectDirectoryField draft={draft} update={update}/>}
    {(error || issue) && <p className="ai-warning" role="alert">{error || issue}</p>}
    <footer className="ie-line ai-footer">
      {status ? <span role="status" className="ie-soft">{status}</span>
        : <ProviderNotice {...provider} cloud={cloud} frame={output} draft={draft} onSetup={() => setDialog('config')}
            onSwitch={() => { setCloud(!cloud); update({error:''}); }}/>}
      {!home && <button className="ie-link" disabled={pending} onClick={onCancel}>取消</button>}
      <button className="wb-btn-primary" onClick={generate} disabled={!canGenerate}>
        <Icon name="spark" width="15" height="15"/>生成
      </button>
    </footer>
    {dialog && <Dialog title={{base:'选择底图', refs:'从项目添加参考图', previous:'带入上次意见',config:'MiniMax 云端设置'}[dialog]}
      onClose={() => setDialog('')}>
      {dialog === 'config' ? <Credentials config={config} onUpdate={provider.setConfig} onClose={() => setDialog('')}/>
        : dialog === 'previous' ? <PreviousPrompt draft={draft} projectId={projectId} onApply={fields => {
          update({...fields,error:''}); setDialog('');
        }}/>
        : <AssetPicker assets={assets} projectId={projectId} asBase={dialog === 'base'} remaining={maxRefs-refs.length}
          onUpload={() => { setDialog(''); pick(dialog === 'base' ? 1 : 0); }}
          onChoose={selected => {
            update(dialog === 'base' ? newBase(selected[0]) : {refs:attachRefs(refs,selected),removed:null,error:''});
            setDialog('');
          }}/>}
    </Dialog>}
  </section>;
}

export function AiEditStudio({selectProject, onCreated}) {
  return <section className="wb-page">
    <div className="rc-studio-shell ai-studio">
      <a className="wb-back" href="#/work/new/film">‹ 返回</a>
      <div>
        <h1 className="wb-page-title">AI 改图</h1>
        <p className="wb-page-desc">上传底图和可选的参考图，在想法里用图号说明每张图的用途。</p>
      </div>
      <AiEditForm selectProject={selectProject} onComplete={onCreated}/>
    </div>
  </section>;
}

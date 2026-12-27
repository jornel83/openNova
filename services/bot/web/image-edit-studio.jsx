import React, {useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {api, useWorkbenchRead} from './workbench-data.mjs';
import {errorText} from './api.mjs';
import {Icon} from './icons.jsx';
import {ImagePreviewButton} from './image-preview-button.jsx';

const MiB = 1024 * 1024;

// Files stay in this window until submission. Going back to the picker must
// neither drop the draft nor start another upload of an in-flight batch.
const empty = {items:[], directory:'', brief:'', status:'', error:'', submission:null};
let draft = empty;
const listeners = new Set();
function subscribe(render) {
  listeners.add(render);
  return () => listeners.delete(render);
}
function patch(fields) {
  draft = {...draft, ...fields};
  listeners.forEach(render => render());
}
function removeItems(items) {
  for (const item of items) URL.revokeObjectURL(item.src);
  patch({items:draft.items.filter(item => !items.includes(item)), error:'', submission:null});
}

async function addFiles(files) {
  if (draft.status || !files.length) return;
  patch({status:'正在读取图片…', error:''});
  const items = [...draft.items];
  let bytes = items.reduce((sum, item) => sum + item.file.size, 0);
  const errors = [];
  for (const file of files) {
    if (items.length >= 20) {
      errors.push('每批最多 20 张图片。');
      break;
    }
    if (!/^image\/(jpeg|png|webp)$/i.test(file.type) || !/\.(jpe?g|png|webp)$/i.test(file.name) ||
        !file.size || file.size > 20 * MiB) {
      errors.push(`「${file.name}」请选择 20 MiB 以内的静态 JPG、PNG 或 WebP。`);
      continue;
    }
    if (bytes + file.size > 128 * MiB) {
      errors.push(`「${file.name}」未添加，整批图片不能超过 128 MiB。`);
      continue;
    }
    const src = URL.createObjectURL(file);
    try {
      const image = new Image();
      image.src = src;
      await image.decode();
      items.push({file, src, width:image.naturalWidth, height:image.naturalHeight});
      bytes += file.size;
    } catch {
      URL.revokeObjectURL(src);
      errors.push(`「${file.name}」无法读取，请更换图片。`);
    }
  }
  patch({items, status:'', error:errors.join(' '), ...(items.length !== draft.items.length && {submission:null})});
}

async function submitBatch(selectProject) {
  const {items, directory, brief} = draft;
  const submission = draft.submission ?? {
    createId:crypto.randomUUID(), startId:crypto.randomUUID(), uploadIds:items.map(() => crypto.randomUUID()), files:[],
  };
  patch({submission, status:'正在创建项目…', error:''});
  if (!submission.id) {
    const response = await api.call('project-action', {
      action:'create', actionId:submission.createId, sceneId:'film',
      name:'图片编辑 · ' + items[0].file.name.replace(/\.[^.]+$/, '').slice(0, 120) + (items.length > 1 ? ` 等 ${items.length} 张` : ''),
      goal:brief.trim(), directory:directory.trim(),
    });
    submission.id = response.result.id;
  }
  const projectId = submission.id;
  for (let i = submission.files.length; i < items.length; i++) {
    patch({status:`正在保存原图 ${i + 1}/${items.length}…`});
    const {file} = items[i];
    const uploaded = await api.uploadProjectAsset({
      projectId, file, actionId:submission.uploadIds[i], slot:'image-edit', purpose:'图片编辑原图',
    });
    submission.files.push({path:uploaded.relativePath, sha256:uploaded.sha256, name:uploaded.originalName});
  }
  patch({status:'正在提交图片…'});
  const expectedProject = await selectProject(projectId, (await api.call('projects', {})).state);
  await api.call('image-edit-action', {
    action:'start', actionId:submission.startId, expectedProject, files:submission.files, brief:brief.trim(), allowVision:true,
  });
  removeItems(items);
  patch(empty);
  return projectId;
}

export function ImageEditStudio({onCreated, selectProject}) {
  const {items, directory, brief, status, error} = useSyncExternalStore(subscribe, () => draft);
  const settings = useWorkbenchRead('model-settings').value;
  const provider = settings?.providers?.find(item => item.id === settings.activeProvider || item.active);
  const model = provider?.model || provider?.name;
  const [drag, setDrag] = useState(false);
  const picker = useRef(null);
  const mounted = useRef(false);
  const pending = Boolean(status);
  useEffect(() => {
    mounted.current = true;
    function paste(event) {
      if (!event.clipboardData?.files.length || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      void addFiles([...event.clipboardData.files]);
    }
    document.addEventListener('paste', paste);
    return () => {
      mounted.current = false;
      document.removeEventListener('paste', paste);
    };
  }, []);

  async function pickDirectory() {
    patch({status:'正在选择目录…', error:''});
    try {
      const native = window.webkit?.messageHandlers?.openNovaDirectoryPicker;
      const result = native ? await native.postMessage({}) : await api.call('project-directory-pick', {});
      if (result?.directory) patch({directory:result.directory, submission:null});
    } catch (e) {
      patch({error:errorText(e)});
    } finally {
      patch({status:''});
    }
  }

  async function start() {
    if (draft.status) return;
    try {
      const id = await submitBatch(selectProject);
      if (mounted.current) onCreated(id);
    } catch (e) {
      const failed = draft.submission?.id && items[draft.submission.files.length];
      patch({status:'', error:(failed ? '「' + failed.file.name + '」' : '') + errorText(e)});
    }
  }

  return <section className="wb-page">
    <div className="rc-studio-shell ie-shell">
      <a className="wb-back" href="#/work/new/film">‹ 返回</a>
      <div>
        <h1 className="wb-page-title">图片编辑</h1>
        <p className="wb-page-desc">放入一张或多张图片，告诉 Nova 你想怎么处理。</p>
      </div>
      <div className="rc-bench-card"
        onDragOver={event => { event.preventDefault(); setDrag(!pending); }}
        onDragLeave={() => setDrag(false)}
        onDrop={event => { event.preventDefault(); setDrag(false); void addFiles([...event.dataTransfer.files]); }}>
        <div className="rc-bench-head">
          <div className="rc-bench-title">输入图片 <span className="wb-badge wb-badge-cyan">{items.length} 张</span></div>
          <div className="ie-line">
            <span className="ie-soft">最多 20 张 · 单张 20 MiB 以内</span>
            {!!items.length && <button className="ie-link" disabled={pending} onClick={() => removeItems(items)}>清空</button>}
          </div>
        </div>
        <div className="ie-grid" data-drag={drag}>
          {items.map((item, i) => <div className="ie-source" key={item.src}>
            <ImagePreviewButton className="ie-photo" src={item.src} title={item.file.name}/>
            <span className="ie-tag">图 {i + 1}</span>
            <button className="ie-remove" aria-label={'移除 ' + item.file.name} disabled={pending}
              onClick={() => removeItems([item])}><Icon name="close" width="14" height="14"/></button>
            <div className="ie-line ie-file ie-space">
              <span className="ie-truncate" title={item.file.name}>{item.file.name}</span>
              <small className="ie-soft">{item.width} × {item.height}</small>
            </div>
          </div>)}
          {items.length < 20 && <button className="rc-dropzone" disabled={pending} onClick={() => picker.current.click()}>
            <span className="rc-reticle"/>
            <span className="rc-dz-center">
              <span className="rc-lens-icon"><Icon name={items.length ? 'plus' : 'image'} width="18" height="18"/></span>
              <strong className="rc-dz-name">{items.length ? '添加图片' : '选择图片'}</strong>
              <span className="rc-dz-spec">可多选、拖放或粘贴</span>
              <span className="ie-soft">JPG、PNG、WebP</span>
            </span>
            <span className="rc-dz-bottom"><span className="rc-pick-pill">＋ 选择</span></span>
          </button>}
        </div>
        <input type="file" ref={picker} aria-label="输入图片" multiple hidden disabled={pending}
          accept="image/jpeg,image/png,image/webp" onChange={event => { void addFiles([...event.target.files]); event.target.value = ''; }}/>
      </div>
      <div className="rc-meta-card">
        <div className="rc-meta-fields">
          <label className="wb-field-label">
            <span className="ie-line ie-space">输入你的想法 <small className="ie-soft" aria-hidden="true">{brief.length} / 1000</small></span>
            <textarea className="wb-field-control" rows={2} maxLength={1000} value={brief} disabled={pending}
              onChange={event => patch({brief:event.target.value, submission:null})}
              placeholder="例如，把每张合图里的前后状态分别拆成两张图片。"/>
          </label>
          <div className="wb-field-label">
            <label htmlFor="ie-path">项目地址 <small className="ie-soft">（输出保存位置）</small></label>
            <div className="rc-dir-picker" data-has-value={!!directory.trim()}>
              <span className="rc-dir-icon"><Icon name="folder" width="15" height="15"/></span>
              <input className="rc-dir-input" id="ie-path" maxLength={500} placeholder="输入路径或选择本地目录"
                disabled={pending} value={directory} onChange={event => patch({directory:event.target.value, submission:null})}/>
              {!!directory && <button className="rc-dir-clear" aria-label="清除目录" disabled={pending}
                onClick={() => patch({directory:'', submission:null})}>×</button>}
              <button className="rc-dir-btn" disabled={pending} onClick={pickDirectory}>选择目录</button>
            </div>
          </div>
          {error && <p role="alert" className="wb-error">{error}</p>}
        </div>
        <div className="rc-launch-bar">
          <span className="ie-soft">开始处理时会将所选图片的预览和要求发送给{model || '当前视觉模型'}分析，裁切和保存均在本地完成。</span>
          <button className="wb-btn-primary" disabled={pending || !items.length || !brief.trim() || !directory.trim()}
            onClick={start}>{status || <>开始处理 <Icon name="arrowUpRight" width="15" height="15"/></>}</button>
        </div>
      </div>
    </div>
  </section>;
}

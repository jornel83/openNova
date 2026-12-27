import React, {useCallback, useEffect, useRef, useState} from 'react';
import {api} from './workbench-data.mjs';
import {errorText} from './api.mjs';
import {Icon} from './icons.jsx';
import {ImagePreviewButton} from './image-preview-button.jsx';
import {useWorkspaceMediaUrl} from './workbench-conversation.jsx';

const statusText = {
  pending:'等待处理', reading:'正在识别', saving:'正在保存', ready:'已保存',
  confirm:'待核对', failed:'处理失败', edit:'待改图', skipped:'已跳过',
};

async function readWorkflow(projectId) {
  const {workflow} = await api.call('image-edit-state', {projectId});
  if (workflow && workflow.projectId !== projectId) throw Error('project_state_changed');
  return workflow;
}

export async function readVerifiedImage(projectId, piece) {
  const blob = await api.call('project-media-preview', {projectId, path:piece.path, expectedSha256:piece.sha256});
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  const hex = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
  if (hex !== piece.sha256) throw Error('image_edit_source_changed');
  return new File([blob], piece.name, {type:blob.type});
}

async function readPair(workflow, group) {
  const files = await Promise.all(['前状态', '后状态'].map(label =>
    readVerifiedImage(workflow.projectId, group.pieces.find(item => item.label === label))));
  const latest = await readWorkflow(workflow.projectId);
  if (latest?.revision !== workflow.revision || latest.status !== 'ready') throw Error('image_edit_changed');
  return files;
}

// Only poll active batches. A response from a previous project, an old poll
// or an interrupted turn must never replace a newer receipt.
export function useImageEdit({projectId, enabled, selectProject, onChange, onRecast}) {
  const [record, setRecord] = useState(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const sequence = useRef(0);
  const loading = enabled && record?.projectId !== projectId;
  const workflow = enabled && !loading ? record?.workflow : null;
  const running = workflow?.status === 'running';
  const readError = enabled && !loading && record?.readError;
  const locked = pending || running || loading || !!readError;

  const reload = useCallback(async () => {
    const token = ++sequence.current;
    try {
      const next = await readWorkflow(projectId);
      if (sequence.current === token) setRecord({projectId, workflow:next});
    } catch (e) {
      if (sequence.current === token) setRecord(prev => ({
        projectId, workflow:prev?.projectId === projectId ? prev.workflow : null, readError:errorText(e),
      }));
    }
  }, [projectId]);
  useEffect(() => {
    if (enabled) void reload();
    return () => { sequence.current++; };
  }, [enabled, reload]);
  useEffect(() => {
    if (!running || pending) return;
    const timer = setTimeout(reload, record.readError ? 4000 : 1200);
    return () => clearTimeout(timer);
  }, [record, running, pending, reload]);

  async function perform(action, fields = {}) {
    if (!workflow || locked) return false;
    setError('');
    if (fields.brief?.length > 1000) {
      setError('请输入 1000 字以内的修改要求。');
      return false;
    }
    const token = ++sequence.current;
    setPending(true);
    try {
      if (action === 'recast') {
        const files = await readPair(workflow, fields.group);
        if (sequence.current === token) onRecast(workflow, fields.group, files);
        return true;
      }
      const {state} = await api.call('projects', {});
      if (sequence.current !== token) return false;
      const expectedProject = await selectProject(projectId, state, onChange);
      if (sequence.current !== token) return false;
      const result = await api.call('image-edit-action', {
        action, actionId:crypto.randomUUID(), expectedProject,
        ...(action !== 'open' && {revision:workflow.revision}),
        ...(['retry','adjust'].includes(action) && {allowVision:true}),
        ...fields,
      });
      if (sequence.current !== token) return false;
      if (result.workflow && result.workflow.projectId !== projectId) throw Error('project_state_changed');
      if (result.workflow) setRecord({projectId, workflow:result.workflow});
      return true;
    } catch (e) {
      if (sequence.current === token) {
        setError(errorText(e));
        void reload();
      }
      return false;
    } finally {
      setPending(false);
    }
  }

  return {workflow, loading, locked, pending, readError, error, reload, perform};
}

function ImageResult({projectId, item, title, original = false, onEdit}) {
  const {url, loading, error} = useWorkspaceMediaUrl(projectId, item.path, item.sha256);
  const [broken, setBroken] = useState(false);
  const failed = broken || error;
  const photo = <ImagePreviewButton className="ie-photo" src={failed ? '' : url} title={title}
    onEdit={onEdit} onError={() => setBroken(true)}
    placeholder={<span className="ie-soft">{loading ? '读取中…' : '预览不可用'}</span>}/>;
  if (original) return photo;
  return <div className="ie-pane">
    {photo}
    <div className="ie-line ie-space">
      <strong>{item.label}</strong>
      {item.width > 0 && <span className="ie-soft">{item.width} × {item.height}</span>}
      {url && !failed && <a className="ie-link" download={item.name} href={url} aria-label={'下载' + title}>下载</a>}
    </div>
    {onEdit && <button className="ie-link" disabled={!url || failed} onClick={onEdit}
      aria-label={title+'继续改图'}>继续改图</button>}
  </div>;
}

function ConfirmLayout({group, perform, locked}) {
  const measured = group.pieces.length > 0 && group.axis;
  const [chosen, setChosen] = useState(group.axis || 'y');
  const axis = measured || chosen;
  return <div className="ie-confirm">
    {!measured && <>
      <span className="ie-soft">未识别出分界。确认后会将原图等分，也可重新识别。</span>
      <div className="ie-line">
        {['y','x'].map(value => <button key={value} disabled={locked} className="wb-btn-secondary"
          aria-pressed={chosen === value} onClick={() => setChosen(value)}>{value === 'y' ? '上下等分' : '左右等分'}</button>)}
      </div>
    </>}
    <div className="ie-line">
      {['before','after'].map((first, i) => <button key={first} className="wb-btn-secondary" disabled={locked}
        onClick={() => perform('confirm', {index:group.index, first, axis})}>
        {axis === 'x' ? ['左图','右图'][i] : ['上图','下图'][i]}是前状态
      </button>)}
    </div>
  </div>;
}

function ResultGroup({group, editor, onAdjust, onEdit}) {
  const {workflow, locked, perform} = editor;
  const {index, name, status, axis, pieces} = group;
  const title = `第 ${index + 1} 组`;
  const original = useWorkspaceMediaUrl(workflow.projectId, group.path, group.sha256);
  const pair = status === 'ready' && pieces.length === 2 &&
    ['前状态','后状态'].every(label => pieces.some(piece => piece.label === label && piece.path && piece.sha256));
  const useOriginal = !pieces.length && ['confirm','edit','failed'].includes(status);
  return <article className="ie-group" aria-label={title}>
    <div className="ie-line ie-group-title">
      <span className="rc-step-tag">{String(index + 1).padStart(2, '0')}</span>
      <ImagePreviewButton className="ie-truncate" src={original.url} title={name}
        label={'查看原图 ' + name} placeholder={name}>{name}</ImagePreviewButton>
      <small className="ie-soft">{axis && pieces.length === 2 ? (axis === 'x' ? '左右拆分 · ' : '上下拆分 · ') : ''}{statusText[status]}</small>
    </div>
    {pieces.length > 0 && <div className="ie-pair">
      {pieces.map((item,i) => <ImageResult key={item.path + item.sha256} projectId={workflow.projectId}
        onEdit={!locked && onEdit ? () => onEdit(group, i) : null}
        item={item} title={title + item.label}/>)}
    </div>}
    {useOriginal && <div className="ie-pair"><ImageResult projectId={workflow.projectId}
      onEdit={!locked && onEdit ? () => onEdit(group,-1) : null}
      item={{...group, label:'原图'}} title={title + '原图'}/></div>}
    {group.reason && <span className="ie-soft">{group.reason}</span>}
    {status === 'confirm' && <ConfirmLayout group={group} perform={perform} locked={locked}/>}
    {['confirm','failed','ready','skipped','edit'].includes(status) && <div className="ie-actions">
      {pair && <button className="wb-btn-secondary" aria-label={title + '互换前后'} disabled={locked}
        onClick={() => perform('swap', {index})}><Icon name="swap" width="14" height="14"/>互换前后</button>}
      <button className="ie-link" disabled={locked || !onAdjust} aria-label={title + '重新调整'} onClick={() => onAdjust(index)}>调整这一组</button>
      {pair && <button className="ie-link" aria-label={title + '用于换角色'} disabled={locked}
        onClick={() => perform('recast', {group})}>用于换角色 <Icon name="arrowUpRight" width="14" height="14"/></button>}
      {['confirm','failed'].includes(status) && <button className="ie-link" disabled={locked}
        aria-label={title + '重试'} onClick={() => perform('retry', {index})}>{status === 'failed' ? '重试' : '重新识别'}</button>}
    </div>}
  </article>;
}

export function ImageEditConversation({editor, onAdjust, onEdit}) {
  const {workflow, perform, locked} = editor;
  const {groups, projectId, directory, history, status} = workflow;
  const count = groups.reduce((sum, group) => sum + group.pieces.length, 0);
  const remaining = groups.filter(group => ['confirm','failed'].includes(group.status)).length;
  const heading = status === 'running' ? '正在处理图片' : remaining ? '核对素材' : count ? '拆分结果' : '处理结果';
  return <div className="jr-stream ie-chat">
    {history.map(({text, at}, i) => <div className="jr-user-wrap" key={i + '-' + at}>
      <div className="wb-turn-user">
        {!i && <div className="ie-originals">
          {groups.map(group => <ImageResult key={group.index} projectId={projectId}
            original item={group} title={'原图 ' + (group.index + 1) + ' · ' + group.name}/>)}
        </div>}
        {text}
      </div>
    </div>)}
    <div className="wb-turn-nova">
      <div className="wb-nova-speaker"><span className={'wb-nova-dot' + (status === 'running' ? ' is-live' : '')}/>Nova</div>
      <section className="wb-gen-card ie-card" aria-label={heading}>
        <div className="wb-gen-head">
          <div className="wb-gen-title"><Icon name="scissors" width="17" height="17"/>{heading}</div>
          <span role="status" className={'wb-badge ' + (remaining ? 'wb-badge-amber' : 'wb-badge-cyan')}>
            {groups.length} 组 · 已保存 {count} 张{remaining ? ` · ${remaining} 组待核对` : ''}
          </span>
        </div>
        <div className="ie-groups">
          {groups.map(group => <ResultGroup key={group.index} group={group} editor={editor} onAdjust={onAdjust} onEdit={onEdit}/>)}
        </div>
        <footer className="ie-line ie-location">
          <Icon name="folder" width="15" height="15"/>
          <span className="ie-truncate" title={directory}>{directory}</span>
          {count > 0 && <button className="ie-link" disabled={locked} onClick={() => perform('open')}>
            打开文件夹 <Icon name="open" width="13" height="13"/></button>}
        </footer>
      </section>
    </div>
  </div>;
}

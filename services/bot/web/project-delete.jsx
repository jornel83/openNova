import React, {useEffect, useLayoutEffect, useRef, useState} from 'react';
import {api} from './workbench-data.mjs';
import {errorText} from './api.mjs';
import {Icon} from './icons.jsx';

export function canDeleteProject(project) {
  return project?.status === 'active' && project.id !== 'project-opennova' && !project.selfDevelopment;
}

// Always bind both calls to the row that opened the menu, independently of
// the selected conversation. Only the host can choose the directory to trash.
export function ProjectDeleteDialog({project, current, onClose, onDeleted, onRefresh}) {
  const dialog = useRef(null);
  const cancel = useRef(null);
  const submitted = useRef(false);
  const [target, setTarget] = useState(null);
  const [failure, setFailure] = useState('');
  const [pending, setPending] = useState(false);
  const {id:projectId, revision, name} = project;
  const changed = !canDeleteProject(current) || current.id !== projectId || current.revision !== revision ||
    current.name !== name || current.workspace !== project.workspace;
  const error = failure || (!pending && changed ? errorText(Error('project_delete_changed')) : '');

  useLayoutEffect(() => {
    const node = dialog.current;
    node.showModal();
    cancel.current.focus();
    return () => node.close();
  }, []);

  useLayoutEffect(() => {
    if (error) cancel.current.focus();
  }, [error]);

  useEffect(() => {
    let closed = false;
    async function prepare() {
      try {
        const {target:value} = await api.call('project-action', {action:'prepare-delete', projectId, revision});
        if (closed) return;
        if (value?.projectId !== projectId || value.revision !== revision || value.name !== name ||
            typeof value.confirmationId !== 'string' || !value.confirmationId ||
            typeof value.directory !== 'string' || !value.directory.startsWith('/') || value.directory === '/' ||
            (project.workspace && value.directory !== project.workspace)) {
          throw Error('project_delete_changed');
        }
        setTarget(value);
      } catch (e) {
        if (!closed) setFailure(errorText(e));
      }
    }
    void prepare();
    return () => { closed = true; };
  }, [projectId, revision, name, project.workspace]);

  function close() {
    if (!pending && !submitted.current) onClose();
  }

  async function confirm() {
    if (submitted.current || !target || error) return;
    submitted.current = true;
    setPending(true);
    try {
      const response = await api.call('project-action', {
        action:'delete', projectId, revision, confirmationId:target.confirmationId, actionId:crypto.randomUUID(),
      });
      if (response?.result?.id !== projectId || response.result.status !== 'deleted' ||
          !response.state || response.state.projectId === projectId ||
          !Array.isArray(response.projects) || response.projects.some(row => row.id === projectId)) {
        throw Error('project_delete_uncertain');
      }
    } catch (e) {
      // A lost response cannot authorize another move. Require a fresh preflight.
      const uncertain = e.code === 'network' || e instanceof SyntaxError;
      setFailure(errorText(uncertain ? Error('project_delete_uncertain') : e));
      setPending(false);
      submitted.current = false;
      onRefresh();
      return;
    }
    onDeleted(project);
  }

  return (
    <dialog ref={dialog} className="wb-delete-dialog" aria-labelledby="wb-delete-title" aria-describedby="wb-delete-body"
      onCancel={event => { event.preventDefault(); close(); }}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
      }}>
      <div className="wb-delete-header">
        <Icon name="trash" width="19" height="19" />
        <h2 id="wb-delete-title">删除项目「<bdi>{name}</bdi>」{error ? '' : '？'}</h2>
      </div>
      <div id="wb-delete-body">
        {error ? <p className="wb-delete-error" role="alert">{error}</p> : target ? (
          <>
            <p>以下整个目录及其中的所有文件都将移至系统废纸篓。</p>
            <code dir="ltr">{target.directory}</code>
            <p className="wb-delete-note">项目将从列表移除，历史任务记录会保留。</p>
          </>
        ) : <p role="status">正在核对项目和目录…</p>}
      </div>
      <footer>
        <button type="button" className="wb-btn-secondary" ref={cancel} disabled={pending} onClick={close}>
          {error ? '关闭' : '取消'}
        </button>
        {target && !error && (
          <button type="button" className="wb-delete-confirm" disabled={pending} onClick={confirm}>
            {pending ? '正在移动…' : '移至废纸篓'}
          </button>
        )}
      </footer>
    </dialog>
  );
}

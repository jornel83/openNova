import React, {useEffect, useRef, useState} from 'react';
import {useDeveloperMode} from './developer-mode.jsx';
import {errorText} from './api.mjs';
import {Icon} from './icons.jsx';
import {featureStatusLabel, taskUnavailable} from './task-view.mjs';

function reviewedChange(detail, diff) {
  const {task, applications = []} = detail;
  const report = detail.teamReview?.current;
  const gate = report?.evidence?.candidateReview;
  const receipt = applications.find(item => item.status === 'applied');
  if (task.selfDevelopment !== true || task.kind !== 'agent' || task.status !== 'completed' ||
      task.reviewStatus !== 'accepted' || taskUnavailable(task) || task.permission === 'read-only' ||
      (task.mode && task.mode !== 'edit') || (task.workspaceMode && task.workspaceMode !== 'code') ||
      !report?.id || report.runId !== task.runId || (task.reportId && task.reportId !== report.id) ||
      (report.taskId && report.taskId !== task.id) || (report.assignmentVersion && report.assignmentVersion !== (task.assignmentVersion ?? 1)) ||
      gate?.status !== 'passed' || gate.patchCurrent === false || !gate.patchSha256 ||
      (gate.kind && gate.kind !== 'workbench-feature')) return;
  // Once applied, only the recorded revision can be installed. Never read or
  // reapply a new working-tree diff when retrying an installation.
  if (receipt) {
    if (!['applied','failed'].includes(task.featureRelease?.phase)) return;
  } else if (task.featureRelease || applications.length || !task.canContinue) return;
  const change = receipt ?? diff;
  if (change && (change.empty || !change.revision || change.patchSha256 !== gate.patchSha256)) return;
  return {id:task.id, runId:task.runId, reportId:report.id, patchSha256:gate.patchSha256, revision:change?.revision};
}

// The chat summary is sufficient to show the shortcut, never to authorize a
// write. Read the matching report on demand and keep native confirmation.
export function DevelopmentRelease(props) {
  const {enabled}=useDeveloperMode();
  if (!enabled) return null;
  const {task, detail} = props;
  const key = JSON.stringify([task.projectId, task.id, task.runId, task.assignmentVersion,
    task.reportId ?? detail?.teamReview?.current?.id, task.reviewVersion, task.featureRelease?.phase]);
  return <ReleaseActions key={key} {...props}/>;
}

function ReleaseActions({task, detail, diff, action, disabled, onRefresh, children}) {
  const [pending, setPending] = useState('');
  const [error, setError] = useState('');
  const attempt = useRef(null);
  const phase = task.featureRelease?.phase;
  const historical = phase === 'superseded';
  const label = phase === 'failed' ? '重新安装…' : phase === 'applied' ? '构建并安装正式版…' : '应用并升级正式版…';
  const eligible = detail ? !!reviewedChange(detail, diff) :
    (!phase && task.canContinue) || phase === 'applied' || phase === 'failed';
  // The task panel also sets disabled during its own diff request. Only a
  // change to the conversation's availability should cancel its pending read.
  const stopRead = pending === 'reading' && (!eligible || (!detail && disabled));
  useEffect(() => {
    if (stopRead && attempt.current) {
      attempt.current = null;
      setPending('');
    }
  }, [stopRead]);
  useEffect(() => () => { attempt.current = null; }, []);

  async function upgrade() {
    if (disabled || !eligible || attempt.current) return;
    const actionId = crypto.randomUUID();
    attempt.current = actionId;
    setPending('reading');
    setError('');
    try {
      const current = detail ?? await action('background-task', {id:task.id});
      if (attempt.current !== actionId) return;
      const fresh = current?.task;
      if (!fresh || fresh.id !== task.id || fresh.projectId !== task.projectId || fresh.runId !== task.runId ||
          fresh.reportId !== task.reportId || fresh.reviewVersion !== task.reviewVersion || fresh.assignmentVersion !== task.assignmentVersion ||
          fresh.featureRelease?.phase !== phase) {
        setError('任务或验收结果已更新，请查看最新任务详情。');
        return;
      }
      let request = reviewedChange(current, diff);
      if (!request) throw Error('self_development_acceptance_required');
      if (!request.revision) {
        const change = await action('background-task-diff', {id:task.id, runId:task.runId});
        if (attempt.current !== actionId || !change) return;
        request = reviewedChange(current, change);
        if (!request?.revision) throw Error(change.empty ? 'task_diff_empty' : 'task_diff_changed');
      }
      setPending('confirming');
      await action('background-task-feature-upgrade', {...request, actionId});
    } catch (e) {
      if (attempt.current === actionId) setError(errorText(e));
    } finally {
      if (attempt.current === actionId) {
        attempt.current = null;
        setPending('');
        onRefresh?.();
      }
    }
  }

  return <section className="dev-release" aria-label="自主开发更新" data-phase={phase || 'ready'}>
    <div className="dev-release-row">
      <div className="dev-release-copy">
        <strong><Icon name={historical ? 'boardInfo' : phase === 'installed' ? 'check' : 'shield'}/>{featureStatusLabel(task)}</strong>
        {eligible && <span>升级会包含本机未提交的改动，备份后将重启 OpenNova。</span>}
        {detail && !eligible && !historical && !['installed','installing','unknown'].includes(phase) &&
          <span>暂不能升级，请核对本轮验收记录与文件差异。</span>}
        {(!detail || historical) && task.featureRelease?.message && <span>{task.featureRelease.message}</span>}
      </div>
      <div className="dev-release-buttons">
        {children}
        {eligible && <button type="button" className="wb-btn-primary" disabled={disabled || !!pending}
          onClick={upgrade}>{pending === 'reading' ? '正在核对修改…' : pending ? '等待系统确认…' : label}</button>}
      </div>
    </div>
    {error && <div className="error" role="alert">{error}</div>}
  </section>;
}

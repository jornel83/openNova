import { replyPresentation } from './reply-stream.mjs';
import { requestFailure } from './request-view.mjs';
import { researchPhaseLabel } from './research-view.mjs';
import { modelRetryLabel } from '../../agent/model-retry.mjs';
import { projectTaskStatusLabel } from './task-view.mjs';
import { errorText } from './api.mjs';

export const ALLOWED_EMBEDDED_TYPES = new Set([
  'StructuredCard',
  'MediaGallery',
  'InteractiveFormCard',
  'VideoReviewCard',
  'MarkdownProse',
  'QuickActions',
  'ActionChip',
  'TurnStatus',
  'SourceList',
]);

export const ALLOWED_EMBEDDED_ACTIONS = new Set([
  'sendPrompt',
  'fillDraft',
  'openTask',
]);

const CONTEXTUAL_CARD_TYPES = new Set([
  'MediaGallery',
  'InteractiveFormCard',
  'VideoReviewCard',
]);

function formatTime(ms) {
  if (!Number.isFinite(ms)) return '';
  try {
    return new Date(ms).toLocaleString('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function sourceLabelOf(source) {
  if (source === 'voice') return '语音';
  if (source === 'web') return '文字';
  return '终端';
}

function domainOf(rawUrl) {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function sanitizeEventBindings(on) {
  if (!on || typeof on !== 'object') return undefined;
  const clean = {};
  for (const [eventName, binding] of Object.entries(on)) {
    if (!binding || typeof binding !== 'object') continue;
    if (typeof binding.action !== 'string' || !ALLOWED_EMBEDDED_ACTIONS.has(binding.action)) continue;
    clean[eventName] = {
      action: binding.action,
      ...(binding.params && typeof binding.params === 'object' ? { params: binding.params } : {}),
    };
  }
  return Object.keys(clean).length ? clean : undefined;
}

/** Validate and normalize a fenced json-render spec embedded inside a reply. */
export function validateEmbeddedSpec(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.root !== 'string' || !raw.elements || typeof raw.elements !== 'object') {
    return null;
  }
  if (!Object.hasOwn(raw.elements, raw.root)) return null;
  const visited = new Set();
  const cleanElements = {};

  function walk(id, depth) {
    if (depth > 8 || visited.has(id) || visited.size > 48) return false;
    const node = raw.elements[id];
    if (!node || typeof node !== 'object' || typeof node.type !== 'string') return false;
    if (!ALLOWED_EMBEDDED_TYPES.has(node.type)) return false;
    visited.add(id);
    const children = [];
    if (Array.isArray(node.children)) {
      for (const childId of node.children) {
        if (typeof childId !== 'string' || !Object.hasOwn(raw.elements, childId)) return false;
        if (!walk(childId, depth + 1)) return false;
        children.push(childId);
      }
    }
    const cleanOn = sanitizeEventBindings(node.on);
    const rawProps = node.props && typeof node.props === 'object' && !Array.isArray(node.props) ? node.props : {};
    const cleanProps = {};
    for (const [k, v] of Object.entries(rawProps)) {
      if (!k.startsWith('_')) cleanProps[k] = v;
    }
    cleanElements[id] = {
      type: node.type,
      props: cleanProps,
      ...(children.length ? { children } : {}),
      ...(cleanOn ? { on: cleanOn } : {}),
    };
    return true;
  }

  if (!walk(raw.root, 0)) return null;
  return { root: raw.root, elements: cleanElements };
}

/** Extract a human-readable title from a validated embedded spec (for compact summaries). */
export function summarizeEmbeddedSpec(spec) {
  if (!spec?.root || !spec?.elements) return '交互卡片';
  const rootNode = spec.elements[spec.root];
  if (rootNode?.props?.title && typeof rootNode.props.title === 'string') {
    return rootNode.props.title;
  }
  for (const node of Object.values(spec.elements)) {
    if (node?.props?.title && typeof node.props.title === 'string') return node.props.title;
  }
  return '交互卡片';
}

/** Split assistant markdown into prose, complete cards and unfinished draft cards. */
export function extractEmbeddedJsonRender(text, { streaming = false, interrupted = false } = {}) {
  const source = typeof text === 'string' ? text : '';
  const pattern = /```json-render\s*\n([\s\S]*?)```/g;
  const segments = [];
  let cursor = 0;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    const before = source.slice(cursor, match.index).trim();
    if (before) segments.push({ kind: 'text', text: before });
    let parsed = null;
    try {
      parsed = validateEmbeddedSpec(JSON.parse(match[1].trim()));
    } catch {
      parsed = null;
    }
    if (parsed) {
      segments.push({ kind: 'spec', spec: parsed });
    } else {
      segments.push({ kind: 'text', text: match[0] });
    }
    cursor = pattern.lastIndex;
  }

  const tail = source.slice(cursor);
  if (streaming || interrupted) {
    // Track the outer fence so examples inside a Markdown code block stay literal.
    let fence = null;
    for (const match of tail.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gm)) {
      const [, marker, info] = match;
      if (fence) {
        if (marker.startsWith(fence.marker) && !info.trim()) fence = null;
      } else if (marker[0] !== '`' || !info.includes('`')) {
        fence = { marker, info: info.trimEnd(), index: match.index };
      }
    }
    if (fence?.marker === '```' && fence.info === 'json-render') {
      const proseBefore = tail.slice(0, fence.index).trim();
      if (proseBefore) segments.push({ kind: 'text', text: proseBefore });
      segments.push(interrupted
        ? { kind: 'interrupted_card', label: '交互卡片未生成完整。' }
        : { kind: 'pending_card' });
      return segments;
    }
  }

  const rest = tail.trim();
  if (rest) segments.push({ kind: 'text', text: rest });
  if (!segments.length && source.trim()) segments.push({ kind: 'text', text: source });
  return segments;
}

function graftEmbeddedSpec(elements, prefix, embedded, runtimeCtx = {}) {
  const mapId = (id) => `${prefix}__${id}`;
  for (const [id, node] of Object.entries(embedded.elements)) {
    const extraProps = CONTEXTUAL_CARD_TYPES.has(node.type)
      ? {
          ...(runtimeCtx.projectId ? { _projectId: runtimeCtx.projectId } : {}),
          ...(runtimeCtx.settled ? { _settled: true } : {}),
          ...(runtimeCtx.disabled ? { _disabled: true } : {}),
        }
      : {};
    elements[mapId(id)] = {
      ...node,
      props: { ...node.props, ...extraProps, ...(runtimeCtx.draft && node.type === 'ActionChip' ? { disabled: true } : {}) },
      ...(node.children ? { children: node.children.map(mapId) } : {}),
    };
  }
  return mapId(embedded.root);
}

/**
 * Build a declarative @json-render Spec representing the full project conversation stream.
 */
export function buildConversationSpec({
  project = null,
  sceneLabel = '通用',
  messages = [],
  tasks = [],
  approvals = [],
  replyStream = null,
  busy = false,
  online = true,
  loading = false,
} = {}) {
  const root = { type: 'ConversationStream', props: {}, children: [] };
  const elements = { stream: root };
  const activeProjectId = project?.id || null;

  // 1. Empty project intro card (rendered via json-render with interactive task links)
  if (project && !messages.length && !loading) {
    const introChildren = [];
    for (let i = 0; i < tasks.length; i += 1) {
      const task = tasks[i];
      const taskNodeId = `intro-task-${i}`;
      elements[taskNodeId] = {
        type: 'TaskResultCard',
        props: {
          taskId: task.id,
          title: task.title || task.id,
          statusLabel: projectTaskStatusLabel(task.status),
          summary: '',
          obsolete: false,
        },
        on: { open: { action: 'openTask', params: { taskId: task.id } } },
      };
      introChildren.push(taskNodeId);
    }
    elements['project-intro'] = {
      type: 'ProjectIntroCard',
      props: {
        title: project.name || '新项目',
        sceneLabel,
        goal: project.goal || '可直接通过下方输入框继续推进这个项目，或在侧栏「⋮」查看项目资料与关联任务。',
      },
      ...(introChildren.length ? { children: introChildren } : {}),
    };
    root.children.push('project-intro');
  }

  // 2. Render each conversation turn (task notifications & request exchanges)
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    const base = `turn-${i}`;
    const timeLabel = formatTime(message.createdAt);
    const hasLaterUserTurn = messages.slice(i + 1).some((m) => m.kind !== 'task_notification' && Boolean(m.input));

    if (message.kind === 'task_notification') {
      const turnChildren = [];
      if (message.notificationObsolete) {
        const noticeId = `${base}-obsolete`;
        elements[noticeId] = {
          type: 'TurnStatus',
          props: {
            tone: 'info',
            label: '历史汇报 · 任务状态已更新，请以任务详情为准。',
            details: '',
          },
        };
        turnChildren.push(noticeId);
      }
      const segments = extractEmbeddedJsonRender(message.text || '任务状态已更新。');
      for (let si = 0; si < segments.length; si += 1) {
        const seg = segments[si];
        if (seg.kind === 'text') {
          const proseId = `${base}-prose-${si}`;
          elements[proseId] = {
            type: 'MarkdownProse',
            props: { text: seg.text, streaming: false },
          };
          turnChildren.push(proseId);
        } else if (seg.kind === 'spec') {
          const graftedId = graftEmbeddedSpec(elements, `${base}-emb-${si}`, seg.spec, {
            projectId: activeProjectId,
            settled: hasLaterUserTurn || Boolean(message.notificationObsolete),
            disabled: busy || !online,
          });
          turnChildren.push(graftedId);
        }
      }

      if (message.taskId) {
        const cardId = `${base}-task`;
        elements[cardId] = {
          type: 'TaskResultCard',
          props: {
            taskId: message.taskId,
            title: message.taskTitle || '查看关联任务',
            statusLabel: message.notificationObsolete ? '历史状态' : '任务汇报',
            summary: '',
            obsolete: !!message.notificationObsolete,
          },
          on: { open: { action: 'openTask', params: { taskId: message.taskId } } },
        };
        turnChildren.push(cardId);
      }

      elements[`${base}-nova`] = {
        type: 'NovaTurn',
        props: {
          timeLabel,
          status: 'completed',
          badge: message.notificationObsolete ? '历史任务汇报' : '任务汇报',
          canCancel: false,
        },
        children: turnChildren,
      };
      root.children.push(`${base}-nova`);
      continue;
    }

    // User bubble
    if (message.input) {
      const userId = `${base}-user`;
      elements[userId] = {
        type: 'UserTurn',
        props: {
          text: message.input,
          sourceLabel: sourceLabelOf(message.source),
          timeLabel,
        },
        on: {
          quote: {
            action: 'fillDraft',
            params: { text: message.input },
          },
        },
      };
      root.children.push(userId);
    }

    // Nova response turn
    const turnChildren = [];
    const linkedTasks = tasks.filter((t) => t.requestId === message.id);
    for (let ti = 0; ti < linkedTasks.length; ti += 1) {
      const task = linkedTasks[ti];
      const taskNodeId = `${base}-task-${ti}`;
      elements[taskNodeId] = {
        type: 'TaskResultCard',
        props: {
          taskId: task.id,
          title: task.title || task.id,
          statusLabel: projectTaskStatusLabel(task.status),
          summary: '',
          obsolete: false,
        },
        on: { open: { action: 'openTask', params: { taskId: task.id } } },
      };
      turnChildren.push(taskNodeId);
    }

    const linkedApprovals = approvals.filter(
      (record) => record.requestId === message.id && !record.proposal && record.operation !== 'document_proposal_decide'
    );
    for (let ai = 0; ai < linkedApprovals.length; ai += 1) {
      const record = linkedApprovals[ai];
      const approvalNodeId = `${base}-approval-${ai}`;
      const isPending = record.status === 'pending';
      elements[approvalNodeId] = {
        type: 'ApprovalCard',
        props: {
          approvalId: record.id,
          title: record.operation === 'file' ? `文件修改待确认 · ${record.path || '工作区文件'}` : `操作确认 · ${record.operation || '待审批'}`,
          summary: record.summary || record.reason || (record.path ? `将更新 ${record.path}` : '等待你的确认后执行。'),
          status: record.status || 'pending',
          diffPreview: typeof record.diff === 'string' ? record.diff.slice(0, 1200) : '',
          disabled: !isPending || busy || !online,
        },
        ...(isPending
          ? {
              on: {
                approve: { action: 'approveOperation', params: { approvalId: record.id } },
                reject: { action: 'rejectOperation', params: { approvalId: record.id } },
              },
            }
          : {}),
      };
      turnChildren.push(approvalNodeId);
    }

    const preview = replyStream ? replyPresentation(message, replyStream) : null;
    const failure = requestFailure(message);
    const isRunning = ['queued', 'running'].includes(message.status);

    if (message.status === 'completed' && !failure) {
      const bodyText = message.text || message.reply || '本轮已完成。';
      const segments = extractEmbeddedJsonRender(bodyText);
      for (let si = 0; si < segments.length; si += 1) {
        const seg = segments[si];
        if (seg.kind === 'text') {
          const proseId = `${base}-prose-${si}`;
          elements[proseId] = {
            type: 'MarkdownProse',
            props: { text: seg.text, streaming: false },
          };
          turnChildren.push(proseId);
        } else if (seg.kind === 'spec') {
          const graftedId = graftEmbeddedSpec(elements, `${base}-emb-${si}`, seg.spec, {
            projectId: activeProjectId,
            settled: hasLaterUserTurn,
            disabled: busy || !online,
          });
          turnChildren.push(graftedId);
        }
      }

      if (Array.isArray(message.sources) && message.sources.length) {
        const sourcesId = `${base}-sources`;
        elements[sourcesId] = {
          type: 'SourceList',
          props: {
            items: message.sources.slice(0, 8).map((s) => ({
              title: s.title || s.label || domainOf(s.url) || '参考来源',
              url: s.url || '',
              domain: domainOf(s.url || ''),
            })),
          },
        };
        turnChildren.push(sourcesId);
      }
    } else {
      if (preview && preview.text) {
        const isLiveStream = !preview.interrupted;
        const streamSegments = extractEmbeddedJsonRender(preview.text, { streaming: isLiveStream, interrupted: preview.interrupted });
        if (streamSegments.length === 1 && streamSegments[0].kind === 'text') {
          const draftId = `${base}-draft`;
          elements[draftId] = {
            type: 'MarkdownProse',
            props: { text: streamSegments[0].text, streaming: isLiveStream },
          };
          turnChildren.push(draftId);
        } else {
          streamSegments.forEach((seg, si) => {
            if (seg.kind === 'text') {
              const draftId = si === 0 ? `${base}-draft` : `${base}-draft-${si}`;
              elements[draftId] = {
                type: 'MarkdownProse',
                props: { text: seg.text, streaming: isLiveStream && si === streamSegments.length - 1 },
              };
              turnChildren.push(draftId);
            } else if (seg.kind === 'spec') {
              const graftedId = graftEmbeddedSpec(elements, `${base}-demb-${si}`, seg.spec, {
                projectId: activeProjectId,
                settled: false,
                disabled: true,
                draft: true,
              });
              turnChildren.push(graftedId);
            } else if (seg.kind === 'pending_card') {
              const skelId = `${base}-card-skeleton-${si}`;
              elements[skelId] = {
                type: 'CardSkeleton',
                props: { label: '正在生成交互卡片…' },
              };
              turnChildren.push(skelId);
            }
          });
        }
        const draftStatusId = `${base}-draft-status`;
        const lastSegment = streamSegments.at(-1);
        elements[draftStatusId] = {
          type: 'TurnStatus',
          props: {
            tone: preview.interrupted ? 'interrupted' : 'working',
            label: lastSegment?.kind === 'interrupted_card' ? lastSegment.label : preview.label,
            details: '',
          },
        };
        turnChildren.push(draftStatusId);
      }

      if (!preview || preview.interrupted) {
        const statusLabel = failure
          ? failure.text
          : message.status === 'queued'
            ? '正在排队等待处理…'
            : message.status === 'running'
              ? modelRetryLabel(message) || researchPhaseLabel(message) || (message.phase === 'tool' ? '正在处理工作内容…' : 'Nova 正在思考…')
              : message.status === 'cancelled'
                ? '已取消本轮回答。'
                : errorText({ message: message.error || message.status, code: message.status, diagnostic: message.diagnostic });

        const statusId = `${base}-status`;
        elements[statusId] = {
          type: 'TurnStatus',
          props: {
            tone: failure ? 'error' : isRunning ? 'working' : 'interrupted',
            label: statusLabel,
            details: failure?.details || '',
          },
        };
        turnChildren.push(statusId);
      }
    }

    const focusBadge =
      message.binding?.focus === 'daily'
        ? '日常对话'
        : message.binding?.focus === 'clarify'
          ? '需确认'
          : '';

    elements[`${base}-nova`] = {
      type: 'NovaTurn',
      props: {
        timeLabel,
        status: preview && !preview.interrupted ? 'streaming' : failure ? 'failed' : message.status || 'completed',
        badge: focusBadge,
        canCancel: false,
      },
      children: turnChildren,
    };
    root.children.push(`${base}-nova`);
  }

  return root.children.length ? { root: 'stream', elements } : null;
}

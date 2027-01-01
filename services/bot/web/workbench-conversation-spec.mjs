import { canPlanFromFeedback, feedbackLabel } from './short-video-discussion.mjs';
import { replyPresentation } from './reply-stream.mjs';
import { partitionDeliveries } from './delivery-presentation.mjs';
import { deliveryTime, filmExports, filmReply } from './film-playback.mjs';
import { feedbackRetake } from '../recast-activity.mjs';
import { computerReport, requestFailure, requestStatusLabel } from './request-view.mjs';
import { canContinueProjectRequest } from '../projects/continuation.mjs';
import { filmReportText, filmTaskSummary, projectTaskStatusLabel, taskUnavailable } from './task-view.mjs';
import { errorText, imageReferenceNotice, labels } from './api.mjs';
import { imageDownload } from './project-image-download.mjs';
import { arkCredentialNotice, operationLabel, operationStatus } from './operation-view.mjs';
import { documentReadFailure, readOperationReceipt } from './file-state.mjs';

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
    if (node.type === 'ActionChip' && cleanOn?.press?.action === 'sendPrompt' &&
        (typeof cleanOn.press.params?.text !== 'string' || typeof cleanProps.label !== 'string' ||
          cleanOn.press.params.text.trim() !== cleanProps.label.trim())) {
      // A short choice cannot silently submit additional instructions on the user's behalf.
      cleanOn.press = {...cleanOn.press, action:'fillDraft'};
    }
    if (node.type === 'ActionChip' && cleanOn?.press?.action === 'fillDraft') cleanProps._draftAction = true;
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

function occurrence(counts, key) {
  const index = counts.get(key) ?? 0;
  counts.set(key, index + 1);
  return [key, index];
}

function graftEmbeddedSpec(elements, prefix, embedded, runtimeCtx = {}) {
  const mapId = (id) => `${prefix}__${id}`;
  for (const [id, node] of Object.entries(embedded.elements)) {
    const extraProps = CONTEXTUAL_CARD_TYPES.has(node.type)
      ? {
          ...(runtimeCtx.projectId ? { _projectId: runtimeCtx.projectId } : {}),
          ...(node.type !== 'MediaGallery' ? { _cardId: mapId(id) } : {}),
          ...(runtimeCtx.settled ? { _settled: true } : {}),
          ...(runtimeCtx.disabled ? { _disabled: true } : {}),
        }
      : {};
    elements[mapId(id)] = {
      ...node,
      props: { ...node.props, ...extraProps, ...((runtimeCtx.draft || runtimeCtx.messageLocked) && node.type === 'ActionChip' ? { disabled: true } : {}) },
      ...(node.children ? { children: node.children.map(mapId) } : {}),
    };
  }
  return mapId(embedded.root);
}

export function filmReviewKey({taskId, shotId, sha256}) {
  return JSON.stringify([taskId, shotId ?? null, sha256]);
}

function imageStatusLabel(record){
  const {imagePlan:plan,phase,status}=record;
  if(plan?.version!==1)return operationStatus(record);
  if(status==='running'&&phase==='describing')return '正在提取角色描述';
  if(status==='running'&&phase==='planning')return '正在分析图片';
  if(phase==='reviewing')return '正在审图';
  if(status==='awaiting_confirmation'||status==='failed'&&plan.draft){
    if(plan.method==='choose')return '待选择任务';
    if(plan.draft)return '待完善方案';
    return '待确认生成';
  }
  return operationStatus(record);
}

function downloadNotice(code) {
  if (code==='spark_image_status_unavailable') return '暂时无法查询 Spark 原任务的下载状态。';
  if (code==='spark_api_unavailable'||code==='spark_image_download_pending') return '图片下载未完成，具体原因尚未确认。';
  return Object.hasOwn(labels,code)?labels[code]:'图片下载未完成，请核对原任务。';
}

export function imageGenerationCard(record, { repeated = false } = {}) {
  const { generation, status } = record;
  const spark = (generation?.provider??record.imagePlan?.provider) === 'spark';
  const savedPath = status === 'completed' && record.artifact?.path;
  const path = savedPath || record.targetPath;
  const code = record.error?.code || record.error;
  const download = imageDownload(record);
  const explained=(record.imagePlan?.draft||record.imagePlan?.revoked)&&record.imagePlan?.reason;
  const reason = download?.reason || code;
  const referenceNotice = imageReferenceNotice(record);
  const notice = referenceNotice || (download&&reason ? downloadNotice(reason) : code&&!explained&&errorText({message:code}));
  const diagnostics = [
    `操作编号　${record.id}`,
    generation?.taskId && `${spark ? 'Spark ' : ''}任务编号　${generation.taskId}`,
    code && `操作错误码　${code}`,
    generation?.errorCode && `服务错误码　${generation.errorCode}`,
    generation?.requestId && `服务请求编号　${generation.requestId}`,
  ].filter(Boolean).join('\n');
  return {
    type: 'ImageGenerationCard',
    props: {
      operationId: record.id,
      ...(repeated ? { repeated: true } : {}),
      title: spark ? 'Spark 图片生成' : '图片生成',
      status,
      statusLabel: referenceNotice ? '参考图待核对' : download?.label ?? imageStatusLabel(record),
      ...(savedPath && record.projectId ? { projectId: record.projectId } : {}),
      ...(path ? { path, saved: Boolean(savedPath) } : {}),
      ...(notice ? {notice} : {}),
      diagnostics,
    },
  };
}

function taskResultCard(task, developerMode, { projectFilm = false } = {}){
  return {
    type: 'TaskResultCard',
    props: {
      taskId: task.id,
      ...(projectFilm ? { repeated: true } : {}),
      title: (projectFilm ? '项目影片 · ' : '') + (task.title || task.id),
      statusLabel: task.filmProduction ? (task.filmProduction.progress?.label || '查看制作进度') : projectTaskStatusLabel(task, developerMode),
      summary: filmTaskSummary(task),
      ...(task.filmProduction?.progress ? { filmProgress: true } : {}),
      obsolete: false,
    },
    on: { open: { action: 'openTask', params: { taskId: task.id } } },
  };
}

// Delivery timestamps reflect polling and download order. Only reorder media
// belonging to this storyboard, keeping chat, prior attempts and other tasks in place.
function recastMediaOrder(board, {shotId, recordId, sha256}) {
  const production = board.production;
  if (!shotId) {
    if (production?.outputStatus === 'outdated' ||
        (production?.output?.sha256 && production.output.sha256 !== sha256)) return;
    return Number.MAX_SAFE_INTEGER;
  }
  const shot = production?.shots?.find(s => s.id === shotId);
  if ((recordId && shot?.recordId && recordId !== shot.recordId) ||
      (shot?.artifact?.sha256 && shot.artifact.sha256 !== sha256 && sha256 !== shot.recordId)) return;
  const index = board.previews?.findIndex(s => s.id === shotId) ?? board.generateShots?.indexOf(shotId);
  if (index >= 0) return index;
}

/**
 * Build a declarative @json-render Spec representing the full project conversation stream.
 */
export function buildConversationSpec({
  project = null,
  developerMode = false,
  recast = null,
  shortVideo = null,
  sceneLabel = '通用',
  messages = [],
  tasks = [],
  approvals = [],
  deliveries = [],
  replyStream = null,
  busy = false,
  messageLocked = false,
  stopping = false,
  online = true,
  loading = false,
} = {}) {
  const root = { type: 'ConversationStream', props: {}, children: [] };
  const elements = { stream: root };
  const activeProjectId = project?.id || null;
  const historyOnly = project?.selfDevelopment === true && !developerMode;
  messageLocked ||= historyOnly;
  const fixedRecast = project?.recastMode === 'fixed-template';
  const workflow = activeProjectId && project.sceneId === 'film' && recast?.projectId === activeProjectId ? recast : null;
  const video = activeProjectId && project.sceneId === 'social' && shortVideo?.projectId === activeProjectId ? shortVideo : null;
  const mediaOrder = new Map();
  const workflowTurns = new Set();
  // Feedback can reach chat before the corresponding storyboard poll. Retire
  // the old shortcut immediately, even while the new offer is still loading.
  const isBoardNote = message => workflow?.taskId && message.projectId === activeProjectId &&
    message.filmShot?.taskId === workflow.taskId && message.filmShot.version === workflow.version;
  const lastNote = new Map();
  for (const message of messages) {
    if (isBoardNote(message)) lastNote.set(filmReviewKey(message.filmShot), message);
  }
  function trackMedia(turn, {taskId, version, historical, ...media}) {
    if (!workflow?.taskId || taskId !== workflow.taskId || (version && version !== workflow.version)) return;
    // Retakes keep the same confirmation. Old takes anchor the board without
    // moving alongside the new take or changing the user's feedback history.
    workflowTurns.add(turn);
    if (historical) return;
    const rank = recastMediaOrder(workflow, media);
    if (rank !== undefined) mediaOrder.set(turn, rank);
  }
  const currentRun = (taskId, runId) => workflow?.taskId && taskId === workflow.taskId &&
    runId && runId === workflow.production?.runId;
  function visibleSegments(text, options, reviewing = false) {
    const segments = extractEmbeddedJsonRender(text, options);
    if (!fixedRecast && !reviewing) return segments;
    return segments.filter(segment => segment.kind !== 'spec' || !Object.values(segment.spec.elements).some(
      node => ['InteractiveFormCard','QuickActions','ActionChip'].includes(node.type) ||
        Object.values(node.on ?? {}).some(event => ['sendPrompt','fillDraft'].includes(event.action))));
  }
  const latestRequest = messages.findLast(message => message.kind !== 'task_notification');

  // Reviews are derived from verified local artifacts, independent of model messages.
  const reviewTurns = new Map();
  const reviewTasks = new Set();
  const byId = new Map(deliveries.filter(item => activeProjectId && item.projectId === activeProjectId &&
    item.id && item.version && Number.isFinite(item.createdAt) &&
    !(fixedRecast && ['image','gif'].includes(item.kind) && ['operation','task_media'].includes(item.source?.type))).map(item => [item.id, item]));
  const deliveredOperations = new Set();
  const exports = filmExports(byId.values(), activeProjectId);
  const deliveredFilm = new Map();
  const resultGroups = [];
  const boundaries = messages.map(message=>message.createdAt).filter(Number.isFinite).sort((a,b)=>a-b);
  let boundary=0, previousBoundary=-1;
  const ordered = [...byId.values()].sort((a,b)=>a.createdAt-b.createdAt || a.id.localeCompare(b.id));
  for (const item of ordered) {
    const source = item.source ?? {};
    if (source.operationId) deliveredOperations.add(source.operationId);
    if (source.type === 'film') deliveredFilm.set(filmReviewKey({
      taskId: item.taskId ?? source.taskId, shotId: source.shotId, sha256: item.version,
    }), item);
    // Give each recast player a stable parent even if an earlier shot arrives
    // later or the export shares its delivery group with the samples.
    const separate = item.filmExport || (fixedRecast || workflow) && (source.type === 'film' || source.historical && source.edition);
    const key = separate ? 'film:' + item.id : item.groupId || item.id;
    // A late member of the same request belongs after the intervening exchange.
    while(boundary<boundaries.length && boundaries[boundary]<=item.createdAt)boundary++;
    const prev=resultGroups.at(-1);
    if (prev?.key===key && previousBoundary===boundary) prev.items.push(item);
    else resultGroups.push({key,items:[item]});
    previousBoundary=boundary;
  }
  for (const {items:group} of resultGroups) {
    const turn = 'delivery-turn-' + group[0].id;
    if (workflow) {
      const item = group[0], source = item.source ?? {};
      const taskId = item.taskId ?? source.taskId;
      if ((source.type === 'film' || (source.type === 'video' && source.historical && source.edition)) &&
          (!source.taskId || source.taskId === taskId)) {
        trackMedia(turn, {taskId, version:source.edition, shotId:source.shotId, recordId:source.recordId,
          sha256:item.version, historical:source.historical || item.supersededBy});
      }
      if (source.type === 'report' && currentRun(taskId, source.runId)) workflowTurns.add(turn);
    }
    const card = turn + '-card';
    // Presentation order is local to the card. Keep its chronological anchor
    // and stable parent even when the first receipt is a technical attachment.
    const {primary, technical} = partitionDeliveries(group);
    elements[card] = {type:'DeliveryGroup', props:{
      ids:[...primary, ...technical].map(item => item.id),
      ...(technical.length ? {technicalCount:technical.length} : {}),
    }};
    const first = deliveryTime(group[0], messages);
    elements[turn] = {type:'NovaTurn',props:{timeLabel:formatTime(first),status:'completed'},children:[card]};
    reviewTurns.set(turn, first);

  }
  for (const task of tasks) {
    if (!activeProjectId || task.projectId !== activeProjectId || task.closure?.status || task.parentClosure?.status) continue;
    for (const review of task.filmProduction?.reviewItems ?? []) {
      if (review.projectId !== activeProjectId || review.taskId !== task.id || review.version !== task.filmProduction.version ||
          !Number.isFinite(review.createdAt) || !/^[a-f0-9]{64}$/.test(review.sha256)) continue;
      const id = 'film-review-' + filmReviewKey(review);
      const card = id + '-card';
      elements[card] = {type:'FilmArtifactReview', props:{...review}};
      elements[id] = {type:'NovaTurn', props:{timeLabel:formatTime(review.createdAt), status:'completed'}, children:[card]};
      if (!deliveredFilm.has(filmReviewKey(review))) {
        reviewTurns.set(id, review.createdAt);
        trackMedia(id, review);
      }
      const phase = task.filmProduction.progress?.phase;
      if (!review.accepted && ((phase === 'review_shots' && review.shotId) || (phase === 'review_export' && !review.shotId))) {
        reviewTasks.add(task.id);
      }
    }
  }
  // The current review occupies one stable slot, before the discussion about
  // that revision. The model cannot emit this node or bind its actions.
  if (video) {
    elements['short-video-review'] = {type:'ShortVideoReview', props:{}};
    reviewTurns.set('short-video-review', video.updatedAt || 0);
  }
  const chronologicalReviews = [...reviewTurns].sort((a,b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  let reviewIndex = 0;
  function insertReviewsBefore(time) {
    const batch = [];
    while (reviewIndex < chronologicalReviews.length && chronologicalReviews[reviewIndex][1] < time) {
      batch.push(chronologicalReviews[reviewIndex++][0]);
    }
    // A newly rendered shot must never cross the message which requested it.
    const media = batch.filter(id => mediaOrder.has(id)).sort((a,b) => mediaOrder.get(a) - mediaOrder.get(b));
    let next = 0;
    for (const id of batch) root.children.push(mediaOrder.has(id) ? media[next++] : id);
  }

  // Keep the uploaded material summary above the native workflow after the first notification.
  if (project && !video && (!messages.length || (workflow && project.goal)) && !loading) {
    const introChildren = [];
    for (let i = 0; !messages.length && i < tasks.length; i += 1) {
      const task = tasks[i];
      if (reviewTasks.has(task.id) || task.id === workflow?.taskId) continue;
      const taskNodeId = `intro-task-${i}`;
      elements[taskNodeId] = taskResultCard(task, developerMode);
      introChildren.push(taskNodeId);
    }
    elements['project-intro'] = {
      type: 'ProjectIntroCard',
      props: {
        title: project.name || '新项目',
        sceneLabel,
        goal: historyOnly ? '此项目已保留，可在侧栏查看关联任务和项目资料。' : project.sceneId === 'development' && project.directory
          ? [project.directory, project.goal || (project.selfDevelopment
              ? '直接描述要改进的 OpenNova 工作台功能。验收通过后，由你确认是否应用源码修改。'
              : '可以先让 Nova 梳理项目结构，或直接描述想实现的功能。')].join('\n')
          : project.goal || '可直接通过下方输入框继续推进这个项目，或在侧栏「⋮」查看项目资料与关联任务。',
      },
      ...(introChildren.length ? { children: introChildren } : {}),
    };
    root.children.push('project-intro');
  }

  // 2. Render each conversation turn (task notifications & request exchanges)
  const anonymousTurns = new Map();
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    // Same-millisecond updates can occur on a fast local model.
    insertReviewsBefore(video && message.projectId === activeProjectId && message.shortVideoRef?.revision === video.revision
      ? Math.max(message.createdAt || 0, (video.updatedAt || 0) + 1) : message.createdAt);
    // json-render uses these IDs as React keys. The message window slides on
    // every new request or notification, even while a card is being edited.
    const messageId = message.id ?? occurrence(anonymousTurns, JSON.stringify([message.createdAt, message.taskId, message.runId]));
    const base = 'turn-' + JSON.stringify([activeProjectId ?? message.projectId, message.kind ?? 'request', messageId]);
    const timeLabel = formatTime(message.createdAt);
    const hasLaterUserTurn = messages.slice(i + 1).some((m) => m.kind !== 'task_notification' && Boolean(m.input));

    // Each fence has its own ID namespace. Count only matching roots so
    // changing the surrounding prose or moving another card preserves edits.
    const cardRoots = new Map();
    function embed(spec, draft = false) {
      const cardId = occurrence(cardRoots, spec.root);
      const prefix = `${base}-${draft ? 'demb' : 'emb'}-${JSON.stringify(cardId)}`;
      return graftEmbeddedSpec(elements, prefix, spec, {
        projectId: activeProjectId,
        settled: !draft && (hasLaterUserTurn || Boolean(message.notificationObsolete)),
        disabled: draft || busy || messageLocked || !online,
        draft,
        messageLocked,
      });
    }

    if (message.kind === 'task_notification') {
      if (currentRun(message.taskId, message.runId) && (!message.projectId || message.projectId === activeProjectId))
        workflowTurns.add(`${base}-nova`);
      const turnChildren = [];
      const related = message.taskId && (!message.projectId || message.projectId===activeProjectId) ?
        [...byId.values()].filter(item=>item.taskId===message.taskId && item.createdAt<=message.createdAt &&
          item.source?.type!=='film' && (message.reportId ? item.source?.reportId===message.reportId ||
            item.source?.reportIds?.includes(message.reportId) : item.source?.runId && item.source.runId===message.runId)) : [];
      // A late review notice should not scroll the user past the movie or
      // expand its engineering files into a second list of links.
      const lastTurn=root.children.at(-1);
      const lastCard=elements[elements[lastTurn]?.children?.[0]];
      const adjacentMovie=lastCard?.type==='DeliveryGroup' && !message.notificationObsolete &&
        related.some(item=>item.deliveryRole==='primary' && item.kind==='video' &&
          item.status==='ready' && lastCard.props.ids.includes(item.id));
      const handled = message.notificationResolution === 'handled';
      if (message.notificationObsolete && !handled) {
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
      let noticeText=message.displayText || message.text || '任务状态已更新。';
      for(const item of related){
        const filmFailure=item.status==='failed' && item.source?.type==='report' && item.summary?.includes('film_generation_needs_review:');
        if(filmFailure || item.kind==='report' && item.summary && (noticeText.trim()===item.summary || item.summary.length>=80))
          noticeText=noticeText.replace(item.summary,'').trim();
      }
      const segments = visibleSegments(filmReportText(noticeText));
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
          turnChildren.push(embed(seg.spec));
        }
      }

      if (message.taskId) {
        const cardId = `${base}-task`;
        const latest = !messages.slice(i + 1).some(m => m.kind === 'task_notification' && m.taskId === message.taskId);
        const development = developerMode && latest && activeProjectId && message.projectId === activeProjectId &&
          !handled && !message.notificationObsolete && message.notificationStatus === 'accepted' &&
          message.runId && message.reportId && tasks.find(t => t.id === message.taskId &&
            t.projectId === activeProjectId && t.selfDevelopment === true && t.kind === 'agent' &&
            t.status === 'completed' && t.reviewStatus === 'accepted' && !taskUnavailable(t) &&
            t.runId === message.runId && t.reportId === message.reportId &&
            t.reviewVersion === message.reviewId && (t.assignmentVersion ?? 1) === (message.assignmentVersion ?? 1));
        const filmTask = latest && tasks.find(t => t.id === message.taskId && t.filmProduction && t.projectId === activeProjectId);
        const links = new Set();
        if (latest && message.projectId === activeProjectId && !handled && !message.notificationObsolete) {
          for (const target of message.filmReviewTargets ?? []) {
            const key = filmReviewKey({taskId:message.taskId,shotId:target.shotId,sha256:target.sha256});
            const delivery=deliveredFilm.get(key);
            if(delivery && delivery.createdAt<=message.createdAt && !links.has(key)){
              const linkId=cardId+'-film-delivery-'+delivery.id;
              elements[linkId]={type:'DeliveryLink',props:{id:delivery.id,title:(delivery.accepted?'回看已认可的':'审阅')+delivery.title}};
              links.add(key); turnChildren.push(linkId); continue;
            }
            if(!filmTask)continue;
            const review = elements['film-review-' + key + '-card']?.props;
            if (!review || review.accepted || review.createdAt > message.createdAt || links.has(key)) continue;
            const linkId = cardId + '-review-' + links.size;
            elements[linkId] = {type:'FilmReviewLink', props:{taskId:review.taskId,sha256:review.sha256,...(review.shotId ? {shotId:review.shotId} : {})}};
            links.add(key);
            turnChildren.push(linkId);
          }
        }
        if (latest && !message.notificationObsolete && related.length) {
          for (const item of partitionDeliveries(related).primary) {
            if (adjacentMovie && lastCard.props.ids.includes(item.id)) continue;
            const linkId = cardId + '-delivery-' + item.id;
            elements[linkId] = {type:'DeliveryLink',props:{id:item.id,title:item.title}};
            turnChildren.push(linkId);
          }
        } else if (!links.size && !development) {
          elements[cardId] = filmTask && filmTask.id !== workflow?.taskId ? taskResultCard(filmTask, developerMode) : {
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
        // A host-only control below the report, including reports with file links.
        // Embedded cards cannot supply this node or an upgrade action.
        if (development) {
          const id = cardId + '-release';
          elements[id] = {type:'DevelopmentRelease', props:{taskId:development.id,
            disabled:!online || busy || messageLocked || loading || project.status === 'archived'}};
          turnChildren.push(id);
        }
      }

      elements[`${base}-nova`] = {
        type: 'NovaTurn',
        props: {
          timeLabel,
          status: 'completed',
          badge: handled ? '已处理' : message.notificationObsolete ? '历史任务汇报' : '任务汇报',
          canCancel: false,
        },
        children: turnChildren,
      };
      if (adjacentMovie) root.children.splice(-1,0,`${base}-nova`);
      else root.children.push(`${base}-nova`);
      continue;
    }

    const feedback = activeProjectId && project.sceneId === 'social' && message.projectId === activeProjectId
      ? message.shortVideoRef : null;
    // User bubble
    if (message.input) {
      const userId = `${base}-user`;
      if (isBoardNote(message)) workflowTurns.add(userId);
      const images=(message.images??[]).filter(image=>activeProjectId&&image.projectId===activeProjectId)
        .map(({id,name})=>({id,name}));
      const assets=(message.assets??[]).filter(file=>activeProjectId&&file.projectId===activeProjectId)
        .map(({id,name,path})=>({id,name,path}));
      elements[userId] = {
        type: 'UserTurn',
        props: {
          text: message.input,
          ...(messageLocked ? {quoteDisabled:true} : {}),
          ...(message.deliveryRef?.id && message.deliveryRef.version ?
            {feedbackId:message.deliveryRef.id} : {}),
          ...(message.filmShot && deliveredFilm.has(filmReviewKey(message.filmShot)) ?
            {feedbackId:deliveredFilm.get(filmReviewKey(message.filmShot)).id} : {}),
          ...(assets.length?{assets}:{}),
          sourceLabel: feedback ? [feedbackLabel(feedback),images.length && images.length+' 张图'].filter(Boolean).join(' · ') : assets.length ? '附件 · '+(assets.length+images.length)+' 件' : images.length ? '图片 · '+images.length+' 张' : sourceLabelOf(message.source),
          ...(images.length?{images,projectId:activeProjectId}:{}),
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
      const projected=[...byId.values()].find(item=>item.taskId===task.id && item.status==='working');
      if (!projected && task.id !== workflow?.taskId) {
        elements[taskNodeId] = taskResultCard(task, developerMode);
        turnChildren.push(taskNodeId);
      }
    }

    const linkedApprovals = approvals.filter(
      (record) => record.requestId === message.id && !record.proposal && record.operation !== 'document_proposal_decide' &&
        (record.operation !== 'image_generate' || !record.projectId || record.projectId === activeProjectId)
    );
    const imageCardIds = [];
    for (let ai = 0; ai < linkedApprovals.length; ai += 1) {
      const record = linkedApprovals[ai];
      if (deliveredOperations.has(record.id) && !(record.kind === 'approval' && record.status === 'pending')) continue;
      if (record.operation === 'image_generate') {
        if (fixedRecast) continue;
        const nodeId = `image-${record.id}`;
        elements[nodeId] = imageGenerationCard(record);
        imageCardIds.push(nodeId);
        continue;
      }
      const approvalNodeId = `${base}-approval-${ai}`;
      const awaitingApproval = record.kind === 'approval' && record.executionMode !== 'direct' && record.status === 'pending';
      const label = operationLabel(record);
      const exitCode = record.operation === 'shell' && Number.isInteger(record.exitCode) ? `退出码 ${record.exitCode}` : '';
      const readFailure = documentReadFailure(record);
      const hasReadResult = record.operation === 'document_read' && record.status === 'completed' &&
        typeof record.content === 'string' && record.content.trim().length > 0;
      elements[approvalNodeId] = {
        type: 'ApprovalCard',
        props: {
          approvalId: record.id,
          title: awaitingApproval ? `${label}待确认` : label,
          summary: record.summary || record.reason || [record.path || record.description, exitCode].filter(Boolean).join(' · '),
          status: record.status || 'unknown',
          statusLabel: awaitingApproval ? '待确认' : operationStatus(record),
          awaitingApproval,
          ...(readFailure ? { readFailure } : {}),
          ...(hasReadResult ? { readResult: {
            content: record.content,
            scope: record.readStatus ? readOperationReceipt(record) : '',
            limitation: record.limitation || '',
          } } : {}),
          diffPreview: typeof record.diff === 'string' ? record.diff.slice(0, 1200) : '',
          disabled: !awaitingApproval || busy || historyOnly || !online,
        },
        ...(awaitingApproval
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
    const hasReport = !!computerReport(message);
    if (hasReport) {
      const reportId = `${base}-computer-report`;
      elements[reportId] = {
        type: 'ComputerReport',
        props: { requestId: message.id, disabled: busy || messageLocked || !online || message.projectId !== activeProjectId },
      };
      turnChildren.push(reportId);
    }

    if (message.status === 'completed' && !failure) {
      const bodyText = message.text || message.reply || (hasReport ? '' : '本轮已完成。');
      const segments = visibleSegments(bodyText, undefined, !!feedback);
      // Only the host can attach verified players. Never trust model-supplied
      // component props, even in a valid embedded JSON block.
      const replay = segments.length === 1 && segments[0].kind === 'text'
        ? filmReply(project, message, segments[0].text, exports) : undefined;
      for (let si = 0; si < segments.length; si += 1) {
        const seg = segments[si];
        if (seg.kind === 'text') {
          const proseId = `${base}-prose-${si}`;
          elements[proseId] = replay ? {type:'FilmPlayback',props:{...replay,text:seg.text}} : {
            type: 'MarkdownProse',
            props: { text: seg.text, streaming: false },
          };
          turnChildren.push(proseId);
        } else if (seg.kind === 'spec') {
          turnChildren.push(embed(seg.spec));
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
        const streamSegments = visibleSegments(preview.text, { streaming: isLiveStream, interrupted: preview.interrupted }, !!feedback);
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
              turnChildren.push(embed(seg.spec, true));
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

      const waiting = message.status === 'waiting_network';
      if (!hasReport && (!preview || preview.interrupted || waiting)) {
        const statusId = `${base}-status`;
        elements[statusId] = {
          type: 'TurnStatus',
          props: {
            tone: failure ? 'error' : waiting ? 'info' : isRunning ? 'working' : 'interrupted',
            label: requestStatusLabel(message, failure),
            details: failure?.details || '',
          },
        };
        turnChildren.push(statusId);
      }
      if (waiting && activeProjectId && message.projectId === activeProjectId) {
        if (!historyOnly && message.networkWait?.reason === 'project_inactive') {
          const activateId = `${base}-activate`;
          elements[activateId] = {
            type:'ActionChip', props:{label:'切回此项目',disabled:busy || !online},
            on:{press:{action:'activateProject',params:{}}},
          };
          turnChildren.push(activateId);
        }
        const cancelId = `${base}-cancel-wait`;
        elements[cancelId] = {
          type:'ActionChip', props:{label:'取消等待',disabled:stopping || !online},
          on:{press:{action:'cancelRequest',params:{requestId:message.id}}},
        };
        turnChildren.push(cancelId);
      }
      if (!historyOnly && !hasReport && !message.computerSummary && message === latestRequest && canContinueProjectRequest(message, activeProjectId)) {
        const continueId = `${base}-continue`;
        elements[continueId] = {
          type: 'ActionChip',
          props: { label: '继续未完成的任务', disabled: busy || messageLocked || !online },
          on: { press: { action: 'continueRequest', params: { requestId: message.id } } },
        };
        turnChildren.push(continueId);
      }
    }

    turnChildren.push(...imageCardIds);
    const credentialNotice = arkCredentialNotice(linkedApprovals);
    if (credentialNotice) {
      const noticeId = `${base}-ark-credential`;
      elements[noticeId] = { type: 'ArkCredentialNotice', props: credentialNotice };
      turnChildren.push(noticeId);
    }

    if (message.status === 'completed' && !failure && isBoardNote(message) &&
        lastNote.get(filmReviewKey(message.filmShot)) === message) {
      const offer = feedbackRetake(workflow.production, message);
      if (offer) {
        const shortcut = base + '-retake';
        const {shotId, sha256, feedbackId} = offer;
        elements[shortcut] = {type:'RecastFeedbackAction', props:{
          shotId, sha256, feedbackId, blocked:busy || messageLocked || !online,
        }};
        turnChildren.push(shortcut);
      }
    }

    if (video && feedback && message === latestRequest && message.id && message.status === 'completed' && !failure &&
        canPlanFromFeedback(video, feedback)) {
      const shortcut = base + '-video-plan';
      elements[shortcut] = {type:'ShortVideoPlan',props:{feedbackId:message.id,blocked:busy || !online}};
      turnChildren.push(shortcut);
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

  // Keep the production reachable when its original dispatch has scrolled out of history.
  const lastMessage=messages.at(-1);
  if(activeProjectId&&lastMessage){
    for(const task of tasks){
      if(task.id===workflow?.taskId||reviewTasks.has(task.id)||!task.filmProduction||task.filmProduction.progress?.hideFromDock||task.projectId!==activeProjectId||task.closure?.status||
        task.requestId===lastMessage.id||task.id===lastMessage.taskId)continue;
      const nodeId='film-task-'+task.id;
      elements[nodeId]=taskResultCard(task,developerMode,{projectFilm:true});
      root.children.push(nodeId);
    }

    // Keep active jobs visible; carry a settled receipt through the first follow-up only.
    const turns = messages.filter(message => message.kind !== 'task_notification');
    const previousId = turns.at(-2)?.id;
    const currentId = turns.at(-1)?.id;
    const images = approvals.filter(record => record.operation === 'image_generate' && record.projectId === activeProjectId);
    const currentHasImage = images.some(record => record.requestId === currentId);
    for (const record of images) {
      if (deliveredOperations.has(record.id) || record.requestId === lastMessage.id) continue;
      // One actionable host card per image, even when a follow-up arrived.
      if(record.imagePlan&&elements['image-'+record.id])continue;
      const active = ['running', 'pending','awaiting_confirmation'].includes(record.status)||
        ['interrupted','unknown'].includes(record.status)&&record.imagePlan?.canRecover||
        record.status==='failed'&&(record.imagePlan?.draft||record.imagePlan?.canRetry);
      if (!active && (!previousId || record.requestId !== previousId || currentHasImage)) continue;
      const nodeId = `recent-image-${record.id}`;
      elements[nodeId] = imageGenerationCard(record, { repeated: true });
      root.children.push(nodeId);
    }
  }
  insertReviewsBefore(Infinity);
  if (workflow) {
    const start = root.children.findIndex(id => workflowTurns.has(id));
    elements['recast-workflow'] = {type:'RecastWorkflow', props:{}};
    root.children.splice(start < 0 ? root.children.length : start, 0, 'recast-workflow');
  }
  return root.children.length ? { root: 'stream', elements } : null;
}

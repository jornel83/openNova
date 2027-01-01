import {ReviewVideo} from './review-video.jsx';
import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { defineCatalog } from '@json-render/core';
import { defineRegistry, JSONUIProvider, Renderer } from '@json-render/react';
import { schema } from '@json-render/react/schema';
import { z } from 'zod';
import { MarkdownView } from './workbench-markdown.jsx';
import { Icon } from './icons.jsx';
import { FilmReviewContext, FilmReviewCard } from './film-review-card.jsx';
import { FilmPlayback, FilmExportActions } from './film-playback.jsx';
import { DeliveryContext, DeliveryGroupView, DeliveryLink, DeliveryPreview } from './workbench-deliveries.jsx';
import { ImagePreviewButton } from './image-preview-button.jsx';
import { ProjectImagePlan } from './project-image-plan.jsx';
import { ArkCredentialNotice } from './ark-credential-notice.jsx';
import { api } from './workbench-data.mjs';
import { errorText } from './api.mjs';
import { ComputerReport } from './computer-report.jsx';
import { developmentHistoryOnly } from './task-view.mjs';
import { useDeveloperMode } from './developer-mode.jsx';
import { DevelopmentRelease } from './development-release.jsx';
import { buildConversationSpec, filmReviewKey } from './workbench-conversation-spec.mjs';
import { resolveAestheticVideoModelField } from '../aesthetic-video-models.mjs';
import { filmEditionButton, filmEditionConfirmation } from '../film-edition-confirmation.mjs';

import {RecastStoryboardContext, RecastStoryboardSession, matchesRecastEdition} from './recast-storyboard.jsx';

const CardVisibility = createContext(null);
const CardSubmissionContext = createContext(null);
const ReportContext = createContext(null);
const ShortVideoContext = createContext(null);

function ShortVideoReview() {
  return useContext(ShortVideoContext)?.card ?? null;
}
function ShortVideoPlan({props}) {
  const video = useContext(ShortVideoContext);
  if (!video) return null;
  return <div className="wb-video-plan-action">
    <button type="button" className="wb-btn-secondary" disabled={props.blocked || video.waiting}
      onClick={()=>video.plan(props.feedbackId)}>{video.workflow.proposal?'更新修改方案':'生成修改方案'}</button>
    <small>先查看方案，确认后再改片。</small>
  </div>;
}

// The embedded card allowlist excludes this host node. Keep the model's summary
// out of the JSON renderer so its text cannot bind state or define new actions.
function ComputerReportView({ props }) {
  const { messages, onRefresh } = useContext(ReportContext);
  const message = messages?.find(row => row.id === props.requestId);
  return message && <ComputerReport key={message.id} message={message} api={api}
    onRefresh={onRefresh} disabled={props.disabled}/>;
}

function DevelopmentReleaseView({ props }) {
  const { tasks, onOpenTask, onRefresh } = useContext(ReportContext);
  const task = tasks?.find(item => item.id === props.taskId);
  return task && <DevelopmentRelease task={task} action={(name, body) => api.call(name, body)}
    disabled={props.disabled} onRefresh={onRefresh}>
    <button type="button" className="wb-btn-secondary" onClick={() => onOpenTask?.(task.id)}>查看任务详情</button>
  </DevelopmentRelease>;
}

function readHiddenCards(storageKey) {
  try {
    const ids = JSON.parse(window.localStorage.getItem(storageKey));
    return new Set(Array.isArray(ids) ? ids.filter(id => typeof id === 'string') : []);
  } catch {
    return null;
  }
}

function ConversationCardPreferences({ projectId, children }) {
  const storageKey = 'opennova.workbench.hiddenCards.' + projectId;
  const [hidden, setHidden] = useState(() => readHiddenCards(storageKey) ?? new Set());
  const localOnly = useRef(false);
  useEffect(() => {
    const refresh = event => {
      if (!localOnly.current && (!event.key || event.key === storageKey)) setHidden(readHiddenCards(storageKey) ?? new Set());
    };
    window.addEventListener('storage', refresh);
    return () => window.removeEventListener('storage', refresh);
  }, [storageKey]);
  function change(cardId, hide) {
    const latest = localOnly.current ? null : readHiddenCards(storageKey);
    const next = latest ?? new Set(hidden);
    if (hide) next.add(cardId);
    else next.delete(cardId);
    try {
      if (next.size) window.localStorage.setItem(storageKey, JSON.stringify([...next]));
      else window.localStorage.removeItem(storageKey);
      localOnly.current = false;
    } catch {
      localOnly.current = true;
    }
    setHidden(next);
  }
  return <CardVisibility.Provider value={projectId ? { hidden, change } : null}>{children}</CardVisibility.Provider>;
}

function CardVisibilityButton({ restoring = false, kind, title, onClick }) {
  const action = (restoring ? '展开' : '关闭') + kind + '卡片';
  return (
    <button type="button" className={restoring ? 'jr-card-restore' : 'jr-card-dismiss'}
      aria-label={action + '：' + title} title={action} onClick={onClick}>
      <Icon name={restoring ? 'chevron' : 'close'} width="15" height="15" />
      {restoring && action}
    </button>
  );
}

function PlanReference({projectId,file}) {
  return file.id?<ImageThumbnail projectId={projectId} imageId={file.id} name={file.name}/>:
    <WorkspaceMediaPreview projectId={projectId} path={file.path} revision={file.sha256} alt={file.name} kind="image"/>;
}

// Look up the trusted operation directly. Keep user text, visual observations
// and action bindings out of the declarative card renderer.
function renderImagePlan(record,controls){
  if(record?.operation!=='image_generate'||record.imagePlan?.version!==1||
      !controls?.projectId||record.projectId!==controls.projectId)return null;
  return <ProjectImagePlan key={JSON.stringify([record.projectId,record.id,record.status,record.finishedAt,record.imagePlan.modelRevision,record.imagePlan.planRevision,
    record.imagePlan.repairId,record.imagePlan.canRecover,record.imagePlan.canRetry,record.visualReview])}
    record={record} Reference={PlanReference} {...controls}/>;
}

export function ImageGenerationCardView({ props, dismissButton, record, controls }) {
  const context=useContext(DeliveryContext);
  const source=record??context.records?.get(props.operationId);
  return (
    <section className="wb-gen-card jr-image-generation" aria-label={props.title} data-operation-id={props.operationId}>
      <div className="wb-gen-head">
        <div className="wb-gen-title"><Icon name="image" width="15" height="15" /><span>{props.title}</span></div>
        <span className={`wb-badge wb-badge-${props.status === 'failed' ? 'danger' : props.status === 'completed' ? 'emerald' : 'neutral'}`}>{props.statusLabel}</span>
        {dismissButton}
      </div>
      <div className="wb-gen-body">
        {props.saved && props.projectId && (
          <ImageThumbnail key={JSON.stringify([props.projectId, props.operationId])}
            projectId={props.projectId} imageId={props.operationId} name={props.path.split('/').pop()} generated />
        )}
        {source?.id===props.operationId&&renderImagePlan(source,controls??context.imageControls)}
        {props.path && <p>{props.saved ? '已保存' : '目标文件'}　<code>{props.path}</code></p>}
        {props.notice && <p>{props.notice}</p>}
        <details className="jr-status-details"><summary>查看生成记录</summary><pre>{props.diagnostics}</pre></details>
      </div>
    </section>
  );
}

function FilmArtifactReview({props,delivery}) {
  const {feedbackVersions} = useContext(DeliveryContext);
  const visibility = useContext(CardVisibility);
  const key = 'film:' + filmReviewKey(props);
  const title = [props.version, props.shotId || '成片'].join(' · ');
  if (visibility?.hidden.has(key)) {
    return <CardVisibilityButton restoring kind="审阅" title={title} onClick={() => visibility.change(key, false)} />;
  }
  const dismiss = visibility && <CardVisibilityButton kind="审阅" title={title} onClick={() => visibility.change(key, true)} />;
  return <FilmReviewCard key={key} id={'film-review-player-' + filmReviewKey(props)} review={props} dismissButton={dismiss}
    readOnlyPreview={delivery?.capabilities?.preview && <DeliveryPreview item={delivery}/>}
    versionLinks={delivery?.filmExport ? <FilmExportActions item={delivery}/> :
      delivery?.previousId && <DeliveryLink props={{id:delivery.previousId,title:'回看上一版'}}/>}
    feedbackSent={delivery && (delivery.feedbackAt || feedbackVersions?.has(JSON.stringify([delivery.id,delivery.version])))}/>;
}

function RecastFeedbackAction({props}) {
  const session = useContext(RecastStoryboardContext);
  const {shotId,sha256,feedbackId,blocked} = props;
  const button = session?.retakes.button(shotId, {
    sha256,feedbackId,blocked,label:'带入意见重做 '+shotId,className:'wb-btn-primary',
  });
  if (!button) return null;
  return <section className="wb-gen-card jr-recast-feedback" aria-label={shotId+' 样片修改'}>
    <div>
      <strong>{shotId} 修改意见已保存</strong>
      <small>{session.retakes.pendingShot === shotId ? '只重做这一镜，原成片保留。无需重复提交。' : '可先核对和编辑意见。确认后只重做这一镜，原成片保留。'}</small>
    </div>
    {button}
  </section>;
}

function DeliveryGroup({props}) {
  const visibility=useContext(CardVisibility);
  return <DeliveryGroupView ids={props.ids} technicalCount={props.technicalCount} visibility={visibility} VisibilityButton={CardVisibilityButton}
    renderFilm={item => <div id={'delivery-'+item.id} tabIndex={-1}>
      <FilmArtifactReview delivery={item} props={{projectId:item.projectId,taskId:item.taskId ?? item.source.taskId,version:item.source.edition,
        shotId:item.source.shotId,sha256:item.version,createdAt:item.createdAt,accepted:!!item.accepted}}/>
    </div>}/>;
}

function FilmReviewLink({props}) {
  const visibility = useContext(CardVisibility);
  function reveal(event) {
    const key = filmReviewKey(props);
    if (visibility?.hidden.has('film:' + key)) flushSync(() => visibility.change('film:' + key, false));
    const card = document.getElementById('film-review-player-' + key);
    if (!card || !event.currentTarget.closest('.jr-stream')?.contains(card)) return;
    card.focus({preventScroll:true});
    card.scrollIntoView?.({block:'center'});
  }
  return <button className="wb-btn-secondary jr-film-review-link" type="button" onClick={reveal}>
    <Icon name="film" width="15" height="15" />审阅{props.shotId ? ' '+props.shotId+' 样片' : '成片'}
  </button>;
}

function ConversationResultCard({ props, emit }) {
  const visibility = useContext(CardVisibility);
  const image = Boolean(props.operationId);
  const kind = image ? '图片' : '任务';
  const cardId = image ? 'image:' + props.operationId : 'task:' + props.taskId;
  if (visibility?.hidden.has(cardId)) {
    if (props.repeated) return null;
    return <CardVisibilityButton restoring kind={kind} title={props.title} onClick={() => visibility.change(cardId, false)} />;
  }
  const dismissButton = visibility && <CardVisibilityButton kind={kind} title={props.title} onClick={() => visibility.change(cardId, true)} />;
  if (image) return <ImageGenerationCardView props={props} dismissButton={dismissButton} />;
  return (
    <div className="jr-task-card-row">
      <button type="button" className={`jr-task-card${props.obsolete ? ' is-obsolete' : ''}${props.filmProgress ? ' is-film-progress' : ''}`} onClick={() => emit('open')}>
        <Icon name="tasks" width="15" height="15" />
        <span className="jr-task-copy">
          <strong>{props.title}</strong>
          <small>{props.statusLabel}{props.summary ? ` · ${props.summary}` : ''}</small>
        </span>
        <Icon name="chevron" width="14" height="14" />
      </button>
      {dismissButton}
    </div>
  );
}

function safeExternalUrl(raw) {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : '';
  } catch {
    return '';
  }
}

/* ================= WORKSPACE MEDIA BLOB CACHE ================= */
const mediaUrlCache = new Map();
const MAX_CACHE_ENTRIES = 60;

// Keep URLs valid for mounted thumbnails, their open viewers and active players.
// Retain recently used previews for switching between storyboard compositions.
function trimMediaCache() {
  if (mediaUrlCache.size <= MAX_CACHE_ENTRIES) return;
  for (const [key, entry] of mediaUrlCache) {
    if (entry.readers) continue;
    mediaUrlCache.delete(key);
    entry.promise.then(url => URL.revokeObjectURL(url), () => {});
    if (mediaUrlCache.size <= MAX_CACHE_ENTRIES) break;
  }
}

export function useWorkspaceMediaUrl(projectId, relPath, revision) {
  const key = projectId && relPath ? JSON.stringify([projectId, relPath, revision]) : null;
  const [state, setState] = useState(null);

  useEffect(() => {
    if (!key) return;
    let entry = mediaUrlCache.get(key);
    if (entry) {
      mediaUrlCache.delete(key);
    } else {
      entry = {
        readers: 0,
        promise: api.call('project-media-preview', {projectId, path:relPath,
          ...(/^[0-9a-f]{64}$/.test(revision) && {expectedSha256:revision}),
        }).then(blob => URL.createObjectURL(blob)),
      };
    }
    mediaUrlCache.set(key, entry);
    entry.readers++;
    trimMediaCache();
    let mounted = true;
    entry.promise.then(
      url => { if (mounted) setState({ key, url, loading: false, error: false }); },
      () => {
        if (mediaUrlCache.get(key) === entry) mediaUrlCache.delete(key);
        if (mounted) setState({ key, url: '', loading: false, error: true });
      }
    );
    return () => {
      mounted = false;
      entry.readers--;
      trimMediaCache();
    };
  }, [key, projectId, relPath]);

  return state && state.key === key ? state : { url: '', loading: Boolean(key), error: false };
}

function isVideoPath(path, explicitKind) {
  if (explicitKind === 'video') return true;
  if (explicitKind === 'image') return false;
  return /\.(mp4|m4v|mov|webm)$/i.test(String(path || ''));
}

function ImageThumbnail({projectId,imageId,name,generated=false}) {
  const item=useRef(null);
  const [visible,setVisible]=useState(false),[url,setUrl]=useState(''),[error,setError]=useState('');
  useEffect(()=>{
    if(typeof IntersectionObserver==='undefined'){setVisible(true);return;}
    const observer=new IntersectionObserver(entries=>{
      if(entries.some(e=>e.isIntersecting)){setVisible(true);observer.disconnect();}
    },{rootMargin:'120px'});
    observer.observe(item.current);
    return ()=>observer.disconnect();
  },[]);
  useEffect(()=>{
    if(!visible)return;
    let active=true,localUrl;
    const read = generated
      ? api.call('image-preview', {projectId,operationId:imageId})
      : api.call('project-chat-image-preview', {projectId,id:imageId});
    read.then(blob=>{
      if(active){localUrl=URL.createObjectURL(blob);setUrl(localUrl);}
    }).catch(e=>{if(active)setError(errorText(e));});
    return ()=>{active=false;if(localUrl)URL.revokeObjectURL(localUrl);};
  },[visible,projectId,imageId,generated]);
  return <div ref={item} className={generated?'jr-chat-image jr-output-image':'jr-chat-image'}>
    <ImagePreviewButton src={url} title={name} label={(generated?'放大生成图片 ':'查看参考图 ')+name}
      placeholder={<span>{error?'图片读取失败':generated?'正在加载图片…':name}</span>}/>
    {generated&&error&&<p role="status">{error}</p>}
  </div>;
}

function WorkspaceMediaPreview({ projectId, path, revision, kind, alt, imgStyle, videoRef, imageLabel }) {
  const { url, loading, error } = useWorkspaceMediaUrl(projectId, path, revision);
  if (!path) return <small className="jr-media-placeholder">未指定文件</small>;
  if (loading) return <div className="jr-media-shimmer" aria-label="加载媒体中" />;
  if (error || !url) return <small className="jr-media-placeholder">{path.split('/').pop()}</small>;
  if (isVideoPath(path, kind)) {
    return <ReviewVideo videoRef={videoRef} src={url} label={alt || path}/>;
  }
  return <ImagePreviewButton className="jr-gallery-image" src={url} title={alt || path} label={imageLabel} imgStyle={imgStyle}/>;
}

const mediaItemSchema = z.object({
  label: z.string(),
  path: z.string().optional(),
  pairPaths: z.array(z.string()).max(2).optional(),
  caption: z.string().optional(),
  kind: z.enum(['image', 'video']).optional(),
  aspectRatio: z.enum(['portrait', 'landscape', 'square']).optional(),
});

const formFieldSchema = z.object({
  key: z.string(),
  label: z.string(),
  kind: z.enum(['select', 'segmented', 'text', 'textarea', 'switch']).optional(),
  options: z.array(z.string()).optional(),
  optionsSource: z.literal('aestheticVideoModels').optional(),
  defaultValue: z.union([z.string(), z.boolean()]).optional(),
  affectsStoryboard: z.boolean().optional(),
  storyboardRevisionOptions: z.array(z.string()).optional(),
  placeholder: z.string().optional(),
});

export const conversationCatalog = defineCatalog(schema, {
  components: {
    ConversationStream: {
      props: z.object({}),
      description: 'Root container for the project conversation stream',
    },
    ShortVideoReview: {props:z.object({}),description:'Native review of the current project video'},
    ShortVideoPlan: {props:z.object({feedbackId:z.string(),blocked:z.boolean()}),description:'Draft a plan from a completed project discussion'},
    RecastWorkflow: {props:z.object({}), description:'Native storyboard and its production controls'},
    RecastFeedbackAction: {
      props:z.object({shotId:z.string(),sha256:z.string(),feedbackId:z.string(),blocked:z.boolean()}),
      description:'Open a native confirmation dialog for this saved shot note',
    },
    ProjectIntroCard: {
      props: z.object({
        title: z.string(),
        sceneLabel: z.string(),
        goal: z.string(),
      }),
      description: 'Initial project card shown before messages arrive',
    },
    UserTurn: {
      props: z.object({
        text: z.string(),
        quoteDisabled: z.boolean().optional(),
        projectId: z.string().optional(),
        images: z.array(z.object({id:z.string(),name:z.string()})).optional(),
        assets: z.array(z.object({id:z.string(),name:z.string(),path:z.string()})).optional(),
        feedbackId: z.string().optional(),
        sourceLabel: z.string().optional(),
        timeLabel: z.string().optional(),
      }),
      events: ['quote'],
      description: 'User message bubble in the conversation stream',
    },
    NovaTurn: {
      props: z.object({
        timeLabel: z.string().optional(),
        status: z.string().optional(),
        badge: z.string().optional(),
        canCancel: z.boolean().optional(),
      }),
      events: ['cancel'],
      description: 'Nova assistant response container',
    },
    MarkdownProse: {
      props: z.object({
        text: z.string(),
        streaming: z.boolean().optional(),
      }),
      description: 'Formatted prose and code block inside a Nova turn',
    },
    ComputerReport: {
      props: z.object({ requestId: z.string(), disabled: z.boolean() }),
      description: 'Local computer operation status, receipts and recovery actions',
    },
    DevelopmentRelease: {
      props: z.object({ taskId: z.string(), disabled: z.boolean() }),
      description: 'Native release controls for a verified self-development report',
    },
    TurnStatus: {
      props: z.object({
        tone: z.enum(['working', 'interrupted', 'error', 'info']),
        label: z.string(),
        details: z.string().optional(),
      }),
      description: 'Live progress, warning, or diagnostic status line',
    },
    CardSkeleton: {
      props: z.object({
        label: z.string(),
      }),
      description: 'Streaming placeholder while a json-render card is being generated',
    },
    QuickActions: {
      props: z.object({}),
      description: 'Horizontal group of interactive action buttons',
    },
    ActionChip: {
      props: z.object({
        label: z.string(),
        _draftAction: z.boolean().optional(),
        variant: z.enum(['primary', 'secondary', 'ghost', 'danger']).optional(),
        disabled: z.boolean().optional(),
      }),
      events: ['press'],
      description: 'Interactive action button inside a conversation card',
    },
    DeliveryGroup: {props:z.object({ids:z.array(z.string()),technicalCount:z.number().int().nonnegative().optional()}),description:'Verified delivery versions grouped by their original request'},
    DeliveryLink: {props:z.object({id:z.string(),title:z.string().optional()}),description:'Return to a delivered version'},
    FilmPlayback: {
      props: z.object({id:z.string(),text:z.string(),links:z.array(z.object({id:z.string(),path:z.string()}))}),
      description: 'Replay a verified project film in a completed reply',
    },
    FilmReviewLink: {
      props: z.object({taskId:z.string(), shotId:z.string().optional(), sha256:z.string()}),
      description: 'Jump to the matching review in this conversation',
    },
    FilmArtifactReview: {
      props: z.object({
        taskId:z.string(), projectId:z.string(), version:z.string(), shotId:z.string().optional(),
        sha256:z.string(), createdAt:z.number(), accepted:z.boolean(),
      }),
      description: 'Review a verified project film artifact',
    },
    TaskResultCard: {
      props: z.object({
        taskId: z.string(),
        title: z.string(),
        statusLabel: z.string(),
        summary: z.string().optional(),
        obsolete: z.boolean().optional(),
        filmProgress: z.boolean().optional(),
        repeated: z.boolean().optional(),
      }),
      events: ['open'],
      description: 'Clickable card linking to a background task',
    },
    SourceList: {
      props: z.object({
        items: z.array(
          z.object({
            title: z.string(),
            url: z.string(),
            domain: z.string().optional(),
          })
        ),
      }),
      description: 'Reference source links attached to a response',
    },
    ArkCredentialNotice: {
      props: z.object({ title: z.string(), summary: z.string() }),
      description: 'Open the media settings for a failed Ark credential check',
    },
    ImageGenerationCard: {
      props: z.object({
        operationId: z.string(),
        projectId: z.string().optional(),
        title: z.string(),
        status: z.string(),
        statusLabel: z.string(),
        path: z.string().optional(),
        saved: z.boolean().optional(),
        repeated: z.boolean().optional(),
        notice: z.string().optional(),
        diagnostics: z.string(),
      }),
      description: 'Current status and provider receipt for one image operation',
    },
    ApprovalCard: {
      props: z.object({
        approvalId: z.string(),
        title: z.string(),
        summary: z.string(),
        status: z.string(),
        statusLabel: z.string(),
        awaitingApproval: z.boolean(),
        readFailure: z.string().optional(),
        readResult: z.object({ content: z.string(), scope: z.string(), limitation: z.string() }).optional(),
        diffPreview: z.string().optional(),
        disabled: z.boolean().optional(),
      }),
      events: ['approve', 'reject'],
      description: 'Operation receipt with controls for pending manual approvals',
    },
    StructuredCard: {
      props: z.object({
        title: z.string(),
        subtitle: z.string().optional(),
        badge: z.string().optional(),
        badgeTone: z.enum(['neutral', 'amber', 'emerald', 'cyan']).optional(),
        items: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
      }),
      description: 'Declarative structured summary card rendered via json-render',
    },
    MediaGallery: {
      props: z.object({
        title: z.string().optional(),
        badge: z.string().optional(),
        badgeTone: z.enum(['neutral', 'amber', 'emerald', 'cyan']).optional(),
        collapsible: z.boolean().optional(),
        defaultOpen: z.boolean().optional(),
        columns: z.number().min(1).max(4).optional(),
        items: z.array(mediaItemSchema),
        footnote: z.string().optional(),
        _projectId: z.string().optional(),
        _settled: z.boolean().optional(),
        _disabled: z.boolean().optional(),
      }),
      description: 'Workspace media gallery or storyboard comparison grid',
    },
    InteractiveFormCard: {
      props: z.object({
        title: z.string(),
        badge: z.string().optional(),
        badgeTone: z.enum(['neutral', 'amber', 'emerald', 'cyan']).optional(),
        description: z.string().optional(),
        previewItems: z.array(mediaItemSchema.extend({ composedPath: z.string().optional() })).optional(),
        fields: z.array(formFieldSchema),
        filmEdition: z.object({version:z.string(),generateShots:z.array(z.string()),timelineSha256:z.string()}).optional(),
        submitLabel: z.string().optional(),
        submitPrefix: z.string().optional(),
        _cardId: z.string().optional(),
        _projectId: z.string().optional(),
        _settled: z.boolean().optional(),
        _disabled: z.boolean().optional(),
      }),
      description: 'Interactive parameter confirmation form that sends structured user choices back to Nova',
    },
    VideoReviewCard: {
      props: z.object({
        title: z.string(),
        badge: z.string().optional(),
        badgeTone: z.enum(['neutral', 'amber', 'emerald', 'cyan']).optional(),
        videoPath: z.string(),
        providerLabel: z.string().optional(),
        summary: z.string().optional(),
        segments: z
          .array(
            z.object({
              start: z.number(),
              end: z.number(),
              label: z.string(),
              note: z.string().optional(),
            })
          )
          .optional(),
        approveLabel: z.string().optional(),
        approvePrompt: z.string().optional(),
        _cardId: z.string().optional(),
        _projectId: z.string().optional(),
        _settled: z.boolean().optional(),
        _disabled: z.boolean().optional(),
      }),
      description: 'Interactive video playback and timestamped segment review card',
    },
  },
  actions: {
    openTask: { params: z.object({ taskId: z.string() }), description: 'Open linked task details' },
    sendPrompt: { params: z.object({ text: z.string() }), description: 'Send a prompt message in the current project' },
    fillDraft: { params: z.object({ text: z.string() }), description: 'Populate the project composer draft' },
    cancelRequest: { params: z.object({ requestId: z.string() }), description: 'Cancel an active Nova response' },
    activateProject: { params: z.object({}), description: 'Select the project for a waiting request' },
    continueRequest: { params: z.object({ requestId: z.string() }), description: 'Continue the latest timed-out project request' },
    approveOperation: { params: z.object({ approvalId: z.string() }), description: 'Approve a pending operation' },
    rejectOperation: { params: z.object({ approvalId: z.string() }), description: 'Reject a pending operation' },
  },
});

const storyboardFraming = new Map([
  ['取景偏上', { objectFit: 'cover', transform: 'scale(1.12)', transformOrigin: '50% 15%' }],
  ['取景偏下', { objectFit: 'cover', transform: 'scale(1.12)', transformOrigin: '50% 85%' }],
  ['保留原图完整构图', { objectFit: 'contain' }],
  ['头肩近景', { objectFit: 'cover', objectPosition: '50% 25%', transform: 'scale(1.35)', transformOrigin: '50% 25%' }],
]);

function isStackedPair(item) {
  return Array.isArray(item.pairPaths) && item.pairPaths.length === 2;
}

function afterImageOnTop(order) {
  return order === '后状态在上' || order === '上后下前';
}

function MediaGrid({ items = [], projectId, columns = 3, storyboard = false, orderOverride, framingOverride, layoutChanged }) {
  const imageStyle = storyboardFraming.get(framingOverride);
  const afterFirst = afterImageOnTop(orderOverride);

  return (
    <div className={storyboard ? 'jr-media-grid jr-storyboard-grid' : 'jr-media-grid'} style={{ '--jr-cols': Math.min(Math.max(columns || items.length || 1, 1), 4) }}>
      {items.map((item, idx) => {
        const composedPath = storyboard && !layoutChanged?.(item) ? item.composedPath : undefined;
        const pair = !composedPath && isStackedPair(item)
          ? afterFirst
            ? [item.pairPaths[1], item.pairPaths[0]]
            : item.pairPaths
          : null;
        const aspect = item.aspectRatio || (!isStackedPair(item) && isVideoPath(item.path, item.kind) ? 'landscape' : 'portrait');
        return (
          <figure className="jr-media-item" key={`${item.label}-${idx}`}>
            <div className={`jr-media-frame is-${aspect}${pair ? ' is-pair' : ''}`}>
              {pair ? (
                pair.map((p, pIdx) => (
                  <div className="jr-pair-half" key={`${p}-${pIdx}`}>
                    <WorkspaceMediaPreview projectId={projectId} path={p} kind="image" alt={item.label} imageLabel={'放大 '+item.label+(pIdx===0?' 上图':' 下图')} />
                  </div>
                ))
              ) : (
                <WorkspaceMediaPreview
                  key={composedPath || item.path}
                  projectId={projectId}
                  path={composedPath || item.path}
                  kind={composedPath ? 'image' : item.kind}
                  alt={item.label}
                  imgStyle={composedPath ? undefined : imageStyle}
                />
              )}
            </div>
            <figcaption className="jr-media-cap">
              <strong>{item.label}</strong>
              {item.caption && <small>{item.caption}</small>}
            </figcaption>
          </figure>
        );
      })}
    </div>
  );
}

// Older cards marked these approval choices and their edit alternatives alike.
// Only waive review for an unambiguous acceptance of the existing drawing.
const legacyStoryboardApprovals = new Set([
  '确认本版方案', '确认当前方案', '确认本轮修订', '确认本版方案，保留已注明待核项',
  '同意保持前状态外观，仅用自然微动作区分，不演绎恢复进度', '同意本版暂不移植白线',
]);

function requestsStoryboardRevision(field, value, previous) {
  if (value === previous) return false;
  const isChoice = Array.isArray(field.options) && field.options.includes(value);
  if (isChoice && Array.isArray(field.storyboardRevisionOptions)) return field.storyboardRevisionOptions.includes(value);
  if (field.affectsStoryboard !== true) return false;
  return !(isChoice && ['待确认', '待审阅'].includes(previous) && legacyStoryboardApprovals.has(value));
}

// Remount only the editor whose inputs or submission target changed. Ignore
// transient flags and object property order when a snapshot is refreshed.
function cardVersion(inputs) {
  return JSON.stringify(inputs, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
}

function matchesSubmission(record, submission) {
  return record?.id === submission.id && record.source === 'web' && record.input === submission.text &&
    (record.projectId == null || record.projectId === submission.expectedProject.projectId) &&
    (record.entryProject?.projectId ?? record.projectId) === submission.expectedProject.projectId &&
    (record.entryProject?.revision == null || record.entryProject.revision === submission.expectedProject.revision);
}

// A later turn retires a card but does not prove that this submission was accepted.
// Keep an uncertain request frozen, including the edited fields, across navigation.
function useCardSubmission(props, version) {
  const { onSendPrompt, drafts, messages, onRefresh } = useContext(CardSubmissionContext);
  const key = JSON.stringify([props._projectId, 'interactive', props._cardId, version]);
  const [saved] = useState(() => drafts?.get(key));
  const [state, setState] = useState(() => saved?.submission ? {status:'checking', entry:saved} : {});
  const sending = useRef(false);
  const {status, entry} = state;
  const accepted = status === 'accepted';
  const uncertain = Boolean(entry);
  const pending = status === 'submitting';
  const locked = accepted || (props._settled && !uncertain && !pending);
  const disabled = props._disabled || locked || uncertain || pending;

  useEffect(() => {
    if (status !== 'checking') return;
    let stopped = false;
    api.call('result', {id:entry.requestId}).then(record => {
      if (stopped) return;
      if (!matchesSubmission(record, entry.submission)) {
        setState({status:'unknown', entry, error:'回执与本次提交不符，请核对项目记录。'});
        return;
      }
      if (drafts?.get(key) === entry) drafts.delete(key);
      setState({status:'accepted'});
      onRefresh?.();
    }, error => {
      if (stopped) return;
      setState({status:error.code === 'unknown_id' ? 'missing' : 'unknown', entry});
    });
    return () => { stopped = true; };
  }, [status, entry, key, drafts, onRefresh]);

  useEffect(() => {
    if (!entry || !messages?.some(message => matchesSubmission(message, entry.submission))) return;
    if (drafts?.get(key) === entry) drafts.delete(key);
    setState({status:'accepted'});
  }, [messages, entry, key, drafts]);

  async function submit(text, draft, retry) {
    if (sending.current || props._disabled || props._settled || (disabled && !retry)) return;
    sending.current = true;
    setState({status:'submitting'});
    try {
      const response = onSendPrompt?.(text, {key, draft, retry});
      const result = response?.then ? await response : response;
      if (result?.status === 'unknown' && result.entry?.submission) setState({status:'checking', entry:result.entry});
      else if (result?.status === 'accepted') setState(result);
      else setState({status:'rejected', error:result?.error || '未能提交，请重试。'});
    } catch (error) {
      setState({status:'rejected', error:errorText(error)});
    } finally {
      sending.current = false;
    }
  }

  const badge = pending ? '提交中…' : uncertain ? '提交结果待核对' :
    status === 'rejected' ? '提交失败' : props._settled && !accepted ? '已结束' : null;
  const notice = (retryBlocked = false) => uncertain ? <div role="status" className="wb-card-actions">
    {status === 'checking' ? '正在查询回执…' : <>
      <span>{state.error || (status === 'missing' ? '暂未找到回执。' : '暂时无法确认是否已受理。')}</span>
      <button type="button" className="wb-btn-secondary" onClick={() => setState({status:'checking', entry})}>查询回执</button>
      {status === 'missing' && !props._settled &&
        <button type="button" className="wb-btn-secondary" disabled={props._disabled || retryBlocked}
          onClick={() => submit(entry.submission.text, entry.draft, entry)}>重试原请求</button>}
    </>}
  </div> : state.error && <p role="alert" className="wb-error">{state.error}</p>;
  return {submit, disabled, locked, accepted, badge, notice, draft:saved?.draft};
}

function InteractiveFormCardView({ props, children, version }) {
  const recast = useContext(RecastStoryboardContext);
  const card = useCardSubmission(props, version);
  const originalFields = Array.isArray(props.fields) ? props.fields : [];
  const fields = originalFields.map((field) => resolveAestheticVideoModelField(field, { settled: props._settled }));
  const [initialValues] = useState(() => {
    const init = {};
    for (const f of fields) {
      if (f.defaultValue !== undefined) init[f.key] = f.defaultValue;
      else if (f.kind === 'switch') init[f.key] = false;
      else if (Array.isArray(f.options) && f.options.length) init[f.key] = f.options[0];
      else init[f.key] = '';
    }
    return init;
  });
  const [values, setValues] = useState(card.draft ?? initialValues);
  const previewItems = props.previewItems || [];
  // Chat templates may describe an edition, but only the native storyboard
  // can authorize a cloud provider. Keep the legacy confirmation local.
  const edition = props.filmEdition;
  const editionConfirmation = filmEditionConfirmation(edition && {
    version:edition.version, generateShots:edition.generateShots, timelineSha256:edition.timelineSha256,
  });
  const orderChanged = afterImageOnTop(values.order) !== afterImageOnTop(initialValues.order);
  const framingChanged = storyboardFraming.get(values.framing) !== storyboardFraming.get(initialValues.framing);
  function layoutChanged(item) {
    if (isStackedPair(item)) return orderChanged;
    return framingChanged && Boolean(item.path) && !isVideoPath(item.path, item.kind);
  }
  const pictureFieldChanged = (field) => requestsStoryboardRevision(field, values[field.key], initialValues[field.key]);
  const needsReview = previewItems.some((item) => item.composedPath) && (previewItems.some(layoutChanged) || fields.some(pictureFieldChanged));
  const localEdition = matchesRecastEdition(recast?.board, props.filmEdition);
  const editionBlocked = Boolean(props.filmEdition && !needsReview && (localEdition || recast?.checking));
  const locked = card.locked;
  const disabled = Boolean(card.disabled || (props.filmEdition && !editionConfirmation));
  const tone = needsReview || card.badge ? 'amber' : card.accepted ? 'emerald' : props.badgeTone || 'amber';
  const badgeText = card.badge || (needsReview ? (locked ? '已提交复核' : '待重新复核') : locked ? '已提交确认' : props.badge || '待确认');

  function updateField(key, val) {
    setValues((prev) => ({ ...prev, [key]: val }));
  }

  function handleSubmit(e) {
    e.preventDefault();
    if (disabled || editionBlocked) return;
    const prefix = needsReview
      ? `请按以下设置更新「${props.title}」的分镜图，重新看图复核后交给我确认制作`
      : (editionConfirmation || props.submitPrefix || `已确认「${props.title}」参数`).trim();
    const lines = fields
      .map((f) => {
        const rawVal = values[f.key];
        const formatted = typeof rawVal === 'boolean' ? (rawVal ? '开启' : '关闭') : String(rawVal ?? '').trim();
        if (!formatted) return needsReview && pictureFieldChanged(f) ? `- ${f.label}：（已清空）` : null;
        return `- ${f.label}：${formatted}`;
      })
      .filter(Boolean);
    const separator = /[:：]$/.test(prefix) ? '' : '：';
    const prompt = lines.length ? `${prefix}${separator}\n${lines.join('\n')}` : prefix;
    void card.submit(prompt, values);
  }

  if (localEdition && !props._settled && !fields.length) return null;
  return (
    <form className="wb-gen-card jr-form-card" onSubmit={handleSubmit}>
      <div className="wb-gen-head">
        <div className="wb-gen-title">
          <Icon name="film" width="16" height="16" />
          <span>{props.title}</span>
        </div>
        <span className={`wb-badge wb-badge-${tone}`}>{badgeText}</span>
      </div>
      <div className="wb-gen-body">
        {props.description && <p className="jr-card-desc">{props.description}</p>}
        {editionConfirmation && <p className="jr-card-desc">{editionConfirmation.split('（').at(0)}</p>}
        {!!previewItems.length && (
          <MediaGrid
            storyboard
            items={previewItems}
            projectId={props._projectId}
            columns={Math.min(previewItems.length, 3)}
            orderOverride={values.order}
            framingOverride={values.framing}
            layoutChanged={layoutChanged}
          />
        )}
        {needsReview && <p className="jr-card-desc" role="status">当前修改需重新出图复核。</p>}
        <div className="wb-form-row-2 jr-form-grid">
          {fields.map((f) => {
            const kind = f.kind || (Array.isArray(f.options) && f.options.length ? 'select' : 'text');
            const fullWidth = kind === 'textarea' || kind === 'text' || kind === 'segmented';
            return (
              <label key={f.key} className="wb-field-label" style={fullWidth ? { gridColumn: '1 / -1' } : undefined}>
                <span>{f.label}</span>
                {kind === 'select' && Array.isArray(f.options) ? (
                  <select
                    className="wb-field-control"
                    disabled={disabled}
                    value={String(values[f.key] ?? '')}
                    onChange={(e) => updateField(f.key, e.target.value)}
                  >
                    {f.options.map((opt) => (
                      <option key={opt} value={opt}>{opt}</option>
                    ))}
                  </select>
                ) : kind === 'segmented' && Array.isArray(f.options) ? (
                  <div className="jr-segmented" role="group" aria-label={f.label}>
                    {f.options.map((opt) => (
                      <button
                        key={opt}
                        type="button"
                        disabled={disabled}
                        aria-pressed={values[f.key] === opt}
                        onClick={() => updateField(f.key, opt)}
                      >
                        {opt}
                      </button>
                    ))}
                  </div>
                ) : kind === 'textarea' ? (
                  <textarea
                    className="wb-field-control"
                    rows={2}
                    disabled={disabled}
                    placeholder={f.placeholder || ''}
                    value={String(values[f.key] ?? '')}
                    onChange={(e) => updateField(f.key, e.target.value)}
                  />
                ) : kind === 'switch' ? (
                  <label className="rc-auth-pill" style={{ width: 'fit-content' }}>
                    <input
                      type="checkbox"
                      disabled={disabled}
                      checked={Boolean(values[f.key])}
                      onChange={(e) => updateField(f.key, e.target.checked)}
                    />
                    <span>{values[f.key] ? '已开启' : '关闭'}</span>
                  </label>
                ) : (
                  <input
                    className="wb-field-control"
                    type="text"
                    disabled={disabled}
                    placeholder={f.placeholder || ''}
                    value={String(values[f.key] ?? '')}
                    onChange={(e) => updateField(f.key, e.target.value)}
                  />
                )}
              </label>
            );
          })}
        </div>
        {children}
        {card.notice(editionBlocked)}
        {!locked && (!localEdition || needsReview) && (
          <div className="wb-card-actions">
            <button type="submit" className="wb-btn-primary" disabled={disabled || editionBlocked}>
              {needsReview ? '提交变更并复核' : props.filmEdition ? filmEditionButton : props.submitLabel || '确认参数并继续'}
            </button>
          </div>
        )}
      </div>
    </form>
  );
}

function VideoReviewCardView({ props, children, version }) {
  const card = useCardSubmission(props, version);
  const videoRef = useRef(null);
  const segments = Array.isArray(props.segments) ? props.segments : [];
  const [selectedIdx, setSelectedIdx] = useState(card.draft?.selectedIdx ?? 0);
  const [noteInput, setNoteInput] = useState(card.draft?.noteInput ?? '');
  const [notes, setNotes] = useState(card.draft?.notes ?? []);
  const {locked, disabled} = card;
  const tone = card.badge ? 'amber' : card.accepted ? 'emerald' : props.badgeTone || 'cyan';

  function selectSegment(idx) {
    setSelectedIdx(idx);
    const seg = segments[idx];
    if (seg && videoRef.current && Number.isFinite(seg.start)) {
      try {
        videoRef.current.currentTime = seg.start;
      } catch {}
    }
  }

  function addSegmentNote() {
    const clean = noteInput.trim();
    if (!clean) return;
    const seg = segments[selectedIdx];
    const prefix = seg ? `${seg.start.toFixed(2)}–${seg.end.toFixed(2)} 秒（${seg.label}）` : '整体意见';
    setNotes((prev) => [...prev, `${prefix}：${clean}`]);
    setNoteInput('');
  }

  function submitNotes() {
    if (disabled) return;
    const allNotes = [...notes];
    if (noteInput.trim()) {
      const seg = segments[selectedIdx];
      const prefix = seg ? `${seg.start.toFixed(2)}–${seg.end.toFixed(2)} 秒（${seg.label}）` : '整体意见';
      allNotes.push(`${prefix}：${noteInput.trim()}`);
    }
    if (!allNotes.length) return;
    void card.submit(`针对「${props.title}」的修改意见：\n${allNotes.map((n) => `- ${n}`).join('\n')}`,
      {selectedIdx, noteInput, notes});
  }

  function approveVideo() {
    if (disabled) return;
    void card.submit(`「${props.title}」：${props.approveLabel || '认可这版样片'}`, {selectedIdx, noteInput, notes});
  }

  return (
    <div className="wb-gen-card jr-video-review">
      <div className="wb-gen-head">
        <div className="wb-gen-title">
          <Icon name="play" width="16" height="16" />
          <span>{props.title}</span>
        </div>
        <span className={`wb-badge wb-badge-${tone}`}>
          {card.badge || (locked ? '已审阅' : props.badge || props.providerLabel || '待审阅')}
        </span>
      </div>
      <div className="wb-gen-body">
        {props.summary && <p className="jr-card-desc">{props.summary}</p>}
        <div className="jr-video-stage">
          <WorkspaceMediaPreview
            projectId={props._projectId}
            path={props.videoPath}
            kind="video"
            alt={props.title}
            videoRef={videoRef}
          />
        </div>
        {!!segments.length && (
          <div className="rc-timeline-pills" aria-label="视频分段定位">
            {segments.map((seg, idx) => (
              <button
                key={`${seg.label}-${idx}`}
                type="button"
                className="rc-seg-pill"
                disabled={disabled && !locked}
                aria-pressed={selectedIdx === idx}
                onClick={() => selectSegment(idx)}
              >
                {seg.start.toFixed(2)}–{seg.end.toFixed(2)} 秒 {seg.label}
              </button>
            ))}
          </div>
        )}
        {!locked && (
          <div className="jr-review-notes">
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="wb-field-control"
                type="text"
                disabled={disabled}
                value={noteInput}
                placeholder={segments[selectedIdx] ? `针对「${segments[selectedIdx].label}」输入修改意见…` : '输入审片修改意见…'}
                onChange={(e) => setNoteInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    addSegmentNote();
                  }
                }}
              />
              <button type="button" className="wb-btn-secondary" disabled={disabled || !noteInput.trim()} onClick={addSegmentNote}>
                添加批注
              </button>
            </div>
            {!!notes.length && (
              <div className="jr-note-list">
                {notes.map((n, i) => (
                  <div key={i} className="jr-note-item">
                    <span>{n}</span>
                    <button type="button" disabled={disabled} onClick={() => setNotes((prev) => prev.filter((_, idx) => idx !== i))} aria-label="删除批注">×</button>
                  </div>
                ))}
              </div>
            )}
            {card.notice()}
            <div className="wb-card-actions">
              <button type="button" className="wb-btn-primary" disabled={disabled} onClick={approveVideo}>
                {props.approveLabel || '认可这版样片'}
              </button>
              {(notes.length > 0 || noteInput.trim().length > 0) && (
                <button type="button" className="wb-btn-secondary" disabled={disabled} onClick={submitNotes}>
                  提交修改意见（{notes.length + (noteInput.trim() ? 1 : 0)}）
                </button>
              )}
            </div>
          </div>
        )}
        {children}
      </div>
    </div>
  );
}

const { registry } = defineRegistry(conversationCatalog, {
  components: {
    ConversationStream: ({ children }) => <div className="jr-stream">{children}</div>,
    RecastWorkflow: () => useContext(RecastStoryboardContext)?.workflow ?? null,
    ShortVideoReview, ShortVideoPlan,
    RecastFeedbackAction,
    ProjectIntroCard: ({ props, children }) => (
      <div className="wb-gen-card">
        <div className="wb-gen-head">
          <div className="wb-gen-title">
            <Icon name="folder" width="17" height="17" />
            <span>{props.title}</span>
          </div>
          <span className="wb-badge wb-badge-neutral">{props.sceneLabel}</span>
        </div>
        <div className="wb-gen-body">
          <p style={{ margin: 0, color: 'var(--ink-secondary)', whiteSpace: 'pre-wrap' }}>{props.goal}</p>
          {children}
        </div>
      </div>
    ),
    UserTurn: ({ props, emit }) => (
      <div className="jr-user-wrap">
        <div className="wb-turn-user">
          {props.images?.length>0&&<div className="jr-chat-images">
            {props.images.map(image=><ImageThumbnail key={JSON.stringify([props.projectId,image.id])}
              projectId={props.projectId} imageId={image.id} name={image.name}/>)}
          </div>}
          {props.assets?.map(file=><div className="jr-user-file" key={file.id} title={file.path}>
            <Icon name="file" width="16" height="16"/><span>{file.name}</span>
          </div>)}
          <div className="jr-user-text">{props.text}</div>
          {props.feedbackId && <DeliveryLink props={{id:props.feedbackId,title:"回看反馈对象"}}/>}
          <div className="jr-turn-meta">
            <span>{[props.sourceLabel, props.timeLabel].filter(Boolean).join(' · ')}</span>
            <button type="button" className="jr-meta-btn" title="填入输入框重新编辑" disabled={props.quoteDisabled} onClick={() => emit('quote')}>
              {props.images?.length||props.assets?.length?'复用文字':'复用'}
            </button>
          </div>
        </div>
      </div>
    ),
    NovaTurn: ({ props, children }) => (
      <div className="wb-turn-nova" data-status={props.status || 'completed'}>
        <div className="wb-nova-speaker">
          <span className={`wb-nova-dot${['queued', 'running', 'streaming'].includes(props.status) ? ' is-live' : ''}`} />
          <span>Nova</span>
          {props.badge && <span className="wb-badge wb-badge-neutral jr-speaker-badge">{props.badge}</span>}
          {props.timeLabel && <span className="jr-speaker-time">{props.timeLabel}</span>}
        </div>
        <div className="jr-nova-body">{children}</div>
      </div>
    ),
    MarkdownProse: ({ props }) => <MarkdownView text={props.text} streaming={!!props.streaming} />,
    ComputerReport: ComputerReportView,
    DevelopmentRelease: DevelopmentReleaseView,
    TurnStatus: ({ props }) => (
      <div className={`jr-status jr-status-${props.tone}`} role="status">
        <div className="jr-status-line">
          {props.tone === 'working' && <span className="jr-pulse-dot" aria-hidden="true" />}
          <span>{props.label}</span>
        </div>
        {props.details && (
          <details className="jr-status-details">
            <summary>查看错误详情</summary>
            <pre>{props.details}</pre>
          </details>
        )}
      </div>
    ),
    CardSkeleton: ({ props }) => (
      <div className="wb-gen-card jr-skeleton-card" role="status" aria-busy="true">
        <div className="jr-skeleton-head">
          <span className="jr-pulse-dot" aria-hidden="true" />
          <span>{props.label}</span>
        </div>
        <div className="jr-skeleton-bars" aria-hidden="true">
          <span />
          <span />
        </div>
      </div>
    ),
    QuickActions: ({ children }) => <div className="jr-quick-actions">{children}</div>,
    ActionChip: ({ props, emit }) => {
      const variant = props.variant || 'secondary';
      const cls =
        variant === 'primary'
          ? 'wb-btn-primary jr-chip-btn'
          : variant === 'danger'
            ? 'wb-btn-secondary jr-chip-btn jr-chip-danger'
            : variant === 'ghost'
              ? 'jr-chip-ghost'
              : 'wb-btn-secondary jr-chip-btn';
      return (
        <button type="button" className={cls} disabled={!!props.disabled} onClick={() => emit('press')}>
          {props._draftAction && !props.disabled ? '拟写：' : ''}{props.label}
        </button>
      );
    },
    TaskResultCard: ConversationResultCard,
    DeliveryGroup, DeliveryLink,
    FilmPlayback,
    FilmArtifactReview,
    FilmReviewLink,
    SourceList: ({ props }) => {
      const valid = (props.items || []).filter((item) => safeExternalUrl(item.url));
      if (!valid.length) return null;
      return (
        <div className="jr-sources" aria-label="参考来源">
          {valid.map((item, idx) => (
            <a key={idx} className="jr-source-chip" href={safeExternalUrl(item.url)} target="_blank" rel="noreferrer noopener">
              <Icon name="arrowUpRight" width="12" height="12" />
              <span>{item.title}</span>
              {item.domain && <small>{item.domain}</small>}
            </a>
          ))}
        </div>
      );
    },
    ArkCredentialNotice: ({ props }) => <ArkCredentialNotice {...props} />,
    ImageGenerationCard: ConversationResultCard,
    ApprovalCard: ({ props, emit }) => (
      <div className="wb-gen-card jr-approval-card">
        <div className="wb-gen-head">
          <div className="wb-gen-title">
            <Icon name="spark" width="15" height="15" />
            <span>{props.title}</span>
          </div>
          <span className={`wb-badge ${props.awaitingApproval ? 'wb-badge-amber' : ['completed', 'applied', 'approved'].includes(props.status) ? 'wb-badge-emerald' : 'wb-badge-neutral'}`}>
            {props.statusLabel}
          </span>
        </div>
        {(props.summary || props.diffPreview || props.readResult || props.readFailure || props.awaitingApproval) && <div className="wb-gen-body">
          {props.summary && <p style={{ margin: 0, fontSize: 13, color: 'var(--ink-secondary)' }}>{props.summary}</p>}
          {props.readFailure && <p className="error">{props.readFailure}</p>}
          {props.readResult && (
            <details className="jr-status-details">
              <summary>查看读取结果</summary>
              {props.readResult.scope && <p>{props.readResult.scope}</p>}
              <pre>{props.readResult.content}</pre>
              {props.readResult.limitation && <p>读取限制　{props.readResult.limitation}</p>}
            </details>
          )}
          {props.diffPreview && (
            <details className="jr-status-details">
              <summary>查看改动预览</summary>
              <pre>{props.diffPreview}</pre>
            </details>
          )}
          {props.awaitingApproval && (
            <div className="jr-quick-actions">
              <button type="button" className="wb-btn-primary jr-chip-btn" disabled={!!props.disabled} onClick={() => emit('approve')}>
                确认执行
              </button>
              <button type="button" className="wb-btn-secondary jr-chip-btn" disabled={!!props.disabled} onClick={() => emit('reject')}>
                拒绝
              </button>
            </div>
          )}
        </div>}
      </div>
    ),
    StructuredCard: ({ props, children }) => {
      const tone = props.badgeTone || 'neutral';
      return (
        <div className="wb-gen-card jr-structured-card">
          <div className="wb-gen-head">
            <div className="wb-gen-title">
              <Icon name="spark" width="15" height="15" />
              <span>{props.title}</span>
            </div>
            {props.badge && <span className={`wb-badge wb-badge-${tone}`}>{props.badge}</span>}
          </div>
          <div className="wb-gen-body">
            {props.subtitle && <p className="jr-card-desc">{props.subtitle}</p>}
            {!!props.items?.length && (
              <dl className="wb-meta-grid">
                {props.items.map((item, idx) => (
                  <div key={idx}>
                    <dt>{item.label}</dt>
                    <dd>{item.value}</dd>
                  </div>
                ))}
              </dl>
            )}
            {children}
          </div>
        </div>
      );
    },
    MediaGallery: ({ props, children }) => {
      const tone = props.badgeTone || 'emerald';
      const content = (
        <>
          <MediaGrid
            items={props.items || []}
            projectId={props._projectId}
            columns={props.columns || Math.min((props.items || []).length || 3, 3)}
          />
          {props.footnote && <p className="jr-card-footnote">{props.footnote}</p>}
          {children}
        </>
      );
      if (props.collapsible) {
        return (
          <details className="wb-archive-pill" open={props.defaultOpen ?? false}>
            <summary>
              {props.badge && <span className={`wb-badge wb-badge-${tone}`}>{props.badge}</span>}
              <strong>{props.title || '项目素材'}</strong>
              <small>{(props.items || []).length} 份素材 · 展开回看</small>
            </summary>
            <div className="wb-archive-body">{content}</div>
          </details>
        );
      }
      return (
        <div className="wb-gen-card jr-media-gallery">
          {props.title && (
            <div className="wb-gen-head">
              <div className="wb-gen-title">
                <Icon name="image" width="16" height="16" />
                <span>{props.title}</span>
              </div>
              {props.badge && <span className={`wb-badge wb-badge-${tone}`}>{props.badge}</span>}
            </div>
          )}
          <div className="wb-gen-body">{content}</div>
        </div>
      );
    },
    InteractiveFormCard: ({ props, children }) => {
      const version = cardVersion([props.title, props.fields, props.previewItems, props.filmEdition, props.submitPrefix]);
      return <InteractiveFormCardView props={props} key={version} version={version}>{children}</InteractiveFormCardView>;
    },
    VideoReviewCard: ({ props, children }) => {
      const version = cardVersion([props.title, props.videoPath, props.segments, props.approveLabel]);
      return <VideoReviewCardView props={props} key={version} version={version}>{children}</VideoReviewCardView>;
    },
  },
});

// The session owns the live controls. Only its verified edition participates in
// ordering. Model-supplied cards cannot create workflow nodes or pass actions.
function ConversationRenderer({project, developerMode, sceneLabel, messages, tasks, approvals, deliveries,
  replyStream, busy, messageLocked, stopping, online, loading}) {
  const session = useContext(RecastStoryboardContext);
  const shortVideo = useContext(ShortVideoContext)?.workflow;
  const hasWorkflow = Boolean(session?.workflow);
  const started = session?.started;
  const spec = useMemo(() => buildConversationSpec({
    project, developerMode, sceneLabel, messages, tasks, approvals, deliveries, replyStream, busy, messageLocked, stopping, online, loading,
    shortVideo,
    recast: hasWorkflow ? started ?? {projectId:project.id} : null,
  }), [project, developerMode, sceneLabel, messages, tasks, approvals, deliveries, replyStream, busy, messageLocked,
    stopping, online, loading, hasWorkflow, started, shortVideo]);
  return spec && <Renderer spec={spec} registry={registry} />;
}

export function ProjectConversationStream({
  project,
  sceneLabel,
  messages,
  tasks,
  approvals,
  replyStream,
  busy,
  stopping,
  online,
  loading,
  filmReview,
  shortVideoReview,
  deliveries = [],
  onDeliveryFeedback,
  onFocusDelivery,
  onOpenTask,
  onSendPrompt,
  cardDrafts,
  onFillDraft,
  onCancelRequest,
  onActivateProject,
  onContinueRequest,
  onRefresh,
  onApproveOperation,
  onRejectOperation,
}) {
  const callbacksRef = useRef({});
  useEffect(() => {
    callbacksRef.current = {
      onOpenTask,
      onSendPrompt,
      onFillDraft,
      onCancelRequest,
      onActivateProject,
      onContinueRequest,
      onApproveOperation,
      onRejectOperation,
    };
  }, [onOpenTask, onSendPrompt, onFillDraft, onCancelRequest, onActivateProject, onContinueRequest, onApproveOperation, onRejectOperation]);

  const {enabled:developerMode} = useDeveloperMode();
  const historyOnly = !developerMode && project?.selfDevelopment === true;
  const messageLocked = historyOnly || filmReview?.productionBusy;
  const handlers = useMemo(
    () => ({
      openTask: ({ taskId }) => callbacksRef.current.onOpenTask?.(taskId),
      sendPrompt: ({ text }) => callbacksRef.current.onSendPrompt?.(text),
      fillDraft: ({ text }) => callbacksRef.current.onFillDraft?.(text),
      activateProject: () => callbacksRef.current.onActivateProject?.(),
      cancelRequest: ({ requestId }) => callbacksRef.current.onCancelRequest?.(requestId),
      continueRequest: ({ requestId }) => callbacksRef.current.onContinueRequest?.(requestId),
      approveOperation: ({ approvalId }) => callbacksRef.current.onApproveOperation?.(approvalId),
      rejectOperation: ({ approvalId }) => callbacksRef.current.onRejectOperation?.(approvalId),
    }),
    []
  );

  // Older receipts can still advertise write actions after switching modes.
  // Keep file previews and cancellation, including for self-development work
  // that was originally started from an ordinary project.
  const byId = useMemo(() => {
    const restricted = new Set(tasks?.filter(t => developmentHistoryOnly(t, developerMode) && t.projectId === project?.id).map(t => t.id));
    return new Map(deliveries.filter(item => item.projectId === project?.id).map(item => {
      if (!historyOnly && !restricted.has(item.taskId ?? item.source?.taskId)) return [item.id, item];
      const {open, preview, cancel} = item.capabilities ?? {};
      return [item.id, {...item, capabilities:{open, preview, cancel}}];
    }));
  }, [deliveries, project?.id, developerMode, historyOnly, tasks]);
  const proposalIds=useMemo(()=>new Set([...byId.values()].map(item=>item.source?.proposalId).filter(Boolean)),[byId]);
  const records=useMemo(()=>new Map((approvals??[]).filter(record=>record.projectId===project?.id).map(record=>[record.id,record])),[approvals,project?.id]);
  const feedbackVersions=useMemo(()=>{
    const versions=new Set();
    const shots=new Map([...byId.values()].filter(item=>item.source?.type==='film').map(item=>
      [filmReviewKey({taskId:item.taskId,shotId:item.source.shotId,sha256:item.version}),item]));
    for(const message of messages??[]){
      const linked=message.deliveryRef || (message.filmShot && shots.get(filmReviewKey(message.filmShot)));
      if(linked)versions.add(JSON.stringify([linked.id,linked.version]));
    }
    return versions;
  },[messages,byId]);
  return (
    <ConversationCardPreferences key={project?.id} projectId={project?.id}>
      <RecastStoryboardSession project={project} state={filmReview?.state} online={online} messages={messages}
        progressSlot={filmReview?.progressSlot}
        onProductionBusyChange={filmReview?.onProductionBusyChange}
        refreshProgress={filmReview?.onUpdate} openTask={onOpenTask} analyzeTemplate={busy ? undefined : filmReview?.onAnalyzeTemplate}
        Preview={WorkspaceMediaPreview}>
      <FilmReviewContext.Provider value={{...filmReview,busy,online}}>
        <DeliveryContext.Provider value={{byId,records,proposalIds,feedback:onDeliveryFeedback,focus:onFocusDelivery,onOpenTask,feedbackVersions,
          renderImagePlan,imageControls:{projectId:project?.id,drafts:cardDrafts,onRefresh,disabled:busy||stopping||loading||online===false||messageLocked}}}>
        <ShortVideoContext.Provider value={shortVideoReview}>
        <ReportContext.Provider value={{messages,tasks,onOpenTask,onRefresh}}>
        <CardSubmissionContext.Provider value={{onSendPrompt,drafts:cardDrafts,messages,onRefresh}}>
        <JSONUIProvider handlers={handlers}>
          <ConversationRenderer project={project} developerMode={developerMode} sceneLabel={sceneLabel} messages={messages} tasks={tasks}
            approvals={approvals} deliveries={deliveries} replyStream={replyStream} busy={busy}
            messageLocked={messageLocked} stopping={stopping} online={online} loading={loading}/>
        </JSONUIProvider>
        </CardSubmissionContext.Provider>
        </ReportContext.Provider>
        </ShortVideoContext.Provider>
        </DeliveryContext.Provider>
      </FilmReviewContext.Provider>
      </RecastStoryboardSession>
    </ConversationCardPreferences>
  );
}

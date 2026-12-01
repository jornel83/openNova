import React, { useEffect, useMemo, useRef, useState } from 'react';
import { defineCatalog } from '@json-render/core';
import { defineRegistry, JSONUIProvider, Renderer } from '@json-render/react';
import { schema } from '@json-render/react/schema';
import { z } from 'zod';
import { Icon } from './icons.jsx';
import { api } from './workbench-data.mjs';
import { buildConversationSpec } from './workbench-conversation-spec.mjs';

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

function fetchWorkspaceMediaUrl(projectId, relPath) {
  const key = `${projectId}::${relPath}`;
  const hit = mediaUrlCache.get(key);
  if (hit) return hit;

  const promise = api
    .call('project-media-preview', { projectId, path: relPath })
    .then((blob) => {
      const objectUrl = URL.createObjectURL(blob);
      if (mediaUrlCache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = mediaUrlCache.keys().next().value;
        const oldest = mediaUrlCache.get(oldestKey);
        mediaUrlCache.delete(oldestKey);
        Promise.resolve(oldest).then((url) => {
          if (url) try { URL.revokeObjectURL(url); } catch {}
        });
      }
      return objectUrl;
    })
    .catch((err) => {
      mediaUrlCache.delete(key);
      throw err;
    });

  mediaUrlCache.set(key, promise);
  return promise;
}

function useWorkspaceMediaUrl(projectId, relPath) {
  const [state, setState] = useState({ url: '', loading: Boolean(projectId && relPath), error: false });

  useEffect(() => {
    if (!projectId || !relPath) {
      setState({ url: '', loading: false, error: false });
      return;
    }
    let alive = true;
    setState((prev) => ({ ...prev, loading: true, error: false }));
    fetchWorkspaceMediaUrl(projectId, relPath)
      .then((url) => {
        if (alive) setState({ url, loading: false, error: false });
      })
      .catch(() => {
        if (alive) setState({ url: '', loading: false, error: true });
      });
    return () => {
      alive = false;
    };
  }, [projectId, relPath]);

  return state;
}

function isVideoPath(path, explicitKind) {
  if (explicitKind === 'video') return true;
  if (explicitKind === 'image') return false;
  return /\.(mp4|m4v|mov|webm)$/i.test(String(path || ''));
}

function WorkspaceMediaPreview({ projectId, path, kind, alt, imgStyle, videoRef }) {
  const { url, loading, error } = useWorkspaceMediaUrl(projectId, path);
  if (!path) return <small className="jr-media-placeholder">未指定文件</small>;
  if (loading) return <div className="jr-media-shimmer" aria-label="加载媒体中" />;
  if (error || !url) return <small className="jr-media-placeholder">{path.split('/').pop()}</small>;
  if (isVideoPath(path, kind)) {
    return <video ref={videoRef} src={url} controls playsInline preload="metadata" aria-label={alt || path} />;
  }
  return <img src={url} alt={alt || path} style={imgStyle} />;
}

function renderInlineMarkdown(line, keyPrefix) {
  const parts = [];
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g;
  let last = 0;
  let match;
  let idx = 0;
  while ((match = pattern.exec(line)) !== null) {
    if (match.index > last) parts.push(line.slice(last, match.index));
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(<strong key={`${keyPrefix}-b-${idx++}`}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(<code key={`${keyPrefix}-c-${idx++}`} className="jr-inline-code">{token.slice(1, -1)}</code>);
    } else if (token.startsWith('[')) {
      const m = token.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
      const href = m ? safeExternalUrl(m[2]) : '';
      if (m && href) {
        parts.push(
          <a key={`${keyPrefix}-a-${idx++}`} className="jr-link" href={href} target="_blank" rel="noreferrer noopener">
            {m[1]}
          </a>
        );
      } else {
        parts.push(token);
      }
    }
    last = pattern.lastIndex;
  }
  if (last < line.length) parts.push(line.slice(last));
  return parts;
}

function MarkdownView({ text, streaming }) {
  const blocks = useMemo(() => {
    const raw = String(text || '');
    const out = [];
    const fenceRe = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
    let cursor = 0;
    let match;
    while ((match = fenceRe.exec(raw)) !== null) {
      if (match.index > cursor) out.push({ kind: 'prose', text: raw.slice(cursor, match.index) });
      out.push({ kind: 'code', lang: match[1] || '', code: match[2].replace(/\n$/, '') });
      cursor = fenceRe.lastIndex;
    }
    if (cursor < raw.length) out.push({ kind: 'prose', text: raw.slice(cursor) });
    return out;
  }, [text]);

  return (
    <div className={`wb-nova-prose jr-prose${streaming ? ' is-streaming' : ''}`}>
      {blocks.map((block, bIdx) => {
        if (block.kind === 'code') {
          return (
            <pre key={`code-${bIdx}`} className="jr-code-block">
              {block.lang && <span className="jr-code-lang">{block.lang}</span>}
              <code>{block.code}</code>
            </pre>
          );
        }
        const lines = block.text.split(/\r?\n/);
        const nodes = [];
        let listItems = [];
        let listOrdered = false;
        const flushList = (key) => {
          if (!listItems.length) return;
          const Tag = listOrdered ? 'ol' : 'ul';
          nodes.push(
            <Tag key={key} className="jr-list">
              {listItems.map((item, li) => (
                <li key={li}>{renderInlineMarkdown(item, `${key}-${li}`)}</li>
              ))}
            </Tag>
          );
          listItems = [];
        };
        lines.forEach((rawLine, lIdx) => {
          const trimmed = rawLine.trim();
          const ulMatch = trimmed.match(/^[-*•]\s+(.+)$/);
          const olMatch = trimmed.match(/^\d+\.\s+(.+)$/);
          if (ulMatch) {
            if (listItems.length && listOrdered) flushList(`ol-${bIdx}-${lIdx}`);
            listOrdered = false;
            listItems.push(ulMatch[1]);
            return;
          }
          if (olMatch) {
            if (listItems.length && !listOrdered) flushList(`ul-${bIdx}-${lIdx}`);
            listOrdered = true;
            listItems.push(olMatch[1]);
            return;
          }
          flushList(`list-${bIdx}-${lIdx}`);
          if (!trimmed) return;
          const hMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
          if (hMatch) {
            nodes.push(
              <div key={`h-${bIdx}-${lIdx}`} className={`jr-heading jr-h${hMatch[1].length}`}>
                {renderInlineMarkdown(hMatch[2], `h-${bIdx}-${lIdx}`)}
              </div>
            );
            return;
          }
          if (trimmed.startsWith('> ')) {
            nodes.push(
              <blockquote key={`q-${bIdx}-${lIdx}`} className="jr-quote">
                {renderInlineMarkdown(trimmed.slice(2), `q-${bIdx}-${lIdx}`)}
              </blockquote>
            );
            return;
          }
          nodes.push(
            <p key={`p-${bIdx}-${lIdx}`} className="jr-p">
              {renderInlineMarkdown(rawLine, `p-${bIdx}-${lIdx}`)}
            </p>
          );
        });
        flushList(`list-${bIdx}-end`);
        return <React.Fragment key={`prose-${bIdx}`}>{nodes}</React.Fragment>;
      })}
      {streaming && <span className="jr-cursor" aria-hidden="true" />}
    </div>
  );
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
  defaultValue: z.union([z.string(), z.boolean()]).optional(),
  placeholder: z.string().optional(),
});

export const conversationCatalog = defineCatalog(schema, {
  components: {
    ConversationStream: {
      props: z.object({}),
      description: 'Root container for the project conversation stream',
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
        variant: z.enum(['primary', 'secondary', 'ghost', 'danger']).optional(),
        disabled: z.boolean().optional(),
      }),
      events: ['press'],
      description: 'Interactive action button inside a conversation card',
    },
    TaskResultCard: {
      props: z.object({
        taskId: z.string(),
        title: z.string(),
        statusLabel: z.string(),
        summary: z.string().optional(),
        obsolete: z.boolean().optional(),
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
    ApprovalCard: {
      props: z.object({
        approvalId: z.string(),
        title: z.string(),
        summary: z.string(),
        status: z.string(),
        diffPreview: z.string().optional(),
        disabled: z.boolean().optional(),
      }),
      events: ['approve', 'reject'],
      description: 'Interactive approval card for pending file or memory actions',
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
        previewItems: z.array(mediaItemSchema).optional(),
        fields: z.array(formFieldSchema),
        submitLabel: z.string().optional(),
        submitPrefix: z.string().optional(),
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
    retryRequest: { params: z.object({ text: z.string() }), description: 'Retry sending a failed message' },
    approveOperation: { params: z.object({ approvalId: z.string() }), description: 'Approve a pending operation' },
    rejectOperation: { params: z.object({ approvalId: z.string() }), description: 'Reject a pending operation' },
  },
});

let sendPromptBridge = null;

const storyboardFraming = new Map([
  ['取景偏上', { transform: 'scale(1.12)', transformOrigin: '50% 15%' }],
  ['取景偏下', { transform: 'scale(1.12)', transformOrigin: '50% 85%' }],
  ['保留原图完整构图', { objectFit: 'contain' }],
  ['头肩近景', { objectFit: 'cover', objectPosition: '50% 25%', transform: 'scale(1.35)', transformOrigin: '50% 25%' }],
]);

function MediaGrid({ items = [], projectId, columns = 3, orderOverride, framingOverride }) {
  const imageStyle = storyboardFraming.get(framingOverride);
  const afterFirst = orderOverride === '后状态在上' || orderOverride === '上后下前';

  return (
    <div className="jr-media-grid" style={{ '--jr-cols': Math.min(Math.max(columns || items.length || 1, 1), 4) }}>
      {items.map((item, idx) => {
        const pair = Array.isArray(item.pairPaths) && item.pairPaths.length === 2
          ? afterFirst
            ? [item.pairPaths[1], item.pairPaths[0]]
            : item.pairPaths
          : null;
        const aspect = item.aspectRatio || (pair ? 'portrait' : isVideoPath(item.path, item.kind) ? 'landscape' : 'portrait');
        return (
          <figure className="jr-media-item" key={`${item.label}-${idx}`}>
            <div className={`jr-media-frame is-${aspect}${pair ? ' is-pair' : ''}`}>
              {pair ? (
                pair.map((p, pIdx) => (
                  <div className="jr-pair-half" key={`${p}-${pIdx}`}>
                    <WorkspaceMediaPreview projectId={projectId} path={p} kind="image" alt={item.label} imgStyle={imageStyle} />
                  </div>
                ))
              ) : (
                <WorkspaceMediaPreview
                  projectId={projectId}
                  path={item.path}
                  kind={item.kind}
                  alt={item.label}
                  imgStyle={imageStyle}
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

function InteractiveFormCardView({ props, children }) {
  const fields = Array.isArray(props.fields) ? props.fields : [];
  const [values, setValues] = useState(() => {
    const init = {};
    for (const f of fields) {
      if (f.defaultValue !== undefined) init[f.key] = f.defaultValue;
      else if (f.kind === 'switch') init[f.key] = false;
      else if (Array.isArray(f.options) && f.options.length) init[f.key] = f.options[0];
      else init[f.key] = '';
    }
    return init;
  });
  const [submitted, setSubmitted] = useState(false);
  const locked = Boolean(props._settled || submitted);
  const disabled = Boolean(props._disabled || locked);
  const tone = locked ? 'emerald' : props.badgeTone || 'amber';
  const badgeText = locked ? '已提交确认' : props.badge || '待确认';

  function updateField(key, val) {
    setValues((prev) => ({ ...prev, [key]: val }));
  }

  function handleSubmit(e) {
    e.preventDefault();
    if (disabled) return;
    const prefix = (props.submitPrefix || `已确认「${props.title}」参数`).trim();
    const lines = fields
      .map((f) => {
        const rawVal = values[f.key];
        const formatted = typeof rawVal === 'boolean' ? (rawVal ? '开启' : '关闭') : String(rawVal ?? '').trim();
        if (!formatted) return null;
        return `- ${f.label}：${formatted}`;
      })
      .filter(Boolean);
    const separator = /[:：]$/.test(prefix) ? '' : '：';
    const prompt = lines.length ? `${prefix}${separator}\n${lines.join('\n')}` : prefix;
    setSubmitted(true);
    sendPromptBridge?.(prompt);
  }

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
        {!!props.previewItems?.length && (
          <MediaGrid
            items={props.previewItems}
            projectId={props._projectId}
            columns={Math.min(props.previewItems.length, 3)}
            orderOverride={values.order}
            framingOverride={values.framing}
          />
        )}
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
        {!locked && (
          <div className="wb-card-actions">
            <button type="submit" className="wb-btn-primary" disabled={disabled}>
              {props.submitLabel || '确认参数并继续'}
            </button>
          </div>
        )}
      </div>
    </form>
  );
}

function VideoReviewCardView({ props, children }) {
  const videoRef = useRef(null);
  const segments = Array.isArray(props.segments) ? props.segments : [];
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [noteInput, setNoteInput] = useState('');
  const [notes, setNotes] = useState([]);
  const [submitted, setSubmitted] = useState(false);
  const locked = Boolean(props._settled || submitted);
  const disabled = Boolean(props._disabled || locked);
  const tone = locked ? 'emerald' : props.badgeTone || 'cyan';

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
    setSubmitted(true);
    sendPromptBridge?.(`针对「${props.title}」的修改意见：\n${allNotes.map((n) => `- ${n}`).join('\n')}`);
  }

  function approveVideo() {
    if (disabled) return;
    setSubmitted(true);
    sendPromptBridge?.(props.approvePrompt || `已确认「${props.title}」效果通过，请继续下一步。`);
  }

  return (
    <div className="wb-gen-card jr-video-review">
      <div className="wb-gen-head">
        <div className="wb-gen-title">
          <Icon name="play" width="16" height="16" />
          <span>{props.title}</span>
        </div>
        <span className={`wb-badge wb-badge-${tone}`}>
          {locked ? '已审阅' : props.badge || props.providerLabel || '待审阅'}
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
                    <button type="button" onClick={() => setNotes((prev) => prev.filter((_, idx) => idx !== i))} aria-label="删除批注">×</button>
                  </div>
                ))}
              </div>
            )}
            <div className="wb-card-actions">
              <button type="button" className="wb-btn-primary" disabled={disabled} onClick={approveVideo}>
                {props.approveLabel || '确认通过，继续下一步'}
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
          <div className="jr-user-text">{props.text}</div>
          <div className="jr-turn-meta">
            <span>{[props.sourceLabel, props.timeLabel].filter(Boolean).join(' · ')}</span>
            <button type="button" className="jr-meta-btn" title="填入输入框重新编辑" onClick={() => emit('quote')}>
              复用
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
          {props.label}
        </button>
      );
    },
    TaskResultCard: ({ props, emit }) => (
      <button type="button" className={`jr-task-card${props.obsolete ? ' is-obsolete' : ''}`} onClick={() => emit('open')}>
        <Icon name="tasks" width="15" height="15" />
        <span className="jr-task-copy">
          <strong>{props.title}</strong>
          <small>{props.statusLabel}{props.summary ? ` · ${props.summary}` : ''}</small>
        </span>
        <Icon name="chevron" width="14" height="14" />
      </button>
    ),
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
    ApprovalCard: ({ props, emit }) => (
      <div className="wb-gen-card jr-approval-card">
        <div className="wb-gen-head">
          <div className="wb-gen-title">
            <Icon name="spark" width="15" height="15" />
            <span>{props.title}</span>
          </div>
          <span className={`wb-badge ${props.status === 'pending' ? 'wb-badge-amber' : props.status === 'completed' || props.status === 'approved' ? 'wb-badge-emerald' : 'wb-badge-neutral'}`}>
            {props.status === 'pending' ? '待确认' : props.status === 'rejected' ? '已拒绝' : '已处理'}
          </span>
        </div>
        <div className="wb-gen-body">
          <p style={{ margin: 0, fontSize: 13, color: 'var(--ink-secondary)' }}>{props.summary}</p>
          {props.diffPreview && (
            <details className="jr-status-details">
              <summary>查看改动预览</summary>
              <pre>{props.diffPreview}</pre>
            </details>
          )}
          {props.status === 'pending' && (
            <div className="jr-quick-actions">
              <button type="button" className="wb-btn-primary jr-chip-btn" disabled={!!props.disabled} onClick={() => emit('approve')}>
                确认执行
              </button>
              <button type="button" className="wb-btn-secondary jr-chip-btn" disabled={!!props.disabled} onClick={() => emit('reject')}>
                拒绝
              </button>
            </div>
          )}
        </div>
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
    InteractiveFormCard: InteractiveFormCardView,
    VideoReviewCard: VideoReviewCardView,
  },
});

export function ProjectConversationStream({
  project,
  sceneLabel,
  messages,
  tasks,
  approvals,
  replyStream,
  busy,
  online,
  loading,
  onOpenTask,
  onSendPrompt,
  onFillDraft,
  onCancelRequest,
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
      onApproveOperation,
      onRejectOperation,
    };
    sendPromptBridge = (text) => callbacksRef.current.onSendPrompt?.(text);
    return () => {
      if (sendPromptBridge) sendPromptBridge = null;
    };
  }, [onOpenTask, onSendPrompt, onFillDraft, onCancelRequest, onApproveOperation, onRejectOperation]);

  const spec = useMemo(
    () =>
      buildConversationSpec({
        project,
        sceneLabel,
        messages,
        tasks,
        approvals,
        replyStream,
        busy,
        online,
        loading,
      }),
    [project, sceneLabel, messages, tasks, approvals, replyStream, busy, online, loading]
  );

  const handlers = useMemo(
    () => ({
      openTask: ({ taskId }) => callbacksRef.current.onOpenTask?.(taskId),
      sendPrompt: ({ text }) => callbacksRef.current.onSendPrompt?.(text),
      fillDraft: ({ text }) => callbacksRef.current.onFillDraft?.(text),
      cancelRequest: ({ requestId }) => callbacksRef.current.onCancelRequest?.(requestId),
      retryRequest: ({ text }) => callbacksRef.current.onSendPrompt?.(text),
      approveOperation: ({ approvalId }) => callbacksRef.current.onApproveOperation?.(approvalId),
      rejectOperation: ({ approvalId }) => callbacksRef.current.onRejectOperation?.(approvalId),
    }),
    []
  );

  if (!spec) return null;
  return (
    <JSONUIProvider handlers={handlers}>
      <Renderer spec={spec} registry={registry} />
    </JSONUIProvider>
  );
}

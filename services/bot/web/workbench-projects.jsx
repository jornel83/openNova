import React, { useEffect, useRef, useState } from 'react';
import { projectScenes } from '../projects/scenes.mjs';
import { Icon } from './icons.jsx';
import { errorText } from './api.mjs';
import { api, useProjectConversation, useWorkbenchRead } from './workbench-data.mjs';
import { ProjectSummary } from './project-summary.jsx';
import { WorkbenchComposer } from './workbench-composer.jsx';
import { ProjectConversationStream } from './workbench-conversation.jsx';
import {
  clearSessionMedia,
  composeBriefKickoffPrompt,
  composeProductionGoal,
  composeRecastGoal,
  composeRecastKickoffPrompt,
  getSessionFile,
  getSessionMedia,
  recastSlots,
  sceneMeta,
  setSessionMedia,
  workflowModes,
} from './workbench-workflows.mjs';

const orderedSceneIds = ['film', 'social', 'general'];
const projectLink = (id) => '#/work/project/' + id;

// Preserve unsent card form drafts when navigating back to the 4-card grid.
const briefDraftCache = new Map();
let recastDraftCache = null;

export function ReadState({ read }) {
  if (read.error) {
    return (
      <div className="wb-alert" role="alert">
        <span>{read.error}</span>
        <button type="button" className="wb-btn-secondary" onClick={read.reload}>重试</button>
      </div>
    );
  }
  return read.loading ? <p className="wb-muted" role="status" style={{ padding: '12px 20px' }}>正在读取…</p> : null;
}

/* ================= SIDEBAR PROJECT TREE WITH INLINE HOVER ACTIONS ================= */
function ProjectRow({ project, active, pinned, isPinSection, openMenuId, setOpenMenuId, onTogglePin, onArchive, onInspectInfo, onOpenTasks }) {
  const menuOpen = openMenuId === (isPinSection ? 'pin:' : 'row:') + project.id;
  const menuKey = (isPinSection ? 'pin:' : 'row:') + project.id;

  return (
    <div
      className="wb-project-row"
      aria-current={active ? 'page' : undefined}
      data-menu-open={menuOpen ? 'true' : 'false'}
    >
      <a className="wb-project-main" href={projectLink(project.id)} title={project.name}>
        <Icon name={isPinSection ? 'pin' : 'folder'} width="15" height="15" />
        <span>{project.name}</span>
      </a>
      {pinned && !isPinSection && (
        <span className="wb-row-tail" title="已置顶">
          <Icon name="pin" width="13" height="13" />
        </span>
      )}
      <div className="wb-row-actions">
        <button
          type="button"
          className="wb-row-act"
          title="归档项目"
          aria-label="归档项目"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onArchive(project);
          }}
        >
          <Icon name="archive" width="14" height="14" />
        </button>
        <button
          type="button"
          className="wb-row-act"
          data-active={pinned ? 'true' : 'false'}
          title={pinned ? '取消置顶' : '置顶项目'}
          aria-label={pinned ? '取消置顶' : '置顶项目'}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            onTogglePin(project.id);
          }}
        >
          <Icon name="pin" width="14" height="14" />
        </button>
        <button
          type="button"
          className="wb-row-act"
          title="更多操作"
          aria-label="更多操作"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setOpenMenuId(menuOpen ? null : menuKey);
          }}
        >
          <Icon name="more" width="14" height="14" />
        </button>
      </div>
      {menuOpen && (
        <div className="wb-row-menu" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="wb-row-menu-item"
            onClick={() => {
              setOpenMenuId(null);
              onInspectInfo(project.id);
            }}
          >
            <Icon name="file" width="14" height="14" />
            <span>项目资料与摘要</span>
          </button>
          <button
            type="button"
            className="wb-row-menu-item"
            onClick={() => {
              setOpenMenuId(null);
              onOpenTasks(project.id);
            }}
          >
            <Icon name="tasks" width="14" height="14" />
            <span>查看关联任务</span>
          </button>
        </div>
      )}
    </div>
  );
}

export function ProjectNav({ route, projects, pins, onTogglePin, onArchive, onInspectInfo, onOpenTasks }) {
  const [expanded, setExpanded] = useState({ film: true, social: true, general: true, other: true });
  const [openMenuId, setOpenMenuId] = useState(null);
  const selected = projects.find((p) => p.id === route.id);
  const currentScene = route.scene || selected?.sceneId;

  useEffect(() => {
    if (currentScene) setExpanded((old) => ({ ...old, [currentScene]: true }));
  }, [currentScene, route.id]);

  useEffect(() => {
    if (!openMenuId) return;
    const close = () => setOpenMenuId(null);
    document.addEventListener('click', close);
    return () => document.removeEventListener('click', close);
  }, [openMenuId]);

  const pinnedProjects = pins.map((id) => projects.find((p) => p.id === id)).filter(Boolean);
  const unclassified = projects.filter((p) => !p.sceneId || !Object.hasOwn(projectScenes, p.sceneId));

  return (
    <>
      {!!pinnedProjects.length && (
        <>
          <p className="wb-nav-label">置顶</p>
          {pinnedProjects.map((p) => (
            <ProjectRow
              key={'pin-' + p.id}
              project={p}
              active={false}
              pinned={true}
              isPinSection={true}
              openMenuId={openMenuId}
              setOpenMenuId={setOpenMenuId}
              onTogglePin={onTogglePin}
              onArchive={onArchive}
              onInspectInfo={onInspectInfo}
              onOpenTasks={onOpenTasks}
            />
          ))}
        </>
      )}
      <p className="wb-nav-label">场景</p>
      {orderedSceneIds.map((sceneId) => {
        const label = projectScenes[sceneId];
        const items = projects.filter((p) => p.sceneId === sceneId || (sceneId === 'general' && !p.sceneId));
        const creatingHere = route.menu === 'work' && route.view === 'new' && route.scene === sceneId;
        return (
          <div className="wb-scene" key={sceneId}>
            <div className="wb-scene-head">
              <button
                type="button"
                className="wb-disclosure"
                aria-expanded={!!expanded[sceneId]}
                aria-controls={'projects-' + sceneId}
                onClick={() => setExpanded((old) => ({ ...old, [sceneId]: !old[sceneId] }))}
              >
                <Icon name="chevron" width="13" height="13" />
                <span>{label}</span>
              </button>
              <a
                className="wb-icon-btn"
                data-active={creatingHere ? 'true' : 'false'}
                href={sceneId === 'general' ? '#/work/new' : '#/work/new/' + sceneId}
                title={`在「${label}」新建项目`}
                aria-label={`在「${label}」新建项目`}
              >
                <Icon name="plus" width="15" height="15" />
              </a>
            </div>
            <div id={'projects-' + sceneId} className="wb-projects" hidden={!expanded[sceneId]}>
              {items.map((p) => (
                <ProjectRow
                  key={p.id}
                  project={p}
                  active={route.view === 'project' && route.id === p.id}
                  pinned={pins.includes(p.id)}
                  isPinSection={false}
                  openMenuId={openMenuId}
                  setOpenMenuId={setOpenMenuId}
                  onTogglePin={onTogglePin}
                  onArchive={onArchive}
                  onInspectInfo={onInspectInfo}
                  onOpenTasks={onOpenTasks}
                />
              ))}
            </div>
          </div>
        );
      })}
      {unclassified.some((p) => p.sceneId && !Object.hasOwn(projectScenes, p.sceneId)) && (
        <div className="wb-scene">
          <p className="wb-nav-label">其他项目</p>
          <div className="wb-projects">
            {unclassified
              .filter((p) => p.sceneId && !Object.hasOwn(projectScenes, p.sceneId))
              .map((p) => (
                <ProjectRow
                  key={p.id}
                  project={p}
                  active={route.view === 'project' && route.id === p.id}
                  pinned={pins.includes(p.id)}
                  isPinSection={false}
                  openMenuId={openMenuId}
                  setOpenMenuId={setOpenMenuId}
                  onTogglePin={onTogglePin}
                  onArchive={onArchive}
                  onInspectInfo={onInspectInfo}
                  onOpenTasks={onOpenTasks}
                />
              ))}
          </div>
        </div>
      )}
    </>
  );
}

/* ================= WELCOME HERO HOME (NEW PROJECT ENTRY) ================= */
function NovaOpticalHalo() {
  return (
    <div className="wb-halo-wrap" aria-hidden="true">
      <div className="wb-ambient" />
      <svg className="wb-halo-svg" viewBox="0 0 64 64" fill="none">
        <defs>
          <linearGradient id="wbRingOuter" x1="8" y1="8" x2="56" y2="56" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#38BDF8" stopOpacity="0.85" />
            <stop offset="55%" stopColor="#2563EB" stopOpacity="0.45" />
            <stop offset="100%" stopColor="#6366F1" stopOpacity="0.75" />
          </linearGradient>
          <radialGradient id="wbCoreDrop" cx="42%" cy="36%" r="60%">
            <stop offset="0%" stopColor="#BAE6FD" />
            <stop offset="48%" stopColor="#38BDF8" />
            <stop offset="100%" stopColor="#2563EB" />
          </radialGradient>
        </defs>
        <circle cx="32" cy="32" r="28" stroke="url(#wbRingOuter)" strokeWidth="1.25" opacity="0.78" />
        <circle className="wb-orbit" cx="32" cy="32" r="21.5" stroke="url(#wbRingOuter)" strokeWidth="1.4" strokeDasharray="6 5" strokeLinecap="round" opacity="0.85" />
        <circle cx="32" cy="32" r="11.5" fill="url(#wbCoreDrop)" opacity="0.92" />
        <circle cx="32" cy="32" r="11.5" stroke="#FFFFFF" strokeOpacity="0.55" strokeWidth="0.9" />
      </svg>
    </div>
  );
}

// Keep unacknowledged first messages with their project, including across a reload.
const pendingKickoffs = new Map();
const kickoffKey = (projectId) => 'opennova.workbench.kickoff.' + projectId;

function readPendingKickoff(projectId) {
  if (pendingKickoffs.has(projectId)) return pendingKickoffs.get(projectId);
  try { return JSON.parse(window.sessionStorage.getItem(kickoffKey(projectId))); } catch { return null; }
}

function saveKickoff(projectId, request) {
  if (request) pendingKickoffs.set(projectId, request);
  else pendingKickoffs.delete(projectId);
  try {
    if (request) window.sessionStorage.setItem(kickoffKey(projectId), JSON.stringify(request));
    else window.sessionStorage.removeItem(kickoffKey(projectId));
  } catch {}
}

async function selectProjectForKickoff(projectId, initialState) {
  const state = Number.isSafeInteger(initialState?.revision) ? initialState : (await api.call('projects', {})).state;
  if (!Number.isSafeInteger(state?.revision)) throw Error('project_state_changed');
  if (state.projectId === projectId && state.focus === 'work') return state.revision;
  const selected = await api.call('project-action', {
    action: 'select',
    actionId: crypto.randomUUID(),
    projectId,
    revision: state.revision,
    focus: 'work',
  });
  if (!Number.isSafeInteger(selected.state?.revision)) throw Error('project_state_changed');
  return selected.state.revision;
}

async function sendProjectKickoff({ projectId, text, initialState, requestId = crypto.randomUUID() }) {
  const request = { text, requestId };
  saveKickoff(projectId, { ...request, unconfirmed: true });
  let submitting = false;
  try {
    const revision = await selectProjectForKickoff(projectId, initialState);
    submitting = true;
    await api.call('ask', { id: requestId, text, source: 'web', expectedProject: { projectId, revision } });
  } catch (error) {
    if (!readPendingKickoff(projectId)) return null;
    const unconfirmed = submitting && (!error.code || error.code === 'network');
    const pending = { ...request, unconfirmed, error: errorText(error) };
    saveKickoff(projectId, pending);
    return pending;
  }
  saveKickoff(projectId, null);
  return null;
}

async function createAndAskProject({ sceneId, text, catalogState }) {
  const firstLine = text.split(/\r?\n/)[0].trim();
  const name = Array.from(firstLine).slice(0, 26).join('') + (Array.from(firstLine).length > 26 ? '…' : '');
  const created = await api.call('project-action', {
    action: 'create',
    actionId: crypto.randomUUID(),
    sceneId,
    name: name || '新项目',
    goal: text.slice(0, 1950),
  });
  const projectId = created.result.id;
  await sendProjectKickoff({ projectId, text, initialState: created.state ?? catalogState });
  return projectId;
}

export function ProjectHome({ catalogState, draftScene, setDraftScene, drafts, setDrafts, onCreated, onToast }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const cfg = sceneMeta[draftScene] || sceneMeta.general;
  const currentDraft = drafts[cfg.id] || '';

  async function handleSubmit(text) {
    setPending(true);
    setError('');
    try {
      const id = await createAndAskProject({ sceneId: cfg.id, text, catalogState });
      setDrafts((old) => ({ ...old, [cfg.id]: '' }));
      onToast?.(`已在「${cfg.name}」创建新项目`);
      onCreated(id);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="wb-hero">
      <div className="wb-hero-inner">
        <NovaOpticalHalo />
        <h1 className="wb-hero-title">你想和 Nova 一起做什么项目？</h1>
        {error && <p className="wb-error" role="alert" style={{ marginTop: 12, marginBottom: 12 }}>{error}</p>}
        <WorkbenchComposer
          value={currentDraft}
          onChange={(val) => setDrafts((old) => ({ ...old, [cfg.id]: val }))}
          onSubmit={handleSubmit}
          placeholder={cfg.placeholder}
          pending={pending}
          sceneId={cfg.id}
          onSceneChange={(nextScene) => setDraftScene(nextScene)}
        />
        <div className="wb-starters">
          {cfg.starters.map((s) => (
            <button
              key={s}
              type="button"
              className="wb-starter-chip"
              onClick={() => setDrafts((old) => ({ ...old, [cfg.id]: s }))}
            >
              <Icon name="arrowUpRight" width="13" height="13" />
              <span>{s}</span>
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ================= SCENE 4-CARD PICKER & CREATION FORMS ================= */
function RecastStudioForm({ onCreated, onToast }) {
  const [draft, setDraft] = useState(() => {
    if (!recastDraftCache) {
      recastDraftCache = {
        pool: 'pool-' + crypto.randomUUID(),
        title: '',
        source: '',
        directory: '',
        rights: false,
        assets: {},
      };
    }
    return { ...recastDraftCache };
  });
  const [dragKey, setDragKey] = useState(null);
  const [pickingDir, setPickingDir] = useState(false);
  const [pending, setPending] = useState(false);
  const [statusStep, setStatusStep] = useState('');
  const [error, setError] = useState('');
  const submissionRef = useRef(null);
  const createdIdRef = useRef(null);
  const uploadedMapRef = useRef({});
  const fileRefs = useRef({});
  const dirNativeRef = useRef(null);

  function patchDraft(patch) {
    setDraft((prev) => {
      const next = { ...prev, ...patch };
      recastDraftCache = next;
      return next;
    });
  }

  function handleMediaFile(slotCfg, file) {
    if (!file) return;
    const prefix = slotCfg.key === 'template' ? 'video/' : 'image/';
    if (!file.type.startsWith(prefix)) {
      setError(`请放入${slotCfg.key === 'template' ? '视频' : '图片'}格式文件`);
      return;
    }
    setError('');
    const blobUrl = URL.createObjectURL(file);
    setSessionMedia(draft.pool, slotCfg.key, blobUrl, file);
    delete uploadedMapRef.current[slotCfg.key];
    patchDraft({
      assets: { ...draft.assets, [slotCfg.key]: file.name },
      rights: false,
    });
  }

  async function handlePickDirectory() {
    if (pickingDir) return;
    setPickingDir(true);
    setError('');
    try {
      const nativePicker = window.webkit?.messageHandlers?.openNovaDirectoryPicker;
      const res = nativePicker
        ? await nativePicker.postMessage({})
        : await api.call('project-directory-pick', {});
      if (res?.directory) {
        patchDraft({ directory: res.directory });
        onToast?.(`已选择本地目录：${res.directory}`);
      }
    } catch (e) {
      if (e?.code === 'directory_picker_unavailable' || e?.message === 'directory_picker_unavailable') {
        dirNativeRef.current?.click();
      } else {
        setError(errorText(e));
      }
    } finally {
      setPickingDir(false);
    }
  }

  const missingAssets = recastSlots.filter((s) => !draft.assets[s.key] || !getSessionFile(draft.pool, s.key)).length;
  const hasTitle = Boolean(draft.title.trim());
  const hasSource = Boolean(draft.source.trim());
  const allReady = missingAssets === 0 && hasTitle && hasSource && draft.rights;

  async function handleCreate() {
    if (!allReady || pending) return;
    const dir = draft.directory.trim();
    const cleanTitle = draft.title.trim();
    const cleanSource = draft.source.trim();
    submissionRef.current ??= {
      action: 'create',
      actionId: crypto.randomUUID(),
      sceneId: 'film',
      name: cleanTitle,
      goal: composeRecastGoal({ assets: draft.assets, source: cleanSource }),
      ...(dir ? { directory: dir } : {}),
    };
    setPending(true);
    setStatusStep('正在创建项目…');
    setError('');
    try {
      let id = createdIdRef.current;
      let latestState = null;
      if (!id) {
        const response = await api.call('project-action', submissionRef.current);
        id = response.result.id;
        createdIdRef.current = id;
        latestState = response.state;
      }

      for (let i = 0; i < recastSlots.length; i += 1) {
        const slot = recastSlots[i];
        if (uploadedMapRef.current[slot.key]) continue;
        const file = getSessionFile(draft.pool, slot.key);
        if (!file) throw Error(`请重新选择「${slot.label}」文件`);
        setStatusStep(`正在落盘素材 (${i + 1}/${recastSlots.length}) · ${slot.label}…`);
        const uploaded = await api.uploadProjectAsset({
          projectId: id,
          slot: slot.key,
          file,
          purpose: `${slot.label}（${slot.role}）`,
        });
        uploadedMapRef.current[slot.key] = uploaded;
        latestState = uploaded.state ?? latestState;
      }

      setStatusStep('正在唤醒 Nova 实读素材…');
      const kickoffPrompt = composeRecastKickoffPrompt({
        title: cleanTitle,
        source: cleanSource,
        uploaded: uploadedMapRef.current,
      });
      const pendingKickoff = await sendProjectKickoff({ projectId: id, text: kickoffPrompt, initialState: latestState });

      clearSessionMedia(draft.pool);
      recastDraftCache = null;
      submissionRef.current = null;
      createdIdRef.current = null;
      uploadedMapRef.current = {};
      onToast?.(pendingKickoff ? '项目和三份素材已保存' : '三份素材已保存，已提交分镜分析请求');
      onCreated(id);
    } catch (failure) {
      setError(errorText(failure));
      if (failure.code !== 'network' && !createdIdRef.current) submissionRef.current = null;
    } finally {
      setPending(false);
      setStatusStep('');
    }
  }

  return (
    <section className="wb-page">
      <div className="rc-studio-shell">
        <a className="wb-back" href="#/work/new/film">‹ 返回</a>
        <div>
          <h1 className="wb-page-title">参考片换角色</h1>
          <p className="wb-page-desc">上传模板视频和人物前后状态图，Nova 会先逐镜核对原片的构图、节奏与结尾，再和你确认换角色方案。</p>
        </div>

        {/* 1. Optical Media Trio Bench */}
        <div className="rc-bench-card">
          <div className="rc-bench-head">
            <div className="rc-bench-title">
              <span>制作素材台</span>
            </div>
          </div>
          <div className="rc-dropzone-grid">
            {recastSlots.map((slot) => {
              const src = getSessionMedia(draft.pool, slot.key);
              const fileName = draft.assets[slot.key];
              const filled = Boolean(src && fileName);
              return (
                <div
                  key={slot.key}
                  className="rc-dropzone"
                  data-filled={filled ? 'true' : 'false'}
                  data-drag={dragKey === slot.key ? 'true' : 'false'}
                  onClick={() => {
                    if (!filled) fileRefs.current[slot.key]?.click();
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragKey(slot.key);
                  }}
                  onDragLeave={() => setDragKey(null)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragKey(null);
                    handleMediaFile(slot, e.dataTransfer?.files?.[0]);
                  }}
                >
                  {filled ? (
                    <>
                      {slot.key === 'template' ? (
                        <video className="rc-dz-media" src={src} controls playsInline preload="metadata" aria-label={slot.label} />
                      ) : (
                        <img className="rc-dz-media" src={src} alt={slot.label} />
                      )}
                      <div className="rc-dz-overlay-top">
                        <span className="rc-ready-chip">
                          <span className="rc-ready-dot" />
                          {slot.label}
                        </span>
                        <button
                          type="button"
                          className="rc-replace-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            fileRefs.current[slot.key]?.click();
                          }}
                        >
                          更换
                        </button>
                      </div>
                      {slot.key !== 'template' && (
                        <div className="rc-dz-overlay-bottom">{fileName}</div>
                      )}
                    </>
                  ) : (
                    <>
                      <span className="rc-reticle" aria-hidden="true" />
                      <div className="rc-dz-top">
                        <span className="rc-step-tag">{slot.step}</span>
                        <span className="rc-role-tag">{slot.role}</span>
                      </div>
                      <div className="rc-dz-center">
                        <span className="rc-lens-icon"><Icon name={slot.icon} width="18" height="18" /></span>
                        <strong className="rc-dz-name">{slot.label}</strong>
                        <span className="rc-dz-spec">{slot.spec}</span>
                      </div>
                      <div className="rc-dz-bottom">
                        <span className="rc-pick-pill">{slot.btnText}</span>
                      </div>
                    </>
                  )}
                  <input
                    ref={(el) => { fileRefs.current[slot.key] = el; }}
                    type="file"
                    accept={slot.accept}
                    hidden
                    aria-label={'选择' + slot.label}
                    onChange={(e) => handleMediaFile(slot, e.target.files?.[0])}
                  />
                </div>
              );
            })}
          </div>
        </div>

        {/* 2. Metadata, Optional Local Directory & Authorization Launch Card */}
        <div className="rc-meta-card">
          <div className="rc-meta-fields">
            <label className="wb-field-label">
              <span>项目名称</span>
              <input
                className="wb-field-control"
                type="text"
                maxLength={160}
                value={draft.title}
                disabled={pending}
                placeholder="给这个项目起个名字"
                onChange={(e) => patchDraft({ title: e.target.value })}
              />
            </label>
            <label className="wb-field-label">
              <span>素材来源</span>
              <input
                className="wb-field-control"
                type="text"
                maxLength={120}
                value={draft.source}
                disabled={pending}
                placeholder="例如：机构自制模板与授权人物图"
                onChange={(e) => patchDraft({ source: e.target.value })}
              />
            </label>
            <div className="wb-field-label" style={{ gridColumn: '1 / -1' }}>
              <span>项目地址 <small style={{ fontWeight: 450, color: 'var(--ink-muted)' }}>（可选）</small></span>
              <div className="rc-dir-picker" data-has-value={draft.directory.trim() ? 'true' : 'false'}>
                <span className="rc-dir-icon" aria-hidden="true"><Icon name="folder" width="15" height="15" /></span>
                <input
                  className="rc-dir-input"
                  type="text"
                  maxLength={500}
                  value={draft.directory}
                  disabled={pending}
                  placeholder="未选择时使用默认工作区目录，可输入路径或选择本地目录"
                  aria-label="项目地址（可选）"
                  onChange={(e) => patchDraft({ directory: e.target.value })}
                />
                {draft.directory.trim() && (
                  <button
                    type="button"
                    className="rc-dir-clear"
                    title="清除目录"
                    aria-label="清除目录"
                    onClick={() => patchDraft({ directory: '' })}
                  >
                    ×
                  </button>
                )}
                <button
                  type="button"
                  className="rc-dir-btn"
                  disabled={pending || pickingDir}
                  onClick={() => void handlePickDirectory()}
                >
                  {pickingDir ? '选择中…' : '选择目录'}
                </button>
                <input
                  ref={dirNativeRef}
                  type="file"
                  webkitdirectory=""
                  directory=""
                  hidden
                  onChange={(e) => {
                    const first = e.target.files?.[0];
                    if (first?.path) {
                      patchDraft({ directory: first.path.replace(/\/[^/]+$/, '') });
                    } else if (first?.webkitRelativePath) {
                      const folder = first.webkitRelativePath.split('/')[0];
                      setError(`浏览器仅返回文件夹名「${folder}」，请补全完整绝对路径（如 /Users/.../${folder}）或留空使用默认工作区。`);
                    }
                  }}
                />
              </div>
            </div>
          </div>

          {error && <p className="wb-error" role="alert" style={{ margin: '0 16px 12px' }}>{error}</p>}

          <div className="rc-launch-bar">
            <label
              className="rc-auth-pill"
              data-nudge={missingAssets === 0 && hasTitle && hasSource && !draft.rights ? 'true' : 'false'}
            >
              <input
                type="checkbox"
                checked={!!draft.rights}
                disabled={pending}
                onChange={(e) => patchDraft({ rights: e.target.checked })}
              />
              <span>已确认模板、音轨及人物图片可用于制作与宣传</span>
            </label>
            <div className="rc-launch-right">
              <button
                type="button"
                className="wb-btn-primary"
                disabled={!allReady || pending}
                onClick={() => void handleCreate()}
              >
                {pending ? statusStep || '正在创建…' : createdIdRef.current || submissionRef.current ? '重试创建 →' : '创建项目 →'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

function WorkflowBriefForm({ scene, modeKey, onCreated, onToast }) {
  const mode = workflowModes[modeKey];
  const [form, setForm] = useState(() => {
    const saved = briefDraftCache.get(modeKey) || { brief: '' };
    const init = { brief: saved.brief || '' };
    for (const f of mode.fields || []) {
      init[f.key] = saved[f.key] ?? f.initial ?? (f.values ? f.values[0] : '');
    }
    return init;
  });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const submissionRef = useRef(null);

  function updateField(key, val) {
    setForm((prev) => {
      const next = { ...prev, [key]: val };
      briefDraftCache.set(modeKey, next);
      return next;
    });
  }

  async function handleCreate(e) {
    e.preventDefault();
    const brief = form.brief.trim();
    if (!brief || pending) return;

    const visibleChoices = {};
    for (const spec of mode.fields || []) {
      const hidden = Boolean(spec.when && form[spec.when[0]] !== spec.when[1]);
      if (!hidden) visibleChoices[spec.key] = form[spec.key];
    }

    const firstLine = brief.split(/\r?\n/)[0].trim();
    const title = Array.from(firstLine).slice(0, 24).join('') + (Array.from(firstLine).length > 24 ? '…' : '');
    submissionRef.current ??= {
      action: 'create',
      actionId: crypto.randomUUID(),
      sceneId: scene,
      name: title || mode.title,
      goal: composeProductionGoal(modeKey, brief, visibleChoices),
    };
    setPending(true);
    setError('');
    try {
      const response = await api.call('project-action', submissionRef.current);
      const id = response.result.id;
      const kickoffPrompt = composeBriefKickoffPrompt(modeKey, brief, visibleChoices);
      const pendingKickoff = await sendProjectKickoff({ projectId: id, text: kickoffPrompt, initialState: response.state });
      briefDraftCache.delete(modeKey);
      submissionRef.current = null;
      onToast?.(pendingKickoff ? `已创建「${mode.title}」项目` : `已创建「${mode.title}」项目并提交首条消息`);
      onCreated(id);
    } catch (failure) {
      setError(errorText(failure));
      if (failure.code !== 'network') submissionRef.current = null;
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="wb-page">
      <div className="wf-form-shell">
        <a className="wb-back" href={`#/work/new/${scene}`}>‹ 返回</a>
        <div>
          <h1 className="wb-page-title">{mode.title}</h1>
          {mode.output && <p className="wb-page-desc">预期产物 · {mode.output}</p>}
        </div>
        <form className="rc-meta-card" onSubmit={handleCreate}>
          <div style={{ padding: '18px 20px', display: 'grid', gap: 14 }}>
            <label className="wb-field-label">
              <span>{mode.prompt}</span>
              <textarea
                className="wb-field-control"
                rows={3}
                maxLength={1000}
                autoFocus
                placeholder={mode.example}
                value={form.brief}
                disabled={pending}
                onChange={(e) => updateField('brief', e.target.value)}
              />
            </label>
            <div className="wb-form-row-2">
              {(mode.fields || []).map((spec) => {
                const hidden = Boolean(spec.when && form[spec.when[0]] !== spec.when[1]);
                if (hidden) return null;
                return (
                  <label
                    key={spec.key}
                    className="wb-field-label"
                    style={spec.values ? undefined : { gridColumn: '1 / -1' }}
                  >
                    <span>{spec.name}</span>
                    {spec.values ? (
                      <select
                        className="wb-field-control"
                        value={form[spec.key] || spec.values[0]}
                        disabled={pending}
                        onChange={(e) => updateField(spec.key, e.target.value)}
                      >
                        {spec.values.map((v) => <option key={v} value={v}>{v}</option>)}
                      </select>
                    ) : (
                      <input
                        className="wb-field-control"
                        type="text"
                        maxLength={400}
                        placeholder={spec.placeholder || ''}
                        value={form[spec.key] || ''}
                        disabled={pending}
                        onChange={(e) => updateField(spec.key, e.target.value)}
                      />
                    )}
                  </label>
                );
              })}
            </div>
            {error && <p className="wb-error" role="alert" style={{ margin: 0 }}>{error}</p>}
          </div>
          <div className="rc-launch-bar">
            <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>创建后将由 Nova 直接推理分析并生成交互方案卡</span>
            <button type="submit" className="wb-btn-primary" disabled={pending || !form.brief.trim()}>
              {pending ? '正在创建…' : submissionRef.current ? '重试创建 →' : '创建项目 →'}
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}

export function NewProject({ scene, mode, catalogState, draftScene, setDraftScene, drafts, setDrafts, onCreated, onToast }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  if (!scene || scene === 'general') {
    return (
      <ProjectHome
        catalogState={catalogState}
        draftScene={scene === 'general' ? 'general' : draftScene}
        setDraftScene={setDraftScene}
        drafts={drafts}
        setDrafts={setDrafts}
        onCreated={onCreated}
        onToast={onToast}
      />
    );
  }

  if (mode === 'recast') {
    return <RecastStudioForm onCreated={onCreated} onToast={onToast} />;
  }

  if (mode && workflowModes[mode]) {
    return <WorkflowBriefForm scene={scene} modeKey={mode} onCreated={onCreated} onToast={onToast} />;
  }

  const cfg = sceneMeta[scene];
  const currentDraft = drafts[scene] || '';

  async function handleQuickSubmit(text) {
    setPending(true);
    setError('');
    try {
      const id = await createAndAskProject({ sceneId: scene, text, catalogState });
      setDrafts((old) => ({ ...old, [scene]: '' }));
      onToast?.(`已在「${cfg.name}」创建新项目`);
      onCreated(id);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="wb-hero">
      <div className="wb-hero-inner">
        <div className="wb-hero-eyebrow">{cfg.name}</div>
        <h1 className="wb-hero-title">你想从哪一步开始？</h1>
        <div className="wb-wf-grid">
          {(cfg.cardKeys || []).map((key) => {
            const m = workflowModes[key];
            return (
              <a
                key={key}
                className="wb-photo-card"
                data-workflow-mode={key}
                href={`#/work/new/${scene}/${key}`}
                aria-label={`${m.title}，${m.caption}`}
              >
                <span className="wb-photo-copy">
                  <Icon name={m.icon} width="17" height="17" />
                  <strong>{m.title}</strong>
                  <small>{m.caption}</small>
                </span>
              </a>
            );
          })}
        </div>
        {error && <p className="wb-error" role="alert" style={{ marginBottom: 10 }}>{error}</p>}
        <WorkbenchComposer
          value={currentDraft}
          onChange={(val) => setDrafts((old) => ({ ...old, [scene]: val }))}
          onSubmit={handleQuickSubmit}
          placeholder={cfg.placeholder}
          pending={pending}
          sceneId={scene}
          onSceneChange={(nextScene) => {
            setDraftScene(nextScene);
            location.hash = nextScene === 'general' ? '#/work/new' : `#/work/new/${nextScene}`;
          }}
        />
      </div>
    </section>
  );
}

/* ================= PROJECT PAGE (CONVERSATION + DRAWER) ================= */
export function ProjectPage({ id, showInfo, onCloseInfo, catalogState, onChange, onTask }) {
  const detail = useWorkbenchRead('project-detail', { projectId: id });
  const conv = useProjectConversation(id, { limit: 60 });
  const project = detail.value?.project;
  const [draft, setDraft] = useState('');
  const [kickoff, setKickoff] = useState(() => readPendingKickoff(id));
  const [saving, setSaving] = useState(false);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState('');
  const scrollRef = useRef(null);
  const stickBottom = useRef(true);

  useEffect(() => {
    setError('');
    stickBottom.current = true;
  }, [id]);

  async function classifyScene(sceneId) {
    if (!sceneId || saving || !project) return;
    setSaving(true);
    setError('');
    try {
      await api.call('project-action', {
        action: 'update',
        actionId: crypto.randomUUID(),
        projectId: id,
        revision: project.revision,
        sceneId,
      });
      onChange();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
      detail.reload();
    }
  }

  async function sendProjectMessage(text) {
    const clean = String(text || '').trim();
    if (!clean || sending) return;
    setSending(true);
    setError('');
    try {
      let state = conv.value?.projects?.state ?? catalogState;
      try {
        const fresh = await api.call('projects', {});
        if (fresh?.state) state = fresh.state;
      } catch {}
      let revision = state?.revision;
      if (state?.projectId !== id || state?.focus !== 'work') {
        const selected = await api.call('project-action', {
          action: 'select',
          actionId: crypto.randomUUID(),
          projectId: id,
          revision,
          focus: 'work',
        });
        revision = selected.state?.revision;
        onChange();
      }
      await api.call('ask', {
        id: crypto.randomUUID(),
        text: clean,
        source: 'web',
        ...(Number.isSafeInteger(revision) ? { expectedProject: { projectId: id, revision } } : {}),
      });
      setDraft('');
      stickBottom.current = true;
      conv.reload();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSending(false);
    }
  }

  async function cancelProjectRequest(requestId) {
    if (!requestId || stopping) return;
    setStopping(true);
    setError('');
    try {
      await api.call('cancel', { id: requestId });
      conv.reload();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setStopping(false);
    }
  }

  async function decideOperation(actionName, approvalId) {
    if (!approvalId) return;
    setError('');
    try {
      await api.call(actionName, { id: approvalId });
      conv.reload();
    } catch (e) {
      setError(errorText(e));
    }
  }

  const messages = conv.value?.messages || [];
  const kickoffReceived = kickoff && messages.some((message) => message.id === kickoff.requestId);
  useEffect(() => {
    if (kickoffReceived) {
      saveKickoff(id, null);
      setKickoff(null);
    }
  }, [id, kickoffReceived]);
  const approvals = conv.value?.approvals || [];
  const busy = !!conv.value?.busy;
  const runningMessage = [...messages].reverse().find((m) => m.kind !== 'task_notification' && ['queued', 'running'].includes(m.status));
  const activeRequestId = runningMessage?.id || (busy ? conv.value?.activeId : null);
  const tasks = detail.value?.tasks || conv.value?.tasks?.tasks || [];
  const streamDraftText = conv.replyStream?.draft?.text || '';

  async function retryKickoff() {
    if (!kickoff || sending || busy) return;
    setSending(true);
    try {
      setKickoff(await sendProjectKickoff({ projectId: id, ...kickoff }));
      conv.reload();
    } finally {
      setSending(false);
    }
  }

  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickBottom.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.length, messages.at(-1)?.status, messages.at(-1)?.text, streamDraftText]);

  function handleScroll(e) {
    const el = e.currentTarget;
    stickBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 72;
  }

  return (
    <section className="wb-chat-view">
      <div className="wb-chat-scroll" ref={scrollRef} onScroll={handleScroll}>
        <div className="wb-chat-col">
          <ReadState read={detail} />
          {conv.error && !detail.error && <p className="wb-error" role="alert" style={{ margin: 0 }}>{conv.error}</p>}
          {error && <p className="wb-error" role="alert" style={{ margin: 0 }}>{error}</p>}
          {kickoff && !kickoffReceived && (
            <div className="wb-alert" role="alert">
              <span>项目已保存，{kickoff.unconfirmed ? '首条消息的送达状态待确认。' : '首条消息未能提交。'}{kickoff.error}</span>
              <button type="button" className="wb-btn-secondary" disabled={sending || busy} onClick={retryKickoff}>
                重试发送首条消息
              </button>
            </div>
          )}

          {project && showInfo && (
            <div className="wb-project-drawer">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                <strong style={{ fontSize: 14, color: 'var(--ink-strong)' }}>项目资料与接续摘要</strong>
                <button type="button" className="wb-btn-secondary" style={{ padding: '4px 10px', fontSize: 12 }} onClick={onCloseInfo}>收起</button>
              </div>
              <dl className="wb-meta-grid">
                <div>
                  <dt>所属场景</dt>
                  <dd>
                    {projectScenes[project.sceneId] || (
                      <select
                        className="wb-field-control"
                        aria-label="将项目归入场景"
                        value=""
                        disabled={saving}
                        onChange={(e) => void classifyScene(e.target.value)}
                      >
                        <option value="">未分类 · 选择场景</option>
                        {orderedSceneIds.map((k) => <option key={k} value={k}>{projectScenes[k]}</option>)}
                      </select>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>工作目录</dt>
                  <dd style={{ fontFamily: 'var(--font-mono)', fontSize: 12 }}>{project.workspace}</dd>
                </div>
                <div>
                  <dt>关联资料</dt>
                  <dd>{detail.value?.references?.length ? `${detail.value.references.length} 份已关联资料` : '暂未关联文件'}</dd>
                </div>
              </dl>
              {project.goal && (
                <div>
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--ink-muted)', marginBottom: 4 }}>项目目标</div>
                  <div style={{ fontSize: 13, color: 'var(--ink-body)', whiteSpace: 'pre-wrap' }}>{project.goal}</div>
                </div>
              )}
              {detail.value?.summary && (
                <div className="wb-content" style={{ padding: 0, maxWidth: 'none' }}>
                  <ProjectSummary summary={detail.value.summary} onOpenTask={onTask} />
                </div>
              )}
              {!!tasks.length && (
                <div>
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--ink-muted)', marginBottom: 6 }}>关联任务（{tasks.length}）</div>
                  <div className="wb-list">
                    {tasks.map((t) => (
                      <button key={t.id} type="button" onClick={() => onTask(t.id)}>
                        <Icon name="tasks" width="15" height="15" />
                        <span>{t.title}</span>
                        <Icon name="chevron" width="14" height="14" />
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          <ProjectConversationStream
            project={project}
            sceneLabel={projectScenes[project?.sceneId] || '通用'}
            messages={messages}
            tasks={tasks}
            approvals={approvals}
            replyStream={conv.replyStream}
            busy={busy || sending}
            online={conv.online}
            loading={conv.loading}
            onOpenTask={onTask}
            onSendPrompt={(text) => void sendProjectMessage(text)}
            onFillDraft={(text) => setDraft(text)}
            onCancelRequest={(requestId) => void cancelProjectRequest(requestId)}
            onApproveOperation={(approvalId) => void decideOperation('approve', approvalId)}
            onRejectOperation={(approvalId) => void decideOperation('reject', approvalId)}
          />
        </div>
      </div>

      <div className="wb-chat-dock">
        <div className="wb-chat-dock-inner">
          <WorkbenchComposer
            value={draft}
            onChange={setDraft}
            onSubmit={(text) => void sendProjectMessage(text)}
            onStop={activeRequestId && conv.online ? () => void cancelProjectRequest(activeRequestId) : null}
            stopping={stopping}
            placeholder="继续围绕当前项目提要求…"
            pending={sending || busy}
          />
        </div>
      </div>
    </section>
  );
}

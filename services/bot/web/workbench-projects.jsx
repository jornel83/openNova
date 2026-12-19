import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { deliveryHash } from '../projects/delivery-destination.mjs';
import { PROJECT_CONTINUATION_TEXT } from '../projects/continuation.mjs';
import { isRecastProductionBusy, isRecastTaskBusy } from '../recast-activity.mjs';
import { projectScenes } from '../projects/scenes.mjs';
import { Icon } from './icons.jsx';
import { errorText } from './api.mjs';
import { api, useProjectConversation, useWorkbenchRead } from './workbench-data.mjs';
import { ProjectSummary } from './project-summary.jsx';
import { WorkbenchComposer } from './workbench-composer.jsx';
import { ImageGenerationCardView, ProjectConversationStream } from './workbench-conversation.jsx';
import { useProjectDeliveries } from './use-project-deliveries.mjs';
import { imageGenerationCard } from './workbench-conversation-spec.mjs';
import {
  clearSessionMedia,
  composeBriefKickoffPrompt,
  composeProductionGoal,
  composeRecastGoal,
  composeRecastKickoffPrompt,
  composeRecastResumePrompt,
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
function ProjectRow({ project, unread, active, pinned, isPinSection, openMenuId, setOpenMenuId, onTogglePin, onArchive, onInspectInfo, onOpenTasks }) {
  const menuOpen = openMenuId === (isPinSection ? 'pin:' : 'row:') + project.id;
  const menuKey = (isPinSection ? 'pin:' : 'row:') + project.id;

  return (
    <div
      className="wb-project-row"
      aria-current={active ? 'page' : undefined}
      data-menu-open={menuOpen ? 'true' : 'false'}
    >
      <a className="wb-project-main" href={unread ? deliveryHash(project.id, unread.deliveryId) : projectLink(project.id)} title={project.name}>
        <Icon name={isPinSection ? 'pin' : 'folder'} width="15" height="15" />
        <span>{project.name}</span>
        {unread && <small className="wb-project-unread" aria-label="有新结果">新结果</small>}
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

export function ProjectNav({ route, projects, unreadDeliveries = [], pins, onTogglePin, onArchive, onInspectInfo, onOpenTasks }) {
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

  const unread = new Map(unreadDeliveries.map(item => [item.projectId, item]));
  if (route.menu === 'work' && route.view === 'project') unread.delete(route.id);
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
              unread={unread.get(p.id)}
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
                  unread={unread.get(p.id)}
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
                  unread={unread.get(p.id)}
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

async function selectProjectForMessage(projectId, state, onSelect) {
  if (!Number.isSafeInteger(state?.revision)) throw Error('project_state_changed');
  if (state.projectId === projectId && state.focus === 'work') return { projectId, revision:state.revision };
  const selected = await api.call('project-action', {
    action: 'select',
    actionId: crypto.randomUUID(),
    projectId,
    revision: state.revision,
    focus: 'work',
  });
  if (selected.state?.projectId !== projectId || selected.state.focus !== 'work' ||
      !Number.isSafeInteger(selected.state.revision)) throw Error('project_state_changed');
  onSelect?.();
  return { projectId, revision:selected.state.revision };
}

async function sendProjectKickoff({ projectId, text, initialState, requestId = crypto.randomUUID(), expectedProject }, canSend) {
  const request = { text, requestId, projectScoped:true };
  if (expectedProject?.projectId === projectId && Number.isSafeInteger(expectedProject.revision)) {
    request.expectedProject = expectedProject;
  }
  saveKickoff(projectId, { ...request, unconfirmed: true });
  let submitting = false;
  try {
    if (!request.expectedProject) {
      const state = Number.isSafeInteger(initialState?.revision) ? initialState : (await api.call('projects', {})).state;
      request.expectedProject = await selectProjectForMessage(projectId, state);
      saveKickoff(projectId, { ...request, unconfirmed: true });
    }
    if (canSend && !canSend()) throw Object.assign(Error('recast_production_busy'),{code:'recast_production_busy'});
    submitting = true;
    await api.call('ask', { id: requestId, text, source: 'web', projectScoped:true, expectedProject:request.expectedProject });
  } catch (error) {
    if (!readPendingKickoff(projectId)) return null;
    const unconfirmed = submitting && (!error.code || error.code === 'network');
    const pending = { ...request, unconfirmed, error: errorText(error) };
    if (!unconfirmed) delete pending.expectedProject;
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
      recastMode: 'fixed-template',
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

      setStatusStep('正在识别模板…');
      const state = latestState ?? (await api.call('projects', {})).state;
      const expectedProject = await selectProjectForMessage(id, state);
      const board = await api.call('recast-storyboard-prepare', {expectedProject});
      let pendingKickoff = null;
      if (board.stage === 'unsupported_template') {
        const text = composeRecastKickoffPrompt({title:cleanTitle, source:cleanSource, uploaded:uploadedMapRef.current});
        pendingKickoff = await sendProjectKickoff({projectId:id, text, expectedProject});
      } else if (!['preparing','ready','started'].includes(board.stage)) {
        throw Error('recast_preparation_failed');
      }

      clearSessionMedia(draft.pool);
      recastDraftCache = null;
      submissionRef.current = null;
      createdIdRef.current = null;
      uploadedMapRef.current = {};
      onToast?.(board.stage==='unsupported_template' ? (pendingKickoff ? '项目和三份素材已保存' : '三份素材已保存，已提交分镜分析请求')
        : board.stage==='preparing' ? '素材已保存，正在按模板制作分镜' : '分镜已准备好');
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
          <p className="wb-page-desc">上传模板视频和人物前后状态图。需要换场景、换装或重建特殊造型时，系统用本地 Spark 的 MiniMax H3 Image 制作首帧。确认一次整版分镜后自动出片。</p>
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
function recentImageRecords(projectId, summary, operations) {
  const records = new Map();
  for (const item of summary?.imageGenerations || []) {
    records.set(item.id, {
      ...item, projectId, operation: 'image_generate',
      generation: { provider: item.provider, taskId: item.providerTaskId, status: item.providerStatus },
      artifact: { path: item.artifactPath },
    });
  }
  for (const record of operations) {
    if (record.projectId === projectId && record.operation === 'image_generate') records.set(record.id, record);
  }
  return [...records.values()].sort((a,b) => b.createdAt - a.createdAt).slice(0,5);
}

export function ProjectPage({ id, deliveryId, showInfo, onCloseInfo, catalogProject, catalogState, onChange, onTask, projectDrafts, feedback, onEndFeedback, onRequestShotChange }) {
  const detail = useWorkbenchRead('project-detail', { projectId: id });
  const conv = useProjectConversation(id, { limit: 60 });
  const project = detail.value?.project;
  const reviewState = conv.value?.projects?.state ?? catalogState;
  // Use this project's catalog entry on first paint, then its summary until
  // the first storyboard read for the current selection has completed.
  const [production,setProduction] = useState(null);
  const [progressSlot,setProgressSlot] = useState(null);
  const selected = project ?? conv.value?.projects?.projects?.find(item => item.id === id) ??
    (detail.loading && catalogProject?.id === id ? catalogProject : undefined);
  const revision = reviewState?.projectId === id && reviewState.focus === 'work' ? reviewState.revision : null;
  const productionBusy = Boolean(selected?.id === id && selected.recastMode === 'fixed-template' && (
    production?.id === id && production.revision === revision
    ? production.busy
    : isRecastProductionBusy(selected.recastPreparation) ||
      detail.value?.filmTasks?.some(task => task.projectId === id && isRecastTaskBusy(task.status))));
  const productionLock = useRef(productionBusy);
  useLayoutEffect(() => { productionLock.current = productionBusy; }, [productionBusy]);
  const onProductionBusyChange = useCallback(busy => {
    productionLock.current = busy;
    setProduction({id,revision,busy});
  }, [id,revision]);
  const [pageDrafts] = useState(() => new Map());
  const drafts = projectDrafts ?? pageDrafts;
  const shot = feedback?.projectId === id ? feedback : null;
  const [deliveryTarget,setDeliveryTarget] = useState(null);
  const activeShot = deliveryTarget ? null : shot;
  const normalKey = JSON.stringify([id]);
  const deliveryDraftKey = item => JSON.stringify([id,'delivery',item.id,item.version]);
  const draftKey = deliveryTarget ? deliveryDraftKey(deliveryTarget) :
    activeShot ? JSON.stringify([id,activeShot.taskId,activeShot.shotId,activeShot.sha256]) : normalKey;
  const [draftEntry, setDraftEntry] = useState(() => drafts.get(draftKey) ?? {text:''});
  const {text:draft, images=[]} = draftEntry;
  function openDeliveryFeedback(item) {
    if (sendingRequest.current) return;
    setError('');
    setDeliveryTarget(item);
    setDraftEntry(drafts.get(deliveryDraftKey(item)) ?? {text:''});
  }
  function leaveDeliveryFeedback() {
    setDeliveryTarget(null);
    if (shot) onEndFeedback?.();
    setDraftEntry(drafts.get(normalKey) ?? {text:''});
  }
  const sendingRequest = useRef(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current=true; return () => { mounted.current=false; }; }, []);
  const canSendMessage = () => mounted.current && !productionLock.current;
  function updateDraft(text,files) {
    const entry={text,images:files,uploaded:draftEntry.uploaded??new WeakMap()};
    if (text || files.length) drafts.set(draftKey, entry);
    else drafts.delete(draftKey);
    setDraftEntry(entry);
  }
  const [kickoff, setKickoff] = useState(() => readPendingKickoff(id));
  const [analysisRequest, setAnalysisRequest] = useState(null);
  const [saving, setSaving] = useState(false);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const cancelPending = useRef(false);
  const [error, setError] = useState('');
  const scrollRef = useRef(null);
  const stickBottom = useRef(true);

  useEffect(() => {
    setError('');
    stickBottom.current = true;
  }, [id]);

  const delivery = useProjectDeliveries({projectId:id,page:conv.value?.deliveries,deliveryId,scrollRef,stickBottom,
    rendered:!!project,showInfo});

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

  async function sendProjectMessage(text, fromComposer = false, continuationOf, card) {
    const clean = String(text || '').trim();
    const files=fromComposer?images:[];
    if (!clean && !files.length) return {status:'rejected', error:errorText(Error('invalid_request'))};
    if (sendingRequest.current || !canSendMessage()) {
      if (card?.retry) return {status:'unknown', entry:card.retry};
      return {status:'rejected', error:errorText(Error(sendingRequest.current ? 'bot_busy' : 'recast_production_busy'))};
    }
    const target = fromComposer ? activeShot : null;
    const deliveryRef = fromComposer && deliveryTarget ? {id:deliveryTarget.id,version:deliveryTarget.version} : null;
    const key = card?.key ?? (fromComposer ? draftKey : JSON.stringify(continuationOf ? [id, 'continue', continuationOf] : [id, 'card', clean]));
    // An explicit retry after a missing receipt must carry the exact request
    // even if a late response has already cleared the draft.
    const previous = card?.retry ?? drafts.get(key) ?? (fromComposer ? draftEntry : {});
    const entry = {...previous, uploaded:previous.uploaded ?? new WeakMap(), requestId:previous.requestId || crypto.randomUUID()};
    if (card) entry.draft = card.draft;
    drafts.set(key, entry);
    sendingRequest.current = true;
    setSending(true);
    setError('');
    let submitting = false;
    try {
      if (!entry.submission) {
        let state = conv.value?.projects?.state ?? catalogState;
        try {
          state = (await api.call('projects', {})).state;
        } catch (error) {
          if (target || deliveryRef || continuationOf || files.length) throw error;
        }
        if (!canSendMessage()) throw Error('recast_production_busy');
        if ((target || deliveryRef) && (state?.projectId !== id || state.focus !== 'work')) throw Error('project_state_changed');
        const expectedProject = await selectProjectForMessage(id, state, onChange);
        const imageIds = [];
        for (const file of files) {
          if (!canSendMessage()) return;
          let image = entry.uploaded.get(file);
          if (!image) {
            image = await api.uploadProjectChatImage({projectId:id, file});
            entry.uploaded.set(file,image);
          }
          if (!imageIds.includes(image.id)) imageIds.push(image.id);
        }
        entry.submission = {
          id:entry.requestId, text:clean, source:'web', projectScoped:true, expectedProject,
          ...(continuationOf ? {continuationOf} : {}),
          ...(imageIds.length ? {imageIds} : {}),
          ...(deliveryRef ? {deliveryRef} : {}),
          ...(target ? {filmShot:{taskId:target.taskId, version:target.version, shotId:target.shotId, sha256:target.sha256}} : {}),
        };
      }
      if (!canSendMessage()) throw Error('recast_production_busy');
      submitting = true;
      const receipt = await api.call('ask', entry.submission);
      if (card && receipt?.id !== entry.requestId) return {status:'unknown', entry};
      if (drafts.get(key)?.requestId === entry.requestId) {
        drafts.delete(key);
        if (fromComposer && mounted.current) {
          setDraftEntry({text:''});
          if (deliveryRef) leaveDeliveryFeedback();
          if (target) onEndFeedback?.();
        }
      }
      stickBottom.current = true;
      conv.reload();
      return {status:'accepted'};
    } catch (e) {
      if (card) {
        if (submitting && (!e.code || e.code === 'network' || e.code === 'request_conflict')) return {status:'unknown', entry};
        if (drafts.get(key) === entry) drafts.delete(key);
        return {status:'rejected', error:errorText(e)};
      }
      if (e.code && e.code !== 'network') delete entry.submission;
      if (e.code === 'chat_image_not_found') {
        for (const file of files) entry.uploaded.delete(file);
      }
      if (mounted.current) setError(errorText(e));
      if (e.code === 'project_continuation_unavailable') conv.reload();
    } finally {
      sendingRequest.current = false;
      if (mounted.current) setSending(false);
    }
  }

  async function cancelProjectRequest(requestId) {
    if (!requestId || cancelPending.current) return;
    cancelPending.current = true;
    setStopping(true);
    setError('');
    try {
      await api.call('cancel', { id: requestId });
      conv.reload();
    } catch (e) {
      setError(errorText(e));
    } finally {
      cancelPending.current = false;
      setStopping(false);
    }
  }

  async function activateProject() {
    const {state} = await api.call('projects', {});
    if (!mounted.current) return;
    await selectProjectForMessage(id, state, onChange);
    if (mounted.current) conv.reload();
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
  // An accepted request can precede the busy snapshot. Keep a second analysis
  // from being sent in this gap, even if preparation already returned.
  useEffect(() => {
    if (analysisRequest && messages.some(m => m.id === analysisRequest)) setAnalysisRequest(null);
  }, [messages, analysisRequest]);
  const kickoffReceived = kickoff && messages.some((message) => message.id === kickoff.requestId);
  useEffect(() => {
    if (kickoffReceived) {
      saveKickoff(id, null);
      setKickoff(null);
    }
  }, [id, kickoffReceived]);
  const approvals = conv.value?.approvals || [];
  const imageTasks = showInfo ? recentImageRecords(id, detail.value?.summary, approvals) : [];
  const busy = !!conv.value?.busy;
  const runningMessage = [...messages].reverse().find((m) => m.kind !== 'task_notification' && ['queued', 'running'].includes(m.status));
  const activeRequestId = runningMessage?.id;
  const recentTasks = detail.value?.tasks || [];
  const tasksById = new Map(recentTasks.map(task => [task.id,task]));
  for (const task of detail.value?.filmTasks ?? []) {
    tasksById.set(task.id,{...tasksById.get(task.id),...task});
  }
  for (const task of conv.value?.tasks?.tasks ?? []) {
    if (task.projectId !== id) continue;
    const detailTask = tasksById.get(task.id);
    // Snapshots follow task.updated events; detail also contains older film masters.
    tasksById.set(task.id,{...detailTask,...task,filmProduction:task.filmProduction ?? detailTask?.filmProduction});
  }
  const tasks = [...tasksById.values()];
  async function retryKickoff() {
    if (!kickoff || sending || busy || !canSendMessage()) return;
    setSending(true);
    try {
      // A pre-upgrade request may already have been admitted with semantic routing.
      if (kickoff.unconfirmed && !kickoff.projectScoped) {
        try {
          const existing = await api.call('result', {id:kickoff.requestId});
          if (existing.id !== kickoff.requestId || existing.input !== kickoff.text || existing.source !== 'web' ||
              (existing.entryProject?.projectId ?? existing.projectId) !== id) throw Error('request_conflict');
          saveKickoff(id, null);
          setKickoff(null);
          conv.reload();
          return;
        } catch (error) {
          if (error.code !== 'unknown_id') {
            if (!readPendingKickoff(id)) return;
            const pending = {...kickoff, error:errorText(error)};
            saveKickoff(id, pending);
            setKickoff(pending);
            return;
          }
        }
      }
      if (!canSendMessage()) return;
      setKickoff(await sendProjectKickoff({ ...kickoff, projectId: id }, canSendMessage));
      conv.reload();
    } finally {
      setSending(false);
    }
  }

  useEffect(() => {
    const el = scrollRef.current;
    if (showInfo || !el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(delivery.pinToEnd);
    observer.observe(el);
    observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [id, showInfo, delivery.pinToEnd]);

  useEffect(() => {
    if (showInfo && scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [showInfo, id]);

  return (
    <section className="wb-chat-view">
      <div className="wb-chat-scroll" ref={scrollRef} onScroll={event=>delivery.scrolled(event.currentTarget)}>
        <div className="wb-chat-col">
          <ReadState read={detail} />
          {conv.error && !detail.error && <p className="wb-error" role="alert" style={{ margin: 0 }}>{conv.error}</p>}
          {kickoff && !kickoffReceived && (
            <div className="wb-alert" role="alert">
              <span>项目已保存，{kickoff.unconfirmed ? '首条消息的送达状态待确认。' : '首条消息未能提交。'}{kickoff.error}</span>
              <button type="button" className="wb-btn-secondary" disabled={sending || busy || productionBusy} onClick={retryKickoff}>
                重试发送首条消息
              </button>
            </div>
          )}

          {project && showInfo && (
            <div className="wb-project-drawer">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                <strong style={{ fontSize: 14, color: 'var(--ink-strong)' }}>{showInfo === 'tasks' ? '项目关联任务' : '项目资料与接续摘要'}</strong>
                <button type="button" className="wb-btn-secondary" style={{ padding: '4px 10px', fontSize: 12 }} onClick={onCloseInfo}>收起</button>
              </div>
              {showInfo !== 'tasks' && <dl className="wb-meta-grid">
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
              </dl>}
              {showInfo !== 'tasks' && project.goal && (
                <div>
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--ink-muted)', marginBottom: 4 }}>项目目标</div>
                  <div style={{ fontSize: 13, color: 'var(--ink-body)', whiteSpace: 'pre-wrap' }}>{project.goal}</div>
                </div>
              )}
              {showInfo !== 'tasks' && detail.value?.summary && (
                <div className="wb-content" style={{ padding: 0, maxWidth: 'none' }}>
                  <ProjectSummary summary={detail.value.summary} onOpenTask={onTask} />
                </div>
              )}
              {!!imageTasks.length && (
                <section aria-label="最近图片生成" className="wb-project-image-tasks">
                  <strong>最近图片生成</strong>
                  {imageTasks.map(record => <ImageGenerationCardView key={record.id} props={imageGenerationCard(record).props} />)}
                </section>
              )}
              {showInfo === 'tasks' && !imageTasks.length && !tasks.length && <p className="subtle">项目还没有关联任务。</p>}
              {!!tasks.length && (
                <div>
                  <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--ink-muted)', marginBottom: 6 }}>关联任务（{tasks.length}）</div>
                  <div className="wb-list">
                    {tasks.map((t) => (
                      <button key={t.id} type="button" onClick={() => onTask(t.id)}>
                        <Icon name="tasks" width="15" height="15" />
                        <span>{t.title}{t.filmProduction&&<small> · {t.filmProduction.version}{t.filmProduction.progress?.label&&' · '+t.filmProduction.progress.label}</small>}</span>
                        <Icon name="chevron" width="14" height="14" />
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {delivery.cursor && !showInfo && <button type="button" className="wb-btn-secondary jr-delivery-history"
            disabled={delivery.pending} onClick={delivery.older}>{delivery.pending?'正在读取…':'查看更早交付'}</button>}
          {delivery.error && <p role="alert" className="wb-error">{delivery.error}</p>}
          <ProjectConversationStream
            deliveries={delivery.items}
            onDeliveryFeedback={openDeliveryFeedback}
            onFocusDelivery={delivery.focus}
            project={project}
            sceneLabel={projectScenes[project?.sceneId] || '通用'}
            messages={messages}
            tasks={tasks}
            approvals={approvals}
            replyStream={conv.replyStream}
            busy={busy || sending}
            stopping={stopping}
            online={conv.online}
            loading={conv.loading}
            filmReview={{
              state:reviewState,
              productionBusy,
              progressSlot,
              onProductionBusyChange:project?.recastMode === 'fixed-template' ? onProductionBusyChange : undefined,
              onActivate:activateProject,
              onAnalyzeTemplate:kickoff || analysisRequest ? undefined : async (expectedProject,inputPaths) => {
                // A template mismatch hands off from preparation to analysis
                // before the preparation spinner is dismissed.
                if (!mounted.current || expectedProject.projectId !== id) return;
                const text=composeRecastResumePrompt({title:project.name,inputPaths});
                const requestId=crypto.randomUUID();
                const pending=await sendProjectKickoff({projectId:id,text,expectedProject,requestId});
                if (!mounted.current) return;
                if (!pending) setAnalysisRequest(requestId);
                setKickoff(pending);
                conv.reload();
              },
              onRequestShotChange,
              onUpdate:() => { conv.reload(); detail.reload(); },
            }}
            onOpenTask={onTask}
            cardDrafts={drafts}
            onSendPrompt={(text, card) => sendProjectMessage(text, false, undefined, card)}
            onFillDraft={(text) => {
              if (productionLock.current) return;
              if (shot || deliveryTarget) {
                drafts.set(normalKey, {...drafts.get(normalKey),text,requestId:undefined,submission:undefined});
                if (deliveryTarget) leaveDeliveryFeedback(); else onEndFeedback?.();
              } else updateDraft(text,images);
            }}
            onCancelRequest={(requestId) => void cancelProjectRequest(requestId)}
            onActivateProject={() => void activateProject().catch(e=>setError(errorText(e)))}
            onContinueRequest={(requestId) => void sendProjectMessage(PROJECT_CONTINUATION_TEXT, false, requestId)}
            onRefresh={conv.reload}
            onApproveOperation={(approvalId) => void decideOperation('approve', approvalId)}
            onRejectOperation={(approvalId) => void decideOperation('reject', approvalId)}
          />
        </div>
      </div>

      <div className="wb-chat-dock">
        <div className="wb-chat-dock-inner">
          {delivery.arrival && !showInfo && <button type="button" className="wb-btn-secondary wb-delivery-arrival"
            onClick={delivery.showArrival}>有新结果 · 查看</button>}
          {deliveryTarget && <div className="wb-shot-feedback-context">
            <span>反馈对象 · <strong>{deliveryTarget.title}</strong> · {deliveryTarget.version.slice(0,12)}</span>
            <button type="button" className="wb-btn-secondary" disabled={sending} onClick={leaveDeliveryFeedback}>返回普通对话</button>
          </div>}
          {activeShot && <div className="wb-shot-feedback-context">
            <span>给 <strong>{shot.shotId}</strong> 提修改意见 · {shot.version}</span>
            <button type="button" className="wb-btn-secondary" disabled={sending} onClick={onEndFeedback}>返回普通对话</button>
          </div>}
          {error && <p className="wb-error" role="alert">{error}</p>}
          {project?.recastMode === 'fixed-template' && <div className="wb-production-slot" ref={setProgressSlot}/>}
          {productionBusy && <div role="status" className={'wb-shot-feedback-context'+(!draft && !images.length ? ' wb-production-hint' : '')}>
            <span>正在制作，当前项目暂时不能发送消息。{draft || images.length ? '已保留草稿，' : ''}本轮结束后可继续输入。</span>
          </div>}
          <WorkbenchComposer
            value={draft}
            onChange={(text)=>updateDraft(text,images)}
            images={images}
            onImagesChange={(files)=>updateDraft(draft,files)}
            onSubmit={(text) => void sendProjectMessage(text, true)}
            key={draftKey}
            focusOnMount={Boolean(activeShot || deliveryTarget)}
            onStop={activeRequestId && conv.online ? () => void cancelProjectRequest(activeRequestId) : null}
            stopping={stopping}
            placeholder={productionBusy ? '制作中，请稍候…' : deliveryTarget ? '你希望这一版怎么修改？' : activeShot ? '哪一处画面需要改？你希望改成什么样？' : '继续围绕当前项目提要求…'}
            inputLocked={productionBusy}
            disabled={sending}
            pending={sending || busy}
          />
        </div>
      </div>
    </section>
  );
}

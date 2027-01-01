import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { deliveryHash } from '../projects/delivery-destination.mjs';
import { PROJECT_CONTINUATION_TEXT } from '../projects/continuation.mjs';
import { isRecastProductionBusy, isRecastTaskBusy } from '../recast-activity.mjs';
import { visibleBriefFields } from '../projects/social-brief.mjs';
import { projectScenes, supportsChatAttachments } from '../projects/scenes.mjs';
import { useDeveloperMode } from './developer-mode.jsx';
import { DevelopmentHome, pickProjectDirectory } from './development-home.jsx';
import { Icon } from './icons.jsx';
import { errorText } from './api.mjs';
import { api, useProjectConversation, useWorkbenchRead } from './workbench-data.mjs';
import { ProjectSummary } from './project-summary.jsx';
import { canDeleteProject } from './project-delete.jsx';
import { WorkbenchComposer } from './workbench-composer.jsx';
import { isChatImage } from './workbench-attachments.mjs';
import { clearUploadDraft, getUploadScope, pendingUploadDraft, readUploadDraft, restoreUploadDraft, saveUploadDraft } from './project-image-upload-draft.mjs';
import { ImageEditStudio } from './image-edit-studio.jsx';
import { ImageEditConversation, readVerifiedImage, useImageEdit } from './image-edit-conversation.jsx';
import { AiEditStudio } from './ai-edit-studio.jsx';
import { AiEditConversation, useAiEdit } from './ai-edit-conversation.jsx';
import { BeautyStudio } from './beauty-studio.jsx';
import { BeautyConversation, useBeauty } from './beauty-conversation.jsx';
import { ShortVideoStudio, ShortVideoProject, useShortVideoActions } from './short-video-studio.jsx';
import { ShortVideoCard, VideoFeedbackTarget } from './short-video-conversation.jsx';
import { addFeedbackFrame, feedbackReference, canPlanFromFeedback } from './short-video-discussion.mjs';
import { SocialImageStudio, SocialImageProject } from './social-image-studio.jsx';
import { BriefFields, SocialBriefCard } from './social-brief-card.jsx';
import { MusicCard, MusicStudio } from './music-studio.jsx';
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

const orderedSceneIds = Object.keys(projectScenes);
const projectLink = (id) => '#/work/project/' + id;

// Preserve unsent card form drafts when navigating back to the workflow grid.
const briefDraftCache = new Map();
let recastDraftCache = null;

async function openBeautyRecast(workflow, round, candidate) {
  const {projectId,base,revision}=workflow;
  const origin=window.location.hash;
  const files=await Promise.all([base,candidate].map(piece=>readVerifiedImage(projectId,piece)));
  const {workflow:latest}=await api.call('beauty-state',{projectId});
  if (window.location.hash!==origin) return;
  if (latest?.projectId!==projectId || latest.revision!==revision || latest.status!=='ready' ||
      latest.final?.version!==round.version || latest.final.index!==candidate.index ||
      latest.base.sha256!==base.sha256 || latest.rounds[round.version-1]?.candidates[candidate.index]?.sha256!==candidate.sha256)
    throw Error('ai_edit_changed');
  const source='角色美化 · 第 '+round.version+' 版 · 图 '+(candidate.index+1)+'（AI 演绎）· '+base.name;
  openRecastDraft(workflow,base,files,{projectId,source,before:base,after:candidate});
}

function openRecastDraft(workflow, group, files, beauty) {
  const old = recastDraftCache;
  if (old && (old.title || old.source || old.directory || Object.keys(old.assets).length) &&
      !window.confirm('已有未提交的换角草稿，是否用本组图片新建草稿并替换原草稿？')) return;
  if (old) clearSessionMedia(old.pool);
  const pool = 'pool-' + crypto.randomUUID();
  const assets = {};
  files.forEach((file, i) => {
    const key = i ? 'after' : 'before';
    setSessionMedia(pool, key, URL.createObjectURL(file), file);
    assets[key] = file.name;
  });
  recastDraftCache = {
    pool, assets, directory:workflow.directory, rights:false, beauty,
    title:group.name.replace(/\.[^.]+$/, '').slice(0, 140) + ' · 参考片换角色',
    source:(beauty?.source ?? `图片编辑 · 第 ${group.index + 1} 组 · ${group.name}`).slice(0, 120),
  };
  window.location.hash = '#/work/new/film/recast';
}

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
function ProjectRow({ project, unread, active, pinned, isPinSection, openMenuId, setOpenMenuId, onTogglePin, onArchive, onDelete, onInspectInfo, onOpenTasks }) {
  const menuOpen = openMenuId === (isPinSection ? 'pin:' : 'row:') + project.id;
  const menuKey = (isPinSection ? 'pin:' : 'row:') + project.id;
  const menu = useRef(null);
  const trigger = useRef(null);
  useLayoutEffect(() => {
    if (menuOpen) menu.current?.scrollIntoView?.({block:'nearest'});
  }, [menuOpen]);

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
          aria-expanded={menuOpen}
          ref={trigger}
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
        <div ref={menu} className="wb-row-menu" role="group" aria-label={`项目「${project.name}」的操作`} onClick={(e) => e.stopPropagation()}>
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
          {onDelete && canDeleteProject(project) && (
            <button type="button" className="wb-row-menu-item wb-project-delete" aria-haspopup="dialog"
              onClick={() => {
                trigger.current?.focus();
                setOpenMenuId(null);
                onDelete(project);
              }}>
              <Icon name="trash" width="14" height="14" />
              <span>删除</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function ProjectNav({ route, projects, unreadDeliveries = [], pins, onTogglePin, onArchive, onDelete, onInspectInfo, onOpenTasks }) {
  const [expanded, setExpanded] = useState({ film: true, social: true, development: true, general: true, other: true });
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
              onDelete={onDelete}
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
                title={sceneId === 'development' ? '在「软件开发」打开项目' : `在「${label}」新建项目`}
                aria-label={sceneId === 'development' ? '在「软件开发」打开项目' : `在「${label}」新建项目`}
              >
                <Icon name="plus" width="15" height="15" />
              </a>
            </div>
            <div id={'projects-' + sceneId} className="wb-projects" hidden={!expanded[sceneId]}>
              {sceneId === 'development' && !items.length && (
                <a className="wb-dev-start" href="#/work/new/development"><Icon name="folder" width="15" height="15" />打开开发项目</a>
              )}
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
                  onDelete={onDelete}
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
                  onDelete={onDelete}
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

export function forgetProjectDrafts(projectId, drafts) {
  saveKickoff(projectId, null);
  clearUploadDraft(projectId);
  // ProjectPage and interactive cards use JSON arrays beginning with the project ID.
  const prefix = '[' + JSON.stringify(projectId);
  for (const key of drafts.keys()) if (key.startsWith(prefix)) drafts.delete(key);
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

// Chat attachments belong to the selected project. Keep successful uploads
// across retries, and never submit the text alone after a partial upload.
async function uploadMessageAttachments(projectId, text, files, uploaded, canSend) {
  const ids = new Set();
  const assets = new Set();
  for (const file of files) {
    if (canSend && !canSend()) return null;
    let entry = uploaded.get(file);
    if (!entry) {
      // Keep the action ID even if an upload succeeds but its response is lost.
      entry = {projectId, actionId:crypto.randomUUID()};
      uploaded.set(file, entry);
    }
    if (entry.projectId !== projectId) throw Error('project_state_changed');
    if (isChatImage(file)) {
      if (!entry.imageId) {
        const image = await api.uploadProjectChatImage({projectId, file});
        if (!image?.id || (image.projectId && image.projectId !== projectId)) throw Error('chat_image_not_found');
        entry.imageId = image.id;
        entry.sha256 = image.sha256;
      }
      ids.add(entry.imageId);
    } else {
      if (!entry.assetId) {
        const asset = await api.uploadProjectAsset({projectId, slot:'asset', file, actionId:entry.actionId});
        if (asset?.projectId !== projectId || !asset.reference?.id ||
            (asset.reference.projectId && asset.reference.projectId !== projectId)) throw Error('invalid_project_attachments');
        entry.assetId = asset.reference.id;
      }
      assets.add(entry.assetId);
    }
  }
  return {text, ...(ids.size ? {imageIds:[...ids]} : {}), ...(assets.size ? {assetIds:[...assets]} : {})};
}

async function sendProjectKickoff({ projectId, text, initialState, requestId = crypto.randomUUID(), expectedProject, imageIds, assetIds }, canSend) {
  const attachments = { ...(imageIds?.length && {imageIds}), ...(assetIds?.length && {assetIds}) };
  const request = { text, requestId, projectScoped:true, ...attachments };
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
    await api.call('ask', { id: requestId, text, source: 'web', projectScoped:true, expectedProject:request.expectedProject, ...attachments });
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

async function createAndAskProject({ sceneId, text, catalogState, images, attempt }) {
  const firstLine = text.split(/\r?\n/)[0].trim() || images[0]?.name.replace(/\.[^.]+$/, '') || '';
  const name = Array.from(firstLine).slice(0, 26).join('') + (Array.from(firstLine).length > 26 ? '…' : '');
  attempt.creation ??= {
    action: 'create',
    actionId: crypto.randomUUID(),
    sceneId,
    name: name || '新项目',
    goal: text.slice(0, 1950),
  };
  let initialState = catalogState;
  if (!attempt.projectId) {
    const created = await api.call('project-action', attempt.creation);
    attempt.projectId = created.result.id;
    initialState = created.state ?? catalogState;
  } else {
    initialState = (await api.call('projects', {})).state;
  }
  const {projectId} = attempt;
  if (images.length) {
    const state = initialState ?? (await api.call('projects', {})).state;
    const expectedProject = await selectProjectForMessage(projectId, state);
    const scope = images.every(isChatImage) && getUploadScope(api,projectId);
    let message;
    try {
      message = await uploadMessageAttachments(projectId, text, images, attempt.uploaded);
    } catch (error) {
      if (scope) {
        attempt.savedUpload=true;
        await saveUploadDraft(projectId,await scope,{text,images,uploaded:attempt.uploaded},()=>true);
      }
      throw error;
    }
    if (attempt.savedUpload) clearUploadDraft(projectId);
    await sendProjectKickoff({projectId, expectedProject, ...message});
  } else {
    await sendProjectKickoff({projectId, text, initialState});
  }
  return projectId;
}

// Both home routes share each scene's draft in memory. Files must never leak into
// another scene or be serialized into the pending first-message receipt.
function SceneComposer({ cfg, catalogState, drafts, setDrafts, onCreated, onToast, onSceneChange }) {
  const attachmentsEnabled = cfg.id === 'film' || cfg.id === 'general';
  const filesKey = cfg.id + 'Images';
  const attemptKey = cfg.id + 'Attempt';
  const images = attachmentsEnabled ? drafts[filesKey] ?? [] : [];
  const pending = !!drafts.sendingScene;
  const sending = useRef(false);
  const [error, setError] = useState('');

  function update(text, files) {
    setError('');
    if (drafts[attemptKey]?.savedUpload) clearUploadDraft(drafts[attemptKey].projectId);
    setDrafts(old => ({
      ...old, [cfg.id]:text,
      ...(attachmentsEnabled && {[filesKey]:files, [attemptKey]:text || files.length ? old[attemptKey] : null}),
    }));
  }

  async function handleSubmit(text) {
    if (pending || sending.current) return;
    sending.current = true;
    const attempt = drafts[attemptKey] ? {...drafts[attemptKey]} : {uploaded:new WeakMap()};
    setDrafts(old => ({ ...old, sendingScene:cfg.id }));
    setError('');
    try {
      const id = await createAndAskProject({sceneId:cfg.id, text, catalogState, images, attempt});
      setDrafts(old => ({ ...old, [cfg.id]:'', sendingScene:null, ...(attachmentsEnabled && {[filesKey]:[], [attemptKey]:null}) }));
      onToast?.(`已在「${cfg.name}」创建新项目`);
      onCreated(id);
    } catch (e) {
      setDrafts(old => ({ ...old, sendingScene:null, ...(attachmentsEnabled && images.length > 0 && {[attemptKey]:attempt}) }));
      setError(errorText(e));
    } finally {
      sending.current = false;
    }
  }

  return <>
    {error && <p className="wb-error" role="alert" style={{marginBottom:10}}>{error}</p>}
    <WorkbenchComposer
      value={drafts[cfg.id] || ''}
      onChange={val => update(val, images)}
      images={images}
      onImagesChange={attachmentsEnabled ? files => update(drafts[cfg.id] || '', files) : null}
      allowProjectFiles={cfg.id === 'general'}
      onSubmit={handleSubmit}
      placeholder={cfg.id === 'general' ? '描述你想做的事，也可以拖入音频、视频、图片或文档…' : cfg.placeholder}
      disabled={pending}
      sceneId={cfg.id}
      onSceneChange={onSceneChange}
    />
  </>;
}

export function ProjectHome({ catalogState, draftScene, setDraftScene, drafts, setDrafts, onCreated, onToast }) {
  const cfg = sceneMeta[draftScene] || sceneMeta.general;
  if (cfg.id === 'development') return <DevelopmentHome {...{catalogState, onCreated, onToast}} />;
  return (
    <section className="wb-hero">
      <div className="wb-hero-inner">
        <NovaOpticalHalo />
        <h1 className="wb-hero-title">你想和 Nova 一起做什么项目？</h1>
        <SceneComposer key={cfg.id} cfg={cfg} catalogState={catalogState} drafts={drafts} setDrafts={setDrafts}
          onCreated={onCreated} onToast={onToast} onSceneChange={id => {
            if (id === 'development' || id === 'social') window.location.hash = '#/work/new/' + id;
            else setDraftScene(id);
          }}/>
        <div className="wb-starters">
          {cfg.starters.map((s) => (
            <button
              key={s}
              type="button"
              className="wb-starter-chip"
              disabled={!!drafts.sendingScene}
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
      ...(draft.beauty && slotCfg.key!=='template' && {
        beauty:{...draft.beauty,[slotCfg.key]:null}, source:'',
      }),
      rights: false,
    });
  }

  async function handlePickDirectory() {
    if (pickingDir) return;
    setPickingDir(true);
    setError('');
    try {
      const res = await pickProjectDirectory();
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
      // Pin the chosen pair to the draft. Later selections in the source project
      // cannot change it. A replaced source file requires a fresh selection.
      if (draft.beauty) {
        const {projectId,before,after}=draft.beauty;
        await Promise.all([before,after].filter(Boolean).map(piece=>readVerifiedImage(projectId,piece)));
      }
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
          <p className="wb-page-desc">上传模板视频和人物前后状态图。需要换场景、换装或重建特殊造型时，系统用本地 Spark 的 MiniMax H3 Image 制作首帧。在分镜卡选择本地 Spark 或阿里云百炼 HappyWan 生成视频，确认整版后自动出片。</p>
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
  const social = scene === 'social';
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
  const submissionRef = useRef(briefDraftCache.get(modeKey)?.submission);
  const locked = pending || !!submissionRef.current;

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

    const visibleChoices = Object.fromEntries(visibleBriefFields(mode, form).map(f => [f.key, form[f.key]]));

    const firstLine = brief.split(/\r?\n/)[0].trim();
    const title = Array.from(firstLine).slice(0, 24).join('') + (Array.from(firstLine).length > 24 ? '…' : '');
    submissionRef.current ??= {
      action: 'create',
      actionId: crypto.randomUUID(),
      sceneId: scene,
      name: title || mode.title,
      goal: composeProductionGoal(modeKey, brief, visibleChoices),
      ...(social && { socialBrief: { mode:modeKey, brief, choices:visibleChoices, done:[], onlyPending:false } }),
    };
    // Reuse the action ID even after leaving and reopening a draft with an unknown result.
    briefDraftCache.set(modeKey, { ...form, submission:submissionRef.current });
    setPending(true);
    setError('');
    try {
      const response = await api.call('project-action', submissionRef.current);
      const id = response.result.id;
      const kickoffPrompt = composeBriefKickoffPrompt(modeKey, brief, visibleChoices);
      const pendingKickoff = await sendProjectKickoff({ projectId: id, text: kickoffPrompt, initialState: response.state, requestId:submissionRef.current.actionId });
      briefDraftCache.delete(modeKey);
      submissionRef.current = null;
      onToast?.(pendingKickoff ? `已创建「${mode.title}」项目` : `已创建「${mode.title}」项目并提交首条消息`);
      onCreated(id);
    } catch (failure) {
      setError(errorText(failure));
      if (failure.code && failure.code !== 'network') {
        submissionRef.current = null;
        briefDraftCache.set(modeKey, form);
      }
    } finally {
      setPending(false);
    }
  }

  return (
    <section className={social ? 'wb-page wb-social-brief' : 'wb-page'}>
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
                disabled={locked}
                onChange={(e) => updateField('brief', e.target.value)}
              />
            </label>
            <BriefFields mode={mode} values={form} disabled={locked} onChange={updateField}/>
            {error && <p className="wb-error" role="alert" style={{ margin: 0 }}>{error}</p>}
          </div>
          <div className="rc-launch-bar">
            <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>{social ? '创建项目并发送需求，仅生成文字建议与检查清单，不采集数据或制作媒体。' : '创建后将由 Nova 直接推理分析并生成交互方案卡'}</span>
            <button type="submit" className="wb-btn-primary" disabled={pending || !form.brief.trim()}>
              {pending ? '正在创建…' : submissionRef.current ? '重试创建' : '创建项目'}
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}

export function NewProject({ scene, mode, catalogState, draftScene, setDraftScene, drafts, setDrafts, onCreated, onToast }) {
  if (scene === 'development') return <DevelopmentHome {...{catalogState, onCreated, onToast}} />;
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

  if (mode === 'recast' && scene === 'film') {
    return <RecastStudioForm onCreated={onCreated} onToast={onToast} />;
  }

  if (mode === 'beauty' && scene === 'film') {
    return <BeautyStudio onCreated={onCreated} selectProject={selectProjectForMessage}/>;
  }
  if (mode === 'ai-edit' && scene === 'film') {
    return <AiEditStudio onCreated={onCreated} selectProject={selectProjectForMessage}/>;
  }
  if (mode === 'image-edit' && scene === 'film') {
    return <ImageEditStudio onCreated={onCreated} selectProject={selectProjectForMessage}/>;
  }
  if (scene === 'social' && (mode === 'write' || mode === 'cover')) {
    return <SocialImageStudio key={mode} mode={mode} onCreated={onCreated} selectProject={selectProjectForMessage}/>;
  }
  if (mode === 'short-video' && scene === 'social') {
    return <ShortVideoStudio onCreated={onCreated} selectProject={selectProjectForMessage}/>;
  }
  if (mode === 'music' && scene === 'social') {
    return <MusicStudio onCreated={onCreated} selectProject={selectProjectForMessage}/>;
  }

  if (mode && workflowModes[mode]?.scene === scene && !workflowModes[mode].pending) {
    return <WorkflowBriefForm key={mode} scene={scene} modeKey={mode} onCreated={onCreated} onToast={onToast} />;
  }

  const cfg = sceneMeta[scene];
  const social = scene === 'social';

  return (
    <section className={social ? 'wb-hero wb-social-home' : 'wb-hero'}>
      <div className="wb-hero-inner">
        <div className="wb-hero-eyebrow">{cfg.name}</div>
        <h1 className="wb-hero-title">{social ? '你想创作什么？' : '你想从哪一步开始？'}</h1>
        <div className="wb-wf-grid">
          {(cfg.cardKeys || []).map((key) => {
            const m = workflowModes[key];
            const icon = <Icon name={m.icon} width="17" height="17" />;
            return (
              <a
                key={key}
                className="wb-photo-card"
                data-workflow-mode={key}
                href={m.pending ? undefined : `#/work/new/${scene}/${key}`}
                aria-disabled={m.pending}
                aria-label={`${m.title}，${m.pending ? '待开放' : m.caption}`}
              >
                {m.pending && <span className="wb-photo-pending">待开放</span>}
                {key === 'music' && <span className="wb-social-record" aria-hidden="true"/>}
                {key === 'short-video-recast' && <span className="wb-social-art wb-social-pair" aria-hidden="true"/>}
                <span className="wb-photo-copy">
                  {!social && icon}
                  <strong>{social && icon}{m.title}</strong>
                  <small>{m.caption}</small>
                </span>
              </a>
            );
          })}
        </div>
        <SceneComposer key={scene} cfg={cfg} catalogState={catalogState} drafts={drafts} setDrafts={setDrafts}
          onCreated={onCreated} onToast={onToast}
          onSceneChange={(nextScene) => {
            if (nextScene !== 'development') setDraftScene(nextScene);
            window.location.hash = nextScene === 'general' ? '#/work/new' : `#/work/new/${nextScene}`;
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
  const {enabled:developerMode} = useDeveloperMode();
  const protectedProject = !developerMode && [selected, catalogProject].find(item => item?.id === id && item.selfDevelopment === true);
  const historyOnly = !!protectedProject;
  // A mode change can arrive while project selection or an upload is pending.
  const historyLock = useRef(historyOnly);
  useLayoutEffect(() => { historyLock.current = historyOnly; }, [historyOnly]);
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
  const editor = useImageEdit({
    projectId:id, enabled:selected?.sceneId === 'film' && !selected.recastMode,
    selectProject:selectProjectForMessage, onChange, onRecast:openRecastDraft,
  });
  const imageEditing = !!editor.workflow && !deliveryTarget && !activeShot;
  const aiEditor = useAiEdit({
    projectId:id, enabled:selected?.sceneId === 'film' && !selected.recastMode,
    directory:editor.workflow?.directory, selectProject:selectProjectForMessage, onChange,
  });
  const aiEditing = !!aiEditor.workflow && !deliveryTarget && !activeShot;
  const beauty = useBeauty({
    projectId:id, enabled:selected?.sceneId === 'film' && !selected.recastMode,
    selectProject:selectProjectForMessage, onChange, onRecast:openBeautyRecast,
  });
  const beautifying = !!beauty.workflow && !deliveryTarget && !activeShot;
  // Keep the matching social catalog entry across a failed initial detail
  // read. Other scenes retain their own loading and production lock rules.
  const socialProject = selected ?? (catalogProject?.id===id ? catalogProject : null);
  const social = socialProject?.id === id && socialProject.sceneId === 'social';
  const socialMedia = social && !socialProject.socialBrief;
  const imageRead = useWorkbenchRead(socialMedia ? 'social-image-state' : null, {projectId:id}, 3000);
  // A first request may fail after project creation, before a workflow exists.
  const hasImageStudio = socialMedia && (socialProject.socialImage === true || imageRead.value?.workflow?.projectId === id);
  const otherMedia = socialMedia && !hasImageStudio;
  const videoRead = useWorkbenchRead(otherMedia ? 'short-video-state' : null, {projectId:id}, 3000);
  const [regularChat, setRegularChat] = useState(null);
  const videoSession = useShortVideoActions({read:videoRead,selectProject:selectProjectForMessage,onChange});
  const shortVideo = otherMedia && videoSession.w?.projectId === id ? videoSession.w : null;
  const [videoGuide,setVideoGuide] = useState(null);
  const [videoSettings,setVideoSettings] = useState(null);
  const scope = shortVideo && videoSession.editScope;
  const videoDraft = scope && videoSettings?.scope===scope ? videoSettings : null;
  const guided = scope && videoGuide?.scope===scope;
  useEffect(()=>{
    if (videoSettings && !videoDraft) setVideoSettings(null);
    if (videoGuide && !guided) setVideoGuide(null);
  },[videoSettings,videoDraft,videoGuide,guided]);
  // The info/task drawers and delivery links change the view, never the
  // authority of a message. Only a dedicated feedback target has another draft.
  const projectChat = !deliveryTarget && !activeShot;
  const videoReview = projectChat && shortVideo && (shortVideo.stage === 'chat' ||
    shortVideo.job?.kind === 'compose' || (shortVideo.job?.kind === 'shots' && shortVideo.versions?.length > 0));
  // Never dispatch an unrestricted turn while the project context is still being resolved.
  const awaitingVideo = projectChat && otherMedia && !videoRead.value &&
    (videoRead.loading || (!!videoRead.error && regularChat!==id));
  const videoPending = videoReview && (shortVideo.status !== 'ready' || videoSession.waiting);
  const openStudio = projectChat && !showInfo && (!deliveryId || guided) && regularChat !== id && (!videoReview || guided);
  const inStudio = openStudio && !!(shortVideo || hasImageStudio);
  const music = useWorkbenchRead(otherMedia ? 'music-state' : null, {projectId:id}, 4000);
  const normalKey = JSON.stringify([id]);
  const deliveryDraftKey = item => JSON.stringify([id,'delivery',item.id,item.version]);
  const draftKey = deliveryTarget ? deliveryDraftKey(deliveryTarget) :
    activeShot ? JSON.stringify([id,activeShot.taskId,activeShot.shotId,activeShot.sha256]) : normalKey;
  const [draftEntry, setDraftEntry] = useState(() => drafts.get(draftKey) ?? {text:''});
  const {text:draft, images=[], editGroup=null} = draftEntry;
  const videoLinked = !!videoReview && !draftEntry.omitVideo;
  const currentCut = shortVideo?.currentVersion ?? null;
  // null denotes an uncomposed board. undefined means no video was attached.
  const boundDraft = draftEntry.videoVersion !== undefined || !!draftEntry.videoFrame || !!draftEntry.submission?.shortVideoRef;
  const missingReview = boundDraft && !videoReview;
  const changedCut = videoLinked && !draftEntry.videoFrame && draftEntry.videoVersion !== undefined &&
    draftEntry.videoVersion !== currentCut;
  const plainChat = !historyOnly && projectChat && !!selected && !shortVideo && !awaitingVideo && !boundDraft &&
    !inStudio && !imageEditing && !aiEditing && !beautifying && !selected.recastMode;
  const missingPhotos = draftEntry.requiredImages ? Math.max(0,draftEntry.requiredImages-images.filter(isChatImage).length) : 0;
  const draftBlocked = missingReview || changedCut || (videoLinked && videoPending) ||
    !!missingPhotos || (!!draftEntry.uploadScope && !plainChat);
  // Text and photos can arrive before the first successful workflow poll.
  // Remember their association in the shared draft map for the next mount.
  useLayoutEffect(()=>{
    if (!videoLinked || boundDraft || draftEntry.submission || (!draft && !images.length) ||
        drafts.get(draftKey)!==draftEntry) return;
    const linked={...draftEntry,videoVersion:currentCut};
    drafts.set(draftKey,linked);
    setDraftEntry(linked);
  },[videoLinked,boundDraft,draftEntry,draft,images.length,drafts,draftKey,currentCut]);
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
  useLayoutEffect(() => { mounted.current=true; return () => { mounted.current=false; }; }, []);
  const canSendMessage = () => mounted.current && !historyLock.current && !productionLock.current;
  const [interrupted,setInterrupted] = useState(null);
  const [restoring,setRestoring] = useState(false);
  const canRestore = plainChat && !draft && !images.length && !draftEntry.uploadScope;
  const recoveryKey = useRef(null);
  useLayoutEffect(()=>{
    recoveryKey.current=canRestore?id:null;
    return ()=>{ recoveryKey.current=null; };
  },[canRestore,id]);
  useEffect(()=>{
    setInterrupted(null);
    if (!canRestore || !pendingUploadDraft(id)) return;
    let live=true;
    void getUploadScope(api,id).then(scope=>readUploadDraft(id,scope)).then(saved=>{
      if (live && saved) setInterrupted({id,count:saved.count});
    });
    return ()=>{ live=false; };
  },[id,canRestore]);
  async function restorePhotos() {
    if (restoring || !canRestore || sendingRequest.current) return;
    const live=()=>recoveryKey.current===id && !sendingRequest.current && !drafts.get(normalKey)?.requestId;
    setRestoring(true);
    try{
      const recovered=await restoreUploadDraft(api,id,live);
      if (!live()) return;
      if (!recovered) return setError('未能核对原会话和账号，请重新选择图片。');
      drafts.set(normalKey,recovered);
      setDraftEntry(recovered);
      setInterrupted(null);
    }finally{
      if (mounted.current) setRestoring(false);
    }
  }
  function dismissPhotos() {
    clearUploadDraft(id);
    setInterrupted(null);
    if (draftEntry.uploadScope) {
      drafts.delete(normalKey);
      setDraftEntry({text:''});
    }
  }
  function updateDraft(text,files,group=editGroup,frame=draftEntry.videoFrame,omitVideo=draftEntry.omitVideo) {
    const attached=frame && files.includes(frame.file);
    const entry={text,images:files,uploaded:draftEntry.uploaded??new WeakMap(),...(group !== null && {editGroup:group})};
    if (draftEntry.uploadScope && (text || files.length)) {
      entry.uploadScope=draftEntry.uploadScope;
      entry.requiredImages=draftEntry.requiredImages;
    }
    if (draftKey===normalKey && (draftEntry.uploadScope || drafts.get(normalKey)?.savedUpload)) clearUploadDraft(id);
    if (attached) entry.videoFrame=frame;
    if (!attached && omitVideo) entry.omitVideo=true;
    else if ((text || files.length) && (videoReview || boundDraft)) {
      entry.videoVersion=attached || draftEntry.videoVersion===undefined ? currentCut : draftEntry.videoVersion;
    }
    if (text || files.length || group !== null) drafts.set(draftKey, entry);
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

  function attachVideoFrame(frame) {
    if (!mounted.current || sendingRequest.current || !videoReview || videoPending) return;
    try {
      const files=addFeedbackFrame(images,draftEntry.videoFrame,frame.file);
      updateDraft(draft,files,null,frame);
      setError('');
      scrollRef.current?.parentElement.querySelector('.wb-composer-input')?.focus({preventScroll:true});
    } catch (e) { setError(errorText(e)); }
  }

  const delivery = useProjectDeliveries({projectId:id,page:conv.value?.deliveries,deliveryId,scrollRef,stickBottom,
    rendered:!!project && !inStudio,showInfo});

  async function adjustImages(brief) {
    const done = await editor.perform('adjust', {brief, ...(editGroup !== null && {index:editGroup})});
    if (done && mounted.current) {
      updateDraft('', [], null);
      stickBottom.current = true;
      delivery.pinToEnd();
    }
  }

  function editSplit(group,piece) {
    const base = piece === -1 ? group : group.pieces[piece];
    const {groups,revision,brief,directory} = editor.workflow;
    const assets = groups.flatMap(g=>[g,...g.pieces]).filter(file=>file.sha256);
    const opened=aiEditor.openDraft({base, assets, directory,
      brief:group.status==='edit'?brief:group.followup && group.followup.label===base.label?group.followup.brief:'',
      source:{kind:'split',index:group.index,piece,revision}});
    if (opened && editGroup!==null) updateDraft(draft,images,null);
  }

  // A combined instruction prepares a confirmation card only. Reopening a
  // project or cancelling the card can never dispatch a generation.
  const proposedEdit = useRef(null);
  useEffect(() => {
    const split=editor.workflow;
    if(!imageEditing || split?.status!=='ready' || aiEditor.locked || aiEditor.workflow || editor.pending || draft || images.length ||
       split.groups.length!==1 || proposedEdit.current===id) return;
    const [group]=split.groups;
    const piece=group.pieces.findIndex(p=>p.label===group.followup?.label);
    if (group.status==='edit'||(group.status==='ready'&&piece>=0)) {
      proposedEdit.current=id;
      editSplit(group,piece);
    }
  },[id,imageEditing,editor.workflow,editor.pending,aiEditor.locked,aiEditor.workflow,draft,images.length]);

  const continueAi = aiEditing && editGroup===null;
  const attachedChat = images.length > 0 && (imageEditing || aiEditing || beautifying);
  function submitEdit(brief) {
    if (continueAi) {
      if(aiEditor.submitBrief(brief))updateDraft('',[],null);
    } else void adjustImages(brief);
  }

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
    if (historyLock.current) return {status:'rejected', error:errorText(Error('developer_mode_required'))};
    const clean = String(text || '').trim();
    const files=fromComposer?images:[];
    if (!clean && !files.length) return {status:'rejected', error:errorText(Error('invalid_request'))};
    if (sendingRequest.current || !canSendMessage()) {
      if (card?.retry) return {status:'unknown', entry:card.retry};
      return {status:'rejected', error:errorText(Error(sendingRequest.current ? 'bot_busy' : 'recast_production_busy'))};
    }
    const target = fromComposer ? activeShot : null;
    const reviewing = !continuationOf && (fromComposer ? videoLinked : !!videoReview);
    if (!continuationOf && (awaitingVideo || (fromComposer ? draftBlocked : reviewing && videoPending))) {
      return {status:'rejected',error:'请等短视频状态更新后再试。'};
    }
    const deliveryRef = fromComposer && deliveryTarget ? {id:deliveryTarget.id,version:deliveryTarget.version} : null;
    const key = card?.key ?? (fromComposer ? draftKey : JSON.stringify(continuationOf ? [id, 'continue', continuationOf] : [id, 'card', clean]));
    // An explicit retry after a missing receipt must carry the exact request
    // even if a late response has already cleared the draft.
    const previous = card?.retry ?? drafts.get(key) ?? (fromComposer ? draftEntry : {});
    if (previous.submission && Boolean(previous.submission.shortVideoRef)!==reviewing) {
      const error='上次发送的短片关联状态不同，请核对消息记录，重新编辑后再发送。';
      if (fromComposer) setError(error);
      return {status:'rejected',error};
    }
    const entry = {...previous, uploaded:previous.uploaded ?? new WeakMap(), requestId:previous.requestId || crypto.randomUUID()};
    if (card) entry.draft = card.draft;
    drafts.set(key, entry);
    sendingRequest.current = true;
    setSending(true);
    setError('');
    let submitting = false;
    const retryPhotos = fromComposer && plainChat && files.length>0 && files.every(isChatImage);
    let scopeRequest;
    try {
      if (!entry.submission) {
        let state = conv.value?.projects?.state ?? catalogState;
        try {
          state = (await api.call('projects', {})).state;
        } catch (error) {
          if (target || deliveryRef || reviewing || continuationOf || files.length) throw error;
        }
        if (!canSendMessage()) throw Error(historyLock.current ? 'developer_mode_required' : 'recast_production_busy');
        if ((target || deliveryRef) && (state?.projectId !== id || state.focus !== 'work')) throw Error('project_state_changed');
        const expectedProject = await selectProjectForMessage(id, state, onChange);
        if (retryPhotos || entry.uploadScope) scopeRequest=getUploadScope(api,id);
        if (entry.uploadScope && entry.uploadScope!==await scopeRequest) throw Object.assign(Error('project_state_changed'),{code:'project_state_changed'});
        const message = await uploadMessageAttachments(id, clean, files, entry.uploaded, canSendMessage);
        if (!message) return;
        entry.submission = {
          id:entry.requestId, ...message, source:'web', projectScoped:true, expectedProject,
          ...(continuationOf ? {continuationOf} : {}),
          ...(deliveryRef ? {deliveryRef} : {}),
          ...(reviewing ? {shortVideoRef:feedbackReference(shortVideo,entry.videoFrame,entry.uploaded,message.imageIds)} : {}),
          ...(target ? {filmShot:{taskId:target.taskId, version:target.version, shotId:target.shotId, sha256:target.sha256}} : {}),
        };
      }
      if (!canSendMessage()) throw Error(historyLock.current ? 'developer_mode_required' : 'recast_production_busy');
      if (entry.uploadScope && entry.uploadScope!==await getUploadScope(api,id)) throw Object.assign(Error('project_state_changed'),{code:'project_state_changed'});
      if (!canSendMessage()) return;
      if (entry.uploadScope || entry.savedUpload) clearUploadDraft(id);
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
        for (const file of files.filter(isChatImage)) entry.uploaded.delete(file);
      }
      const uploadScope=retryPhotos&&await scopeRequest;
      if (uploadScope && (!entry.uploadScope || entry.uploadScope===uploadScope) &&
          (!submitting || (e.code && !['network','request_conflict'].includes(e.code)))) {
        entry.savedUpload=true;
        await saveUploadDraft(id,uploadScope,entry,()=>drafts.get(key)===entry);
      }
      if (mounted.current) setError(errorText(e));
      if (e.code === 'project_continuation_unavailable') conv.reload();
      if (reviewing && e.code === 'short_video_changed') videoRead.reload();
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

  const openingCut = videoReview && !deliveryId && !shortVideo.proposal && shortVideo.status==='ready' && shortVideo.currentVersion;
  useEffect(() => {
    const el = scrollRef.current;
    if (showInfo || !el || typeof ResizeObserver === 'undefined') return;
    let opening = !!openingCut;
    function align() {
      delivery.pinToEnd();
      // A tall last card can push its own player above the viewport. Show the
      // heading once, without taking over a later discussion or a delivery link.
      if (!opening || !stickBottom.current) return;
      const card = el.querySelector('.sv-inline:last-child');
      if (!card?.querySelector('.sv-player video')?.videoHeight) return;
      opening = false;
      const top = card.getBoundingClientRect().top - el.getBoundingClientRect().top;
      if (top < 0) {
        stickBottom.current = false;
        el.scrollTop += top - 8;
      }
    }
    const observer = new ResizeObserver(align);
    observer.observe(el);
    observer.observe(el.firstElementChild);
    align();
    return () => observer.disconnect();
  }, [id, showInfo, delivery.pinToEnd, inStudio, openingCut]);

  useEffect(() => {
    if (showInfo && scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [showInfo, id]);

  if (openStudio && hasImageStudio) {
    return <SocialImageProject key={id} projectId={id} read={imageRead} drafts={drafts}
      selectProject={selectProjectForMessage} onChange={onChange} onBack={()=>setRegularChat(id)}/>;
  }
  if (shortVideo && openStudio) {
    return <ShortVideoProject key={id} read={{...videoRead,value:{workflow:shortVideo}}} selectProject={selectProjectForMessage}
      initialPage={guided?videoGuide:null}
      onChange={onChange} onChat={()=>{setVideoGuide(null);setRegularChat(id);}}/>;
  }
  const shortVideoReview = videoReview ? {
    workflow:shortVideo, waiting:videoSession.waiting,
    card:<ShortVideoCard session={videoSession} read={videoRead} blocked={busy || sending}
      onOpen={page=>{setRegularChat(null);setVideoGuide({page,scope});}}
      onFrame={attachVideoFrame} draft={videoDraft}
      onSettingsChange={(settings,output)=>setVideoSettings({scope,settings,output})}/>,
    plan(feedbackId) {
      const message=messages.findLast(m=>m.kind!=='task_notification');
      if (sendingRequest.current || busy || videoPending || !conv.online || message?.status!=='completed' ||
          message.id!==feedbackId || message.projectId!==id || !canPlanFromFeedback(shortVideo,message.shortVideoRef)) return;
      const p=shortVideo.proposal;
      const settings=videoDraft?.settings ??
        {captions:p?.captions??shortVideo.captions,music:p?.music??shortVideo.music,
          ...(p?.quality ? {quality:p.quality} : {}),...(p?.subtitles ? {subtitles:p.subtitles} : {}),
          ...(p?.overlays ? {overlays:p.overlays} : {})};
      stickBottom.current=true;
      void videoSession.act('edit',{feedbackId,...settings});
    },
  } : null;
  return (
    <section className="wb-chat-view">
      <div className="wb-chat-scroll" ref={scrollRef} onScroll={event=>delivery.scrolled(event.currentTarget)}>
        <div className="wb-chat-col">
          <ReadState read={detail} />
          {conv.error && !detail.error && <p className="wb-error" role="alert" style={{ margin: 0 }}>{conv.error}</p>}
          {!historyOnly && kickoff && !kickoffReceived && (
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
                  {imageTasks.map(record => <ImageGenerationCardView key={record.id} props={imageGenerationCard(record).props}
                    record={record} controls={{projectId:id,drafts,onRefresh:()=>{conv.reload();detail.reload();},
                      disabled:historyOnly||busy||sending||productionBusy||!conv.online||!!detail.error}}/>)}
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
          {editor.workflow && <ImageEditConversation editor={{...editor,locked:editor.locked||aiEditor.locked}}
            onEdit={imageEditing && !aiEditor.locked ? editSplit : null} onAdjust={!imageEditing ? null : index => {
            updateDraft(draft, images, index);
            scrollRef.current?.parentElement.querySelector('.wb-composer-input')?.focus();
          }}/>}
          {(aiEditor.workflow || aiEditor.draft || aiEditor.error) && <AiEditConversation editor={aiEditor}/>}
          {beauty.workflow && <BeautyConversation editor={beauty}/>}
          {((!editor.loading && !aiEditor.loading && !beauty.loading && !editor.workflow && !aiEditor.workflow && !beauty.workflow) || messages.length > 0 || !!deliveryId ||
            delivery.items.some(item => !item.source?.operationId?.match(/^(ai|crop)-/))) && <ProjectConversationStream
            deliveries={delivery.items.filter(item => !item.source?.operationId?.match(/^(ai|crop)-/) || item.id === deliveryId)}
            onDeliveryFeedback={openDeliveryFeedback}
            onFocusDelivery={delivery.focus}
            project={protectedProject || project}
            sceneLabel={projectScenes[project?.sceneId] || '通用'}
            messages={messages}
            tasks={tasks}
            approvals={approvals}
            replyStream={conv.replyStream}
            busy={busy || sending}
            stopping={stopping}
            online={conv.online}
            loading={conv.loading}
            shortVideoReview={shortVideoReview}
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
              if (!canSendMessage()) return;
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
          />}
          {social && project?.socialBrief && !showInfo && !deliveryId && <SocialBriefCard key={id} project={project}
            reload={detail.reload} onChange={onChange}/>}
          {hasImageStudio && <button className="wb-btn-secondary" onClick={()=>setRegularChat(null)}>返回图片创作</button>}
          {social && imageRead.error && !hasImageStudio && <button className="wb-btn-secondary" onClick={imageRead.reload}>重新读取图片项目</button>}
          {shortVideo && !videoReview && <button className="wb-btn-secondary" onClick={()=>{
            if(deliveryId)window.location.hash=projectLink(id);
            if(deliveryTarget)leaveDeliveryFeedback();
            if(showInfo)onCloseInfo?.();
            setRegularChat(null);
          }}>返回短视频创作</button>}
          {otherMedia && videoRead.error && !videoReview && <div role="status" className="wb-alert">
            <span>未能读取短视频状态。{videoRead.error}</span>
            <button className="wb-btn-secondary" onClick={videoRead.reload}>重新读取短视频项目</button>
            {awaitingVideo && !boundDraft && <button className="wb-btn-secondary" onClick={()=>setRegularChat(id)}>继续普通对话</button>}
          </div>}
          {otherMedia && !videoReview && <MusicCard key={id} projectId={id} read={music} drafts={drafts} selectProject={selectProjectForMessage}
            onChange={onChange} compact={!!deliveryId || !!showInfo}/>}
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
          {editor.readError && <div className="wb-alert" role="alert">
            <span>{editor.readError}</span>
            <button className="wb-btn-secondary" onClick={editor.reload}>重新读取</button>
          </div>}
          {editor.error && <p className="wb-error" role="alert">{editor.error}</p>}
          {aiEditor.readError && <div className="wb-alert" role="alert">
            <span>{aiEditor.readError}</span>
            <button className="wb-btn-secondary" onClick={aiEditor.reload}>重新读取改图结果</button>
          </div>}
          {beauty.readError && <div className="wb-alert" role="alert">
            <span>{beauty.readError}</span>
            <button className="wb-btn-secondary" onClick={beauty.reload}>重新读取美化结果</button>
          </div>}
          {attachedChat && !aiEditor.draft && <div className="ie-context ie-soft" role="status">
            图片将随消息发送给 Nova，{beautifying ? '不会替换原照。' : continueAi ? '不会替换改图底图。' : '不会替换当前分组。'}
          </div>}
          {imageEditing && !continueAi && !aiEditor.draft && !attachedChat && <div className="ie-context ie-line">
            {editGroup !== null && <button className="wb-btn-secondary" disabled={editor.pending}
              onClick={() => updateDraft(draft, images, null)} aria-label="取消指定分组">第 {editGroup + 1} 组 ×</button>}
            <span className="ie-soft">调整裁切或重新识别时，会将相关图片和要求发送给当前视觉模型。</span>
          </div>}
          {project?.recastMode === 'fixed-template' && <div className="wb-production-slot" ref={setProgressSlot}/>}
          {productionBusy && <div role="status" className={'wb-shot-feedback-context'+(!draft && !images.length ? ' wb-production-hint' : '')}>
            <span>正在制作，当前项目暂时不能发送消息。{draft || images.length ? '已保留草稿，' : ''}本轮结束后可继续输入。</span>
          </div>}
          {missingReview && <div className="wb-shot-feedback-context" role="status">
            <span>已保留短片审阅草稿。恢复审阅后才能发送。</span>
            <button type="button" className="wb-btn-secondary" onClick={()=>{detail.reload();conv.reload();videoRead.reload();}}>重新读取审阅状态</button>
          </div>}
          {changedCut && <div className="wb-shot-feedback-context" role="status">
            <span>草稿对应的剪辑版本已变化，请核对后再发送。</span>
            <button type="button" className="wb-btn-secondary" disabled={sending} onClick={()=>{
              const linked={...draftEntry,videoVersion:currentCut,requestId:undefined,submission:undefined};
              drafts.set(draftKey,linked);
              setDraftEntry(linked);
            }}>关联当前版本</button>
          </div>}
          {videoReview && <VideoFeedbackTarget w={shortVideo} frame={draftEntry.videoFrame} disabled={sending}
            linked={videoLinked} toggle={()=>updateDraft(draft,images,null,null,videoLinked)}
            remove={()=>updateDraft(draft,images.filter(f=>f!==draftEntry.videoFrame.file))}
            onReview={()=>scrollRef.current?.querySelector('.sv-inline')?.scrollIntoView({block:'start'})}/>}
          {canRestore && interrupted?.id===id && <div className="wb-muted" role="status">
            图片发送中断，保留了本机草稿（{interrupted.count} 张）。恢复后请核对再发送。
            <button type="button" className="wb-btn-secondary" disabled={sending||restoring} onClick={restorePhotos}>恢复图片草稿</button>
            <button type="button" className="wb-btn-secondary" disabled={sending||restoring} onClick={dismissPhotos}>放弃草稿</button>
          </div>}
          {!historyOnly && !!draftEntry.uploadScope && <div className="wb-muted" role="status">
            {missingPhotos ? '还需重新选择 '+missingPhotos+' 张原图，补齐前不会发送。' : '已恢复图片草稿，请核对原图和需求后发送。'}
            <button type="button" className="wb-btn-secondary" disabled={sending} onClick={dismissPhotos}>放弃图片草稿</button>
          </div>}
          {historyOnly ? <div className="wb-shot-feedback-context" role="status">
            <span>标准模式下，此项目仅可查看历史对话和交付记录。</span>
            {activeRequestId && conv.online && <button type="button" className="wb-btn-secondary" disabled={stopping}
              onClick={() => void cancelProjectRequest(activeRequestId)}>停止</button>}
          </div> : !aiEditor.draft && <WorkbenchComposer
            value={draft}
            onChange={(text)=>updateDraft(text,images)}
            images={images}
            onImagesChange={files=>updateDraft(draft,files)}
            allowProjectFiles={supportsChatAttachments(selected?.sceneId)}
            onSubmit={!images.length && (imageEditing || aiEditing) ? submitEdit : text => void sendProjectMessage(text, true)}
            key={draftKey}
            focusOnMount={Boolean(activeShot || deliveryTarget || selected?.sceneId === 'development')}
            onStop={activeRequestId && conv.online ? () => void cancelProjectRequest(activeRequestId) : null}
            stopping={stopping}
            placeholder={videoLinked ? (draftEntry.videoFrame ? '这处画面哪里需要调整？' : '讨论这条短片，或上传图片说明修改要求…') : attachedChat ? '告诉 Nova 你想了解这些图片的哪些细节…' : continueAi ? '描述想怎么修改当前图片，确认设置后生成…' : imageEditing ? (editGroup === null ? '继续调整，例如，第 2 组前后反了…' : '告诉 Nova 这一组怎么调整…') : productionBusy ? '制作中，请稍候…' : deliveryTarget ? '你希望这一版怎么修改？' : activeShot ? '哪一处画面需要改？你希望改成什么样？' : '继续围绕当前项目提要求…'}
            inputLocked={productionBusy || editor.loading || !!editor.readError || aiEditor.loading || !!aiEditor.readError || beauty.loading || !!beauty.readError ||
              (imageEditing && editor.locked) || (aiEditing && aiEditor.locked) || (beautifying && beauty.busy)}
            disabled={sending || restoring}
            pending={Boolean(awaitingVideo || draftBlocked || sending || busy)}
          />}
        </div>
      </div>
    </section>
  );
}

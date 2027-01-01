import {ComputerControls} from './computer-inline.jsx';
import { DeveloperModeProvider } from './developer-mode.jsx';
import { MarkdownDelegateProvider } from '@deepseek-ai/dsh-client-ui-primitives';
import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { projectScenes } from '../projects/scenes.mjs';
import { Icon } from './icons.jsx';
import { WorkbenchSettings } from './workbench-settings.jsx';
import { OpenSettingsContext } from './ark-credential-notice.jsx';
import { menus, staffViews, taskViews, workbenchRoute } from './workbench-navigation.mjs';
import { useDeliveryInbox } from './delivery-inbox.mjs';
import { api, useWorkbenchRead } from './workbench-data.mjs';
import { errorText } from './api.mjs';
import { forgetProjectDrafts, NewProject, ProjectHome, ProjectNav, ProjectPage, ReadState } from './workbench-projects.jsx';
import { ProjectDeleteDialog } from './project-delete.jsx';
import { workflowModes } from './workbench-workflows.mjs';
import { TeamPanel } from './team.jsx';
import { BoardDirectory, TeamBoard, useTeamBoard } from './team-board.jsx';
import { BoardPreviewContext } from './feature-preview.jsx';
import { createBoardView } from './team-board-view.mjs';
import { StaffDirectory, StaffHub, useStaffHub } from './staff-hub.jsx';
import { TaskPanel } from './tasks.jsx';
import './workbench.css';
import './social-home.css';
import './social-image-studio.css';
import './project-delete.css';
import './team-board.css';
import './team-board-card.css';
import './feature-preview.css';
import './staff-hub.css';

const defaults = { work: '#/work', staff: '#/staff/roster', tasks: '#/tasks/all' };
const railIcons = { work: 'grid', staff: 'staff', tasks: 'tasks' };
const narrow = window.matchMedia('(max-width: 780px)');

function preference(key, fallback) {
  try { return JSON.parse(localStorage.getItem('opennova.workbench.' + key)) ?? fallback; } catch { return fallback; }
}
function storePreference(key, value) {
  try { localStorage.setItem('opennova.workbench.' + key, JSON.stringify(value)); } catch {}
}
function savedSections() {
  const saved = preference('sections', {}), links = { ...defaults };
  for (const menu of Object.keys(menus)) {
    const url = saved?.[menu];
    if (typeof url === 'string' && url.startsWith('#/') && workbenchRoute(url).menu === menu) links[menu] = url;
  }
  return links;
}
function openingHash() {
  if (location.hash) return location.hash;
  let saved = preference('lastRoute', defaults.work);
  try { saved = sessionStorage.getItem('opennova.workbench.route') || saved; } catch {}
  return typeof saved === 'string' && saved.startsWith('#/') ? saved : defaults.work;
}

function StaffArea({ onTask, addMember }) {
  const team = useWorkbenchRead('team');
  return (
    <div className="wb-content">
      <div className="plan-heading">
        <h1>员工名册</h1>
        <a className="wb-btn-secondary" href="#/staff/board"><Icon name="board" />团队看板</a>
      </div>
      <ReadState read={team} />
      {team.value && <TeamPanel api={api} team={team.value} disabled={!!team.error} onSelect={onTask} onRefresh={team.reload} createOnMount={addMember} />}
    </div>
  );
}

function TasksArea({ route, snapshot, onRequestShotChange }) {
  const data = snapshot.value;
  const select = (id) => { location.hash = '#/tasks/' + route.view + (id ? '/' + id : ''); };
  return (
    <div className="wb-content">
      {!route.id && <h1>{taskViews[route.view]}</h1>}
      <ReadState read={snapshot} />
      {data && (
        <TaskPanel
          key={route.view + ':' + data.projects?.state?.projectId}
          api={api}
          summary={data.tasks}
          projects={data.projects}
          team={data.team}
          selectedId={route.id}
          onSelect={select}
          onRequestShotChange={onRequestShotChange}
          online={!snapshot.error}
          busy={data.busy}
          workbenchSection={route.view}
        />
      )}
    </div>
  );
}

function ProjectScope({ catalog }) {
  const [pending, setPending] = useState(false), [error, setError] = useState('');
  const { projects = [], state } = catalog.value || {};
  async function select(projectId) {
    if (!state || pending || !projectId) return;
    setPending(true);
    setError('');
    try {
      await api.call('project-action', { action: 'select', actionId: crypto.randomUUID(), projectId, revision: state.revision, focus: 'work' });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setPending(false);
      catalog.reload();
    }
  }
  return (
    <div className="wb-scope">
      <label>
        项目范围筛选
        <select value={state?.focus === 'work' ? state.projectId : ''} disabled={!state || pending || !!catalog.error} onChange={(e) => void select(e.target.value)}>
          {state?.focus !== 'work' && <option value="">选择工作项目</option>}
          {projects.filter((p) => p.status === 'active').map((p) => <option value={p.id} key={p.id}>{p.name}</option>)}
        </select>
      </label>
      {error && <p className="wb-error" role="alert" style={{ margin: '6px 0 0' }}>{error}</p>}
    </div>
  );
}

function SearchModal({ open, onClose, projects, board, onOpenBoard, onOpenProject, onOpenStaff, onOpenTasks }) {
  const [q, setQ] = useState('');
  const inputRef = useRef(null);

  useEffect(() => {
    if (open) {
      setQ('');
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [open]);

  if (!open) return null;
  const query = q.trim().toLowerCase();
  const owners = new Map(board.members.map(member => [member.id, member.name]));
  const entries = [
    ...projects.map((p) => ({
      key: 'p:' + p.id,
      label: p.name,
      sub: `项目 · ${projectScenes[p.sceneId] || '通用'}`,
      act: () => onOpenProject(p.id),
    })),
    { key: 'staff:roster', label: '员工名册', sub: '员工中心', act: onOpenStaff },
    { key: 'staff:board', label: '团队看板', sub: '员工分工', act: () => onOpenBoard() },
    ...['skills','watch'].map(key => ({
      key:'staff:'+key, label:staffViews[key], sub:'员工中心', act:() => { location.hash = '#/staff/'+key; },
    })),
    ...board.members.map(m => ({
      key: 'staff:' + m.id, label: m.name, sub: '员工 · ' + (m.chief ? '总管' : m.role),
      act: () => onOpenBoard({ ownerId:m.id }),
    })),
    ...board.items.map(item => ({
      key: 'plan:' + item.id, label: item.title, sub: '看板事项 · ' + owners.get(item.ownerId),
      act: () => onOpenBoard({ itemId:item.id }),
    })),
    { key: 'tasks:all', label: '全部后台任务', sub: '任务视图', act: onOpenTasks },
  ].filter((item) => !query || item.label.toLowerCase().includes(query) || item.sub.toLowerCase().includes(query));

  return (
    <div className="wb-cmd-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="wb-cmd-dialog" role="dialog" aria-label="搜索工作台">
        <div className="wb-cmd-row">
          <Icon name="search" width="17" height="17" />
          <input
            ref={inputRef}
            className="wb-cmd-input"
            type="text"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="搜索项目、员工、看板事项或任务…"
            autoComplete="off"
          />
          <span className="wb-kbd">ESC</span>
        </div>
        <div className="wb-cmd-list">
          {entries.length ? entries.map((item) => (
            <button
              key={item.key}
              type="button"
              className="wb-cmd-item"
              onClick={() => { onClose(); item.act(); }}
            >
              <strong>{item.label}</strong>
              <small style={{ color: 'var(--ink-muted)' }}>{item.sub}</small>
            </button>
          )) : <p className="wb-nav-note" style={{ textAlign: 'center', padding: 14 }}>没有匹配的结果</p>}
        </div>
      </div>
    </div>
  );
}

function Workbench() {
  const [approvalSlot, setApprovalSlot] = useState(null);
  const [hash, setHash] = useState(openingHash);
  const route = workbenchRoute(hash);
  const [theme, setTheme] = useState(() => (preference('theme', 'light') === 'dark' ? 'dark' : 'light'));
  const [compact, setCompact] = useState(narrow.matches);
  const [drawer, setDrawer] = useState(false);
  const [collapsed, setCollapsed] = useState(() => preference('collapsed', false) === true);
  const [searchOpen, setSearchOpen] = useState(false);
  const isBoard = route.menu === 'staff' && route.view === 'board';
  const hub = useStaffHub(route.menu === 'staff' ? route.view : null);
  const board = useTeamBoard(isBoard || searchOpen);
  const [boardView, setBoardView] = useState(createBoardView);
  const [destination, setDestination] = useState(null);
  const [addMember, setAddMember] = useState(false);
  const [settingsSection, setSettingsSection] = useState(null);
  const [draftScene, setDraftScene] = useState('general');
  const [drafts, setDrafts] = useState({ general: '', film: '', social: '' });
  const projectDrafts = useRef(new Map());
  const [shotFeedback, setShotFeedback] = useState(null);
  const [projectPanel, setProjectPanel] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deletedIds, setDeletedIds] = useState(() => new Set());
  const [toast, setToast] = useState('');
  const [pins, setPins] = useState(() => {
    const ids = preference('pins', []);
    return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
  });

  const links = useRef(null), mainRef = useRef(null), toastTimer = useRef(null);
  if (!links.current) links.current = savedSections();

  const snapshot = useWorkbenchRead(route.menu === 'tasks' ? 'snapshot' : 'projects', route.menu === 'tasks' ? { limit: 20 } : {});
  const catalog = route.menu === 'tasks' ? { ...snapshot, value: snapshot.value?.projects } : snapshot;
  // A refresh can briefly return the cached list from before a confirmed move.
  const projects = (catalog.value?.projects || []).filter((p) => p.status === 'active' && !deletedIds.has(p.id));
  const unreadDeliveries = useDeliveryInbox(route.menu === 'work' && route.view === 'project' ? route.id : null);
  const activeProject = projects.find((p) => p.id === route.id);
  const sidebar = compact ? drawer : !collapsed;
  const feedback = route.menu==='work' && route.view==='project' && route.id===shotFeedback?.projectId ? shotFeedback : null;

  function openShotFeedback(shot) {
    const current = workbenchRoute(window.location.hash);
    const inProject = current.menu === 'work' && current.view === 'project' && current.id === shot.projectId;
    if (!inProject && (current.menu !== 'tasks' || current.id !== shot.taskId)) throw Error('project_state_changed');
    setShotFeedback(shot);
    if (!inProject) location.hash = '#/work/project/' + encodeURIComponent(shot.projectId);
  }

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    storePreference('theme', theme);
    try { window.webkit?.messageHandlers?.openNovaWindow?.postMessage({ theme }); } catch {}
  }, [theme]);

  useEffect(() => {
    const onStorage = (e) => {
      if (e.key !== 'opennova.workbench.theme' || !e.newValue) return;
      try {
        const next = JSON.parse(e.newValue) === 'dark' ? 'dark' : 'light';
        setTheme((curr) => (curr === next ? curr : next));
      } catch {}
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const nativeWindow = window.webkit?.messageHandlers?.openNovaWindow;
  function handleWindowDrag(e) {
    if (!nativeWindow || e.button !== 0) return;
    if (e.target.closest('button, a, input, select, textarea, [role="button"], [role="menuitem"]')) return;
    try { nativeWindow.postMessage('drag'); } catch {}
  }
  function handleWindowZoom(e) {
    if (!nativeWindow) return;
    if (e.target.closest('button, a, input, select, textarea, [role="button"]')) return;
    try { nativeWindow.postMessage('zoom'); } catch {}
  }

  useEffect(() => {
    const changed = () => {
      const next = workbenchRoute(location.hash);
      if (next.menu === 'work' && next.view === 'project' && deletedIds.has(next.id)) {
        history.replaceState(null, '', defaults.work);
      }
      setHash(location.hash || defaults.work);
      setDrawer(false);
    };
    const resize = () => {
      setCompact(narrow.matches);
      setDrawer(false);
    };
    const onKey = (e) => {
      if (document.querySelector('.wb-delete-dialog[open]')) return;
      if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault();
        setSearchOpen(false);
        setDrawer(false);
        setSettingsSection(current => current ?? 'models');
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k' && !document.querySelector('dialog[open]')) {
        e.preventDefault();
        setSearchOpen((v) => !v);
      } else if (e.key === 'Escape') {
        setSearchOpen(false);
        setDrawer(false);
      }
    };
    if (!location.hash) history.replaceState(null, '', openingHash());
    window.addEventListener('hashchange', changed);
    narrow.addEventListener('change', resize);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('hashchange', changed);
      narrow.removeEventListener('change', resize);
      window.removeEventListener('keydown', onKey);
    };
  }, [deletedIds]);

  useEffect(() => {
    links.current[route.menu] = hash;
    if (route.view !== 'roster') setAddMember(false);
    if (route.view !== 'board') setDestination(null);
    try { sessionStorage.setItem('opennova.workbench.route', hash); } catch {}
    storePreference('lastRoute', hash);
    storePreference('sections', { ...savedSections(), [route.menu]: hash });
    if (mainRef.current) mainRef.current.scrollTop = 0;
  }, [hash, route.menu]);

  function notify(msg) {
    setToast(msg);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(''), 2600);
  }

  function toggleSidebar() {
    if (compact) {
      setDrawer((v) => !v);
      return;
    }
    const next = !collapsed;
    setCollapsed(next);
    storePreference('collapsed', next);
  }

  function togglePin(id) {
    const exists = pins.includes(id);
    const next = exists ? pins.filter((x) => x !== id) : [id, ...pins];
    setPins(next);
    storePreference('pins', next);
    const p = projects.find((x) => x.id === id);
    if (p) notify(exists ? `已取消置顶：${p.name}` : `已置顶：${p.name}`);
  }

  async function archiveProject(proj) {
    try {
      await api.call('project-action', {
        action: 'archive',
        actionId: crypto.randomUUID(),
        projectId: proj.id,
        revision: proj.revision,
      });
      if (pins.includes(proj.id)) {
        const nextPins = pins.filter((x) => x !== proj.id);
        setPins(nextPins);
        storePreference('pins', nextPins);
      }
      catalog.reload();
      if (route.view === 'project' && route.id === proj.id) {
        location.hash = '#/work';
      }
      notify(`已归档项目：${proj.name}`);
    } catch (e) {
      notify(errorText(e));
    }
  }

  function projectDeleted({id, name}) {
    setDeleteTarget(null);
    setDeletedIds(old => new Set(old).add(id));
    if (pins.includes(id)) {
      const next = pins.filter(pin => pin !== id);
      setPins(next);
      storePreference('pins', next);
    }
    setProjectPanel(panel => panel?.id === id ? null : panel);
    setShotFeedback(shot => shot?.projectId === id ? null : shot);
    forgetProjectDrafts(id, projectDrafts.current);
    const viewing = workbenchRoute(location.hash);
    if (viewing.menu === 'work' && viewing.view === 'project' && viewing.id === id) {
      history.replaceState(null, '', defaults.work);
      setHash(defaults.work);
      setDrawer(false);
    }
    catalog.reload();
    notify(`项目「${name}」已移至废纸篓`);
  }

  let crumbs = [{ label: menus[route.menu], href: defaults[route.menu] }];
  if (route.menu === 'work') {
    if (route.view === 'home') {
      crumbs = [{ label: '工作台', href: '#/work' }, { label: '新项目' }];
    } else if (route.view === 'new') {
      if (route.scene && route.mode && workflowModes[route.mode]) {
        crumbs = [
          { label: projectScenes[route.scene], href: `#/work/new/${route.scene}` },
          { label: '新建项目', href: `#/work/new/${route.scene}` },
          { label: workflowModes[route.mode].title },
        ];
      } else if (route.scene) {
        crumbs = [{ label: projectScenes[route.scene], href: `#/work/new/${route.scene}` }, { label: route.scene === 'development' ? '打开项目' : '新建项目' }];
      } else {
        crumbs = [{ label: '工作台', href: '#/work' }, { label: '新项目' }];
      }
    } else if (route.view === 'project') {
      const scName = projectScenes[activeProject?.sceneId] || '通用';
      crumbs = [{ label: scName, href: activeProject?.sceneId ? `#/work/new/${activeProject.sceneId}` : '#/work' }, { label: activeProject?.name || '项目' }];
    }
  } else if (route.menu === 'staff') {
    crumbs = [{ label: '员工', href: '#/staff/roster' }, { label: staffViews[route.view] || '员工名册' }];
  } else {
    crumbs = [{ label: '任务', href: '#/tasks/all' }, { label: taskViews[route.view] || '全部任务', href: '#/tasks/' + route.view }];
    if (route.id) crumbs.push({ label: '任务详情' });
  }

  useEffect(() => {
    document.title = (crumbs.at(-1)?.label || '工作台') + ' · OpenNova';
  }, [crumbs.map((c) => c.label).join('/')]);

  const onTask = (id) => { location.hash = '#/tasks/all/' + id; };
  const connected = !snapshot.error;

  return (
    <OpenSettingsContext.Provider value={setSettingsSection}>
    <div className="wb-shell" data-sidebar={sidebar ? 'open' : 'closed'}>
      <div className="wb-scrim" onClick={() => setDrawer(false)} />

      {/* 1. Primary Vertical Rail */}
      <aside className="wb-rail" aria-label="一级菜单" onMouseDown={handleWindowDrag}>
        {!sidebar && <span className="wb-rail-brand-dot" aria-hidden="true" />}
        {Object.entries(menus).map(([key, label]) => (
          <a
            key={key}
            className="wb-rail-item"
            href={route.menu === key ? hash : links.current[key]}
            aria-current={route.menu === key ? 'page' : undefined}
            onClick={() => setDrawer(false)}
          >
            <Icon name={railIcons[key]} width="19" height="19" />
            <span>{label}</span>
          </a>
        ))}
        <div className="wb-rail-footer">
          <button type="button" className="wb-rail-item" title="设置 (⌘ / Ctrl + ,)" aria-haspopup="dialog" onClick={() => {
            setDrawer(false);
            setSettingsSection('models');
          }}>
            <Icon name="settings" width="19" height="19" />
            <span>设置</span>
          </button>
          <div className="wb-avatar-chip" title="OpenNova Studio">N</div>
        </div>
      </aside>

      {/* 2. Dynamic Secondary Sidebar */}
      <nav id="wb-sidebar" className="wb-sidebar" hidden={!sidebar} aria-label={menus[route.menu] + '导航'}>
        <div className="wb-brand" onMouseDown={handleWindowDrag} onDoubleClick={handleWindowZoom}>
          <a className="wb-brand-lockup" href="#/work" onClick={() => setDrawer(false)}>
            <span className="wb-brand-drop" aria-hidden="true" />
            <span>OpenNova</span>
          </a>
          <button type="button" className="wb-icon-btn" title="收起侧栏" aria-label="收起侧栏" onClick={toggleSidebar}>
            <Icon name="panel" width="15" height="15" />
          </button>
        </div>

        {route.menu === 'work' && (
          <div>
            <a className="wb-new-btn" href="#/work" onClick={() => setDrawer(false)}>
              <Icon name="plus" width="15" height="15" />
              <span>新项目</span>
            </a>
            <button type="button" className="wb-search-trigger" onClick={() => setSearchOpen(true)}>
              <Icon name="search" width="14" height="14" />
              <span>搜索项目与对话…</span>
              <span className="wb-kbd">⌘K</span>
            </button>
          </div>
        )}

        {route.menu === 'staff' && (
          <button type="button" className="wb-search-trigger" style={{ marginTop: 0 }} onClick={() => setSearchOpen(true)}>
            <Icon name="search" width="14" height="14" />
            <span>搜索员工和事项…</span>
            <span className="wb-kbd">⌘K</span>
          </button>
        )}

        <div className="wb-secondary" onClick={(e) => { if (e.target.closest('a')) setDrawer(false); }}>
          {route.menu === 'work' && (
            <ProjectNav
              route={route}
              projects={projects}
              unreadDeliveries={unreadDeliveries}
              pins={pins}
              onTogglePin={togglePin}
              onArchive={(p) => void archiveProject(p)}
              onDelete={setDeleteTarget}
              onInspectInfo={(id) => {
                setProjectPanel({id, view:'info'});
                setDrawer(false);
                location.hash = '#/work/project/' + id;
              }}
              onOpenTasks={(id) => {
                setProjectPanel({id, view:'tasks'});
                setDrawer(false);
                location.hash = '#/work/project/' + id;
              }}
            />
          )}

          {route.menu === 'staff' && (
            <>
              <p className="wb-nav-label">团队</p>
              {Object.entries(staffViews).map(([key, label]) => (
                <a className="wb-section-link" key={key} href={'#/staff/' + key} aria-current={route.view === key ? 'page' : undefined}>
                  <Icon name={{board:'board',skills:'library',watch:'bell'}[key] || 'users'} width="15" height="15" />
                  <span className="title">{label}</span>
                  {key === 'watch' && hub.unseen > 0 && <span className="staff-count">{hub.unseen}</span>}
                </a>
              ))}
              {hub.active && <StaffDirectory hub={hub} onSelect={() => setDrawer(false)} />}
              {isBoard && <BoardDirectory board={board}
                onLocate={ownerId => { setDestination({ ownerId }); setDrawer(false); }}
                onAdd={() => { setAddMember(true); location.hash = '#/staff/roster'; }} />}
            </>
          )}

          {route.menu === 'tasks' && (
            <>
              <p className="wb-nav-label">任务视图</p>
              {Object.entries(taskViews).map(([key, label]) => (
                <a
                  key={key}
                  className="wb-section-link"
                  href={'#/tasks/' + key}
                  aria-current={!route.id && route.view === key ? 'page' : undefined}
                >
                  <Icon name="folder" width="15" height="15" />
                  <span className="title">{label}</span>
                </a>
              ))}
            </>
          )}
        </div>

        {route.menu !== 'work' && !isBoard && !hub.active && <ProjectScope catalog={catalog} />}
      </nav>

      {/* 3. Inset Floating Main Canvas */}
      <div className="wb-stage-wrap">
        <main className="wb-canvas">
          <header className="wb-topbar" onMouseDown={handleWindowDrag} onDoubleClick={handleWindowZoom}>
            <div className="wb-topbar-left">
              {!sidebar && (
                <button type="button" className="wb-icon-btn" title="展开侧栏" aria-label="展开侧栏" onClick={toggleSidebar}>
                  <Icon name="panel" width="15" height="15" />
                </button>
              )}
              <nav className="wb-crumbs" aria-label="当前位置">
                {crumbs.map((c, idx) => (
                  <React.Fragment key={idx}>
                    {idx > 0 && <span className="wb-slash" aria-hidden="true">/</span>}
                    {idx === crumbs.length - 1
                      ? <span aria-current="page">{c.label}</span>
                      : <a href={c.href}>{c.label}</a>}
                  </React.Fragment>
                ))}
              </nav>
            </div>
            <div className="wb-topbar-right">
              <ComputerControls api={api} surface="workbench" slot={approvalSlot} />
              {nativeWindow ? (
                <button
                  type="button"
                  className="wb-companion-pill wb-companion-btn"
                  data-offline={connected ? 'false' : 'true'}
                  title="打开 Nova 伴随对话窗 (⌘2)"
                  onClick={() => { try { nativeWindow.postMessage('open-chat'); } catch {} }}
                >
                  <span className="wb-companion-ring" aria-hidden="true" />
                  <span>{connected ? '打开 Nova 伴随窗' : '连接中断'}</span>
                </button>
              ) : (
                <div className="wb-companion-pill" data-offline={connected ? 'false' : 'true'}>
                  <span className="wb-companion-ring" aria-hidden="true" />
                  <span>{connected ? '本机服务已连接' : '连接中断'}</span>
                </div>
              )}
              <div className="wb-mode-switch" role="group" aria-label="外观模式切换">
                <button type="button" aria-pressed={theme === 'light'} onClick={() => setTheme('light')}>浅色</button>
                <button type="button" aria-pressed={theme === 'dark'} onClick={() => setTheme('dark')}>深空</button>
              </div>
            </div>
          </header>

          <div ref={setApprovalSlot} className="cu-slot" />
          <div className="wb-main" ref={mainRef}>
            {route.menu === 'work' && (
              <>
                {catalog.error && <ReadState read={catalog} />}
                {route.view === 'home' && (
                  <ProjectHome
                    catalogState={catalog.value?.state}
                    draftScene={draftScene}
                    setDraftScene={setDraftScene}
                    drafts={drafts}
                    setDrafts={setDrafts}
                    onCreated={(id) => {
                      catalog.reload();
                      location.hash = '#/work/project/' + id;
                    }}
                    onToast={notify}
                  />
                )}
                {route.view === 'new' && (
                  <NewProject
                    key={`${route.scene || 'home'}:${route.mode || 'cards'}`}
                    scene={route.scene}
                    mode={route.mode}
                    catalogState={catalog.value?.state}
                    draftScene={draftScene}
                    setDraftScene={setDraftScene}
                    drafts={drafts}
                    setDrafts={setDrafts}
                    onCreated={(id) => {
                      catalog.reload();
                      location.hash = '#/work/project/' + id;
                    }}
                    onToast={notify}
                  />
                )}
                {route.view === 'project' && (
                  <ProjectPage
                    key={JSON.stringify([route.id, feedback?.taskId, feedback?.shotId, feedback?.sha256])}
                    id={route.id}
                    catalogProject={activeProject}
                    deliveryId={route.deliveryId}
                    projectDrafts={projectDrafts.current}
                    feedback={feedback}
                    onRequestShotChange={openShotFeedback}
                    onEndFeedback={() => setShotFeedback(current => current === feedback ? null : current)}
                    showInfo={projectPanel?.id === route.id && projectPanel.view}
                    onCloseInfo={() => setProjectPanel(null)}
                    catalogState={catalog.value?.state}
                    onChange={catalog.reload}
                    onTask={onTask}
                  />
                )}
              </>
            )}

            {hub.active && <StaffHub key={route.view} hub={hub} projects={projects} onTask={onTask} />}
            {route.menu === 'staff' && route.view === 'roster' && <StaffArea onTask={onTask} addMember={addMember} />}
            {isBoard && <TeamBoard board={board} catalog={catalog} view={boardView} onView={setBoardView}
              destination={destination} onArrived={() => setDestination(null)} notify={notify} />}
            {route.menu === 'tasks' && <TasksArea route={route} snapshot={snapshot} onRequestShotChange={openShotFeedback} />}
          </div>

          {toast && <div className="wb-toast" role="status" aria-live="polite">{toast}</div>}
        </main>
      </div>

      {deleteTarget && <ProjectDeleteDialog
        key={deleteTarget.id}
        project={deleteTarget}
        current={projects.find(project => project.id === deleteTarget.id)}
        onClose={() => setDeleteTarget(null)}
        onRefresh={catalog.reload}
        onDeleted={projectDeleted}
      />}
      <SearchModal
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        projects={projects}
        board={board}
        onOpenBoard={target => {
          setDestination(target || null);
          setDrawer(false);
          location.hash = '#/staff/board';
        }}
        onOpenProject={(id) => { location.hash = '#/work/project/' + id; }}
        onOpenStaff={() => { location.hash = '#/staff/roster'; }}
        onOpenTasks={() => { location.hash = '#/tasks/all'; }}
      />
      {settingsSection && <WorkbenchSettings initialSection={settingsSection} theme={theme} onThemeChange={setTheme} onClose={() => setSettingsSection(null)} />}
    </div>
    </OpenSettingsContext.Provider>
  );
}

// A verified delivery can supply a narrower per-file action in a nested provider.
createRoot(document.getElementById('root')).render(
  <MarkdownDelegateProvider resolveFileAction={() => undefined}>
    <DeveloperModeProvider api={api}>
      <BoardPreviewContext.Provider value={TeamBoard}><Workbench /></BoardPreviewContext.Provider>
    </DeveloperModeProvider>
  </MarkdownDelegateProvider>
);

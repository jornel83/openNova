// Only receipts from the current project can produce a player. Markdown paths
// are lookup keys, never arguments to a filesystem or preview operation.
export function filmExports(items, projectId) {
  return [...items].filter(item => projectId && item.projectId === projectId &&
    (item.source?.type === 'film' || (item.source?.type === 'video' && item.filmExport)) &&
    !item.source.shotId && item.source.edition && item.source.taskId &&
    (!item.taskId || item.taskId === item.source.taskId) && item.kind === 'video' &&
    Number.isFinite(item.createdAt) && /^[a-f0-9]{64}$/.test(item.version))
    .sort((a,b) => b.createdAt-a.createdAt || a.id.localeCompare(b.id));
}

export const playableFilm = item => item?.status === 'ready' && !item.supersededBy && !!item.capabilities?.preview;

export function deliveryTime(item, messages) {
  if (!item.filmExport || !playableFilm(item)) return item.createdAt;
  // Keep just one native review. A late approval belongs next to its own
  // completion notification, never next to a later run of the same project.
  const source = item.source;
  const notice = messages.findLast(m => m.kind === 'task_notification' && !m.notificationObsolete &&
    ['accepted','completed','needs_user'].includes(m.notificationStatus) &&
    m.projectId === item.projectId && m.taskId === source.taskId && m.createdAt >= item.createdAt &&
    (m.reportId ? m.reportId === source.reportId || source.reportIds?.includes(m.reportId)
      : m.runId && m.runId === source.runId));
  return notice?.createdAt ?? item.createdAt;
}

function localVideoLinks(text) {
  const paths = new Set();
  for (const match of text.matchAll(/\]\(\s*(?:<([^>\n]+)>|([^\s)]+))\s*\)/gu)) {
    let path = (match[1] || match[2]).replace(/^file:\/\/\//i,'/');
    if (!/\.mp4(?:[?#].*)?$/i.test(path)) continue;
    try { path = decodeURIComponent(path); } catch { /* Unknown links cannot fall back to another film. */ }
    paths.add(path);
  }
  return [...paths];
}

function asksToWatch(input) {
  if (/(?:不要|不用|不想|别|无需|停止|取消).{0,6}(?:播放|预览|展示|显示|查看|输出|看)|重做|重新生成|重拍|修改|修订(?!版)|剪辑|样片|首帧|分镜|素材|参考视频|模板|S\d{2}/i.test(input)) return false;
  return /成片|整片|全片|正片|原版|上一版|最终版|交付版|修订版|视频/.test(input) &&
    /播放|回放|预览|回看|查看|看一下|看下|看看|想看|给我看|再看|直接看|显示|展示|发给我|发我|再发|发一下|输出|打开|交付给我/.test(input);
}

export function filmReply(project, message, text, exports) {
  if (!exports.length || message.projectId !== project?.id || message.status !== 'completed' ||
      message.kind === 'task_notification' || message.filmShot || !Number.isFinite(message.createdAt)) return;
  const films = exports.filter(f => f.projectId === project.id && f.createdAt <= message.createdAt);
  const paths = localVideoLinks(text);
  const links = [];
  for (const path of paths) {
    const item = films.find(f => {
      const name = f.filmExport?.path;
      return name && (path === name || path === './'+name || (project.workspace && path === project.workspace+'/'+name));
    });
    if (playableFilm(item)) links.push({id:item.id,path});
  }
  if (paths.length) return links.length ? {id:links[0].id,links} : undefined;
  const input = typeof message.input === 'string' ? message.input : '';
  if (!asksToWatch(input) || /(?:\.mp4\b|https?:\/\/)/i.test(input)) return;
  const requested = input.match(/edition-[a-z0-9_-]+/i)?.[0];
  const item = requested ? films.find(f => f.source.edition === requested)
    : /原版|初版|第一版/.test(input) ? films.at(-1)
    : /上一版|前一版/.test(input) ? films[1] : films[0];
  if (playableFilm(item)) return {id:item.id,links};
}

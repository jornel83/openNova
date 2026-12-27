// Request groups can contain multiple tasks and retries. Only collect attachments
// alongside the generated Git patch from the same execution.
export function codeGroups(items) {
  const rounds = new Map();
  for (const item of items) {
    const s = item.source, task = item.taskId || s?.taskId;
    if (s?.type !== 'report' || !s.artifactId || !task || !(s.runId || s.reportId) || item.proposal || item.deliveryRole) continue;
    const key = JSON.stringify([item.projectId, task, s.runId, s.reportId]);
    if (!rounds.has(key)) rounds.set(key, []);
    rounds.get(key).push(item);
  }
  const groups = [];
  for (const round of rounds.values()) {
    const patch = round.find(i => i.source.patchRunId) || round.find(i => i.kind === 'patch' && /^changes(?:-\d+)?\.patch$/.test(i.name));
    if (!patch) continue;
    const files = round.filter(i => i.kind === 'file' && i.name && !/\.log$/i.test(i.name));
    const logs = round.filter(i => i.kind === 'file' && /\.log$/i.test(i.name));
    groups.push({patch, files, logs});
  }
  return groups;
}

// Git quotes non-ASCII path bytes as octal escapes.
function gitPath(raw) {
  if (!raw.startsWith('"')) return raw;
  return JSON.parse(raw.replace(/(?:\\[0-3][0-7]{2})+/g, seq =>
    decodeURIComponent(seq.replace(/\\([0-3][0-7]{2})/g, (_, oct) => '%' + parseInt(oct,8).toString(16).padStart(2,'0')))));
}

function readSection(text) {
  const lines = text.split('\n');
  let path, old, hunk, added = 0, removed = 0;
  for (const line of lines) {
    if (line.startsWith('@@ ')) {
      const match = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (!match || hunk?.old || hunk?.next) return null;
      hunk = {old:Number(match[1] ?? 1), next:Number(match[2] ?? 1)};
    } else if (hunk) {
      if (line.startsWith('+')) { added++; hunk.next--; }
      else if (line.startsWith('-')) { removed++; hunk.old--; }
      else if (line.startsWith(' ')) { hunk.old--; hunk.next--; }
      else if (line && !line.startsWith('\\ ')) return null;
    } else if (line.startsWith('--- ')) old = gitPath(line.slice(4).split('\t')[0]);
    else if (line.startsWith('+++ ')) {
      const next = gitPath(line.slice(4).split('\t')[0]);
      path = (next === '/dev/null' ? old : next)?.replace(/^[ab]\//,'');
    } else if (line.startsWith('rename to ')) path = gitPath(line.slice(10));
  }
  if (hunk?.old || hunk?.next) return null;
  // Binary, empty and mode-only changes may have no unified headers.
  if (!path) {
    const pair = /^diff --git a\/(.+) b\/\1$/.exec(lines[0]);
    path = pair?.[1];
  }
  if (!path) return null;
  return {path, text, stats:hunk ? {added,removed} : null};
}

// The delivery endpoint returns at most 64 lines. A workspace diff is only
// appropriate on explicit review, and only if it matches the archived bytes.
export async function reviewPatch(call, patch) {
  const {taskId,source,version} = patch;
  if (!source.runId || !/^[a-f0-9]{64}$/.test(version)) return null;
  const diff = await call('background-task-diff',{id:taskId || source.taskId,runId:source.runId});
  return diff.patchSha256 === version && typeof diff.patch === 'string' ? diff.patch : null;
}

export function changeSummary(text, files, truncated=false) {
  const rows = new Map();
  let complete = Boolean(text?.startsWith('diff --git ')) && !truncated;
  if (text?.startsWith('diff --git ')) {
    const sections = text.split(/(?=^diff --git )/m);
    if (truncated) sections.pop();
    for (const section of sections) {
      let row;
      try { row = readSection(section); } catch { /* unsupported quoted path */ }
      if (!row || rows.has(row.path)) { complete = false; continue; }
      if (!/^candidate\/[^/]+\.log$/i.test(row.path)) rows.set(row.path,row);
    }
  }
  const attachments = [];
  for (const item of files) {
    if (!complete && !rows.has(item.name)) rows.set(item.name,{path:item.name});
    const row = rows.get(item.name);
    if (row) (row.items ??= []).push(item);
    else attachments.push(item);
  }
  const entries = [...rows.values()];
  const total = complete && entries.length && entries.every(row => row.stats)
    ? entries.reduce((sum,{stats}) => ({added:sum.added+stats.added,removed:sum.removed+stats.removed}),{added:0,removed:0}) : null;
  return {entries,total,complete,attachments};
}

export function changePage(entries, expanded) {
  return {visible:expanded ? entries : entries.slice(0,3), extra:Math.max(0,entries.length-3)};
}

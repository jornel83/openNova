// Only names used for intermediate recipes and execution traces qualify.
// A JSON extension alone says nothing about the file's role.
const recipe = /^(?:r\d+|(?:.*[._-])?(?:config|configuration|settings|params|manifest|compose|composition|timeline|render|ffmpeg)(?:[._-].+)?)\.(?:json|yaml|yml|toml|ini|conf)$/i;
const log = /(?:\.log|(?:^|[._-])(?:stderr|stdout|trace|debug|logs?)(?:[._-]\d+)?\.(?:txt|jsonl?))$/i;

function technicalAttachment(item, companion) {
  if (!companion || item.source?.type !== 'report' || item.source.workspaceSidecar !== true ||
      item.status !== 'ready' || !['file', 'document'].includes(item.kind) || item.proposal) return false;
  // Active controls (accept, apply, answer, etc.) must never be tucked away.
  if (Object.entries(item.capabilities ?? {}).some(([key, on]) => on && !['open', 'preview', 'feedback'].includes(key))) return false;
  const name = (item.name || '').split(/[\\/]/).pop().toLowerCase();
  if (!recipe.test(name) && !log.test(name)) return false;
  // Keep named deliverables visible even if produced in a scratch workspace.
  return companion.kind !== 'report' ||
    ![companion.title, companion.summary].some(text => text?.toLowerCase().includes(name));
}

// Partition one visible group, preserving object identity and relative order
// within each category. A file shown alone (e.g. a partial history) stays visible.
export function partitionDeliveries(items) {
  const companions = new Map();
  for (const item of items) {
    const source = item.source;
    if (!source?.reportId || source.workspaceSidecar || item.status !== 'ready' || item.kind === 'status') continue;
    if (item.kind === 'report' || !companions.has(source.reportId)) companions.set(source.reportId, item);
  }
  const files = [], reports = [], technical = [];
  for (const item of items) {
    if (item.kind === 'report') reports.push(item);
    else if (technicalAttachment(item, companions.get(item.source?.reportId))) technical.push(item);
    else files.push(item);
  }
  return {primary: [...files, ...reports], technical};
}

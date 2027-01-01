// Project deliveries are a read model. Polling and replay only read host receipts.
import {isFixedRecast,generatesCandidateImage} from '../fixed-recast-policy.mjs';
import {createHash} from 'node:crypto';
import {statSync} from 'node:fs';
import {readJson} from '../tasks/agent-files.mjs';
import {basename, extname, isAbsolute, join, relative, sep} from 'node:path';
import {filmArtifactFileStatus, filmNativeSpecChoice, filmStatus} from '../tasks/film-production.mjs';
import {reportReadiness} from '../team/report-readiness.mjs';
import {analysisSupportIds,isAnalysisCandidate} from '../team/analysis-support.mjs';
import {readExperimentSource} from '../experiments/service.mjs';
import {deliveryDecisions} from './delivery-decisions.mjs';
import {validDeliveryId, validWorkbenchId} from './delivery-destination.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const time = (...values) => values.find(value => Number.isFinite(value) && value >= 0) ?? 0;
const deliveryId = (project, identity, version) => 'delivery-' + hash([project, identity, version]);
const text = (s, limit = 3000) => typeof s === 'string' ? s.trim().slice(0, limit) : '';
const caps = (values = {}) => ({preview:false, open:false, accept:false, feedback:false, ...values});
const compare = (a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
// Attachments from one report share a timestamp. Keep a finished movie on
// the first page even when there are enough source files to fill that page.
const rank = item => item.deliveryRole === 'primary' ? -1 : item.deliveryRole === 'supporting' ? 1 : 0;
const pageOrder = (a,b) => b.createdAt - a.createdAt || rank(a) - rank(b) || compare(a,b);
const fileCaches = new WeakMap();
const inside = (root, path) => {
  if (!isAbsolute(root || '') || !isAbsolute(path || '')) return false;
  const name = relative(root,path);
  return !!name && name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name);
};
const audioFormats = new Set(['mp3','wav','m4a','aac','flac','ogg']);
const supportedPreview = new Set([...audioFormats, ...'png jpg jpeg webp gif mp4 m4v webm mov pdf docx xlsx csv tsv md txt patch diff json js jsx ts tsx py css html yml yaml xml sh mjs cjs'.split(' ')]);
export const maxDeliveryMediaBytes = 512 * 1024 * 1024;

function fileKind(format) {
  if (['png','jpeg','jpg','webp','bmp','tiff','avif'].includes(format)) return 'image';
  if (format === 'gif') return 'gif';
  if (audioFormats.has(format)) return 'audio';
  if (['mp4','mov','m4v','webm','mkv','avi'].includes(format)) return 'video';
  if (['csv','tsv','xlsx','xls','ods'].includes(format)) return 'table';
  if (['pdf','docx','doc','txt','md','rtf','odt'].includes(format)) return 'document';
  if (['patch','diff'].includes(format)) return 'patch';
  return 'file';
}

function receiptStatus(value) {
  if (['completed','succeeded','settled'].includes(value)) return 'ready';
  if (['failed','cancelled','expired'].includes(value)) return 'failed';
  if (['waiting_input','paused','blocked'].includes(value)) return 'waiting_input';
  if (value === 'partial') return 'partial';
  if (['running','pending','queued','processing','waiting_event','submitted','submitting','applying'].includes(value)) return 'working';
  return 'unknown';
}
const fileReasons = {changed:'文件已变化，需要核对交付时的版本。', missing:'交付文件已移走或删除。', too_large:'文件超过归档大小上限。', unverified:'缺少可核验的文件版本。', outdated:'制作素材已更新，请查看当前成片版本。', mismatch:'成片规格与制作目标不符。'};

function descriptor(value) {
  const size = value?.bytes ?? value?.size;
  if (!isAbsolute(typeof value?.path === 'string' ? value.path : '') || !digest(value.sha256) || !Number.isSafeInteger(size) || size <= 0) return;
  return {path:value.path, size, bytes:size, sha256:value.sha256, format:value.format, name:value.name ?? basename(value.path),
    ...(value.version && typeof value.version === 'object' ? {version:value.version} : {})};
}

function boundedSources(list) {
  if (!Array.isArray(list)) return [];
  return list.flatMap(s => {
    try {
      const url = new URL(s?.url);
      return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password
        ? [{url:url.href, title:text(s.title, 240) || url.hostname}] : [];
    } catch { return []; }
  }).slice(0, 24);
}

// Only match destinations already printed in this report against its own receipts.
// Never resolve a path from Markdown on disk or send the archive location to the client.
function reportFileLinks(summary, workspace, attachments) {
  const paths = new Set();
  for (const match of summary.matchAll(/(?:\]\(\s*|\]:[ \t]*)(?:<([^<>\r\n]+)>|([^\s<>()]+))/g)) {
    const destination = (match[1] || match[2]).replace(/^file:\/\/(?=\/(?!\/))/i,'');
    if (/[?#]/.test(destination)) continue;
    try {
      const path = decodeURIComponent(destination);
      if (!/[\x00-\x1f\x7f\\]|^\/\/|(^|\/)\.\.(\/|$)/.test(path)) paths.add(path);
    } catch { /* malformed escapes remain inert */ }
  }
  const links = new Map();
  if (!paths.size) return links;
  for (const {sourcePath, entry} of attachments) {
    const names = [sourcePath];
    if (inside(workspace,sourcePath)) {
      const name = relative(workspace,sourcePath);
      names.push(name, './' + name);
    }
    for (const name of names) if (paths.has(name)) {
      // Conflicting versions in the same report cannot identify a single target.
      links.set(name,links.has(name) && links.get(name) !== entry ? null : entry);
    }
  }
  return links;
}

function runReview(tasks, owner, report) {
  if (!tasks?.supervisor || !tasks.reports) return {};
  const latest = report.runId === owner.runId && (report.assignmentVersion ?? 1) === (owner.assignmentVersion ?? 1) &&
    tasks.reports.currentId(owner) === report.id;
  const review = tasks.supervisor.history(owner.id).find(r => r.reportId === report.id && r.runId === report.runId &&
    (r.assignmentVersion ?? 1) === (report.assignmentVersion ?? 1));
  const reviewStatus = review?.status ?? 'pending';
  const decision = {reviewStatus,keep:review?.source === 'user'};
  const needsUser = ['needs_user','budget_exhausted','failed'].includes(reviewStatus) ||
    ((!owner.management?.enabled || owner.management.paused) && ['pending','paused'].includes(reviewStatus));
  if (!latest || !needsUser || tasks.developmentLocked?.(owner) || owner.closure?.status || !['completed','failed','waiting_input'].includes(owner.status)) return decision;
  const current = tasks.reports.get(report.id);
  if (current.evidence?.candidateReview)
    current.evidence.candidateReview.patchCurrent = tasks.reports.candidatePatchCurrent(owner,current);
  const {evidenceChanged,verificationFailed} = reportReadiness(current,review,true);
  if (evidenceChanged || current.evidence?.execution?.cleanupConfirmed !== true) return decision;
  const answer = owner.kind === 'agent' && owner.status === 'waiting_input' && current.status === 'waiting_input';
  const nativeChoice = answer && owner.filmProduction && filmNativeSpecChoice(owner,tasks.row('run',owner.runId),current);
  const reviewAccept = current.status === 'completed' && !verificationFailed;
  const reviewReturn = owner.kind === 'agent' && current.status !== 'waiting_input';
  return {...decision, keep:true, capabilities:{reviewAccept, reviewReturn, answer},
    ...(nativeChoice ? {nativeSpecShot:nativeChoice.shotId} : {})};
}

function projectReceipts({ops, tasks, projects}, projectId, after) {
  const fixedRecast=isFixedRecast(projects??tasks?.projects,{projectId});
  const db = ops.db;
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
  const read = (sql, ...args) => db.prepare(sql).all(...args).map(row => JSON.parse(row.body));
  const owners = new Map();
  if (tables.has('background_task')) {
    for (const t of read("SELECT body FROM background_task WHERE json_extract(body,'$.projectId')=?", projectId)) {
      if (!t.managementReview && !t.parentTaskId) owners.set(t.id, t);
    }
  }

  const result = new Map(), lineages = new Map(), primaryFiles = new Map(), managed = new Map();
  const films = new Set(), earlierShots = new Map(), reportedRuns = new Set(), specializedRuns = new Set();
  function add({source, identity, version, owner, requestId, at, lineage, ...fields}, files = {}) {
    const taskId = owner?.id, request = requestId ?? owner?.requestId;
    const id = deliveryId(projectId, identity, version);
    if (owner && source.runId === owner.runId && !owner.closure?.status && fields.status === 'working' &&
        ['queued','running','blocked','waiting_event'].includes(owner.status))
      fields.capabilities = {...fields.capabilities,cancel:true};
    const item = {id, projectId, version, createdAt:time(at), ...fields, source,
      ...(taskId ? {taskId} : {}), ...(request ? {requestId:request} : {}),
      groupId:request ?? taskId ?? id};
    const entry = {item, ...files};
    if (!result.has(id)) {
      result.set(id, entry);
      if (lineage) {
        const members = lineages.get(lineage) ?? [];
        members.push(item);
        lineages.set(lineage, members);
      }
    }
    return result.get(id);
  }
  function linkReport(entry, report, attachment) {
    const source = entry.item.source;
    source.reportId = report.id;
    source.reportIds = [...new Set([...(source.reportIds ?? []),report.id])];
    if (attachment.status === 'available') entry.archived ??= descriptor(attachment);
  }
  function file(options, raw, {archived, fileStatus, selectable = false, defaultKind = 'file', defaultTitle = '交付文件', currentPath, archiveOnly = false} = {}) {
    const name = text(raw?.name || (raw?.path && basename(raw.path)) || options.name, 320);
    const format = text(raw?.format || extname(name).slice(1), 30).toLowerCase();
    const kind = format ? fileKind(format) : defaultKind;
    const artifact = descriptor(raw);
    const version = digest(raw?.sha256) ? raw.sha256 : options.version ?? 'receipt';
    const itemStatus = options.status;
    return add({...options, lineage:artifact && options.status === 'ready' ? options.lineage : undefined, kind, version, title:options.title || name || defaultTitle,
      ...(name ? {name} : {}), ...(format ? {format} : {}), ...(artifact ? {size:artifact.size} : {}),
      status:itemStatus, capabilities:caps()}, {artifact, archived, fileStatus, selectable, archiveOnly, currentPath});
  }

  // Film receipts own their shots, including imported jobs that were executed under another task.
  // A concurrent supervisor report must not introduce a second copy of those shots.
  for (const t of owners.values()) {
    if (!t.filmProduction) continue;
    const history = [...(t.filmHistory ?? []), ...(t.filmAttempts ?? [])];
    for (const h of history) films.add(JSON.stringify([h.taskId,h.recordId]));
    for (const h of t.filmAttempts ?? []) earlierShots.set(JSON.stringify([h.taskId,h.recordId]), {owner:t,shotId:h.shotId});
    const videos = tables.has('task_video_remote');
    for (const s of t.filmProduction.shots ?? []) if (s.outputDir && (t.sourceWorkspace || t.cwd)) {
      const recordId = 'video-' + createHash('sha256').update(join(t.sourceWorkspace || t.cwd, s.outputDir)).digest('hex');
      films.add(JSON.stringify([t.id,recordId]));
    }
    if (!videos) continue;
    if (after >= 0) {
      const latestRemote = [...new Set([t.id,...history.map(h => h.taskId)])].some(id => db.prepare(
        "SELECT 1 FROM task_video_remote WHERE json_extract(body,'$.taskId')=? AND coalesce(json_extract(body,'$.deliveredAt'),json_extract(body,'$.updatedAt'),json_extract(body,'$.createdAt'),0)>? LIMIT 1").get(id, after));
      const latestExport = tables.has('task_video_action') && db.prepare(
        "SELECT 1 FROM task_video_action WHERE json_extract(body,'$.taskId')=? AND json_extract(body,'$.name')='video_edit' AND json_extract(body,'$.finishedAt')>? LIMIT 1").get(t.id, after);
      if (!latestRemote && !latestExport) continue;
    }
    // A removed legacy workspace may make a single production unreadable.
    let status;
    try { status = tasks?.filmStatus ? tasks.filmStatus(t.id) : filmStatus(db, t); } catch { continue; }
    const source = {type:t.closure?.status ? 'video' : 'film', taskId:t.id, edition:status.version, runId:t.runId, assignmentVersion:t.assignmentVersion ?? 1, ...(t.closure?.status ? {historical:true} : {})};
    for (const shot of status.shots) {
      if (!shot.recordId) continue;
      films.add(JSON.stringify([shot.sourceTaskId,shot.recordId]));
      const raw = shot.artifact;
      const entry = file({source:{...source, shotId:shot.id, recordId:shot.recordId}, owner:t,
        identity:['film',t.id,shot.id,shot.recordId], lineage:JSON.stringify(['shot',t.id,shot.id]), version:shot.recordId,
        title:shot.id + ' 样片', at:time(shot.readyAt, shot.updatedAt, t.createdAt), accepted:shot.review?.status === 'accepted',
        closed:!!t.closure?.status, status:shot.status === 'succeeded' && !raw ? 'working' : receiptStatus(shot.status),
        ...(!raw && shot.status === 'succeeded' ? {summary:'已生成，正在等待文件下载。'} : {})}, raw, {fileStatus:raw ? shot.fileStatus : undefined, defaultKind:'video'});
      if (raw && digest(raw.sha256)) primaryFiles.set(JSON.stringify([shot.sourceTaskId,raw.path,raw.sha256]), entry);
    }
    if (status.output) {
      const out = status.output;
      // Local links can identify an export, never authorize access to a path.
      // The client still needs the delivery ID and verified version to play or reveal it.
      const workspace = t.sourceWorkspace || t.cwd;
      const filmExport = {
        ...(inside(workspace,out.path) ? {path:relative(workspace,out.path)} : {}),
        ...(Number.isFinite(out.metadata?.duration) ? {duration:out.metadata.duration} : {}),
      };
      const entry = file({source, owner:t, identity:['film',t.id,'export'], lineage:JSON.stringify(['export',t.id]),
        filmExport, title:status.version + ' 成片', at:time(out.readyAt,t.createdAt), accepted:out.review?.status === 'accepted', status:'ready'}, out, {fileStatus:status.outputStatus, defaultKind:'video'});
      if (digest(out.sha256)) primaryFiles.set(JSON.stringify([t.id,out.path,out.sha256]), entry);
    }
  }

  // One edition can be mentioned by multiple tools. The immutable edition or
  // experiment record owns its text. Reading it later creates no new delivery.
  const editions = read(`SELECT body FROM records WHERE kind IN ('project_handoff_edition','experiment_run')
    AND json_extract(body,'$.projectId')=? AND json_extract(body,'$.createdAt')>?`,projectId,after);
  for (const r of editions) {
    let fixed = r;
    if (r.kind === 'experiment_run') {
      try { fixed = readExperimentSource(ops,projectId,r.id); } catch { continue; }
    }
    if (typeof fixed.text !== 'string' || !fixed.text.trim()) continue;
    const version = createHash('sha256').update(fixed.text).digest('hex');
    add({source:{type:'edition',sourceId:r.id},identity:['edition',r.id],version,at:r.createdAt,requestId:r.requestId,
      title:text(fixed.title,320) || '项目成果', summary:text(fixed.text,3000),kind:'report',status:'ready',capabilities:caps({feedback:true})});
  }
  const operations = read(`SELECT body FROM records WHERE kind IN ('tool','task_media')
    AND json_extract(body,'$.projectId')=? AND json_extract(body,'$.operation') IN ('image_generate','gif_generate','media_export','document_generate')
    AND coalesce(json_extract(body,'$.finishedAt'),json_extract(body,'$.deliveredAt'),json_extract(body,'$.createdAt'),0)>?`, projectId, after);
  // The music journal contains private inputs. Project deliveries only need
  // the completed version's artifact, without the prompt or lyrics.
  for(const entry of read(`SELECT json_object('id',id,'artifact',json_extract(body,'$.artifact'),
      'version',json_extract(body,'$.version'),'finishedAt',json_extract(body,'$.finishedAt')) AS body
    FROM records WHERE kind='music_job' AND json_extract(body,'$.projectId')=?
      AND json_extract(body,'$.operation')='music_generate' AND json_extract(body,'$.status')='succeeded'
      AND json_extract(body,'$.finishedAt')>?`,projectId,after)){
    file({source:{type:'operation',operationId:entry.id},identity:['operation',entry.id],
      at:entry.finishedAt,status:'ready',title:'音乐生成 · 第 '+entry.version+' 版'}, entry.artifact, {defaultKind:'audio'});
  }
  for (const r of operations) {
    const background = r.kind === 'task_media';
    const owner = r.taskId && owners.get(r.taskId);
    if (r.taskId && !owner || background && (!owner || r.detached || r.scope === 'evidence')) continue;
    const source = {type:background ? 'task_media' : 'operation', operationId:r.id, ...(owner ? {taskId:owner.id,runId:r.runId,assignmentVersion:r.assignmentVersion ?? 1} : {})};
    const common = {source, owner, requestId:r.requestId, identity:[source.type,r.id], at:time(r.finishedAt,r.deliveredAt,r.createdAt), status:receiptStatus(r.status)};
    if (owner && r.runId) specializedRuns.add(JSON.stringify([owner.id,r.runId]));
    if (r.proposal?.id && r.proposal.projectId === projectId) {
      const p = r.proposal;
      add({...common, identity:['proposal',p.id], source:{...source,proposalId:p.id}, version:p.baseSha256 || p.id, kind:'proposal',
        title:basename(p.basePath || '文档修改对照'), proposal:p, status:p.status === 'pending' || p.status === 'conflict' ? 'waiting_input' : 'ready',
        capabilities:caps({preview:true}), at:time(p.createdAt,common.at)});
      continue;
    }
    if (r.operation === 'document_generate' && (r.phase === 'inspected' || r.proposalId)) continue;
    const raw = r.operation === 'gif_generate' ? r.artifacts?.gif : background ? r.artifacts?.image ?? r.artifacts?.export : r.artifact;
    if (raw?.projectId && raw.projectId !== projectId || raw?.operationId && raw.operationId !== r.id) continue;
    if (raw?.sourceEdition) {
      if (raw.sourceEdition.projectId !== projectId) continue;
      source.sourceId = raw.sourceEdition.sourceId;
    }
    if(fixedRecast&&generatesCandidateImage(r.operation))source.historical=true;
    const primary = r.operation === 'image_generate' ? 'image' : r.operation === 'gif_generate' ? 'gif' : r.operation === 'document_generate' ? 'document' : 'file';
    const titles = {image:'图片生成',gif:'GIF 生成',document:'文档生成',file:'媒体导出'};
    const target = raw?.path || r.targetPath || r.output;
    // Foreground image operations carry the saved file handle from publication.
    // Old receipts lacking that binding retain an unavailable history entry.
    const fileStatus = raw && !background && r.operation === 'image_generate' &&
      (!r.file?.id || r.file.path !== raw.path || r.workspace && !inside(r.workspace,raw.path)) ? 'unverified' : undefined;
    const e = file({...common, name:typeof target === 'string' && basename(target), ...(typeof r.error === 'string' ? {summary:text(r.error, 600)} : {}),
      lineage:target ? JSON.stringify(['path',target]) : undefined}, raw, {archived:raw?.snapshotPath ? descriptor({...raw,path:raw.snapshotPath,version:undefined}) : undefined,
      fileStatus, defaultTitle:titles[primary], defaultKind:primary, selectable:['image_generate','gif_generate'].includes(r.operation)});
    if (owner && raw) primaryFiles.set(JSON.stringify([owner.id,raw.path,raw.sha256]), e);
    if (background) managed.set(r.id, e);
  }

  if (tables.has('task_video_remote') && tables.has('background_task')) {
    const rows = read(`SELECT v.body FROM task_video_remote v JOIN background_task t ON t.id=json_extract(v.body,'$.taskId')
      WHERE json_extract(t.body,'$.projectId')=? AND coalesce(json_extract(v.body,'$.deliveredAt'),json_extract(v.body,'$.updatedAt'),json_extract(v.body,'$.createdAt'),0)>?`, projectId, after);
    for (const r of rows) {
      const owner = owners.get(r.taskId);
      if (!owner) continue;
      const key = JSON.stringify([owner.id,r.id]), prior = earlierShots.get(key);
      if (films.has(key) && !prior) continue;
      if (!r.autoGenerate && !r.artifact) continue;
      specializedRuns.add(JSON.stringify([owner.id,r.runId]));
      const waiting = r.remoteStatus === 'succeeded' && !r.artifact;
      const source = prior ? {type:'video',taskId:prior.owner.id,recordId:r.id,edition:prior.owner.filmProduction.version,shotId:prior.shotId,historical:true}
        : {type:'video',taskId:owner.id,recordId:r.id,runId:r.runId,assignmentVersion:r.assignmentVersion ?? 1};
      const e = file({source, owner:prior?.owner ?? owner,
        identity:prior ? ['film',prior.owner.id,prior.shotId,r.id] : ['video',owner.id,r.id],
        lineage:prior ? JSON.stringify(['shot',prior.owner.id,prior.shotId]) : undefined,
        version:r.id, at:time(r.deliveredAt,r.updatedAt,r.createdAt), name:r.filename, status:waiting ? 'working' : receiptStatus(r.lastError ? 'unknown' : r.remoteStatus),
        ...(waiting ? {summary:'已生成，正在等待文件下载。'} : {}), title:prior ? prior.shotId + ' 旧版样片' : owner.title || '视频生成'}, r.artifact, {defaultKind:'video'});
      if (r.artifact) primaryFiles.set(JSON.stringify([owner.id,r.artifact.path,r.artifact.sha256]), e);
    }
  }

  if (tables.has('team_report')) {
    // Execution logs may contain many megabytes. Only project the user-facing part.
    const rows = read(`SELECT json_set(json_remove(body,'$.taskContext','$.evidence.commands','$.evidence.steps','$.evidence.checks','$.evidence.codeChanges','$.evidence.media','$.evidence.video'),
        '$.codeChangeCount',coalesce(json_array_length(body,'$.evidence.codeChanges'),0)) AS body FROM team_report
      WHERE json_extract(body,'$.projectId')=? AND json_extract(body,'$.createdAt')>? ORDER BY json_extract(body,'$.createdAt'),id`, projectId, after);
    for (const r of rows) {
      const owner = owners.get(r.taskId);
      if (!owner) continue;
      // Older reports predate analysis sidecars. Fetch the full command trail
      // only for unclassified candidates, never for ordinary inbox listings.
      if (r.evidence?.commandVideos?.length && r.artifacts?.some(isAnalysisCandidate)) {
        const original = read('SELECT body FROM team_report WHERE id=?', r.id)[0];
        if (original) {
          const support = analysisSupportIds(original);
          for (const artifact of r.artifacts) if (support.has(artifact.id)) artifact.deliveryRole = 'supporting';
        }
      }
      const runKey = JSON.stringify([owner.id,r.runId]);
      reportedRuns.add(runKey);
      const source = {type:'report', taskId:owner.id, reportId:r.id, runId:r.runId, assignmentVersion:r.assignmentVersion ?? 1};
      const common = {source, owner, at:r.createdAt, status:receiptStatus(r.status)};
      const sources = boundedSources(r.sources), gate = r.evidence?.candidateReview;
      const attachments = [];
      function remember(a,entry) {
        if (a.status === 'available' && isAbsolute(a.sourcePath || '') && digest(a.sha256) && entry.item.version === a.sha256)
          attachments.push({sourcePath:a.sourcePath,entry});
      }
      let hasOutput = false;
      for (const a of r.artifacts ?? []) {
        if (a.mediaRole && !['image','gif','export'].includes(a.mediaRole) || gate?.artifactIds?.includes(a.id)) continue;
        if (a.mediaOperationId) {
          const originating = managed.get(a.mediaOperationId);
          if (originating && originating.item.taskId === owner.id && originating.item.version === a.sha256) {
            linkReport(originating,r,a);
            remember(a,originating);
            hasOutput = true;
            continue;
          }
          const older = db.prepare("SELECT json_extract(body,'$.scope') AS scope, json_extract(body,'$.detached') AS detached, json_extract(body,'$.taskId') AS taskId FROM records WHERE id=? AND kind='task_media' AND json_extract(body,'$.projectId')=?").get(a.mediaOperationId, projectId);
          if (older && older.taskId === owner.id && (older.scope === 'evidence' || older.detached || after >= 0)) { hasOutput = true; continue; }
        }
        // An incremental inbox request may not have loaded the older delivery
        // whose bytes the supervisor is archiving now.
        if (after >= 0 && a.sourcePath && digest(a.sha256)) {
          const priorVideo = tables.has('task_video_remote') && db.prepare(`SELECT 1 FROM task_video_remote WHERE
            json_extract(body,'$.taskId')=? AND json_extract(body,'$.artifact.path')=? AND json_extract(body,'$.artifact.sha256')=?
            AND coalesce(json_extract(body,'$.deliveredAt'),json_extract(body,'$.updatedAt'),json_extract(body,'$.createdAt'),0)<=? LIMIT 1`).get(owner.id,a.sourcePath,a.sha256,after);
          const priorExport = owner.filmProduction && tables.has('task_video_action') && db.prepare(`SELECT 1 FROM task_video_action WHERE
            json_extract(body,'$.taskId')=? AND json_extract(body,'$.result.filmExport.path')=? AND json_extract(body,'$.result.filmExport.sha256')=?
            AND json_extract(body,'$.finishedAt')<=? LIMIT 1`).get(owner.id,a.sourcePath,a.sha256,after);
          if (priorVideo || priorExport) { hasOutput = true; continue; }
        }
        const duplicate = primaryFiles.get(JSON.stringify([owner.id,a.sourcePath,a.sha256]));
        if (duplicate) {
          linkReport(duplicate,r,a);
          remember(a,duplicate);
          hasOutput = true;
          continue;
        }
        hasOutput = true;
        const origin = r.recovery?.kind === 'summary_only' ? r.recovery.reportId : r.id;
        const patchRunId = !gate && !r.recovery && r.status === 'completed' && owner.kind === 'agent' && owner.mode === 'edit' && !owner.closure?.status &&
          r.runId === owner.runId && (r.assignmentVersion ?? 1) === (owner.assignmentVersion ?? 1) && r.codeChangeCount > 0 &&
          !a.sourcePath && /^changes(?:-\d+)?\.patch$/.test(a.name || '') ? r.runId : undefined;
        const attachment = file({...common, source:{...source,artifactId:a.id,...(patchRunId ? {patchRunId} : {})}, identity:['attachment',owner.id,origin,a.id],
          ...(['primary','supporting'].includes(a.deliveryRole) ? {deliveryRole:a.deliveryRole} : {}),
          lineage:a.sourcePath ? JSON.stringify(['attachment',owner.id,a.sourcePath]) : undefined, status:'ready'}, a, {fileStatus:a.status,
          currentPath:a.sourcePath, archiveOnly:true, defaultTitle:'交付附件'});
        if (a.deliveryRole === 'primary' && Array.isArray(r.evidence?.commandVideos)) {
          const video = r.evidence.commandVideos.find(v => v?.artifactId === a.id && v.sha256 === a.sha256 &&
            v.runId === r.runId && v.taskId === owner.id && v.size === a.size);
          if (video && [video.width,video.height].every(n => Number.isSafeInteger(n) && n > 0) &&
              Number.isFinite(video.duration) && video.duration > 0) {
            attachment.item.videoInfo = {width:video.width,height:video.height,duration:video.duration,hasAudio:!!video.audioCodec};
          }
        }
        remember(a,attachment);
      }
      if (tasks?.agentHome && attachments.length > 1) {
        const internal = join(tasks.agentHome({...owner,assignmentVersion:source.assignmentVersion}),'workspace');
        if (attachments.some(a => !inside(internal,a.sourcePath))) {
          for (const {sourcePath,entry} of attachments) {
            if (entry.item.source.artifactId && inside(internal,sourcePath)) entry.item.source.workspaceSidecar = true;
          }
        }
      }
      const summary = text(r.question || r.summary || r.error, 12000);
      const review = runReview(tasks,owner,r);
      if (common.status === 'working' && (owner.runId !== r.runId || owner.status !== r.status || owner.filmProduction || owner.media)) continue;
      if (!review.keep && common.status === 'ready' && !sources.length && (hasOutput || owner.filmProduction || specializedRuns.has(runKey))) continue;
      if (!review.keep && !hasOutput && summary && !sources.length && owner.requestId) {
        const request = db.prepare("SELECT json_extract(body,'$.text') AS text FROM records WHERE id=? AND kind='request' AND json_extract(body,'$.projectId')=?").get(owner.requestId,projectId);
        if (request?.text?.trim() === summary) continue;
      }
      add({...common, identity:['report',owner.id,r.id], version:String(r.version ?? r.id), kind:common.status === 'ready' ? 'report' : 'status',
        title:text(owner.title,320) || '任务结果', summary, sources, ...(review.reviewStatus ? {reviewStatus:review.reviewStatus} : {}),
        ...(review.nativeSpecShot ? {nativeSpecShot:review.nativeSpecShot} : {}), capabilities:caps({feedback:common.status === 'ready', ...review.capabilities})},
        {fileLinks:reportFileLinks(summary,owner.sourceWorkspace || owner.cwd,attachments)});
    }
  }
  for (const t of owners.values()) {
    const runKey = JSON.stringify([t.id,t.runId]);
    if (t.closure?.status || t.filmProduction || reportedRuns.has(runKey) || specializedRuns.has(runKey)) continue;
    if (time(t.updatedAt,t.createdAt) <= after) continue;
    // Reports older than an inbox's watermark still own this run.
    if (after >= 0 && tables.has('team_report') && db.prepare("SELECT 1 FROM team_report WHERE json_extract(body,'$.taskId')=? AND json_extract(body,'$.runId')=? LIMIT 1").get(t.id,t.runId ?? '')) continue;
    const status = receiptStatus(t.status);
    if (status === 'working' && !t.requestId || !t.runId) continue;
    const job = tables.has('background_run') && tables.has('background_job') && db.prepare(`SELECT
      json_extract(j.body,'$.finishedAt') AS finishedAt,json_extract(j.body,'$.exitCode') AS exitCode,json_extract(j.body,'$.error') AS error,
      json_extract(j.body,'$.agentResult.question') AS question,json_extract(j.body,'$.agentResult.text') AS answer,
      json_extract(j.body,'$.artifacts') AS artifacts FROM background_run r JOIN background_job j ON j.id=json_extract(r.body,'$.jobId')
      WHERE r.id=? AND json_extract(r.body,'$.taskId')=? AND json_extract(j.body,'$.taskId')=? AND json_extract(j.body,'$.runId')=r.id`).get(t.runId,t.id,t.id);
    const at = time(job?.finishedAt,t.updatedAt,t.createdAt);
    const source = {type:'task',taskId:t.id,runId:t.runId,assignmentVersion:t.assignmentVersion ?? 1};
    const summary = text(job?.question || job?.answer || job?.error || t.question || t.lastError || t.summary) ||
      (Number.isInteger(job?.exitCode) ? '命令已结束，退出码 ' + job.exitCode + '。' : '');
    const artifacts = job?.artifacts && JSON.parse(job.artifacts);
    if (Array.isArray(artifacts)) {
      for (const [index,a] of artifacts.entries()) if (typeof a?.name === 'string') {
        file({source,owner:t,identity:['job',t.id,t.runId,a.name,index],at,status:'ready'}, a, {defaultTitle:'任务输出'});
      }
      if (status === 'ready' && artifacts.length) continue;
    }
    add({source, owner:t, identity:['task',t.id,t.runId], version:t.runId, at, kind:'status', status,
      title:text(t.title,320) || '后台任务', summary, capabilities:caps()});
  }

  for (const members of lineages.values()) {
    members.sort(compare);
    for (let i = 1; i < members.length; i++) {
      const older = members[i], newer = members[i-1];
      if (older.version !== newer.version) { older.supersededBy = newer.id; newer.previousId = older.id; }
    }
  }
  return result;
}

function availableFile(file, cache) {
  if (file.version) {
    try {
      const stat = statSync(file.path);
      if (['size','ino','mtimeMs','ctimeMs'].some(key => file.version[key] !== undefined && file.version[key] !== stat[key])) return 'changed';
    } catch (error) { return error.code === 'ENOENT' ? 'missing' : 'changed'; }
  }
  return filmArtifactFileStatus(file,{cache});
}

function finish(entry, {decisions, fileCache, tasks}) {
  const item = {...entry.item}, source = item.source;
  if (entry.fileLinks?.size) {
    const links = [];
    for (const [path,target] of entry.fileLinks) {
      if (!target || !finish(target,{decisions,fileCache,tasks}).item.capabilities.open) continue;
      links.push({path,id:target.item.id,version:target.item.version});
    }
    if (links.length) item.fileLinks = links;
  }
  let artifact = entry.artifact;
  if (entry.artifact || entry.fileStatus || ['image','gif','video','audio','document','table','file','patch'].includes(item.kind) && item.status === 'ready') {
    let state = entry.fileStatus && entry.fileStatus !== 'available' ? entry.fileStatus : artifact ? availableFile(artifact,fileCache) : 'unverified';
    let original = state;
    if (entry.archiveOnly && entry.currentPath && artifact) original = availableFile({...artifact,path:entry.currentPath},fileCache);
    if (source.type !== 'film' && state !== 'available' && entry.archived && availableFile(entry.archived,fileCache) === 'available') {
      artifact = entry.archived; state = 'available';
    }
    if (state === 'available' && (item.status === 'ready' || item.status === 'partial')) {
      const historical = original !== 'available' || !!item.supersededBy || source.historical === true;
      if (historical) item.archived = true;
      if (original !== 'available') item.summary = '可查看交付时保存的版本。' + (fileReasons[original] ?? '');
      const previewLimit = ['audio','video'].includes(item.kind) ? maxDeliveryMediaBytes : 64*1024*1024;
      item.capabilities = caps({preview:supportedPreview.has(item.format) && (item.size <= previewLimit || source.type === 'film'),
        open:true, feedback:!historical, accept:!historical && item.status === 'ready' && entry.selectable === true,
        ...(source.patchRunId && !historical ? {apply:true} : {})});
      if (source.patchRunId && tasks?.agentHome) {
        const task = tasks.row('task',source.taskId), home = tasks.agentHome(task);
        let receipts;
        try { receipts = readJson(join(home,'applications.json'),{}); } catch { receipts = {}; }
        if (Object.values(receipts).some(r => r.status === 'applied' && r.patchSha256 === item.version)) {
          item.applied = true;
          item.capabilities.apply = false;
        }
      }
    } else {
      artifact = undefined;
      if (item.status === 'ready') item.status = 'unavailable';
      if (item.status === 'unavailable') item.summary = fileReasons[state] ?? fileReasons.unverified;
    }
  }
  const decision = decisions.get(JSON.stringify([item.id,item.version]));
  if (decision?.acceptedAt !== undefined) item.accepted = true;
  if (decision?.feedbackAt !== undefined) item.feedbackAt = decision.feedbackAt;
  return {item, ...(artifact ? {artifact} : {})};
}

function context(ops) {
  if (!fileCaches.has(ops.db)) fileCaches.set(ops.db,new Map());
  return fileCaches.get(ops.db);
}

function parseCursor(value, projectId) {
  try {
    if (typeof value !== 'string' || value.length > 1024) throw Error();
    const [project,createdAt,id] = JSON.parse(Buffer.from(value,'base64url').toString('utf8'));
    if (project !== projectId || !Number.isFinite(createdAt) || !validDeliveryId(id)) throw Error();
    return {createdAt,id};
  } catch { throw Error('invalid_delivery_cursor'); }
}

export function listProjectDeliveries(deps, {projectId, limit = 50, after = -1, cursor, id, operationId} = {}) {
  if (!validWorkbenchId(projectId) || !Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isFinite(after) || id !== undefined && !validDeliveryId(id) || operationId !== undefined && (!validWorkbenchId(operationId) || id !== undefined)) throw Error('invalid_delivery_query');
  const end = cursor != null && parseCursor(cursor,projectId);
  const records = projectReceipts(deps,projectId,after);
  if (end) end.deliveryRole = records.get(end.id)?.item.deliveryRole;
  const options = {tasks:deps.tasks, decisions:deliveryDecisions(deps.ops.db,projectId), fileCache:context(deps.ops)};
  const entries = id ? (records.has(id) ? [records.get(id)] : []) : [...records.values()].filter(({item}) => item.createdAt > after && (!operationId || item.source.operationId === operationId) && (!end || pageOrder(item,end) > 0)).sort((a,b) => pageOrder(a.item,b.item));
  const page = entries.slice(0,limit), last = page.at(-1)?.item;
  // A long production can push the original film out of the first page of samples.
  // Preserve cursor semantics and include only export receipts, never media bytes.
  const olderFilms = !cursor && !id && !operationId && after === -1
    ? entries.slice(limit).filter(e => e.item.filmExport).map(e => finish(e,options).item) : [];
  return {items:page.map(e => finish(e,options).item), ...(olderFilms.length ? {olderFilms} : {}),
    nextCursor:entries.length > limit ? Buffer.from(JSON.stringify([projectId,last.createdAt,last.id])).toString('base64url') : null};
}

export function resolveDeliveries(deps, projectId, refs) {
  if (!validWorkbenchId(projectId) || !Array.isArray(refs) || !refs.length || refs.some(ref => !validDeliveryId(ref?.id) || typeof ref.version !== 'string' || !ref.version))
    throw Error('invalid_delivery_reference');
  const records = projectReceipts(deps,projectId,-1);
  const options = {tasks:deps.tasks, decisions:deliveryDecisions(deps.ops.db,projectId),fileCache:context(deps.ops)};
  return refs.map(({id,version}) => {
    const entry = records.get(id);
    if (!entry || entry.item.version !== version) throw Error('delivery_version_changed');
    return finish(entry,options);
  });
}

export function resolveDelivery(deps, projectId, ref) {
  return resolveDeliveries(deps,projectId,[ref])[0];
}

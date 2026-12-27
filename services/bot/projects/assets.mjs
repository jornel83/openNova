/** Authenticated project input asset upload and workspace-scoped media preview. */
import { createHash, randomUUID } from 'node:crypto';
import { constants, realpathSync, statSync } from 'node:fs';
import { lstat, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { CHAT_FILE_MAX_COUNT, CHAT_FILE_TOTAL_BYTES, videoTypes, CHAT_MEDIA_MAX_BYTES } from '../chat-file-spec.mjs';
import { attachmentSpec, attachmentHeader } from './attachment-formats.mjs';
import { supportsChatAttachments } from './scenes.mjs';
import { fileHash, signature } from '../tasks/artifact-hash.mjs';
import { validSparkSource } from '../images/ai-edit-spec.mjs';
import { inspectStill } from '../images/ai-edit-files.mjs';
import { checkedMediaFile } from '../images/generator.mjs';

const IMAGE_MAX_BYTES = 30 * 1024 * 1024;
const EDIT_MAX_BYTES = 20 * 1024 * 1024;


const shortDocuments = new Set(['.pdf','.docx','.txt','.md']);
function shortSpec(ext) {
  if (ext === '.doc') return {contentType:'application/msword',kind:'document',maxBytes:20*1024*1024};
  if (shortDocuments.has(ext)) return attachmentSpec(ext);
  if (ext === '.markdown') return attachmentSpec('.md');
  if (ext === '.gif') return;
  return MEDIA_TYPES[ext];
}

const MEDIA_TYPES = Object.freeze({
  '.png': { contentType: 'image/png', kind: 'image', maxBytes: IMAGE_MAX_BYTES },
  '.jpg': { contentType: 'image/jpeg', kind: 'image', maxBytes: IMAGE_MAX_BYTES },
  '.jpeg': { contentType: 'image/jpeg', kind: 'image', maxBytes: IMAGE_MAX_BYTES },
  '.webp': { contentType: 'image/webp', kind: 'image', maxBytes: IMAGE_MAX_BYTES },
  '.gif': { contentType: 'image/gif', kind: 'image', maxBytes: IMAGE_MAX_BYTES },
  ...Object.fromEntries(Object.entries(videoTypes).map(([ext,contentType])=>[ext,{contentType,kind:'video',maxBytes:CHAT_MEDIA_MAX_BYTES}])),
});

function validIdent(value, max = 128) {
  return typeof value === 'string' && new RegExp(`^[\\w-]{1,${max}}$`).test(value);
}

function matchesMagicBytes(ext, header) {
  if (!Buffer.isBuffer(header) || header.length < 4) return false;
  if (ext === '.png') {
    return header.length >= 8 && header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (ext === '.jpg' || ext === '.jpeg') {
    return header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  }
  if (ext === '.gif') {
    const sig = header.subarray(0, 6).toString('ascii');
    return sig === 'GIF87a' || sig === 'GIF89a';
  }
  if (ext === '.webp') {
    return header.length >= 12 && header.subarray(0, 4).toString('ascii') === 'RIFF' && header.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  return attachmentHeader(ext, header);
}

function sanitizeStem(rawStem) {
  const cleaned = String(rawStem || '')
    .normalize('NFC')
    .replace(/[\0/\\:*?"<>|\s]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 72);
  return cleaned || 'asset';
}

async function openUniqueInputFile(inputsDir, baseStem, ext) {
  for (let attempt = 1; attempt <= 50; attempt += 1) {
    const suffix = attempt === 1 ? '' : `-${attempt}`;
    const candidateName = `${baseStem}${suffix}${ext}`;
    const fullPath = join(inputsDir, candidateName);
    try {
      const handle = await open(
        fullPath,
        constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
        0o600
      );
      return { handle, candidateName, fullPath };
    } catch (err) {
      if (err?.code === 'EEXIST') continue;
      throw Error('project_asset_write_failed');
    }
  }
  const fallbackName = `${baseStem}-${randomUUID().slice(0, 8)}${ext}`;
  const fullPath = join(inputsDir, fallbackName);
  const handle = await open(
    fullPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600
  );
  return { handle, candidateName: fallbackName, fullPath };
}

function uploadReceipt(projects, actionId) {
  const row = projects.store.db.prepare('SELECT body FROM opennova_project_command WHERE id=?').get(actionId);
  return row && JSON.parse(row.body);
}

// Moving or refreshing an ordinary project reference must not transfer its upload authority.
export function verifyImageEditUpload(projects, ref) {
  const source = ref?.source;
  const receipt = validIdent(source?.actionId) && uploadReceipt(projects, source.actionId);
  if (!receipt || receipt.source?.kind !== 'image_edit_upload' || source.kind !== 'image_edit_upload' ||
      receipt.source.actionId !== source.actionId || receipt.source.sha256 !== source.sha256 || receipt.source.slot !== source.slot ||
      receipt.projectId !== ref.projectId || receipt.id !== ref.id || receipt.path !== ref.path ||
      ref.kind !== 'file' || ref.status !== 'active' || ref.availability !== 'available' ||
      !receipt.version?.fingerprint || receipt.version.fingerprint !== ref.version?.fingerprint) {
    throw Error('image_edit_source_changed');
  }
}

function sameFile(a, b) {
  return a?.dev === b.dev && a?.ino === b.ino;
}

async function discardUpload(upload) {
  if (!upload) return;
  const { fullPath, identity } = upload;
  // A renamed workspace or replacement must never redirect cleanup to a different file.
  if (identity && !sameFile(await lstat(fullPath).catch(() => null), identity)) return;
  await unlink(fullPath).catch(() => {});
}

export async function uploadProjectAsset({ projects, requests }, input = {}) {
  if (!projects) throw Error('project_required');
  const { projectId, actionId = randomUUID(), slot = 'asset', filename, purpose = '', stream } = input;
  if (!validIdent(projectId) || !validIdent(actionId) || !validIdent(slot, 32)) {
    throw Error('invalid_project_action');
  }
  if (typeof filename !== 'string' || !filename.trim() || filename.length > 240 || filename.includes('\0')) {
    throw Error('invalid_project_asset_name');
  }
  if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
    throw Error('invalid_project_asset_content');
  }

  const project = projects.store.active(projectId);
  const chat = slot === 'asset' && supportsChatAttachments(project.sceneId);
  const editing = ['image-edit','ai-base','ai-ref','beauty-base'].includes(slot);
  if (editing && (project.sceneId !== 'film' || project.recastMode)) throw Error('invalid_project_scene');
  const short = slot === 'short-video';
  const social = slot === 'social-image';
  if ((short || social) && (project.sceneId !== 'social' || input.webClient !== true || (social && project.socialBrief))) {
    throw Error('invalid_project_scene');
  }
  const pinned = editing || chat || short || social;
  if (pinned && /[\/\\\p{Cc}]/u.test(filename)) throw Error('invalid_project_asset_name');
  if (projects.availability(project) !== 'available') {
    throw Error('project_directory_unavailable');
  }

  const rawBase = basename(filename.trim());
  const ext = extname(rawBase).toLowerCase();
  const spec = short ? shortSpec(ext) : (chat && attachmentSpec(ext)) || MEDIA_TYPES[ext];
  if (!spec || ((editing || social) && !['.png', '.jpg', '.jpeg', '.webp'].includes(ext))) throw Error('unsupported_project_asset_type');

  const workspace = pinned && statSync(project.workspace);
  const workspaceReal = await realpath(project.workspace).catch(() => {
    throw Error('project_directory_unavailable');
  });
  if (pinned) {
    const expected = project.managedWorkspace
      ? join(realpathSync(projects.store.home), 'projects', projectId, 'workspace') : project.workspace;
    if (workspaceReal !== expected) throw Error('invalid_project_path');
  }
  const inputsDir = join(workspaceReal, 'inputs');
  await mkdir(inputsDir, { recursive: true, mode: 0o700 });
  const inputsReal = await realpath(inputsDir).catch(() => null);
  if (inputsReal !== inputsDir) throw Error('invalid_project_path');

  const stem = sanitizeStem(rawBase.slice(0, rawBase.length - ext.length));
  const stemRaw = chat && /(^\.|secret|credential|token|password|\.local\.)/i.test(stem+ext) ? 'attachment' : stem;
  const prefixedStem = slot && slot !== 'asset' && !stemRaw.toLowerCase().startsWith(slot.toLowerCase())
    ? `${slot}-${stemRaw}`
    : stemRaw;

  // A retry still consumes and hashes the supplied bytes. Never recreate a missing registered file.
  const upload = pinned && uploadReceipt(projects, actionId) ? null : await openUniqueInputFile(inputsDir, prefixedStem, ext);
  const { handle, fullPath } = upload ?? {};
  const hasher = createHash('sha256');
  const imageChunks = social ? [] : null;
  let totalBytes = 0;
  let header = Buffer.alloc(0);
  let removeOnExit = true;

  try {
    if (pinned && handle) {
      upload.identity = await handle.stat();
      if (realpathSync(fullPath) !== fullPath || !sameFile(statSync(fullPath), upload.identity)) {
        throw Error('invalid_project_path');
      }
    }
    for await (const rawChunk of stream) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (!chunk.length) continue;
      totalBytes += chunk.length;
      if (totalBytes > (slot === 'ai-ref' || social ? 8*1024*1024 : editing ? EDIT_MAX_BYTES : spec.maxBytes)) throw Error('project_asset_too_large');
      imageChunks?.push(chunk);
      if (header.length < 16) {
        header = Buffer.concat([header, chunk.subarray(0, 16 - header.length)]);
      }
      hasher.update(chunk);
      if (!handle) continue;
      let written = 0;
      while (written < chunk.length) {
        const { bytesWritten } = await handle.write(chunk, written, chunk.length - written);
        if (!bytesWritten) throw Error('project_asset_write_failed');
        written += bytesWritten;
      }
    }
    const validHeader = short && ext === '.doc' ? header.subarray(0,8).toString('hex') === 'd0cf11e0a1b11ae1'
      : short && spec.kind === 'document' ? attachmentHeader(ext === '.markdown'?'.md':ext,header)
      : chat && attachmentSpec(ext) ? attachmentHeader(ext, header) : matchesMagicBytes(ext, header);
    if (!totalBytes || !validHeader) {
      throw Error('invalid_project_asset_content');
    }
    await handle?.sync?.();
    removeOnExit = false;
  } finally {
    if (handle) await handle.close().catch(() => {});
    if (removeOnExit) await discardUpload(upload);
  }

  const sha256 = hasher.digest('hex');
  const cleanPurpose = typeof purpose === 'string' ? purpose.replace(/\0/g, '').trim().slice(0, 400) : '';
  const cleanTitle = pinned ? rawBase : rawBase.slice(0, 200);

  try {
    // Decode only the bytes received on the authenticated stream. Never inspect a caller-supplied path.
    const image = social && await inspectStill(Buffer.concat(imageChunks));
    if (image && image.mime !== spec.contentType) throw Error('invalid_project_asset_content');
    if (image && !validSparkSource(image)) throw Error('social_image_input_size');
    const reg = await requests.exclusive(() => {
      const latest = projects.store.active(projectId);
      if (pinned) {
        if (latest.sceneId !== project.sceneId || (editing && latest.recastMode) || latest.workspace !== project.workspace ||
            realpathSync(latest.workspace) !== workspaceReal || !sameFile(statSync(workspaceReal), workspace)) {
          throw Error('project_directory_unavailable');
        }
        // Another stream may have finished this action while this one was still writing.
        const prior = uploadReceipt(projects, actionId);
        if (prior) {
          if (prior.projectId !== projectId || prior.title !== cleanTitle || prior.source?.kind !== (social ? 'social_image_upload' : short ? 'short_video_upload' : chat ? 'chat_upload' : 'image_edit_upload') ||
              (prior.source.slot ?? 'image-edit') !== slot ||
              prior.source.actionId !== actionId || prior.source.sha256 !== sha256) throw Error('project_action_conflict');
          if (social) verifySocialImageUpload(projects, latest, prior.id);
          else if (short) verifyShortVideoUpload(projects, latest, prior.id);
          else if (chat) verifyChatUpload(projects, latest, projects.store.reference(prior.id));
          else verifyImageEditUpload(projects, projects.store.reference(prior.id));
        }
        if ((short || chat || social) && !prior) checkUploadBytes(fullPath, upload?.identity, totalBytes, sha256);
        const path = prior?.path ?? fullPath;
        if (editing && (!path || dirname(path) !== inputsDir || (!prior && !sameFile(statSync(path), upload.identity)) ||
            checkedMediaFile(path, EDIT_MAX_BYTES).sha256 !== sha256)) throw Error('image_edit_source_changed');
        if (prior) return { result: prior };
      }
      return projects.reference({
        action: 'add',
        actionId,
        projectId,
        revision: latest.revision,
        kind: 'file',
        path: fullPath,
        title: cleanTitle,
        ...(social ? {source:{kind:'social_image_upload',actionId,slot,sha256,...image}} : {}),
        ...(short ? {source:{kind:'short_video_upload',actionId,slot,sha256}} : {}),
        ...(chat ? {source:{kind:'chat_upload',actionId,slot,sha256}} : {}),
        ...(editing ? {source:{kind:'image_edit_upload',actionId,sha256,...(slot==='image-edit'?{}:{slot})}} : {}),
        ...(latest.sceneId === 'film' && ['template', 'before', 'after'].includes(slot) ? {source:{kind:'recast_upload',slot,sha256}} : {}),
        purpose: cleanPurpose || `初始上传素材（${slot}）`,
      });
    });
    const path = pinned ? reg.result.path : fullPath;
    if (upload && path !== fullPath) await discardUpload(upload);
    const candidateName = basename(path);
    return {
      projectId,
      reference: reg.result,
      ...(social ? {width:image.width,height:image.height} : {}),
      relativePath: `inputs/${candidateName}`,
      path,
      filename: candidateName,
      originalName: cleanTitle,
      contentType: spec.contentType,
      mediaKind: spec.kind,
      bytes: totalBytes,
      sha256,
      state: projects.state(),
    };
  } catch (err) {
    await discardUpload(upload);
    throw err;
  }
}

export async function readProjectMediaPreview({ projects, socialImage = false }, input = {}) {
  if (!projects) throw Error('project_required');
  const { projectId, path: relInput } = input;
  if (!validIdent(projectId) || typeof relInput !== 'string' || !relInput.trim() || relInput.length > 500 || relInput.includes('\0')) {
    throw Error('invalid_project_media_request');
  }
  const normalizedRel = relInput.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalizedRel || normalizedRel.startsWith('/') || normalizedRel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
    throw Error('invalid_project_media_request');
  }
  const ext = extname(normalizedRel).toLowerCase();
  const project = projects.store.get(projectId);
  const spec = MEDIA_TYPES[ext] ?? (supportsChatAttachments(project.sceneId) && attachmentSpec(ext));
  if (!spec || spec.kind==='document') throw Error('unsupported_project_media');
  if (projects.availability(project) !== 'available') {
    throw Error('project_directory_unavailable');
  }

  const workspaceReal = await realpath(project.workspace).catch(() => {
    throw Error('project_directory_unavailable');
  });
  const candidate = resolve(workspaceReal, normalizedRel);
  const targetReal = await realpath(candidate).catch(() => {
    throw Error('project_media_not_found');
  });
  // Protected uploads and intermediate rasters have their own authorization checks.
  // A raw path (even via a symlink in another project) must not bypass a revoked reference.
  const relCheck = relative(workspaceReal, targetReal);
  if (!socialImage && (/^\.social-native-social-/.test(basename(targetReal)) ||
      (/^social-image/i.test(basename(targetReal)) && projects.store.db.prepare(
        "SELECT 1 FROM opennova_project_command WHERE json_extract(body,'$.source.kind')='social_image_upload' AND json_extract(body,'$.path')=? LIMIT 1"
      ).get(targetReal)))) throw Error('project_media_not_found');
  if (!relCheck || relCheck === '..' || relCheck.startsWith('..' + sep) || isAbsolute(relCheck)) {
    throw Error('project_media_not_found');
  }

  const handle = await open(targetReal, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => {
    throw Error('project_media_not_found');
  });
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > spec.maxBytes) {
      throw Error('project_media_not_found');
    }
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw Error('project_media_not_found');
      offset += bytesRead;
    }
    if (input.expectedSha256 !== undefined &&
        createHash('sha256').update(bytes).digest('hex') !== input.expectedSha256) {
      throw Error('image_edit_source_changed');
    }
    return { bytes, contentType: spec.contentType };
  } finally {
    await handle.close().catch(() => {});
  }
}

function checkUploadBytes(path, identity, size, sha256) {
  try {
    const stat = statSync(path);
    if (!identity || stat.ino!==identity.ino || (identity.dev!==undefined && stat.dev!==identity.dev) ||
        !stat.isFile() || stat.size!==size || realpathSync(path)!==path || fileHash(path)!==sha256 ||
        signature(stat)!==signature(statSync(path)) || realpathSync(path)!==path) throw Error();
  } catch {
    throw Error('project_asset_changed');
  }
}

export function verifySocialImageUpload(projects, project, id) {
  try {
    const ref = projects.store.reference(id);
    const source = ref.source;
    const receipt = validIdent(source?.actionId) && uploadReceipt(projects, source.actionId);
    const image = receipt?.source;
    if (project.sceneId !== 'social' || !receipt || ref.projectId !== project.id || receipt.projectId !== project.id ||
        receipt.id !== id || ref.path !== receipt.path || ref.kind !== 'file' || ref.status !== 'active' ||
        ref.availability !== 'available' || image?.kind !== 'social_image_upload' || image.slot !== 'social-image' ||
        source.kind !== image.kind || source.slot !== image.slot || source.actionId !== image.actionId ||
        source.sha256 !== image.sha256 || !receipt.version?.fingerprint || ref.version?.fingerprint !== receipt.version.fingerprint ||
        dirname(ref.path) !== join(realpathSync(project.workspace), 'inputs')) throw Error();
    checkUploadBytes(ref.path, receipt.version, receipt.version.size, image.sha256);
    return {id,name:receipt.title,path:'inputs/'+basename(ref.path),sha256:image.sha256,
      width:image.width,height:image.height,bytes:receipt.version.size};
  } catch {
    throw Error('project_asset_changed');
  }
}

// The short-video remount check streams all file contents separately. Keep
// the authoritative reference and upload receipt checks common to both paths.
export function shortVideoUploadIdentity(projects, project, id) {
  const ref=projects.store.reference(id), source=ref.source;
  const receipt=validIdent(source?.actionId)&&uploadReceipt(projects,source.actionId);
  const spec=shortSpec(extname(ref.path??'').toLowerCase());
  if(project.sceneId!=='social'||!spec||ref.id!==id||ref.projectId!==project.id||!receipt||
    receipt.id!==ref.id||receipt.projectId!==project.id||receipt.path!==ref.path||
    source.kind!=='short_video_upload'||receipt.source?.kind!==source.kind||
    source.slot!=='short-video'||receipt.source.slot!==source.slot||receipt.source.actionId!==source.actionId||receipt.source.sha256!==source.sha256||
    ref.kind!=='file'||ref.status!=='active'||ref.availability!=='available'||
    !receipt.version?.fingerprint||!ref.observedVersion||
    ['fingerprint','path','ino','size','mtimeMs','ctimeMs'].some(key=>
      receipt.version[key]!==ref.observedVersion[key]||ref.version?.[key]!==ref.observedVersion[key])||
    dirname(ref.path)!==join(realpathSync(project.workspace),'inputs')||ref.version.size>spec.maxBytes)throw Error('project_asset_changed');
  return {id,path:ref.path,type:spec.contentType,name:receipt.title,sha256:source.sha256,version:receipt.version};
}

export function verifyShortVideoUpload(projects, project, id) {
  const {version,...file}=shortVideoUploadIdentity(projects,project,id);
  checkUploadBytes(file.path,version,version.size,file.sha256);
  return file;
}

function verifyChatUpload(projects, project, ref) {
  const source = ref.source;
  const receipt = validIdent(source?.actionId) && uploadReceipt(projects, source.actionId);
  if (!supportsChatAttachments(project.sceneId) || ref.projectId!==project.id || !receipt ||
      receipt.id!==ref.id || receipt.projectId!==project.id || receipt.path!==ref.path ||
      receipt.source?.kind!=='chat_upload' || source.kind!=='chat_upload' ||
      receipt.source.actionId!==source.actionId || receipt.source.sha256!==source.sha256 ||
      ref.kind!=='file' || ref.status!=='active' || ref.availability!=='available' ||
      !receipt.version?.fingerprint || ref.version?.fingerprint!==receipt.version.fingerprint ||
      dirname(ref.path)!==join(realpathSync(project.workspace),'inputs')) throw Error('project_asset_changed');
  const spec = attachmentSpec(extname(ref.path).toLowerCase());
  if (!spec || ref.version.size>spec.maxBytes) throw Error('invalid_project_attachments');
  checkUploadBytes(ref.path, receipt.version, receipt.version.size, source.sha256);
  return {id:ref.id, projectId:project.id, name:receipt.title, path:'inputs/'+basename(ref.path),
    bytes:receipt.version.size, sha256:source.sha256, contentType:spec.contentType};
}

export function requestProjectAssets(projects, expected, ids, prior) {
  if (!expected?.projectId || !Array.isArray(ids) || !ids.length || ids.length>CHAT_FILE_MAX_COUNT ||
      !ids.every(id=>validIdent(id)) || new Set(ids).size!==ids.length) throw Error('invalid_project_attachments');
  if (prior) {
    if (prior.entryProject?.projectId!==expected.projectId ||
        JSON.stringify(prior.assets?.map(a=>a.id))!==JSON.stringify(ids)) throw Error('request_conflict');
    return prior.assets;
  }
  const state = projects.validateExpected(expected);
  const project = projects.store.active(state.projectId);
  if (state.focus!=='work' || !supportsChatAttachments(project.sceneId)) throw Error('invalid_project_scene');
  let total = 0;
  return ids.map(id=>{
    const ref = projects.store.reference(id);
    total += ref.version?.size ?? 0;
    if (total>CHAT_FILE_TOTAL_BYTES) throw Error('invalid_project_attachments');
    return verifyChatUpload(projects, project, ref);
  });
}

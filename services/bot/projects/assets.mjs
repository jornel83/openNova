/** Authenticated project input asset upload and workspace-scoped media preview. */
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, realpath, unlink } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const IMAGE_MAX_BYTES = 30 * 1024 * 1024;
const VIDEO_MAX_BYTES = 200 * 1024 * 1024;

const MEDIA_TYPES = Object.freeze({
  '.png': { contentType: 'image/png', kind: 'image', maxBytes: IMAGE_MAX_BYTES },
  '.jpg': { contentType: 'image/jpeg', kind: 'image', maxBytes: IMAGE_MAX_BYTES },
  '.jpeg': { contentType: 'image/jpeg', kind: 'image', maxBytes: IMAGE_MAX_BYTES },
  '.webp': { contentType: 'image/webp', kind: 'image', maxBytes: IMAGE_MAX_BYTES },
  '.gif': { contentType: 'image/gif', kind: 'image', maxBytes: IMAGE_MAX_BYTES },
  '.mp4': { contentType: 'video/mp4', kind: 'video', maxBytes: VIDEO_MAX_BYTES },
  '.m4v': { contentType: 'video/mp4', kind: 'video', maxBytes: VIDEO_MAX_BYTES },
  '.mov': { contentType: 'video/quicktime', kind: 'video', maxBytes: VIDEO_MAX_BYTES },
  '.webm': { contentType: 'video/webm', kind: 'video', maxBytes: VIDEO_MAX_BYTES },
});

const ISO_BMFF_BRANDS = new Set(['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot']);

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
  if (ext === '.webm') {
    return header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3;
  }
  if (ext === '.mp4' || ext === '.m4v' || ext === '.mov') {
    if (header.length < 8) return false;
    const boxType = header.subarray(4, 8).toString('ascii');
    return ISO_BMFF_BRANDS.has(boxType);
  }
  return false;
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
  if (projects.availability(project) !== 'available') {
    throw Error('project_directory_unavailable');
  }

  const rawBase = basename(filename.trim());
  const ext = extname(rawBase).toLowerCase();
  const spec = MEDIA_TYPES[ext];
  if (!spec) throw Error('unsupported_project_asset_type');

  const workspaceReal = await realpath(project.workspace).catch(() => {
    throw Error('project_directory_unavailable');
  });
  const inputsDir = join(workspaceReal, 'inputs');
  await mkdir(inputsDir, { recursive: true, mode: 0o700 });
  const inputsReal = await realpath(inputsDir).catch(() => null);
  if (inputsReal !== inputsDir) throw Error('invalid_project_path');

  const stemRaw = sanitizeStem(rawBase.slice(0, rawBase.length - ext.length));
  const prefixedStem = slot && slot !== 'asset' && !stemRaw.toLowerCase().startsWith(slot.toLowerCase())
    ? `${slot}-${stemRaw}`
    : stemRaw;

  const { handle, candidateName, fullPath } = await openUniqueInputFile(inputsDir, prefixedStem, ext);
  const hasher = createHash('sha256');
  let totalBytes = 0;
  let header = Buffer.alloc(0);
  let removeOnExit = true;

  try {
    for await (const rawChunk of stream) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (!chunk.length) continue;
      totalBytes += chunk.length;
      if (totalBytes > spec.maxBytes) throw Error('project_asset_too_large');
      if (header.length < 16) {
        header = Buffer.concat([header, chunk.subarray(0, 16 - header.length)]);
      }
      hasher.update(chunk);
      let written = 0;
      while (written < chunk.length) {
        const { bytesWritten } = await handle.write(chunk, written, chunk.length - written);
        if (!bytesWritten) throw Error('project_asset_write_failed');
        written += bytesWritten;
      }
    }
    if (!totalBytes || !matchesMagicBytes(ext, header)) {
      throw Error('invalid_project_asset_content');
    }
    await handle.sync?.();
    removeOnExit = false;
  } finally {
    await handle.close().catch(() => {});
    if (removeOnExit) await unlink(fullPath).catch(() => {});
  }

  const sha256 = hasher.digest('hex');
  const cleanPurpose = typeof purpose === 'string' ? purpose.replace(/\0/g, '').trim().slice(0, 400) : '';
  const cleanTitle = rawBase.slice(0, 200);

  try {
    const reg = await requests.exclusive(() => {
      const latest = projects.store.active(projectId);
      return projects.reference({
        action: 'add',
        actionId,
        projectId,
        revision: latest.revision,
        kind: 'file',
        path: fullPath,
        title: cleanTitle,
        ...(latest.sceneId === 'film' && ['template', 'before', 'after'].includes(slot) ? {source:{kind:'recast_upload',slot,sha256}} : {}),
        purpose: cleanPurpose || `初始上传素材（${slot}）`,
      });
    });
    return {
      projectId,
      reference: reg.result,
      relativePath: `inputs/${candidateName}`,
      path: fullPath,
      filename: candidateName,
      originalName: cleanTitle,
      contentType: spec.contentType,
      mediaKind: spec.kind,
      bytes: totalBytes,
      sha256,
      state: projects.state(),
    };
  } catch (err) {
    await unlink(fullPath).catch(() => {});
    throw err;
  }
}

export async function readProjectMediaPreview({ projects }, input = {}) {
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
  const spec = MEDIA_TYPES[ext];
  if (!spec) throw Error('unsupported_project_media');

  const project = projects.store.get(projectId);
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
  const relCheck = relative(workspaceReal, targetReal);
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
    return { bytes, contentType: spec.contentType };
  } finally {
    await handle.close().catch(() => {});
  }
}

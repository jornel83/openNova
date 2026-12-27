import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtempSync, writeFileSync, symlinkSync, existsSync, readdirSync, rmSync, renameSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Operations } from '../operations.mjs';
import { Requests } from '../requests.mjs';
import { ProjectStore } from '../projects/store.mjs';
import { ProjectService } from '../projects/service.mjs';
import { verifyImageEditUpload } from '../projects/assets.mjs';
import { createControls } from '../controls.mjs';

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
]);

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'nova-project-assets-'));
  const workspace = join(home, 'default-ws');
  const ops = new Operations({ home, workspace });
  const store = new ProjectStore({ ops, home, workspace });
  const sessions = { activate: async () => ({ sessionId: 's1' }), capture: () => ({ sessionId: 's1' }) };
  const context = { capture: () => ({ kind: 'none' }), restore: () => {} };
  const projects = new ProjectService({ store, sessions, router: { classify: async () => ({ focus: 'work', projectId: store.state().projectId }) }, ops, context });
  const requests = new Requests(ops, async (r) => ({ text: r.input }));
  const handle = createControls({ ops, requests, projects, context, health: () => ({ ready: true }) });
  t.after(async () => {
    await requests.close();
    ops.close();
    rmSync(home, { recursive: true, force: true });
  });
  return { home, projects, handle };
}

async function editFixture(t) {
  const env = fixture(t);
  const create = async (actionId, settings = {}) => (await env.handle('/project-action', {
    action: 'create', actionId, sceneId: 'film', name: '图片编辑', ...settings,
  })).result;
  const project = await create('edit-project');
  const upload = (input = {}) => env.handle('/project-asset-upload', {
    projectId: project.id, actionId: 'edit-upload', slot: 'image-edit',
    filename: '角色对比.png', stream: Readable.from([VALID_PNG]), ...input,
  });
  return { ...env, create, project, upload, inputs: join(project.workspace, 'inputs') };
}

test('image-edit upload replays the same registered bytes without new files or references', async (t) => {
  const { projects, project, upload, inputs } = await editFixture(t);
  const result = await upload();
  assert.equal(result.relativePath, 'inputs/image-edit-角色对比.png');
  assert.deepEqual(result.reference.source, { kind: 'image_edit_upload', actionId: 'edit-upload', sha256: result.sha256 });
  const other = await upload({ actionId: 'edit-upload-2' });
  assert.notEqual(other.filename, result.filename);
  const revision = projects.store.get(project.id).revision;
  const replay = await upload({ stream: Readable.from([VALID_PNG.subarray(0, 5), VALID_PNG.subarray(5)]) });
  assert.deepEqual(replay, result);
  await assert.rejects(upload({ filename: '不同文件名.png' }), /project_action_conflict/);
  await assert.rejects(upload({ stream: Readable.from([VALID_PNG, Buffer.from('changed')]) }), /project_action_conflict/);
  assert.equal(projects.store.get(project.id).revision, revision);
  assert.equal(projects.store.references(project.id).length, 2);
  assert.deepEqual(readdirSync(inputs).sort(), [result.filename, other.filename].sort());
});

test('an overlapping image-edit upload only discards its own tentative copy', async (t) => {
  const { upload, inputs, projects, project } = await editFixture(t);
  let first;
  async function* slowStream() {
    yield VALID_PNG.subarray(0, 4);
    first = await upload();
    yield VALID_PNG.subarray(4);
  }
  const replay = await upload({ stream: slowStream() });
  assert.deepEqual(replay, first);
  assert.deepEqual(readdirSync(inputs), [first.filename]);
  assert.equal(projects.store.references(project.id).length, 1);
});

test('image-edit restricts scenes, media, size and input paths without changing recast uploads', async (t) => {
  const { create, upload, inputs } = await editFixture(t);
  const fixed = await create('fixed', { recastMode: 'fixed-template' });
  const social = await create('social', { sceneId: 'social' });
  for (const projectId of [fixed.id, social.id]) await assert.rejects(upload({projectId}), /invalid_project_scene/);
  for (const filename of ['../foo.png', 'a\\b.png']) await assert.rejects(upload({filename}), /invalid_project_asset_name/);
  for (const filename of ['foo.mp4', 'foo.gif']) await assert.rejects(upload({filename}), /unsupported_project_asset_type/);
  await assert.rejects(upload({ filename: 'wrong.jpeg' }), /invalid_project_asset_content/);
  await assert.rejects(upload({ stream: Readable.from([VALID_PNG, Buffer.alloc(20 * 1024 * 1024)]) }), /project_asset_too_large/);
  assert.deepEqual(readdirSync(inputs), []);
  const original = await upload({ projectId: fixed.id, slot: 'before' });
  assert.deepEqual(original.reference.source, {kind:'recast_upload', slot:'before', sha256:original.sha256});
});

test('image-edit rejects forged provenance, cross-project replays and moved references', async (t) => {
  const { handle, create, project, projects, upload } = await editFixture(t);
  const result = await upload();
  const other = await create('other', { directory: project.workspace });
  await assert.rejects(upload({ projectId: other.id }), /project_action_conflict/);
  await assert.rejects(handle('/project-reference', {
    action: 'add', actionId: 'forged', projectId: other.id, revision: other.revision, kind: 'file',
    path: result.path, source: result.reference.source,
  }), /invalid_project_reference_source/);
  await handle('/project-reference', {
    action: 'move', actionId: 'move', projectId: project.id, revision: projects.store.get(project.id).revision,
    referenceId: result.reference.id, targetProjectId: other.id, targetRevision: other.revision,
  });
  const moved = projects.store.reference(result.reference.id);
  assert.throws(() => verifyImageEditUpload(projects, moved), /image_edit_source_changed/);
  await assert.rejects(upload(), /image_edit_source_changed/);
});

test('image-edit never restores missing or replaced bytes and rejects redirected input directories', async (t) => {
  const { inputs, upload, home } = await editFixture(t);
  const result = await upload();
  rmSync(result.path);
  await assert.rejects(upload(), /image_edit_source_changed/);
  assert.deepEqual(readdirSync(inputs), []);
  const changed = Buffer.concat([VALID_PNG, Buffer.from('changed')]);
  writeFileSync(result.path, changed);
  await assert.rejects(upload(), /image_edit_source_changed/);
  assert.deepEqual(readFileSync(result.path), changed);
  const outside = join(home, 'outside');
  renameSync(inputs, outside);
  symlinkSync(outside, inputs);
  await assert.rejects(upload({ actionId: 'edit-next' }), /invalid_project_path/);
  assert.deepEqual(readdirSync(outside), [result.filename]);
});

test('a replacement during an image-edit stream is neither registered nor deleted during cleanup', async (t) => {
  const { inputs, upload, projects, project } = await editFixture(t);
  const png = join(inputs, 'image-edit-角色对比.png');
  async function* replaced() {
    yield VALID_PNG;
    rmSync(png);
    writeFileSync(png, 'unrelated file');
  }
  await assert.rejects(upload({ stream: replaced() }), /image_edit_source_changed/);
  assert.equal(readFileSync(png, 'utf8'), 'unrelated file');
  assert.equal(projects.store.references(project.id).length, 0);
});

test('image-edit rechecks project workspace after streaming and refuses the old project location', async (t) => {
  const { inputs, upload, home, project, projects, handle } = await editFixture(t);
  const original = await upload();
  const directory = join(home, 'new-workspace');
  mkdirSync(directory);
  async function* relocated() {
    yield VALID_PNG;
    await handle('/project-action', {
      action: 'update', projectId: project.id, actionId: 'relocate', directory,
      revision: projects.store.get(project.id).revision,
    });
  }
  await assert.rejects(upload({ actionId: 'edit-next', stream: relocated() }), /project_directory_unavailable/);
  assert.deepEqual(readdirSync(inputs), [original.filename]);
  await assert.rejects(upload(), /image_edit_source_changed/);
  assert.equal(projects.store.references(project.id).length, 1);
});

test('project-asset-upload streams PNG and MP4 into workspace/inputs, registers references, and serves previews', async (t) => {
  const { handle } = fixture(t);
  const created = await handle('/project-action', {
    action: 'create',
    actionId: 'create-film-1',
    sceneId: 'film',
    name: '医美手术demo',
    goal: '换角色测试',
  });
  const projectId = created.result.id;

  const tpl = await handle('/project-asset-upload', {
    projectId,
    actionId: 'up-tpl',
    slot: 'template',
    filename: 'template.mp4',
    purpose: '参考片动作与音轨基准',
    stream: Readable.from([VALID_MP4]),
  });
  assert.equal(tpl.relativePath, 'inputs/template.mp4');
  assert.equal(tpl.mediaKind, 'video');
  assert.equal(tpl.bytes, VALID_MP4.length);

  const before = await handle('/project-asset-upload', {
    projectId,
    actionId: 'up-before',
    slot: 'before',
    filename: '换角色02_前状态.png',
    purpose: '前状态图',
    stream: Readable.from([VALID_PNG]),
  });
  assert.equal(before.relativePath, 'inputs/before-换角色02_前状态.png');

  const detail = await handle('/project-detail', { projectId });
  assert.equal(detail.references.length, 2);
  assert.ok(detail.references.some((r) => r.title === 'template.mp4'));
  assert.ok(detail.references.some((r) => r.title === '换角色02_前状态.png'));

  const preview = await handle('/project-media-preview', { projectId, path: before.relativePath });
  assert.equal(preview.contentType, 'image/png');
  assert.deepEqual(preview.bytes, VALID_PNG);
});

test('project-asset-upload and project-media-preview reject spoofing, traversal, and symlink escape', async (t) => {
  const { home, projects, handle } = fixture(t);
  const created = await handle('/project-action', {
    action: 'create',
    actionId: 'create-sec-1',
    sceneId: 'film',
    name: '安全边界测试',
  });
  const projectId = created.result.id;
  const project = projects.store.get(projectId);

  // Reject unsupported extension
  await assert.rejects(
    () =>
      handle('/project-asset-upload', {
        projectId,
        actionId: 'bad-ext',
        slot: 'before',
        filename: 'script.sh',
        stream: Readable.from([Buffer.from('#!/bin/sh\n')]),
      }),
    /unsupported_project_asset_type/
  );

  // Reject mismatched magic bytes & ensure partial file is unlinked
  await assert.rejects(
    () =>
      handle('/project-asset-upload', {
        projectId,
        actionId: 'bad-magic',
        slot: 'before',
        filename: 'fake.png',
        stream: Readable.from([Buffer.from('not a real png file')]),
      }),
    /invalid_project_asset_content/
  );
  const inputsDir = join(project.workspace, 'inputs');
  if (existsSync(inputsDir)) {
    assert.deepEqual(readdirSync(inputsDir), []);
  }

  // Reject path traversal & symlink escape on preview
  const secretImg = join(home, 'outside.png');
  writeFileSync(secretImg, VALID_PNG);
  symlinkSync(secretImg, join(project.workspace, 'escape.png'));

  await assert.rejects(
    () => handle('/project-media-preview', { projectId, path: '../outside.png' }),
    /invalid_project_media_request/
  );
  await assert.rejects(
    () => handle('/project-media-preview', { projectId, path: 'escape.png' }),
    /project_media_not_found/
  );
});

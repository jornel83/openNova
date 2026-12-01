import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtempSync, writeFileSync, symlinkSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Operations } from '../operations.mjs';
import { Requests } from '../requests.mjs';
import { ProjectStore } from '../projects/store.mjs';
import { ProjectService } from '../projects/service.mjs';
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

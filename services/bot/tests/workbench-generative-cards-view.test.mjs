import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

const root = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(root, 'engine/harness/packages/client/ui-primitives/package.json'));
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const React = require('react');
const { render, fireEvent, act, cleanup } = require('@testing-library/react');

const directory = mkdtempSync(join(tmpdir(), 'nova-gen-cards-view-'));
const bundle = await build({
  stdin: {
    contents: [
      "export { ProjectConversationStream } from './services/bot/web/workbench-conversation.jsx';",
      "export { ConversationMessage } from './services/bot/web/conversation-message.jsx';",
      "export { NewProject, ProjectPage } from './services/bot/web/workbench-projects.jsx';",
      "export { api } from './services/bot/web/workbench-data.mjs';",
    ].join('\n'),
    resolveDir: root,
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  alias: {
    '@opennova/ds-bot': join(root, 'engine/bot/ds-bot/src/client'),
    '@deepseek-ai/dsh-client-ui-primitives': require.resolve('@deepseek-ai/dsh-client-ui-primitives'),
  },
  loader: { '.css': 'empty', '.module.css': 'empty', '.wasm': 'binary' },
  plugins: [
    {
      name: 'shared-react',
      setup(builder) {
        builder.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, (args) => ({
          path: require.resolve(args.path),
          external: true,
        }));
      },
    },
  ],
});
writeFileSync(join(directory, 'views.cjs'), bundle.outputFiles[0].text);
const { ProjectConversationStream, ConversationMessage, NewProject, ProjectPage, api } = require(join(directory, 'views.cjs'));

afterEach(() => cleanup());
after(() => {
  dom.window.close();
  rmSync(directory, { recursive: true, force: true });
});

test('recast retries only the original first message after losing its acknowledgement', async (t) => {
  const project = { id: 'recast-retry', name: '分镜核对', sceneId: 'film' };
  const state = { projectId: project.id, focus: 'work', revision: 4 };
  const uploads = [], creates = [], asks = [], toasts = [], opened = [];
  const storedAtSend = [], storageKey = 'opennova.workbench.kickoff.' + project.id;
  const accepted = new Set();
  t.mock.method(api, 'call', async (name, body) => {
    switch (name) {
      case 'project-action':
        assert.equal(body.action, 'create');
        creates.push(body);
        return { result: project, state };
      case 'ask':
        storedAtSend.push(JSON.parse(window.sessionStorage.getItem(storageKey)));
        asks.push(body);
        if (!accepted.has(body.id)) {
          accepted.add(body.id);
          throw Object.assign(Error('连接中断'), { code: 'network' });
        }
        return { id: body.id, status: 'running', duplicate: true };
      case 'project-detail': return { project };
      case 'projects': return { state };
      case 'snapshot': return { messages: [], projects: { state } };
      default: throw Error(name);
    }
  });
  t.mock.method(api, 'uploadProjectAsset', async ({ slot, file, projectId }) => {
    assert.equal(projectId, project.id);
    uploads.push(slot);
    return { relativePath: 'inputs/' + file.name, originalName: file.name, state };
  });
  const view = render(React.createElement(NewProject, {
    scene: 'film', mode: 'recast', onCreated: (id) => opened.push(id), onToast: (text) => toasts.push(text),
  }));
  for (const [label, fileName, type] of [
    ['模板视频', 'reference.mp4', 'video/mp4'], ['前状态图', 'first.png', 'image/png'], ['后状态图', 'last.png', 'image/png'],
  ]) {
    fireEvent.change(view.getByLabelText('选择' + label), { target: { files: [new File(['fixture'], fileName, { type })] } });
  }
  fireEvent.change(view.getByLabelText('项目名称'), { target: { value: project.name } });
  fireEvent.change(view.getByLabelText('素材来源'), { target: { value: '测试素材' } });
  fireEvent.click(view.getByRole('checkbox'));
  await act(async () => fireEvent.click(view.getByRole('button', { name: /创建项目/ })));
  assert.deepEqual(opened, [project.id]);
  assert.deepEqual(toasts, ['项目和三份素材已保存']);

  await act(async () => view.rerender(React.createElement(ProjectPage, { id: project.id })));
  assert.match(view.getByRole('alert').textContent, /送达状态待确认/);
  await act(async () => fireEvent.click(view.getByRole('button', { name: '重试发送首条消息' })));
  assert.equal(view.queryByRole('button', { name: '重试发送首条消息' }), null);
  assert.equal(creates.length, 1);
  assert.deepEqual(uploads, ['template', 'before', 'after']);
  assert.equal(asks.length, 2);
  assert.deepEqual(asks[1], asks[0]);
  for (const saved of storedAtSend) {
    assert.equal(saved.requestId, asks[0].id);
    assert.equal(saved.text, asks[0].text);
    assert.equal(saved.unconfirmed, true);
  }
  assert.equal(window.sessionStorage.getItem(storageKey), null);
  assert.deepEqual(asks[0].expectedProject, { projectId: project.id, revision: state.revision });
  assert.match(asks[0].text, /inputs\/reference\.mp4/);
  assert.equal(accepted.size, 1);
});

test('a failed project-state read preserves the brief for retry and an accepted request clears its notice', async (t) => {
  const project = { id: 'social-retry', name: '读书封面', sceneId: 'social' };
  const state = { projectId: project.id, focus: 'work', revision: 5 };
  let reads = 0, creates = 0, submitted = null, savedBeforeSelection = null;
  const opened = [], toasts = [];
  t.mock.method(api, 'call', async (name, body) => {
    switch (name) {
      case 'project-action':
        creates++;
        return { result: project };
      case 'projects':
        if (reads === 0) savedBeforeSelection = JSON.parse(window.sessionStorage.getItem('opennova.workbench.kickoff.' + project.id));
        return ++reads === 1 ? {} : { state };
      case 'ask':
        submitted = body;
        throw Object.assign(Error('连接中断'), { code: 'network' });
      case 'snapshot':
        return { messages: submitted ? [{ ...submitted, input: submitted.text, text: '已处理', status: 'completed', kind: 'request' }] : [] };
      case 'project-detail': return { project };
      default: throw Error(name);
    }
  });
  const view = render(React.createElement(NewProject, {
    scene: 'social', mode: 'cover', onCreated: (id) => opened.push(id), onToast: (text) => toasts.push(text),
  }));
  fireEvent.change(view.getByRole('textbox'), { target: { value: project.name } });
  await act(async () => fireEvent.click(view.getByRole('button', { name: /创建项目/ })));
  assert.deepEqual(opened, [project.id]);
  assert.equal(submitted, null);
  assert.deepEqual(toasts, ['已创建「封面设计」项目']);
  await act(async () => view.rerender(React.createElement(ProjectPage, { id: project.id })));
  assert.match(view.getByRole('alert').textContent, /首条消息未能提交/);
  await act(async () => fireEvent.click(view.getByRole('button', { name: '重试发送首条消息' })));
  assert.equal(creates, 1);
  assert.equal(savedBeforeSelection.requestId, submitted.id);
  assert.equal(savedBeforeSelection.text, submitted.text);
  assert.match(submitted.text, /读书封面/);
  assert.equal(view.queryByRole('button', { name: '重试发送首条消息' }), null);
});

test('project replies render GFM tables during streaming and keep pipes in prose and fenced code literal', () => {
  const source = [
    '单独的 A | B 是正文。',
    '',
    '镜头 | 对照 | 时长 | 备注',
    ':--- | :---: | ---: | ---',
    '**近景** | 前\\|后 | 4 秒 | `a\\|b`',
    '',
    '~~~',
    '| literal | code |',
    '| --- | --- |',
    '~~~',
  ].join('\n');
  function conversation(text, streaming) {
    const message = { id: 'markdown', kind: 'request', input: '汇总', status: streaming ? 'running' : 'completed', text: streaming ? '' : text };
    return React.createElement(ProjectConversationStream, {
      project: { id: 'film-1', name: '分镜' }, messages: [message], tasks: [], approvals: [],
      replyStream: { draft: streaming ? { requestId: message.id, status: 'streaming', text } : null },
    });
  }
  const view = render(conversation('单独的 A | B 是正文。\n\n镜头 | 对照', true));
  assert.equal(view.queryByRole('table'), null);
  for (const streaming of [true, false]) {
    view.rerender(conversation(source, streaming));
    const table = view.getByRole('table');
    assert.equal(table.parentElement.tabIndex, 0);
    assert.deepEqual([...table.tHead.rows[0].cells].map((cell) => cell.textContent), ['镜头', '对照', '时长', '备注']);
    const cells = table.tBodies[0].rows[0].cells;
    assert.equal(cells[0].querySelector('strong').textContent, '近景');
    assert.equal(cells[1].textContent, '前|后');
    assert.equal(cells[1].style.textAlign, 'center');
    assert.equal(cells[2].style.textAlign, 'right');
    assert.equal(cells[3].querySelector('code').textContent, 'a|b');
    assert.equal(view.getByText('单独的 A | B 是正文。').tagName, 'P');
    assert.equal(view.container.querySelector('pre code').textContent.trim(), '| literal | code |\n| --- | --- |');
  }
});

test('InteractiveFormCard and MediaGallery render inside ProjectConversationStream and submit structured parameters', async () => {
  const sentPrompts = [];
  const replyText = [
    '已完成本地素材实读：模板时长 13.50 秒。',
    '```json-render',
    JSON.stringify({
      root: 'gallery',
      elements: {
        gallery: {
          type: 'MediaGallery',
          props: {
            title: '项目素材',
            badge: '原始素材',
            collapsible: true,
            items: [
              { label: '模板视频', path: 'inputs/template.mp4', kind: 'video' },
              { label: '前状态图', path: 'inputs/before.png', kind: 'image' },
            ],
          },
        },
      },
    }),
    '```',
    '```json-render',
    JSON.stringify({
      root: 'form',
      elements: {
        form: {
          type: 'InteractiveFormCard',
          props: {
            title: '三格分镜核对',
            badge: '待确认',
            fields: [
              { key: 'order', label: '片尾顺序', kind: 'select', options: ['前状态在上', '后状态在上'], defaultValue: '前状态在上' },
              { key: 'provider', label: '生成方式', kind: 'select', options: ['Seedance 2.0 Fast', 'MiniMax H3'], defaultValue: 'Seedance 2.0 Fast' },
              { key: 'copy', label: '文字要求', kind: 'text', placeholder: '需要保留或修改的字幕' },
            ],
            submitLabel: '确认分镜，开始生成动态小样',
            submitPrefix: '已确认三格分镜参数',
          },
        },
      },
    }),
    '```',
  ].join('\n');

  const view = render(
    React.createElement(ProjectConversationStream, {
      project: { id: 'proj-1', name: '医美手术demo' },
      sceneLabel: '医美影像',
      messages: [
        { id: 'm1', kind: 'request', input: '开始分析', text: replyText, source: 'web', status: 'completed', createdAt: 1000 },
      ],
      tasks: [],
      approvals: [],
      online: true,
      busy: false,
      loading: false,
      onSendPrompt: (text) => sentPrompts.push(text),
    })
  );

  assert.ok(view.getByText('项目素材'));
  assert.ok(view.getByText('三格分镜核对'));
  assert.ok(view.getByText('待确认'));

  fireEvent.change(view.getByLabelText('片尾顺序'), { target: { value: '后状态在上' } });
  fireEvent.change(view.getByLabelText('文字要求'), { target: { value: '保留第7天字幕' } });

  await act(async () => {
    fireEvent.submit(view.getByRole('button', { name: '确认分镜，开始生成动态小样' }).closest('form'));
  });

  assert.equal(sentPrompts.length, 1);
  assert.match(sentPrompts[0], /已确认三格分镜参数/);
  assert.match(sentPrompts[0], /片尾顺序：后状态在上/);
  assert.match(sentPrompts[0], /文字要求：保留第7天字幕/);
  assert.ok(view.getByText('已提交确认'));
});

function loadWorkbenchStyles(t) {
  const stylesheet = document.createElement('style');
  stylesheet.textContent = readFileSync(join(root, 'services/bot/web/workbench.css'), 'utf8');
  document.head.appendChild(stylesheet);
  t.after(() => stylesheet.remove());
}

test('a four-shot storyboard fits the complete frames and video through the subtitle ending', async (t) => {
  loadWorkbenchStyles(t);
  const project = { id: 'four-shot-recast', name: '片尾字幕模板' };
  const prompts = [];
  const previewItems = [
    { label: '人物入画', path: 'analysis/establishing.mp4', kind: 'video', aspectRatio: 'landscape' },
    { label: '人物近景', path: 'analysis/close-up.png' },
    { label: '图形转场', path: 'analysis/graphic.png', aspectRatio: 'square' },
    { label: '字幕片尾', path: 'analysis/end-title.png' },
  ];
  t.mock.method(api, 'call', async (name, { projectId, path }) => {
    assert.equal(name, 'project-media-preview');
    assert.equal(projectId, project.id);
    return new File([], path, { type: path.endsWith('.mp4') ? 'video/mp4' : 'image/png' });
  });
  t.mock.method(URL, 'createObjectURL', (file) => 'blob:test/' + file.name);
  const props = {
    title: '参考片分镜核对', previewItems,
    fields: [{ key: 'copy', label: '字幕要求', kind: 'text', defaultValue: '保留原字幕' }],
    submitPrefix: '确认这四个镜头', submitLabel: '确认分镜',
  };
  const spec = { root: 'form', elements: { form: { type: 'InteractiveFormCard', props } } };
  const gallery = { root: 'materials', elements: { materials: { type: 'MediaGallery', props: {
    title: '项目素材', items: [{ label: '图库原图', path: 'inputs/portrait.png' }],
  } } } };
  const text = [gallery, spec].map((card) => ['```json-render', JSON.stringify(card), '```'].join('\n')).join('\n');
  const view = render(React.createElement(ProjectConversationStream, {
    project, messages: [{ id: 'four-shots', kind: 'request', input: '核对模板', text, status: 'completed' }],
    online: true, onSendPrompt: (prompt) => prompts.push(prompt),
  }));

  await view.findByLabelText('人物入画');
  await Promise.all(previewItems.slice(1).map(({ label }) => view.findByRole('img', { name: label })));
  const confirm = view.getByRole('button', { name: '确认分镜' });
  const frames = [...confirm.form.querySelectorAll('figure .jr-media-frame')];
  assert.deepEqual(frames.map((frame) => [...frame.querySelectorAll('img, video')].map((media) => media.src)),
    previewItems.map(({ path }) => ['blob:test/' + path]));
  assert.deepEqual(frames.map((frame) => window.getComputedStyle(frame).aspectRatio), ['16 / 9', '9 / 16', '1 / 1', '9 / 16']);
  for (const frame of frames) {
    assert.equal(window.getComputedStyle(frame).position, 'relative');
    const style = window.getComputedStyle(frame.querySelector('img, video'));
    assert.equal(style.objectFit, 'contain');
    assert.equal(style.position, 'absolute');
  }
  const thumbnail = await view.findByRole('img', { name: '图库原图' });
  assert.equal(window.getComputedStyle(thumbnail).objectFit, 'cover');
  assert.equal(window.getComputedStyle(thumbnail.parentElement).aspectRatio, '3 / 4');
  const copy = view.getByRole('textbox', { name: '字幕要求' });
  assert.deepEqual([...confirm.form.elements], [copy, confirm]);
  fireEvent.click(confirm);
  assert.deepEqual(prompts, ['确认这四个镜头：\n- 字幕要求：保留原字幕']);
});

test('live storyboard options update the actual preview and keep the selected labels in the confirmation', async (t) => {
  loadWorkbenchStyles(t);
  const project = { id: 'live-storyboard', name: '参考片换角色' };
  const prompts = [];
  t.mock.method(api, 'call', async (name, { projectId, path }) => {
    assert.equal(name, 'project-media-preview');
    assert.equal(projectId, project.id);
    return new File([], path, { type: 'image/png' });
  });
  t.mock.method(URL, 'createObjectURL', (file) => 'blob:test/' + file.name);
  const paths = ['inputs/before.png', 'inputs/after.png'];
  const props = {
    title: '三格分镜核对',
    previewItems: [
      { label: '前状态', path: paths[0] }, { label: '后状态', path: paths[1] },
      { label: '片尾对照', pairPaths: paths },
    ],
    fields: [
      { key: 'order', label: '片尾顺序', kind: 'segmented', options: ['上前下后', '上后下前'] },
      { key: 'framing', label: '人物取景', kind: 'select', options: ['保留原图完整构图', '头肩近景'] },
    ],
    submitPrefix: '我确认以下分镜与制作参数：',
    submitLabel: '确认分镜，进入动态小样',
  };
  const text = ['```json-render', JSON.stringify({ root: 'form', elements: { form: { type: 'InteractiveFormCard', props } } }), '```'].join('\n');
  const view = render(React.createElement(ProjectConversationStream, {
    project, messages: [{ id: 'live-form', kind: 'request', input: '开始分析', text, status: 'completed' }],
    online: true, onSendPrompt: (prompt) => prompts.push(prompt),
  }));
  const pairSources = () => view.getAllByRole('img', { name: '片尾对照' }).map((image) => image.src);
  await view.findAllByRole('img', { name: '片尾对照' });
  assert.deepEqual(pairSources(), paths.map((path) => 'blob:test/' + path));
  for (const image of view.getAllByRole('img')) assert.equal(window.getComputedStyle(image).objectFit, 'contain');

  await act(async () => fireEvent.click(view.getByRole('button', { name: '上后下前' })));
  assert.deepEqual(pairSources(), ['blob:test/inputs/after.png', 'blob:test/inputs/before.png']);
  fireEvent.change(view.getByLabelText('人物取景'), { target: { value: '头肩近景' } });
  for (const image of ['前状态', '后状态'].map((name) => view.getByRole('img', { name }))) {
    assert.equal(image.style.objectFit, 'cover');
    assert.match(image.style.transform, /^scale\(1\.\d+\)$/);
  }
  for (const image of view.getAllByRole('img', { name: '片尾对照' })) {
    assert.equal(window.getComputedStyle(image).objectFit, 'contain');
    assert.equal(image.style.transform, '');
  }
  fireEvent.click(view.getByRole('button', { name: props.submitLabel }));
  assert.deepEqual(prompts, ['我确认以下分镜与制作参数：\n- 片尾顺序：上后下前\n- 人物取景：头肩近景']);
});

test('composed storyboard frames stay intact until their own layout changes, and changed frames request another review', async (t) => {
  const project = { id: 'composed-portraits', name: '人物分镜' };
  const requests = [], prompts = [];
  t.mock.method(api, 'call', async (name, { projectId, path }) => {
    assert.equal(name, 'project-media-preview');
    assert.equal(projectId, project.id);
    requests.push(path);
    return new File([], path, { type: 'image/png' });
  });
  t.mock.method(URL, 'createObjectURL', (file) => 'blob:test/' + file.name);
  const single = { label: '人物', path: 'inputs/before.png', composedPath: 'analysis/r2/portrait.png' };
  const pair = { label: '中段上下对照', pairPaths: ['inputs/before.png', 'inputs/after.png'], composedPath: 'analysis/r2/pair.png' };
  const props = {
    title: '分镜核对', previewItems: [single, pair],
    fields: [
      { key: 'order', label: '对照顺序', kind: 'segmented', options: ['上前下后', '上后下前'], defaultValue: '上后下前' },
      { key: 'framing', label: '人物取景', kind: 'select', options: ['保留原图完整构图', '头肩近景'], defaultValue: '头肩近景' },
      { key: 'subtitle', label: '画面字幕', kind: 'text', defaultValue: '第 2 天', affectsStoryboard: true },
      { key: 'copy', label: '配音建议', kind: 'text' },
    ],
    submitLabel: '确认制作', submitPrefix: '请开始制作',
  };
  const spec = { root: 'form', elements: { form: { type: 'InteractiveFormCard', props } } };
  const text = ['```json-render', JSON.stringify(spec), '```'].join('\n');
  const view = render(React.createElement(ProjectConversationStream, {
    project, messages: [{ id: 'r2', kind: 'request', input: '请核对', text, status: 'completed' }],
    online: true, onSendPrompt: (prompt) => prompts.push(prompt),
  }));
  const imagePaths = (label) => view.getAllByRole('img', { name: label }).map((img) => img.src.replace('blob:test/', ''));
  const selectOrder = (order) => act(async () => fireEvent.click(view.getByText(order, { selector: 'button' })));
  const selectFraming = (value) => act(async () => fireEvent.change(view.getByLabelText('人物取景'), { target: { value } }));

  await view.findByRole('img', { name: single.label });
  await view.findByRole('img', { name: pair.label });
  assert.deepEqual(requests.sort(), [pair.composedPath, single.composedPath]);
  assert.deepEqual(imagePaths(pair.label), [pair.composedPath]);
  assert.equal(view.getByRole('img', { name: single.label }).style.transform, '');
  fireEvent.change(view.getByLabelText('配音建议'), { target: { value: '静音' } });
  assert.ok(view.getByRole('button', { name: '确认制作' }));
  const subtitle = view.getByLabelText('画面字幕');
  fireEvent.change(subtitle, { target: { value: '第 7 天' } });
  assert.ok(view.getByText('当前修改需重新出图复核。'));
  assert.deepEqual(imagePaths(single.label), [single.composedPath]);
  assert.deepEqual(imagePaths(pair.label), [pair.composedPath]);
  fireEvent.change(subtitle, { target: { value: '第 2 天' } });
  assert.ok(view.getByRole('button', { name: '确认制作' }));
  assert.equal(view.queryByText('当前修改需重新出图复核。'), null);

  await selectOrder('上前下后');
  assert.deepEqual(imagePaths(single.label), [single.composedPath]);
  assert.deepEqual(imagePaths(pair.label), pair.pairPaths);
  assert.ok(view.getByRole('button', { name: '提交变更并复核' }));
  await selectOrder('上后下前');
  assert.deepEqual(imagePaths(pair.label), [pair.composedPath]);
  assert.equal(view.queryByText('待重新复核'), null);

  await selectFraming('保留原图完整构图');
  assert.deepEqual(imagePaths(single.label), [single.path]);
  assert.deepEqual(imagePaths(pair.label), [pair.composedPath]);
  await selectFraming('头肩近景');
  const restored = view.getByRole('img', { name: single.label });
  assert.equal(restored.src, 'blob:test/' + single.composedPath);
  assert.equal(restored.style.transform, '');
  assert.ok(view.getByRole('button', { name: '确认制作' }));

  fireEvent.change(subtitle, { target: { value: '' } });
  assert.deepEqual(prompts, []);
  fireEvent.click(view.getByRole('button', { name: '提交变更并复核' }));
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /重新看图复核后交给我确认制作/);
  assert.match(prompts[0], /对照顺序：上后下前/);
  assert.match(prompts[0], /画面字幕：（已清空）/);
  assert.match(prompts[0], /配音建议：静音/);
  assert.doesNotMatch(prompts[0], /请开始制作/);
});

test('VideoReviewCard supports timestamped segment notes and direct approval submission', async () => {
  const sentPrompts = [];
  const replyText = [
    '小样已生成：',
    '```json-render',
    JSON.stringify({
      root: 'vid',
      elements: {
        vid: {
          type: 'VideoReviewCard',
          props: {
            title: '动态小样审阅',
            videoPath: 'exports/sample.mp4',
            segments: [
              { start: 0, end: 2.0, label: '前状态眨眼' },
              { start: 2.0, end: 4.0, label: '后状态回正' },
            ],
            approveLabel: '确认小样，合成成片',
            approvePrompt: '小样已通过，请合成成片。',
          },
        },
      },
    }),
    '```',
  ].join('\n');

  const view = render(
    React.createElement(ProjectConversationStream, {
      project: { id: 'proj-1', name: '医美手术demo' },
      sceneLabel: '医美影像',
      messages: [
        { id: 'm2', kind: 'request', input: '查看小样', text: replyText, source: 'web', status: 'completed', createdAt: 2000 },
      ],
      tasks: [],
      approvals: [],
      online: true,
      busy: false,
      loading: false,
      onSendPrompt: (text) => sentPrompts.push(text),
    })
  );

  fireEvent.click(view.getByRole('button', { name: /2\.00–4\.00 秒 后状态回正/ }));
  const noteInput = view.getByPlaceholderText(/后状态回正/);
  fireEvent.change(noteInput, { target: { value: '转头幅度再柔和一点' } });
  fireEvent.click(view.getByRole('button', { name: '添加批注' }));
  assert.ok(view.getByText(/2\.00–4\.00 秒（后状态回正）：转头幅度再柔和一点/));

  fireEvent.click(view.getByRole('button', { name: /提交修改意见/ }));
  assert.equal(sentPrompts.length, 1);
  assert.match(sentPrompts[0], /针对「动态小样审阅」的修改意见/);
  assert.match(sentPrompts[0], /转头幅度再柔和一点/);
});

test('Companion ConversationMessage strips raw json-render blocks and renders workbench jump card', () => {
  const bot = { id: 'chief', name: 'OpenNova', color: 'blue', avatar: { shape: 'drop' } };
  let openedWorkbench = 0;
  const textWithCard = [
    '已为你生成三格分镜核对卡：',
    '```json-render',
    JSON.stringify({
      root: 'form',
      elements: {
        form: { type: 'InteractiveFormCard', props: { title: '三格分镜核对', fields: [] } },
      },
    }),
    '```',
  ].join('\n');

  const view = render(
    React.createElement(ConversationMessage, {
      message: { id: 'req-1', source: 'web', input: '开始分析', status: 'completed', text: textWithCard, createdAt: 1000 },
      replyStream: { draft: null },
      roster: { bots: [bot], byId: { chief: bot }, roomsById: {} },
      botId: bot.id,
      sessionId: 'conv',
      actions: { openSession: () => {}, quote: () => {} },
      onOpenTask: () => {},
      onOpenWorkbench: () => { openedWorkbench += 1; },
    })
  );

  assert.doesNotMatch(view.container.textContent, /InteractiveFormCard/);
  const jumpBtn = view.getByRole('button', { name: /三格分镜核对/ });
  fireEvent.click(jumpBtn);
  assert.equal(openedWorkbench, 1);
});

test('workbench and companion retain complete content and identify a truncated card after the stream ends', () => {
  const complete = {
    root: 'form', elements: {
      form: { type: 'InteractiveFormCard', props: { title: '已生成的分镜', submitLabel: '确认制作', fields: [] }, children: ['next'] },
      next: { type: 'ActionChip', props: { label: '下一步' }, on: { press: { action: 'sendPrompt', params: { text: '开始制作' } } } },
    },
  };
  const partialText = [
    '本轮已完成抽帧。', '```json-render', JSON.stringify(complete), '```',
    '```json-render', '{"root":"shots","elements":{"shots":{"type":"InteractiveFormCard","props":{"previewItems":[{"aspectRatio":"portrait',
  ].join('\n');
  const message = { id: 'ended', input: '整理分镜', status: 'failed', error: 'agent_timeout', partialText, createdAt: 1000 };
  const replyStream = { draft: null };
  const workbench = render(React.createElement(ProjectConversationStream, {
    project: { id: 'p', name: '测试项目' }, messages: [message], online: true, replyStream,
  }));
  assert.ok(workbench.getByText('本轮已完成抽帧。'));
  assert.ok(workbench.getByText('已生成的分镜'));
  assert.ok(workbench.getByRole('button', { name: '确认制作' }).disabled);
  assert.ok(workbench.getByRole('button', { name: '下一步' }).disabled);
  assert.ok(workbench.getByText('交互卡片未生成完整。'));
  assert.match(workbench.container.textContent, /超时/);
  assert.doesNotMatch(workbench.container.textContent, /json-render|aspectRatio|正在生成交互卡片/);
  workbench.unmount();

  const bot = { id: 'chief', name: 'OpenNova' };
  const companion = render(React.createElement(ConversationMessage, {
    message: { ...message, status: 'cancelled', error: undefined }, replyStream,
    roster: { bots: [bot], byId: { chief: bot }, roomsById: {} }, botId: bot.id, sessionId: 'conv',
    actions: { openSession: () => {}, quote: () => {} },
  }));
  assert.ok(companion.getByText('本轮已完成抽帧。'));
  assert.ok(companion.getByRole('button', { name: /已生成的分镜/ }));
  assert.ok(companion.getByText('交互卡片未生成完整。'));
  assert.doesNotMatch(companion.container.textContent, /json-render|aspectRatio|正在工作台生成/);
});

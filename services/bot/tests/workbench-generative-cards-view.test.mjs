import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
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
const { ProjectConversationStream, ConversationMessage } = require(join(directory, 'views.cjs'));

afterEach(() => cleanup());
after(() => {
  dom.window.close();
  rmSync(directory, { recursive: true, force: true });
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

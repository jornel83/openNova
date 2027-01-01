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
const { render, fireEvent, act, cleanup, waitFor } = require('@testing-library/react');

const directory = mkdtempSync(join(tmpdir(), 'nova-chat-dock-view-'));
const bundle = await build({
  stdin: {
    contents: "export {ProjectContext,developmentHistory} from './services/bot/web/projects.jsx'; export {VoiceDevices} from './services/bot/web/voice-devices.jsx'; export {NovaRing} from './services/bot/web/nova-ring.jsx';",
    resolveDir: root,
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  plugins: [
    {
      name: 'shared-react',
      setup(builder) {
        builder.onResolve({ filter: /^react(?:\/.*)?$/ }, (args) => ({
          path: require.resolve(args.path),
          external: true,
        }));
      },
    },
  ],
});
writeFileSync(join(directory, 'views.cjs'), bundle.outputFiles[0].text);
const { ProjectContext, developmentHistory, VoiceDevices, NovaRing } = require(join(directory, 'views.cjs'));

afterEach(() => cleanup());
after(() => {
  dom.window.close();
  rmSync(directory, { recursive: true, force: true });
});

test('companion restricts only the flagged current project or original retry target in standard mode', () => {
  const view = {projects:[{id:'old',selfDevelopment:true},{id:'local',sceneId:'development'},{id:'project-opennova'}]};
  assert.equal(developmentHistory(view,'old',false),true);
  assert.equal(developmentHistory(view,'old',true),false);
  for (const id of ['local','project-opennova',null]) assert.equal(developmentHistory(view,id,false),false);
});

test('ProjectContext dock mode switches projects via search popover and exposes full overview tab', async () => {
  const alpha = { id: 'alpha', name: '眼周恢复演示片', goal: '生成双版本演示片', directory: '/work/eye', revision: 2, status: 'active' };
  const beta = { id: 'beta', name: '语音链路选型', goal: '整理音频选型结论', directory: '/work/audio', revision: 1, status: 'active' };
  const catalog = { projects: [alpha, beta], state: { projectId: 'alpha', focus: 'work', revision: 5 } };
  const sent = [];
  const api = {
    call: async (name, body) => {
      sent.push({ name, body });
      if (name === 'projects') return catalog;
      if (name === 'project-detail') {
        const p = body.id === 'beta' ? beta : alpha;
        return { project: p, references: [], records: [], tasks: [], summary: { decisions: [], options: [], questions: [], nextSteps: [], tasks: [], reports: [] } };
      }
      if (name === 'project-experiments') return { runs: [], nextOffset: null };
      return catalog;
    },
  };

  const view = render(React.createElement(ProjectContext, { mode: 'dock', api, view: catalog }));
  const trigger = view.getByRole('button', { name: /眼周恢复演示片/ });
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');

  await act(async () => fireEvent.click(trigger));
  assert.ok(view.getByRole('dialog', { name: '项目切换与概览' }));
  assert.ok(view.getByRole('tab', { name: '切换项目' }));
  assert.ok(view.getByRole('tab', { name: '项目资料与摘要' }));

  const search = view.getByPlaceholderText('筛选项目…');
  fireEvent.change(search, { target: { value: '语音' } });
  const opt = view.getByRole('option', { name: /语音链路选型/ });
  await act(async () => fireEvent.click(opt));

  const actionCall = sent.find((c) => c.name === 'project-action');
  assert.equal(actionCall.body.action, 'select');
  assert.equal(actionCall.body.projectId, 'beta');
  assert.equal(actionCall.body.revision, 5);
  assert.equal(view.queryByRole('dialog', { name: '项目切换与概览' }), null);

  await act(async () => fireEvent.click(trigger));
  await act(async () => fireEvent.click(view.getByRole('tab', { name: '项目资料与摘要' })));
  await waitFor(() => assert.ok(view.getByRole('heading', { name: '眼周恢复演示片' })));
});

test('VoiceDevices dock mode opens upward audio settings popover and preserves device selection', async () => {
  const devices = [
    { id: 'uid:mic', name: 'Mac 麦克风', inputChannels: 1, outputChannels: 0 },
    { id: 'uid:spk', name: 'AirPods Pro', inputChannels: 0, outputChannels: 2 },
  ];
  const catalog = { devices, defaultInput: 'uid:mic', defaultOutput: 'uid:spk', selection: { input: null, output: null }, revision: 0 };
  const calls = [];
  const api = {
    call: async (name, body) => {
      calls.push({ name, body });
      if (name === 'voice-devices') return structuredClone(catalog);
      if (name === 'voice-devices-select') {
        return { ...catalog, selection: { input: body.input, output: body.output }, revision: 1, apply: 'next_start' };
      }
      throw Error('unexpected');
    },
  };
  const voice = { voiceInstanceId: 'standby', connected: true, phase: 'standby', capture: 'off', audioEnabled: false, deviceRevision: 0, devices: { input: null, output: null } };
  const view = render(React.createElement(VoiceDevices, { mode: 'dock', api, voice, online: true }));
  const trigger = view.getByRole('button', { name: '音频设备' });
  await act(async () => fireEvent.click(trigger));
  await waitFor(() => assert.equal(view.getByLabelText('外放').disabled, false));
  fireEvent.change(view.getByLabelText('外放'), { target: { value: 'uid:spk' } });
  await act(async () => fireEvent.submit(view.getByRole('button', { name: '保存选择' }).closest('form')));
  assert.equal(calls.find((c) => c.name === 'voice-devices-select').body.output, 'uid:spk');
  assert.ok(view.getByText('设备选择已保存，下次开启语音时使用。'));
});

test('NovaRing renders compact and hero sizes with unique SVG gradient IDs', () => {
  const view = render(
    React.createElement(
      'div',
      null,
      React.createElement(NovaRing, { state: 'listening', size: 'compact' }),
      React.createElement(NovaRing, { state: 'idle', size: 'hero' }),
    ),
  );
  const grads = [...view.container.querySelectorAll('linearGradient')].map((el) => el.id);
  assert.equal(grads.length, 2);
  assert.notEqual(grads[0], grads[1]);
  assert.ok(view.container.querySelector('.nova-ring.is-hero'));
});

import test, {after, afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {build} from 'esbuild';

const root = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(root, 'engine/harness/packages/client/ui-primitives/package.json'));
const {JSDOM} = require('jsdom');
const dom = new JSDOM('<!doctype html><body></body>', {url:'http://localhost'});
globalThis.window = dom.window;
globalThis.document = window.document;
globalThis.HTMLElement = window.HTMLElement;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.HTMLDialogElement.prototype.showModal ??= function() { this.open = true; };
window.HTMLDialogElement.prototype.close ??= function() { this.open = false; };
const React = require('react');
const {render, fireEvent, act, cleanup, within} = require('@testing-library/react');
const dir = mkdtempSync(join(tmpdir(), 'nova-bailian-save-'));
afterEach(cleanup);
after(() => { dom.window.close(); rmSync(dir, {recursive:true, force:true}); });
const bundle = await build({
  stdin: {contents:`export { WorkbenchSettings } from './services/bot/web/workbench-settings.jsx';
    export { api } from './services/bot/web/workbench-data.mjs';`, resolveDir:root},
  bundle:true, write:false, platform:'node', format:'cjs', jsx:'automatic', loader:{'.css':'empty'},
  plugins:[{name:'shared-react', setup(builder) {
    builder.onResolve({filter:/^react(?:\/.*)?$/}, args => ({path:require.resolve(args.path), external:true}));
  }}],
});
writeFileSync(join(dir, 'settings.cjs'), bundle.outputFiles[0].text);
const {WorkbenchSettings, api} = require(join(dir, 'settings.cjs'));

function openMedia(t, managed = false) {
  const calls = [];
  let configured = managed;
  t.mock.method(api, 'call', async (name, body) => {
    calls.push([name, body]);
    if (name==='media-image-model') return {provider:'spark',revision:'initial',available:{spark:false,ark:false}};
    if (body.provider !== 'bailian') return {status:'missing', configured:false};
    if (name === 'media-credential-save') configured = true;
    return {status:configured ? 'configured' : 'missing', configured, managed};
  });
  const view = render(React.createElement(WorkbenchSettings, {initialSection:'media', onClose:()=>{}}));
  const card = within(view.getByRole('article', {name:'阿里云百炼'}));
  return {card, calls};
}

const reads = [['media-image-model', {}], ['media-credentials', {provider:'spark'}], ['media-credentials', {}], ['media-credentials', {provider:'bailian'}]];

test('Bailian first save and replacement use only the save action and leave Ark unchanged', async t => {
  const {card, calls} = openMedia(t);
  const input = await card.findByLabelText('百炼 API Key');
  assert.equal(input.type, 'password');
  assert.ok(card.getByText('尚未配置'));
  const expected = [...reads];
  for (const value of ['fixture-first', 'fixture-next']) {
    const save = card.getByRole('button');
    assert.equal(save.textContent, '保存凭据');
    assert.equal(card.queryByText(/授权|推理权限|清除/), null);
    assert.ok(save.disabled);
    fireEvent.change(input, {target:{value:'   '}});
    assert.ok(save.disabled);
    fireEvent.submit(input.form);
    assert.deepEqual(calls, expected);
    fireEvent.change(input, {target:{value:` ${value} `}});
    assert.equal(save.disabled, false);
    assert.equal(card.queryByRole('status'), null);
    await act(async () => fireEvent.click(save));
    expected.push(['media-credential-save', {provider:'bailian', apiKey:value}]);
    assert.deepEqual(calls, expected);
    assert.equal(input.value, '');
    assert.ok(card.getByText('本机已配置'));
    assert.equal(card.getByRole('status').textContent, '百炼密钥已保存到本机。');
    assert.ok(card.getByRole('button').disabled);
  }
});

test('environment-managed Bailian shows status without an editor or actions', async t => {
  const {card, calls} = openMedia(t, true);
  await card.findByText(/DASHSCOPE_API_KEY/);
  assert.ok(card.getByText('本机已配置'));
  assert.equal(card.queryByLabelText('百炼 API Key'), null);
  assert.equal(card.queryByRole('button'), null);
  assert.equal(card.queryByText(/授权|推理权限|清除/), null);
  assert.deepEqual(calls, reads);
});

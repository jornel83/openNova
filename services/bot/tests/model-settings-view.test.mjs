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
const dom = new JSDOM('<!doctype html><html><body></body></html>', {url:'http://localhost'});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const dialog = window.HTMLDialogElement.prototype;
dialog.showModal ??= function() { this.open = true; };
dialog.close ??= function() { this.open = false; };

const React = require('react');
const {render, fireEvent, act, cleanup, within} = require('@testing-library/react');
const dir = mkdtempSync(join(tmpdir(), 'nova-model-settings-ui-'));
const bundle = await build({
  stdin: {contents:`export { WorkbenchSettings } from './services/bot/web/workbench-settings.jsx';
    export { ComposerModelSelect } from './services/bot/web/composer-model-select.jsx';
    export { api } from './services/bot/web/workbench-data.mjs';`, resolveDir:root},
  bundle:true, write:false, platform:'node', format:'cjs', jsx:'automatic', loader:{'.css':'empty'},
  plugins:[{name:'shared-react', setup(builder) {
    builder.onResolve({filter:/^react(?:\/.*)?$/}, args => ({path:require.resolve(args.path), external:true}));
  }}],
});
writeFileSync(join(dir, 'settings.cjs'), bundle.outputFiles[0].text);
const {WorkbenchSettings, ComposerModelSelect, api} = require(join(dir, 'settings.cjs'));
afterEach(cleanup);
after(() => { dom.window.close(); rmSync(dir, {recursive:true, force:true}); });

const custom = {id:'compatible', name:'OpenAI 兼容 API', model:'local-chat', baseUrl:'http://localhost:9000/v1', authType:'apiKey', configured:true, active:true, hasApiKey:true};
const chatgpt = {id:'chatgpt', name:'ChatGPT', model:'gpt-test', authType:'oauth', configured:true, connected:false};
const snapshot = {activeProvider:custom.id, providers:[chatgpt, custom]};
const open = () => render(React.createElement(WorkbenchSettings, {theme:'light', onClose:()=>{}, onThemeChange:()=>{}}));

test('media settings can open directly, save a masked Ark key and show only its local status when reopened', async t => {
  let status = 'missing';
  const calls = [];
  t.mock.method(api, 'call', async (name, body) => {
    calls.push(name);
    if (name === 'media-credential-save') {
      assert.deepEqual(body, {apiKey:'test-ark-key'});
      status = 'configured';
    } else assert.equal(name, 'media-credentials');
    return {status, configured:status === 'configured'};
  });
  const view = render(React.createElement(WorkbenchSettings, {initialSection:'media', onClose:()=>{}}));
  await view.findByText('尚未配置');
  const input = view.getByLabelText('方舟 API Key');
  const save = view.getByRole('button', {name:'保存凭据'});
  assert.equal(input.type, 'password');
  assert.ok(save.disabled);
  fireEvent.change(input, {target:{value:'test-ark-key'}});
  await act(async () => fireEvent.click(save));
  assert.ok(view.getByText('本机已配置'));
  assert.equal(input.value, '');
  assert.ok(save.disabled);
  fireEvent.click(view.getByRole('button', {name:'通用设置'}));
  fireEvent.click(view.getByRole('button', {name:'媒体生成'}));
  await view.findByText('本机已配置');
  assert.equal(view.getByLabelText('方舟 API Key').value, '');
  assert.deepEqual(calls, ['media-credentials', 'media-credential-save', 'media-credentials']);
});

const google = {id:'google', name:'Google Gemini', model:'google/gemini-3.5-flash', authType:'oauth', configured:true, connected:true};

test('the settings editor adds a personal CLI route without API fields and the composer offers it by name', async t => {
  const cli = {id:'antigravity', name:'Google AI Pro（Antigravity）', model:'gemini-4-neon-medium', authType:'cli', configured:false, installed:false};
  let settings = {activeProvider:chatgpt.id, providers:[{...chatgpt,active:true},cli]};
  const writes = [];
  t.mock.method(api,'call',async (name,body) => {
    if (name === 'model-settings') return settings;
    assert.equal(name,'model-provider-save');
    writes.push(body);
    settings = {activeProvider:cli.id, providers:[chatgpt,{...cli,configured:true,active:true}]};
    return settings;
  });
  const view = open();
  fireEvent.click(await view.findByRole('button',{name:'添加模型提供商'}));
  fireEvent.click(view.getByRole('button',{name:/Google AI Pro（Antigravity）/}));
  assert.ok(view.getByText('请先安装 Antigravity CLI'));
  assert.equal(view.getByRole('button',{name:'保存'}).disabled,true);
  assert.equal(view.queryByLabelText('API 密钥'),null);
  assert.equal(view.queryByLabelText('Google Cloud 项目 ID'),null);
  assert.equal(view.queryByLabelText('模型 ID'),null);
  cli.installed = true;
  settings = {...settings};
  await act(async () => fireEvent.focus(window));
  assert.ok(view.getByText('已检测到 Antigravity CLI'));
  assert.ok(view.getByText(/Use AI Credits/));
  await act(async () => fireEvent.click(view.getByRole('button',{name:'保存'})));
  assert.deepEqual(writes,[{id:'antigravity',model:'gemini-4-neon-medium',active:true}]);
  const compose = render(React.createElement(ComposerModelSelect,{api,onSwitching:()=>{}}));
  const option = await compose.findByRole('option',{name:cli.name});
  assert.equal(option.disabled,false);
  assert.equal(option.selected,true);
});

function composerSettings(activeProvider) {
  const providers = [chatgpt, custom, google,
    {id:'deepseek', name:'DeepSeek', model:'example', authType:'apiKey', configured:false, hasApiKey:false}];
  return {activeProvider, providers:providers.map(p => ({...p, active:p.id === activeProvider}))};
}

test('composer activates a configured model once and settings show the new default', async t => {
  const activation = Promise.withResolvers();
  const activations = [];
  const switching = [];
  let settings = composerSettings(custom.id);
  t.mock.method(api, 'call', async (name, body) => {
    if (name === 'model-settings') return settings;
    assert.equal(name, 'model-provider-activate');
    activations.push(body);
    await activation.promise;
    settings = composerSettings(body.id);
    return settings;
  });
  const view = render(React.createElement(ComposerModelSelect, {api, onSwitching:value => switching.push(value)}));
  const option = await view.findByRole('option', {name:/gemini-3\.5-flash/i});
  const select = view.getByRole('combobox', {name:'默认对话模型'});
  assert.equal(select.value, custom.id);
  assert.equal(option.value, google.id);
  assert.deepEqual([...select.options].map(item => item.value).sort(), [custom.id, google.id].sort());
  fireEvent.change(select, {target:{value:google.id}});
  assert.equal(select.disabled, true);
  assert.equal(switching.at(-1), true);
  fireEvent.change(select, {target:{value:google.id}});
  assert.deepEqual(activations, [{id:google.id}]);
  await act(async () => activation.resolve());
  assert.equal(select.disabled, false);
  assert.equal(select.value, google.id);
  assert.equal(switching.at(-1), false);

  const settingsView = open();
  const googleRow = (await settingsView.findByRole('button', {name:'编辑 Google Gemini'})).closest('article');
  assert.ok(within(googleRow).getByText('默认'));
  const customRow = settingsView.getByRole('button', {name:'编辑 OpenAI 兼容 API'}).closest('article');
  await act(async () => fireEvent.click(within(customRow).getByRole('button', {name:'设为默认'})));
  assert.deepEqual(activations, [{id:google.id}, {id:custom.id}]);
  await act(async () => fireEvent.focus(window));
  assert.equal(select.value, custom.id);
});

test('a rejected composer switch preserves the previous default and allows a retry', async t => {
  const attempts = [];
  t.mock.method(api, 'call', async (name, body) => {
    if (name === 'model-settings') return composerSettings(custom.id);
    assert.equal(name, 'model-provider-activate');
    attempts.push(body);
    if (attempts.length === 1) throw Error('model_provider_not_configured');
    return composerSettings(body.id);
  });
  const view = render(React.createElement(ComposerModelSelect, {api, onSwitching:()=>{}}));
  await view.findByRole('option', {name:/gemini-3\.5-flash/i});
  const select = view.getByRole('combobox', {name:'默认对话模型'});
  await act(async () => fireEvent.change(select, {target:{value:google.id}}));
  assert.ok(view.getByRole('alert').textContent.trim());
  assert.equal(select.value, custom.id);
  assert.equal(select.disabled, false);
  await act(async () => fireEvent.change(select, {target:{value:google.id}}));
  assert.deepEqual(attempts, [{id:google.id}, {id:google.id}]);
  assert.equal(select.value, google.id);
  assert.equal(view.queryByRole('alert'), null);
});

test('editing a saved provider omits its existing key and requires a replacement for a new endpoint', async t => {
  const saves = [];
  t.mock.method(api, 'call', async (name, body) => {
    if (name === 'model-provider-save') saves.push(body);
    return snapshot;
  });
  const view = open();
  fireEvent.click(await view.findByRole('button', {name:'编辑 OpenAI 兼容 API'}));
  assert.equal(view.getByLabelText('API 密钥').value, '');
  assert.ok(view.getByText('使用已保存的 API 密钥。'));
  fireEvent.change(view.getByLabelText('API 地址'), {target:{value:custom.baseUrl + '/'}});
  fireEvent.change(view.getByLabelText('模型 ID'), {target:{value:'another-model'}});
  await act(async () => fireEvent.click(view.getByRole('button', {name:'保存'})));
  assert.deepEqual(saves, [{id:'compatible', model:'another-model', baseUrl:custom.baseUrl + '/', active:false}]);
  fireEvent.click(view.getByRole('button', {name:'编辑 OpenAI 兼容 API'}));
  fireEvent.change(view.getByLabelText('API 地址'), {target:{value:'https://another.example/v1'}});
  assert.equal(view.getByRole('button', {name:'保存'}).disabled, true);
  fireEvent.change(view.getByLabelText('API 密钥'), {target:{value:'new-secret-for-another-endpoint'}});
  fireEvent.click(view.getByRole('button', {name:'取消'}));
  assert.equal(saves.length, 1);
  fireEvent.click(view.getByRole('button', {name:'编辑 OpenAI 兼容 API'}));
  assert.equal(view.getByLabelText('API 密钥').value, '');
  assert.equal(view.getByLabelText('API 地址').value, custom.baseUrl);
});

test('leaving the editor while sign-in starts cancels its newly allocated callback', async t => {
  const start = Promise.withResolvers();
  const calls = [];
  t.mock.method(api, 'call', async (name, body) => {
    calls.push([name, body]);
    if (name === 'model-settings') return snapshot;
    if (name === 'model-oauth-start') return start.promise;
    if (name === 'model-oauth-cancel') return {cancelled:true};
    throw Error(name);
  });
  const view = open();
  fireEvent.click(await view.findByRole('button', {name:'编辑 ChatGPT'}));
  fireEvent.click(view.getByRole('button', {name:'使用 ChatGPT 账号授权'}));
  assert.equal(view.getByRole('button', {name:'保存'}).disabled, true);
  fireEvent.click(view.getByRole('button', {name:'取消'}));
  await act(async () => start.resolve({flowId:'example-flow', authorizationUrl:'https://auth.openai.com/example'}));
  assert.deepEqual(calls.map(([name]) => name), ['model-settings','model-oauth-start','model-oauth-cancel']);
  assert.deepEqual(calls.at(-1)[1], {id:'chatgpt', flowId:'example-flow'});
  assert.equal(view.queryByRole('link', {name:/授权页/}), null);
});

test('ChatGPT switching exposes a private-window link and keeps the current account on denial', async t => {
  const connected = {...chatgpt, connected:true, active:true, accountLabel:'First user'};
  const url = 'https://auth.openai.com/example?state=fixture';
  const starts = [];
  t.mock.method(api, 'call', async (name, body) => {
    if (name === 'model-settings') return {providers:[connected]};
    if (name === 'model-oauth-start') {
      starts.push(body);
      if (!body.switchAccount) throw Object.assign(Error('server rejected authorization'), {code:'access_denied'});
      return {authorizationUrl:url, flowId:'switch-flow'};
    }
    if (name === 'model-oauth-status') return {status:'failed', error:'access_denied'};
    throw Error(name);
  });
  const view = open();
  fireEvent.click(await view.findByRole('button', {name:'编辑 ChatGPT'}));
  assert.ok(view.getByText('当前账号 · First user'));
  await act(async () => fireEvent.click(view.getByRole('button', {name:'切换账号'})));
  assert.ok(view.getByText(/无痕窗口/));
  const link = view.getByRole('link', {name:'在默认浏览器中打开'});
  assert.equal(link.href, url);
  assert.equal(link.rel,'noopener noreferrer');
  // Embedded workbench windows can lack clipboard access. Manual copying uses the same live transaction.
  await act(async () => fireEvent.click(view.getByRole('button', {name:'复制授权链接'})));
  assert.equal(view.getByRole('textbox', {name:'请手动复制授权链接'}).value, url);
  const denied = await view.findByRole('alert', {}, {timeout:5000});
  assert.match(denied.textContent,/ChatGPT 授权已取消或被拒绝/);
  assert.equal(view.queryByRole('textbox', {name:'请手动复制授权链接'}), null);
  assert.equal(view.queryByRole('link', {name:'在默认浏览器中打开'}), null);
  assert.ok(view.getByText('当前账号 · First user'));
  assert.equal(view.queryByText('ChatGPT 账号已切换。'), null);
  await act(async () => fireEvent.click(view.getByRole('button', {name:'重新授权'})));
  assert.deepEqual(starts, [{id:'chatgpt', switchAccount:true}, {id:'chatgpt'}]);
  assert.match(view.getByRole('alert').textContent,/ChatGPT 授权已取消或被拒绝/);
});

test('switching back to a saved ChatGPT account applies the returned settings without opening OAuth', async t => {
  const first = {...chatgpt, connected:true, accountLabel:'First user', accounts:[{id:'profile-two', label:'Second user'}]};
  const second = {...first, accountLabel:'Second user', accounts:[{id:'profile-one', label:'First user'}]};
  const calls = [];
  t.mock.method(api, 'call', async (name, body) => {
    calls.push([name, body]);
    if (name === 'model-settings') return {providers:[first]};
    if (name === 'model-chatgpt-account-select') return {providers:[second]};
    throw Error(name);
  });
  const view = open();
  fireEvent.click(await view.findByRole('button', {name:'编辑 ChatGPT'}));
  fireEvent.click(view.getByRole('button', {name:'切换账号'}));
  assert.ok(view.getByRole('button', {name:'使用其他 ChatGPT 账号'}));
  await act(async () => fireEvent.click(view.getByRole('button', {name:'Second user'})));
  assert.deepEqual(calls, [['model-settings', undefined], ['model-chatgpt-account-select', {profileId:'profile-two'}]]);
  assert.ok(view.getByText('当前账号 · Second user'));
  assert.ok(view.getByText('ChatGPT 账号已切换。'));
});

test('a completed switch wins over a late cancel and refreshes the account label', async t => {
  let accountLabel = 'First user';
  const flow = {id:'chatgpt', flowId:'raced'};
  t.mock.method(api, 'call', async (name, body) => {
    if (name === 'model-settings') return {providers:[{...chatgpt, connected:true, accountLabel}]};
    if (name === 'model-oauth-start') return {flowId:flow.flowId, authorizationUrl:'https://auth.openai.com/example'};
    if (name === 'model-oauth-cancel') {
      assert.deepEqual(body,flow);
      accountLabel = 'Second user';
      return {status:'connected', cancelled:false};
    }
    throw Error(name);
  });
  const view = open();
  fireEvent.click(await view.findByRole('button', {name:'编辑 ChatGPT'}));
  await act(async () => fireEvent.click(view.getByRole('button', {name:'切换账号'})));
  await act(async () => fireEvent.click(view.getByRole('button', {name:'取消授权'})));
  assert.ok(view.getByText('当前账号 · Second user'));
  assert.ok(view.getByText('ChatGPT 账号已切换。'));
});

test('Google sign-in waits for the callback and refreshes authorization before enabling save', async t => {
  const google = {id:'google', name:'Google Gemini', model:'google/example', authType:'oauth', configured:false, connected:false};
  const options = {clientId:'desktop.apps.googleusercontent.com', clientSecret:'fixture-secret', projectId:'example-project'};
  const calls = [];
  t.mock.method(api, 'call', async (name, body) => {
    calls.push([name, body]);
    switch (name) {
      case 'model-settings':
      case 'model-provider-save':
        return {activeProvider:chatgpt.id, providers:[{...chatgpt, active:true}, {...google}]};
      case 'model-oauth-start':
        return {authorizationUrl:'https://accounts.google.com/example', flowId:'google-flow'};
      case 'model-oauth-status':
        Object.assign(google, {connected:true, configured:true, clientId:options.clientId, projectId:options.projectId, hasClientSecret:true});
        return {status:'connected'};
      default: throw Error(name);
    }
  });
  const view = open();
  fireEvent.click(await view.findByRole('button', {name:'添加模型提供商'}));
  fireEvent.click(view.getByRole('button', {name:/Google Gemini/}));
  fireEvent.change(view.getByLabelText('Google Cloud 项目 ID'), {target:{value:options.projectId}});
  fireEvent.change(view.getByLabelText('OAuth 客户端 ID'), {target:{value:options.clientId}});
  fireEvent.change(view.getByLabelText('OAuth 客户端密钥'), {target:{value:options.clientSecret}});
  await act(async () => fireEvent.click(view.getByRole('button', {name:'使用 Google 账号授权'})));
  const link = view.getByRole('link', {name:'打开 Google 授权页'});
  assert.equal(link.href, 'https://accounts.google.com/example');
  assert.equal(link.target, '_blank');
  assert.equal(view.getByRole('button', {name:'保存'}).disabled, true);
  await view.findByText('账号已授权。', {}, {timeout:5000});
  assert.equal(view.queryByLabelText('OAuth 客户端密钥'), null);
  await act(async () => fireEvent.click(view.getByRole('button', {name:'保存'})));
  assert.deepEqual(calls.find(([name]) => name === 'model-oauth-start')[1], {id:'google', ...options});
  assert.deepEqual(calls.at(-1), ['model-provider-save', {id:'google', model:'google/example', active:true}]);
});

for (const isDefault of [true, false]) {
  test('removal consents to the ChatGPT fallback only for the current default: ' + isDefault, async t => {
    const removes = [];
    t.mock.method(api, 'call', async (name, body) => {
      if (name === 'model-provider-remove') removes.push(body);
      return {
        activeProvider:isDefault ? custom.id : chatgpt.id,
        providers:[{...chatgpt, active:!isDefault}, {...custom, active:isDefault}],
      };
    });
    const view = open();
    fireEvent.click(await view.findByRole('button', {name:'编辑 OpenAI 兼容 API'}));
    fireEvent.click(view.getByRole('button', {name:'移除提供商'}));
    assert.equal(!!view.queryByText(/默认模型将切回 ChatGPT/), isDefault);
    fireEvent.click(view.getByRole('button', {name:'保留'}));
    assert.equal(removes.length, 0);
    fireEvent.click(view.getByRole('button', {name:'移除提供商'}));
    await act(async () => fireEvent.click(view.getByRole('button', {name:'确认移除'})));
    assert.deepEqual(removes, [isDefault ? {id:custom.id, fallbackProvider:'chatgpt'} : {id:custom.id}]);
  });
}

import test, {after, afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {build} from 'esbuild';
import {bailianCredentials, mediaCredentialControl} from '../images/ark-credentials.mjs';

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
async function settingsBundle(friendsBeta) {
  const bundle = await build({
    stdin: {contents:`export { WorkbenchSettings, sparkQuickProps } from './services/bot/web/workbench-settings.jsx';
      export { DeveloperModeProvider, useDeveloperMode } from './services/bot/web/developer-mode.jsx';
      export { ComposerModelSelect } from './services/bot/web/composer-model-select.jsx';
      export { api } from './services/bot/web/workbench-data.mjs';`, resolveDir:root},
    bundle:true, write:false, platform:'node', format:'cjs', jsx:'automatic', loader:{'.css':'empty'},
    define:{__OPENNOVA_FRIENDS_BETA__:String(friendsBeta)},
    plugins:[{name:'shared-react', setup(builder) {
      builder.onResolve({filter:/^react(?:\/.*)?$/}, args => ({path:require.resolve(args.path), external:true}));
    }}],
  });
  const file = join(dir, friendsBeta ? 'settings-beta.cjs' : 'settings.cjs');
  writeFileSync(file, bundle.outputFiles[0].text);
  return require(file);
}
const {WorkbenchSettings, sparkQuickProps, ComposerModelSelect, DeveloperModeProvider, useDeveloperMode, api} = await settingsBundle(false);
const beta = await settingsBundle(true);
afterEach(cleanup);
after(() => { dom.window.close(); rmSync(dir, {recursive:true, force:true}); });

const custom = {id:'compatible', name:'OpenAI 兼容 API', model:'local-chat', baseUrl:'http://localhost:9000/v1', authType:'apiKey', configured:true, active:true, hasApiKey:true};
const chatgpt = {id:'chatgpt', name:'ChatGPT', model:'gpt-test', authType:'oauth', configured:true, connected:false};
const snapshot = {activeProvider:custom.id, providers:[chatgpt, custom]};
const open = () => render(React.createElement(WorkbenchSettings, {theme:'light', onClose:()=>{}, onThemeChange:()=>{}}));
const openBetaModels = () => render(React.createElement(beta.WorkbenchSettings, {initialSection:'models', onClose:()=>{}}));

function ModeIndicator() {
  return React.createElement('output', {'aria-label':'测试模式'}, useDeveloperMode().enabled ? '开发' : '标准');
}

function modeSettings(t, handler) {
  const calls = [];
  t.mock.method(api, 'call', async (name, body) => {
    if (name === 'app-version') return {version:'26.0109.85',releaseDate:'2026-01-09'};
    assert.equal(name, 'developer-mode');
    calls.push(body);
    return handler(body);
  });
  const openSettings = () => render(React.createElement(DeveloperModeProvider, {api},
    React.createElement(ModeIndicator),
    React.createElement(WorkbenchSettings,{initialSection:'general',onClose:()=>{}})));
  return {calls, openSettings};
}

async function tapVersion(view, count = 7) {
  const button = await view.findByRole('button',{name:'版本 26.0109.85'});
  for (let i = 0; i < count; i++) fireEvent.click(button);
  return button;
}

test('seven consecutive version clicks require confirmation, save once and restore only the current space', async t => {
  let enabled = false;
  const gate = Promise.withResolvers();
  const {calls,openSettings} = modeSettings(t, async body => {
    if ('enabled' in body) {
      if (body.enabled) await gate.promise;
      enabled = body.enabled;
    }
    return {enabled};
  });
  const view = openSettings();
  const version = await tapVersion(view, 6);
  assert.doesNotMatch(view.container.textContent, /开发者模式/);
  fireEvent.blur(version);
  await tapVersion(view, 1);
  assert.doesNotMatch(view.container.textContent, /开发者模式/);
  await tapVersion(view, 6);
  fireEvent.click(view.getByRole('button', {name:'取消'}));
  assert.deepEqual(calls,[{}]);
  assert.doesNotMatch(view.container.textContent, /开发者模式/);
  await tapVersion(view);
  const confirm = view.getByRole('button',{name:'确认开启'});
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  assert.equal(view.getByLabelText('测试模式').textContent,'标准');
  assert.deepEqual(calls,[{},{enabled:true}]);
  await act(async () => gate.resolve());
  assert.equal(view.getByLabelText('测试模式').textContent,'开发');
  view.unmount();
  const restored = openSettings();
  const disable = await restored.findByRole('button',{name:'关闭开发者模式'});
  await act(async () => fireEvent.click(disable));
  assert.equal(restored.getByLabelText('测试模式').textContent,'标准');
  assert.doesNotMatch(restored.container.textContent,/开发者模式/);
  assert.deepEqual(calls,[{},{enabled:true},{},{enabled:false}]);
});

test('failed or malformed mode changes fail closed, reread without replay and ignore late reads', async t => {
  const stale = Promise.withResolvers();
  let reads = 0;
  const {calls,openSettings} = modeSettings(t, body => {
    if ('enabled' in body) throw Error('private error');
    if (++reads === 1) return {enabled:'true'};
    if (reads === 3) return stale.promise;
    return {enabled:reads === 2};
  });
  const view = openSettings();
  await tapVersion(view);
  assert.equal(view.getByLabelText('测试模式').textContent,'标准');
  const refresh = () => act(async () => fireEvent.click(view.getByRole('button',{name:'重新读取'})));
  await refresh();
  assert.equal(view.getByLabelText('测试模式').textContent,'开发');
  fireEvent.focus(window);
  await act(async () => fireEvent.click(view.getByRole('button',{name:'关闭开发者模式'})));
  assert.match(view.getByRole('alert').textContent,/未能确认更改/);
  assert.doesNotMatch(view.container.textContent,/private error/);
  assert.equal(view.getByLabelText('测试模式').textContent,'标准');
  await refresh();
  await act(async () => stale.resolve({enabled:true}));
  assert.equal(view.getByLabelText('测试模式').textContent,'标准');
  assert.deepEqual(calls,[{},{},{},{enabled:false},{}]);
});

test('the host can decline consent and keep an in-flight development task protected', async t => {
  let cancelled = true;
  const {openSettings,calls} = modeSettings(t, body => {
    if (!('enabled' in body)) return {enabled:false};
    if (cancelled || !body.enabled) throw Object.assign(Error(),{code:cancelled ? 'developer_mode_cancelled' : 'developer_mode_busy'});
    return {enabled:true};
  });
  const view = openSettings();
  await tapVersion(view);
  const click = name => act(async () => fireEvent.click(view.getByRole('button',{name})));
  await click('确认开启');
  assert.equal(view.getByLabelText('测试模式').textContent,'标准');
  cancelled = false;
  await click('确认开启');
  await click('关闭开发者模式');
  assert.match(view.getByRole('alert').textContent,/等待任务结束/);
  assert.equal(view.getByLabelText('测试模式').textContent,'开发');
  assert.deepEqual(calls,[{},{enabled:true},{enabled:true},{enabled:false}]);
});

test('window changes only trigger a host read and cannot grant developer access', async t => {
  let enabled = false;
  const {openSettings,calls} = modeSettings(t, () => ({enabled}));
  const view = openSettings();
  await view.findByText('版本 26.0109.85');
  const change = () => act(async () => window.dispatchEvent(new window.StorageEvent('storage',
    {key:'opennova.developer-mode.changed',newValue:'true'})));
  await change();
  assert.equal(view.getByLabelText('测试模式').textContent,'标准');
  enabled = true;
  await change();
  assert.equal(view.getByLabelText('测试模式').textContent,'开发');
  enabled = false;
  await change();
  assert.equal(view.getByLabelText('测试模式').textContent,'标准');
  assert.deepEqual(calls,[{},{},{},{}]);
});

test('general settings display the packaged day without timezone shifts and copy only the public version', async t => {
  const version = '26.0109.85';
  t.mock.method(api, 'call', async name => {
    assert.equal(name, 'app-version');
    return {version, releaseDate:'2026-01-09'};
  });
  const copies = [];
  Object.defineProperty(window.navigator, 'clipboard', {configurable:true, value:{writeText:async value => copies.push(value)}});
  t.after(() => { delete window.navigator.clipboard; });
  const view = render(React.createElement(WorkbenchSettings, {initialSection:'general', onClose:()=>{}}));
  await view.findByText('版本 26.0109.85');
  assert.equal(view.getByText('发布于 2026年1月9日').getAttribute('datetime'), '2026-01-09');
  assert.doesNotMatch(view.container.textContent, /Build|0\.1\.0/);
  await act(async () => fireEvent.click(view.getByRole('button', {name:'复制版本号'})));
  assert.deepEqual(copies, [version]);
  assert.ok(view.getByText('已复制'));
});

test('missing release data never fabricates a version or date', async t => {
  t.mock.method(api, 'call', async () => ({}));
  const view = render(React.createElement(WorkbenchSettings, {initialSection:'general', onClose:()=>{}}));
  await view.findByText('暂无正式版信息');
  assert.doesNotMatch(view.container.textContent, /发布于|复制版本号|Build/);
});

test('media settings can open directly, save a masked Ark key and show only its local status when reopened', async t => {
  let status = 'missing';
  const calls = [];
  t.mock.method(api, 'call', async (name, body) => {
    if (name === 'app-version') return {};
    if (name === 'media-image-model') return {provider:'spark',revision:'first',available:{spark:false,ark:status==='configured'}};
    if (['spark','bailian'].includes(body?.provider)) return {status:'missing', configured:false, managed:false};
    calls.push(name);
    if (name === 'media-credential-save') {
      assert.deepEqual(body, {apiKey:'test-ark-key'});
      status = 'configured';
    } else assert.equal(name, 'media-credentials');
    return {status, configured:status === 'configured'};
  });
  const view = render(React.createElement(WorkbenchSettings, {initialSection:'media', onClose:()=>{}}));
  const ark = within(view.getByRole('article', {name:'火山方舟 Ark'}));
  await ark.findByText('尚未配置');
  const input = ark.getByLabelText('方舟 API Key');
  const save = ark.getByRole('button', {name:'保存凭据'});
  assert.equal(input.type, 'password');
  assert.ok(save.disabled);
  fireEvent.change(input, {target:{value:'test-ark-key'}});
  await act(async () => fireEvent.click(save));
  assert.ok(ark.getByText('本机已配置'));
  assert.equal(input.value, '');
  assert.ok(save.disabled);
  fireEvent.click(view.getByRole('button', {name:'通用设置'}));
  fireEvent.click(view.getByRole('button', {name:'媒体生成'}));
  await view.findByText('本机已配置');
  assert.equal(view.getByLabelText('方舟 API Key').value, '');
  assert.deepEqual(calls, ['media-credentials', 'media-credential-save', 'media-credentials']);
});

test('the single Bailian save action replaces only its own local key without remote checks', async t => {
  const home = mkdtempSync(join(tmpdir(), 'nova-bailian-settings-'));
  t.after(() => rmSync(home, {recursive:true,force:true}));
  const transport = t.mock.fn(async () => { throw Error('unexpected remote lookup'); });
  t.mock.method(api, 'call', async (name, body) => mediaCredentialControl('/' + name, body, {HOME:home}, home, transport));
  const view = render(React.createElement(WorkbenchSettings, {initialSection:'media', onClose:()=>{}}));
  const card = within(view.getByRole('article', {name:'阿里云百炼'}));
  const key = await card.findByLabelText('百炼 API Key');
  assert.equal(key.type, 'password');
  for (const value of ['offline-key', 'replacement-key']) {
    const save = card.getByRole('button');
    assert.equal(save.textContent, '保存凭据');
    assert.ok(save.disabled);
    fireEvent.change(key, {target:{value}});
    await act(async () => fireEvent.click(save));
    assert.equal(bailianCredentials(home, {}).read(), value);
    assert.equal(key.value, '');
    assert.ok(card.getByText('本机已配置'));
    assert.ok(within(view.getByRole('article', {name:'火山方舟 Ark'})).getByText('尚未配置'));
    assert.doesNotMatch(view.container.innerHTML, /offline-key|replacement-key/);
  }
  assert.equal(transport.mock.callCount(), 0);
});

test('environment-managed Bailian keys show status only and reject local overwrites', async t => {
  const home = mkdtempSync(join(tmpdir(), 'nova-managed-settings-'));
  t.after(() => rmSync(home, {recursive:true,force:true}));
  const env = {HOME:home, DASHSCOPE_API_KEY:'managed-test-key'};
  const transport = t.mock.fn(async () => { throw Error('unexpected remote lookup'); });
  t.mock.method(api, 'call', async (name, body) => mediaCredentialControl('/' + name, body, env, home, transport));
  const view = render(React.createElement(WorkbenchSettings, {initialSection:'media', onClose:()=>{}}));
  const card = within(view.getByRole('article', {name:'阿里云百炼'}));
  await card.findByText(/DASHSCOPE_API_KEY/);
  assert.equal(card.queryByLabelText('百炼 API Key'), null);
  assert.ok(card.getByText('本机已配置'));
  assert.equal(card.queryByRole('button'), null);
  assert.doesNotMatch(view.container.innerHTML, /managed-test-key/);
  assert.equal(transport.mock.callCount(), 0);
  assert.throws(() => mediaCredentialControl('/media-credential-save',
    {provider:'bailian', apiKey:'attempted-overwrite'}, env, home, transport), /invalid_media_credential/);
  assert.equal(bailianCredentials(home, {}).read(), undefined);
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

test('DeepSeek Flash offers vision, preserves the thinking draft on retry and only saves explicit edits',async t=>{
  let provider={id:'deepseek',name:'DeepSeek',model:'deepseek-flash',authType:'apiKey',configured:false,hasApiKey:false};
  const writes=[];
  t.mock.method(api,'call',async (name,body)=>{
    if(name==='model-provider-save'){
      writes.push(body);
      if(writes.length===1)throw Error('invalid_model_settings');
      provider={...provider,model:body.model,thinking:body.thinking,configured:true,hasApiKey:true};
    }else assert.equal(name,'model-settings');
    return {activeProvider:custom.id,providers:[custom,provider]};
  });
  const view=open();
  const button=name=>view.getByRole('button',{name});
  const toggle=()=>view.getByRole('checkbox',{name:'深度思考'});
  const save=()=>act(async()=>fireEvent.click(button('保存')));
  fireEvent.click(await view.findByRole('button',{name:'添加模型提供商'}));
  fireEvent.click(button(/DeepSeek.*V4.1 Flash.*支持看图/));
  assert.ok(view.getByText('DeepSeek V4.1 Flash · 支持看图'));
  assert.equal(toggle().checked,false);
  assert.ok(view.getByText(/增加用量和等待时间/));
  assert.ok(button('保存').disabled);
  fireEvent.change(view.getByLabelText('API 密钥'),{target:{value:'offline-test-key'}});
  fireEvent.click(toggle());
  await save();
  assert.ok(view.getByRole('alert'));
  assert.equal(toggle().checked,true);
  await act(async()=>fireEvent.focus(window));
  assert.equal(toggle().checked,true);
  await save();
  assert.deepEqual(writes[0],{id:'deepseek',model:'deepseek-flash',apiKey:'offline-test-key',thinking:true,active:false});
  assert.deepEqual(writes[1],writes[0]);
  assert.ok(view.getByText(/支持看图.*深度思考已开启/));
  fireEvent.click(button('编辑 DeepSeek'));
  assert.equal(view.getByLabelText('API 密钥').value,'');
  assert.equal(toggle().checked,true);
  fireEvent.click(toggle());
  fireEvent.click(button('取消'));
  fireEvent.click(button('编辑 DeepSeek'));
  assert.equal(toggle().checked,true);
  fireEvent.click(toggle());
  await save();
  assert.deepEqual(writes[2],{id:'deepseek',model:'deepseek-flash',thinking:false,active:false});
  assert.equal(view.queryByText(/深度思考已开启/),null);
});

test('DeepSeek model edits immediately gate vision and thinking without granting a compatible endpoint the switch', async t=>{
  const flash={id:'deepseek',name:'DeepSeek',model:'deepseek-flash',authType:'apiKey',configured:true,hasApiKey:true,thinking:true};
  const writes=[];
  t.mock.method(api,'call',async (name,body)=>{
    if(name==='model-provider-save')writes.push(body);
    else assert.equal(name,'model-settings');
    return {activeProvider:custom.id,providers:[custom,flash]};
  });
  const view=render(React.createElement(WorkbenchSettings,{theme:'dark',onClose:()=>{},onThemeChange:()=>{}}));
  const choose=value=>fireEvent.change(view.getByLabelText('模型 ID'),{target:{value}});
  const toggle=()=>view.queryByRole('checkbox',{name:'深度思考'});
  const save=()=>act(async()=>fireEvent.click(view.getByRole('button',{name:'保存'})));
  fireEvent.click(await view.findByRole('button',{name:'编辑 DeepSeek'}));
  fireEvent.click(view.getByText('自定义设置'));
  for(const id of ['deepseek-v4-flash',' deepseek-v4-flash-vision-exp ']){
    choose(id);
    assert.ok(view.getByText('DeepSeek V4.1 Flash · 支持看图'));
    assert.equal(toggle().checked,true);
  }
  choose('deepseek-v4-pro');
  assert.ok(view.getByText(/V4 Pro.*仅支持文本/));
  assert.equal(view.queryByText(/支持看图/),null);
  assert.equal(toggle().checked,true);
  choose('unknown-flash');
  assert.equal(toggle(),null);
  assert.ok(view.getByText(/当前型号未启用看图和深度思考/));
  await save();
  assert.deepEqual(writes,[{id:'deepseek',model:'unknown-flash',active:false}]);
  fireEvent.click(view.getByRole('button',{name:'编辑 OpenAI 兼容 API'}));
  choose('deepseek-flash');
  assert.equal(toggle(),null);
  await save();
  assert.deepEqual(writes[1],{id:'compatible',model:'deepseek-flash',active:false,baseUrl:custom.baseUrl});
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

test('ChatGPT sign-in shows safe network guidance and keeps retries user-initiated',async t=>{
  let error,attempts=0;
  t.mock.method(api,'call',async name=>{
    if(name==='model-settings')return snapshot;
    if(name==='model-oauth-start'){
      attempts++;
      if(error.late)return {flowId:'late',authorizationUrl:'https://auth.openai.com/authorize'};
      throw Object.assign(Error('https://private.invalid/?token=secret'),error);
    }
    if(name==='model-oauth-status')return {status:'failed',error:'api_error',httpStatus:503};
    assert.fail(name);
  });
  const view=open();
  fireEvent.click(await view.findByRole('button',{name:'编辑 ChatGPT'}));
  for(error of [{code:'api_error',httpStatus:403},{code:'discovery_failed',httpStatus:502},
    {code:'network_error'},{code:'proxy_configuration_unavailable'},{late:true,code:'api_error',httpStatus:503}]){
    const before=attempts;
    await act(async()=>fireEvent.click(view.getByRole('button',{name:'使用 ChatGPT 账号授权'})));
    const text=(await view.findByRole('alert',{},{timeout:5000})).textContent;
    assert.match(text,/设置与诊断 → 测试连接/);
    assert.ok(text.includes(error.code));
    if(error.httpStatus)assert.ok(text.includes('HTTP '+error.httpStatus));
    assert.doesNotMatch(text,/private|secret|https:|token/);
    assert.equal(attempts,before+1);
    assert.equal(view.queryByRole('link'),null);
  }
});

test('unified UI waits for explicit ChatGPT consent, handles a busy callback and cancels before retrying', async t => {
  const calls = [];
  let attempt = 0;
  let connected = false;
  t.mock.method(api, 'call', async (name, body) => {
    if (name === 'model-settings') return {activeProvider:null, providers:[{...chatgpt, connected}]};
    calls.push([name, body]);
    if (name === 'model-oauth-start') {
      attempt++;
      if (attempt === 1) throw Object.assign(Error('private callback data'), {code:'callback_port_unavailable'});
      return {flowId:'login-'+attempt, authorizationUrl:'https://auth.openai.com/test-login'};
    }
    if (name === 'model-oauth-cancel') return {status:'failed', error:'oauth_cancelled'};
    if (name === 'model-oauth-status') {
      connected = true;
      return {status:'connected'};
    }
    if (name === 'model-provider-activate') return {activeProvider:body.id, providers:[{...chatgpt, connected, active:true}]};
    throw Error(name);
  });
  const view = open();
  const compose = render(React.createElement(ComposerModelSelect, {api:api, onSwitching:()=>{}}));
  await compose.findByRole('option', {name:'请在设置中添加模型'});
  const select = compose.getByRole('combobox', {name:'默认对话模型'});
  assert.ok(select.disabled);
  fireEvent.click(await view.findByRole('button', {name:'编辑 ChatGPT'}));
  assert.ok(view.getByText(/登录自己的 ChatGPT 账号/));
  assert.equal(view.queryByRole('button', {name:'使用 Google 账号授权'}), null);
  assert.equal(view.queryByRole('button', {name:'设为默认'}), null);
  assert.equal(view.getByLabelText('保存后设为默认模型').disabled, true);
  assert.ok(view.getByRole('button', {name:'保存'}).disabled);
  assert.deepEqual(calls, []);
  const click = name => act(async () => fireEvent.click(view.getByRole('button', {name})));
  await click('使用 ChatGPT 账号授权');
  assert.match(view.getByRole('alert').textContent, /14555.*取消.*重新发起授权/);
  assert.doesNotMatch(view.container.textContent, /private callback data/);
  assert.equal(view.queryByRole('link'), null);
  await click('使用 ChatGPT 账号授权');
  const link = view.getByRole('link', {name:'打开 ChatGPT 授权页'});
  assert.equal(link.href, 'https://auth.openai.com/test-login');
  assert.equal(link.target, '_blank');
  assert.equal(link.rel, 'noopener noreferrer');
  await click('取消授权');
  assert.deepEqual(calls.at(-1), ['model-oauth-cancel', {id:'chatgpt',flowId:'login-2'}]);
  assert.ok(view.getByText('授权已取消。'));
  assert.equal(view.queryByRole('link'), null);
  await click('使用 ChatGPT 账号授权');
  await view.findByText('账号已授权。', {}, {timeout:5000});
  assert.deepEqual(calls.at(-1), ['model-oauth-status', {id:'chatgpt',flowId:'login-3'}]);
  assert.equal(view.getByLabelText('保存后设为默认模型').checked, false);
  assert.equal(select.value, '');
  assert.ok(compose.getByRole('option', {name:'请选择默认模型'}).selected);
  assert.equal(compose.getByRole('option', {name:'gpt-test'}).disabled, false);
  assert.ok(calls.every(([name,body]) => name.startsWith('model-oauth-') && body.id === 'chatgpt'));
  await act(async () => fireEvent.change(select, {target:{value:'chatgpt'}}));
  assert.equal(select.value, 'chatgpt');
  assert.deepEqual(calls.at(-1), ['model-provider-activate', {id:'chatgpt'}]);
});

test('Beta keeps an existing API default across a failed switch and changing saved ChatGPT accounts', async t => {
  const first = {...chatgpt, connected:true, accountLabel:'First user', accounts:[{id:'profile-two',label:'Second user'}]};
  const second = {...first, accountLabel:'Second user', accounts:[{id:'profile-one',label:'First user'}]};
  const calls = [];
  const stale = Promise.withResolvers();
  let delayed = false;
  t.mock.method(beta.api, 'call', async (name, body) => {
    if (name === 'model-settings') return delayed ? stale.promise : {activeProvider:custom.id, providers:[first,custom]};
    calls.push([name,body]);
    if (name === 'model-oauth-start') return {flowId:'switch',authorizationUrl:'https://auth.openai.com/switch'};
    if (name === 'model-oauth-status') return {status:'failed',error:'access_denied'};
    if (name === 'model-chatgpt-account-select') return {activeProvider:custom.id, providers:[second,custom]};
    if (name === 'model-provider-remove') return {activeProvider:null, providers:[second]};
    throw Error(name);
  });
  const view = openBetaModels();
  const click = name => act(async () => fireEvent.click(view.getByRole('button', {name})));
  fireEvent.click(await view.findByRole('button', {name:'编辑 ChatGPT'}));
  await click('切换账号');
  await click('使用其他 ChatGPT 账号');
  assert.deepEqual(calls.at(-1), ['model-oauth-start', {id:'chatgpt',switchAccount:true}]);
  assert.ok(view.getByRole('button', {name:'复制授权链接'}));
  await view.findByText(/授权已取消或被拒绝/, {}, {timeout:5000});
  assert.ok(view.getByText('当前账号 · First user'));
  delayed = true;
  fireEvent.focus(window);
  await click('切换账号');
  await click('Second user');
  assert.deepEqual(calls.at(-1), ['model-chatgpt-account-select', {profileId:'profile-two'}]);
  await act(async () => stale.resolve({activeProvider:custom.id, providers:[first,custom]}));
  assert.ok(view.getByText('当前账号 · Second user'));
  assert.equal(view.getByLabelText('保存后设为默认模型').checked, false);
  const row = view.getByRole('button', {name:'编辑 OpenAI 兼容 API'}).closest('article');
  assert.ok(within(row).getByText('默认'));
  await click('编辑 OpenAI 兼容 API');
  assert.ok(view.getByText('使用已保存的 API 密钥。'));
  await click('移除提供商');
  assert.ok(view.getByText(/移除后需要重新设置默认模型/));
  await click('确认移除');
  assert.deepEqual(calls.at(-1), ['model-provider-remove', {id:custom.id, fallbackProvider:null}]);
  assert.equal(view.queryByText('默认'), null);
  assert.ok(view.getByText(/尚未选择默认模型/));
  assert.ok(view.getByRole('button', {name:'设为默认'}));
  assert.equal(calls.some(([name])=>name==='model-provider-save'||name==='model-provider-activate'), false);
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
  test('removal clears the selected model without switching to ChatGPT: ' + isDefault, async t => {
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
    assert.equal(!!view.queryByText(/移除后需要重新设置默认模型/), isDefault);
    fireEvent.click(view.getByRole('button', {name:'保留'}));
    assert.equal(removes.length, 0);
    fireEvent.click(view.getByRole('button', {name:'移除提供商'}));
    await act(async () => fireEvent.click(view.getByRole('button', {name:'确认移除'})));
    assert.deepEqual(removes, [isDefault ? {id:custom.id, fallbackProvider:null} : {id:custom.id}]);
  });
}

function assertPrivateCollapsed(card) {
  assert.equal(card.getByRole('button',{name:'高级连接设置'}).getAttribute('aria-expanded'),'false');
  for (const name of ['私网地址','访问令牌']) assert.equal(card.queryByLabelText(name),null);
  assert.equal(card.queryByRole('button',{name:'断开并清除令牌'}),null);
}

function assertInviteDefault(card) {
  assertPrivateCollapsed(card);
  assert.ok(card.getByText('使用邀请码'));
  const input = card.getByLabelText('一次性邀请码');
  assert.equal(input.type,'password');
  assert.equal(input.value,'');
  assert.equal(card.queryByRole('checkbox',{name:/已核对机主/}),null);
  assert.equal(card.queryByRole('button',{name:'测试连接'}),null);
  assert.ok(card.getByRole('button',{name:'激活并连接'}).disabled);
}

test('Spark connection is tested before activation, forgets the token on save and invalidates tests after editing',async t=>{
  const calls=[];
  const endpoint='https://spark.example.ts.net:9443',secret='a'.repeat(64);
  t.mock.method(api,'call',async(name,body)=>{
    if(body.provider!=='spark')return {configured:false,status:'missing'};
    calls.push([name,body]);
    if(name==='media-credentials')return {configured:false,status:'missing'};
    if(name==='media-credential-clear')return {configured:false,status:'disconnected'};
    const configured=name==='media-credential-save';
    return {configured,endpoint:configured?endpoint:undefined,status:configured?'configured':'missing',check:'ok',queued:3,running:1,
      models:['minimax-h3-image','minimax-h3-veda'],vedaMemoryGiB:64};
  });
  const view=render(React.createElement(WorkbenchSettings,{initialSection:'media',onClose:()=>{}}));
  const card=within(view.getByRole('article',{name:'Spark'}));
  const button=name=>card.getByRole('button',{name});
  await card.findByText('使用邀请码');
  assertInviteDefault(card);
  fireEvent.click(button('高级连接设置'));
  const url=card.getByLabelText('私网地址'),token=card.getByLabelText('访问令牌');
  assert.equal(token.type,'password');
  fireEvent.change(url,{target:{value:endpoint}});
  fireEvent.change(token,{target:{value:secret}});
  assert.equal(button('启用直连').disabled,true);
  await act(async()=>fireEvent.click(button('测试连接')));
  assert.match(card.getByRole('status').textContent,/GPU 使用中.*3 个任务/);
  assert.match(card.getByRole('status').textContent,/H3 Image、H3 Veda（64 GiB） 可用/);
  assert.equal(button('启用直连').disabled,false);
  fireEvent.change(token,{target:{value:secret.slice(1)}});
  assert.equal(button('启用直连').disabled,true);
  fireEvent.change(token,{target:{value:secret}});
  await act(async()=>fireEvent.click(button('测试连接')));
  await act(async()=>fireEvent.click(button('启用直连')));
  assert.deepEqual(calls.at(-1),['media-credential-save',{provider:'spark',endpoint,token:secret}]);
  assertPrivateCollapsed(card);
  assert.ok(card.getByText('直连已启用'));
  assert.equal(view.container.innerHTML.includes(secret),false);
  fireEvent.click(button('高级连接设置'));
  assert.equal(card.getByLabelText('访问令牌').value,'');
  assert.equal(card.getByLabelText('私网地址').value,endpoint);
  fireEvent.change(card.getByLabelText('私网地址'),{target:{value:'https://other.example.ts.net:9443'}});
  assert.equal(button('测试连接').disabled,true);
  await act(async()=>fireEvent.click(button('断开并清除令牌')));
  assert.ok(card.getByText('已断开'));
  assertInviteDefault(card);
  fireEvent.click(button('高级连接设置'));
  assert.equal(card.getByLabelText('私网地址').value,'');
  assert.deepEqual(calls.at(-1),['media-credential-clear',{provider:'spark'}]);
});

const sparkQuota = {daily:5, active:1, storageMiB:256, uploadMiBPerMinute:60};
const sparkUser = () => ({
  id:'guest_'+'c'.repeat(32), label:'小船', revision:1, models:['ace-music-v1-flash'],
  expiresAt:Math.floor(Date.now()/1000)+7*86400, quota:{...sparkQuota},
  usage:{daily:3, active:0, storageMiB:8}, devices:[{label:'电脑',id:'d'.repeat(32)}],
});
const ownerBinding = 'b'.repeat(64);
async function sparkPanel(t, access, probe = {}) {
  const endpoint = 'https://spark.example.ts.net:9443';
  const calls = [];
  t.mock.method(api,'call',async(name,body) => {
    if (name === 'spark-access') {
      calls.push(body);
      assert.equal(body.binding,ownerBinding);
      return access(body);
    }
    if (body.provider !== 'spark') return {configured:false, status:'missing'};
    const profile = {configured:true,status:'configured',endpoint};
    if (name === 'media-credentials') return profile;
    assert.equal(name,'media-credential-check');
    return {...profile,check:'ok',role:'owner',binding:ownerBinding,queued:0,running:0,
      models:['minimax-h3-image','minimax-h3-veda','ace-music-v1-flash'],vedaMemoryGiB:64,...probe};
  });
  const view = render(React.createElement(WorkbenchSettings,{initialSection:'media', onClose:()=>{}}));
  const card = within(view.getByRole('article',{name:'Spark'}));
  await card.findByText('直连已启用');
  assertPrivateCollapsed(card);
  assert.equal(card.queryByLabelText('一次性邀请码'),null);
  const button = name => card.getByRole('button',{name});
  const click = name => act(async () => fireEvent.click(button(name)));
  const fill = (label,value) => fireEvent.change(card.getByLabelText(label),{target:{value}});
  const check = name => fireEvent.click(card.getByRole('checkbox',{name}));
  function confirm() { check(/已核实此账号/); check(/已核实所选模型/); }
  assert.equal(card.queryByText('管理受邀用户'),null);
  await click('测试连接');
  assert.equal(calls.length,0);
  return {view,card,calls,button,click,fill,check,confirm};
}

test('an invited Spark user sees only personal limits and the checked models, never the owner panel', async t => {
  const {card, calls, fill, click} = await sparkPanel(t,null,{role:'guest',...sparkUser()});
  const usage = within(card.getByRole('region',{name:'我的受邀配额'}));
  assert.ok(usage.getByText('3 / 5'));
  assert.ok(usage.getByText('0 / 1'));
  assert.ok(usage.getByText('8 / 256'));
  assert.ok(usage.getByText(/每分钟可上传 60 MiB/));
  assert.ok(usage.getByText(/到期 ·/));
  assert.ok(card.getByText('ACE Music 可用'));
  assert.equal(card.queryByText(/H3 Image|H3 Veda|管理受邀用户/),null);
  await click('高级连接设置');
  fill('访问令牌','9'.repeat(64));
  assert.equal(card.queryByRole('region',{name:'我的受邀配额'}),null);
  assert.equal(calls.length,0);
});

test('Spark invitations require explicit network and model confirmation, bounded quotas and one-time credential display', async t => {
  const user = sparkUser(), token = 'a'.repeat(64);
  const {view,card,calls,click,button,fill,check,confirm} = await sparkPanel(t, input =>
    input.action === 'list' ? {members:[]} : {members:[user],token});
  await click('管理受邀用户');
  await click('邀请用户');
  assert.deepEqual(calls,[{action:'list',binding:ownerBinding}]);
  assert.equal(card.getAllByRole('checkbox').some(input => input.checked),false);
  fill('用户备注',' 小船 ');
  fill('Tailscale 登录邮箱','guest@example.org');
  fill('设备名称','电脑');
  const submit = button('签发设备令牌');
  assert.ok(submit.disabled);
  check('ACE Music');
  confirm();
  assert.equal(submit.disabled,false);
  check('H3 Image');
  assert.ok(submit.disabled);
  check('H3 Image');
  check(/已核实所选模型/);
  fill('Tailscale 登录邮箱','@');
  assert.ok(submit.disabled);
  fill('Tailscale 登录邮箱','guest@example.org');
  assert.ok(submit.disabled);
  confirm();
  for (const [field,invalid,value] of [['每日用量（份）','1.2','5'],['同时排队和运行（项）','17','1'],
      ['上传存储（MiB）','31','256'],['每分钟上传（MiB）','0','60']]) {
    fill(field,invalid);
    assert.ok(submit.disabled);
    fill(field,value);
  }
  const expiry = card.getByLabelText('到期时间（本地时间）').value;
  fill('到期时间（本地时间）','2001-01-01T01:00');
  assert.ok(submit.disabled);
  fill('到期时间（本地时间）',expiry);
  assert.equal(submit.disabled,false);
  await click('签发设备令牌');
  assert.deepEqual(calls[1],{action:'invite',binding:ownerBinding,label:'小船',login:'guest@example.org',
    deviceLabel:'电脑',expiresAt:Date.parse(expiry)/1000,quota:sparkQuota,models:['ace-music-v1-flash'],confirmed:true});
  assert.doesNotMatch(view.container.innerHTML,/guest@example.org|a{64}/);
  await click('显示令牌');
  assert.equal(card.getByLabelText('新设备令牌').value, token);
  await click('隐藏令牌');
  assert.equal(view.container.innerHTML.includes(token),false);
  await click('完成并关闭');
  assert.equal(card.queryByText('显示令牌'),null);
  await click('高级连接设置');
  assert.equal(card.getByLabelText('访问令牌').value,'');
  assert.equal(calls.length,2);
  fill('私网地址','https://elsewhere.example.ts.net:9443');
  assert.equal(card.queryByText('邀请用户'),null);
});

test('Spark owner edits one member by revision, adds and revokes one device, then revokes the member', async t => {
  const user = sparkUser(), extra = {id:'e'.repeat(32),label:'平板'};
  const {card,calls,click,fill,check,confirm} = await sparkPanel(t, input => {
    if (input.action === 'revoke') return {members:[]};
    if (input.action === 'update') Object.assign(user,{models:input.models, quota:input.quota});
    if (input.action === 'addDevice') user.devices.push(extra);
    if (input.action === 'revokeDevice') user.devices.pop();
    if (input.action !== 'list') user.revision++;
    return {members:[structuredClone(user)], ...(input.action === 'addDevice' ? {token:'9'.repeat(64)} : {})};
  });
  await click('管理受邀用户');
  await click(/管理 小船/);
  await click('修改权限与配额');
  check('H3 Veda');
  fill('每日用量（份）','9');
  confirm();
  await click('保存权限与配额');
  assert.deepEqual(calls[1],{action:'update',binding:ownerBinding,id:user.id,revision:1,confirmed:true,
    expiresAt:user.expiresAt,models:['ace-music-v1-flash','minimax-h3-veda'],quota:{...sparkQuota,daily:9}});
  assert.ok(card.getByText('3 / 9'));
  await click('添加设备');
  fill('设备名称','平板');
  confirm();
  await click('签发设备令牌');
  assert.deepEqual(calls[2],{action:'addDevice',binding:ownerBinding,id:user.id,revision:2,confirmed:true,deviceLabel:'平板'});
  await click('完成并关闭');
  await click(/管理 小船/);
  await click(/撤销设备 平板/);
  await click('取消');
  assert.equal(calls.length,3);
  await click(/撤销设备 平板/);
  await click('确认撤销');
  assert.deepEqual(calls[3],{action:'revokeDevice',binding:ownerBinding,id:user.id,revision:3,deviceId:extra.id});
  assert.equal(card.queryByRole('button',{name:/撤销设备 平板/}),null);
  await click('撤销用户访问');
  assert.equal(calls.length,4);
  await click('确认撤销');
  assert.deepEqual(calls[4],{action:'revoke',binding:ownerBinding,id:user.id,revision:4});
  assert.ok(card.getByText('暂无受邀用户。'));
});

test('expired Spark access cannot be extended and stale revocations require an explicit refresh', async t => {
  const user = {...sparkUser(),expiresAt:1};
  const {card,calls,click} = await sparkPanel(t, input => {
    if (input.action === 'list') return {members:[user]};
    throw Object.assign(Error('do-not-render'), {code:'spark_api_access_conflict'});
  });
  await click('管理受邀用户');
  await click(/管理 小船/);
  assert.equal(card.queryByText(/添加设备|修改权限与配额/),null);
  await click(/撤销设备 电脑/);
  assert.ok(card.getByText(/最后一台设备/));
  await click('确认撤销');
  const alert = card.getByRole('alert');
  assert.match(alert.textContent,/刷新/);
  assert.doesNotMatch(alert.textContent,/do-not-render/);
  assert.equal(card.queryByText('确认撤销'),null);
  assert.equal(card.queryByText('邀请用户'),null);
  assert.equal(calls.length,2);
  await click('刷新列表');
  assert.ok(card.getByRole('button',{name:/管理 小船/}));
  assert.deepEqual(calls.map(x=>x.action),['list','revokeDevice','list']);
});

test('an unsaved Spark owner probe cannot open or continue account administration', async t => {
  const {card, calls, fill, click} = await sparkPanel(t,null,{binding:undefined});
  assert.equal(card.queryByText('管理受邀用户'),null);
  await click('高级连接设置');
  fill('私网地址','https://another.example.ts.net:9443');
  fill('访问令牌','3'.repeat(64));
  await click('测试连接');
  assert.equal(card.queryByText('管理受邀用户'),null);
  assert.equal(calls.length,0);
});

test('Spark grants cannot include a missing model or extend it to another device', async t => {
  const user = sparkUser();
  const {card, calls, click, button, fill, confirm} = await sparkPanel(t,
    () => ({members:[user]}),{models:['minimax-h3-veda']});
  await click('管理受邀用户');
  assert.ok(button('批量创建邀请码').disabled);
  await click('邀请用户');
  assert.equal(card.queryByRole('checkbox',{name:'H3 Image'}),null);
  assert.equal(card.queryByRole('checkbox',{name:'ACE Music'}),null);
  assert.ok(card.getByRole('checkbox',{name:'H3 Veda'}));
  await click('取消');
  await click(/管理 小船/);
  await click('添加设备');
  fill('设备名称','新电脑');
  confirm();
  assert.ok(button('签发设备令牌').disabled);
  assert.ok(card.getByText(/原授权包含不可用模型/));
  assert.equal(calls.length,1);
});

test('issuing a Spark token blocks duplicate actions and uncertain writes do not auto-retry', async t => {
  let reject;
  const {card, calls, click, button, fill, check, confirm} = await sparkPanel(t,
    input => input.action === 'list' ? {members:[]} : new Promise((_,fail) => { reject = fail; }));
  await click('管理受邀用户');
  await click('邀请用户');
  fill('用户备注','小船');
  fill('Tailscale 登录邮箱','guest@example.org');
  fill('设备名称','笔记本');
  check('H3 Veda');
  confirm();
  const issue = button('签发设备令牌');
  fireEvent.click(issue);
  fireEvent.click(issue);
  assert.equal(calls.length,2);
  assert.ok(button('高级连接设置').matches(':disabled'));
  assert.ok(button('测试连接').matches(':disabled'));
  await act(async () => reject(Object.assign(Error('never visible'),{code:'spark_api_access_uncertain'})));
  assert.match(card.getByRole('alert').textContent,/撤销未收到令牌/);
  assert.equal(card.queryByText('显示令牌'),null);
  assert.equal(calls.length,2);
});

const inviteCode = 'ON6.spark.example.ts.net.'+'3'.repeat(32)+'.'+'f'.repeat(64);
const betaMember = index => ({
  ...sparkUser(), id:'guest_'+String(index).padStart(32,'0'),label:'内测 abcd1234-'+String(index).padStart(2,'0'),
  beta:true,channel:'funnel',models:['minimax-h3-image','minimax-h3-veda','ace-music-v1-flash'],
  quota:{...sparkQuota,daily:null},
});

test('Spark beta batch only needs count and expiry, copies codes in order and forgets them on close', async t => {
  const existing = [sparkUser()];
  const created = [betaMember(1),betaMember(2)];
  for (const member of created) member.devices = [{id:'a'.repeat(32),label:'设备 1',pending:true,codeExpiresAt:member.expiresAt}];
  const inviteCodes = created.map(({id,label},i) => ({id,label,inviteCode:i ? inviteCode.replaceAll('3','4') : inviteCode}));
  const copies = [];
  window.navigator.clipboard = {writeText:async value => { copies.push(value); }};
  t.after(() => { delete window.navigator.clipboard; });
  const {view,card,calls,button,click,fill} = await sparkPanel(t,input =>
    input.action === 'list' ? {members:existing} : {members:[...existing,...created],inviteCodes});
  await click('管理受邀用户');
  await click('批量创建邀请码');
  const form = card.getByLabelText('受邀访问');
  assert.equal(form.querySelectorAll('input').length,2);
  assert.equal(card.getByLabelText('数量').min,'1');
  assert.equal(card.getByLabelText('数量').max,'23');
  assert.match(form.textContent,/全部本地 Spark 模型.*用量不限.*H3 Image、H3 Veda、ACE Music.*合计 1 项.*256 MiB.*60 MiB/);
  assert.doesNotMatch(form.textContent,/24 小时|扣 1 份|最长 60 秒/);
  for (const invalid of ['','0','1.2','24']) {
    fill('数量',invalid);
    assert.ok(button('生成邀请码').disabled);
  }
  fill('数量','2');
  const expiry = card.getByLabelText('到期时间（本地时间）').value;
  for (const invalid of ['','2001-01-01T01:00','2099-01-01T01:00']) {
    fill('到期时间（本地时间）',invalid);
    assert.ok(button('生成邀请码').disabled);
  }
  fill('到期时间（本地时间）',expiry);
  await click('生成邀请码');
  assert.deepEqual(calls[1],{action:'batchCodes',binding:ownerBinding,count:2,expiresAt:Date.parse(expiry)/1000});
  assert.ok(card.getByText('已生成 2 个邀请码'));
  assert.doesNotMatch(view.container.innerHTML,/ON6\.|24 小时/);
  await click('复制全部邀请码');
  await click('复制邀请码 '+created[1].label);
  assert.deepEqual(copies,[inviteCodes.map(item => item.inviteCode).join('\n'),inviteCodes[1].inviteCode]);
  assert.doesNotMatch(view.container.innerHTML,/ON6\./);
  await click('显示邀请码 '+created[0].label);
  assert.equal(card.getByLabelText('一次性邀请码 '+created[0].label).value,inviteCode);
  await click('显示邀请码 '+created[1].label);
  assert.equal(view.container.innerHTML.includes(inviteCode),false);
  await click('完成并关闭');
  assert.doesNotMatch(view.container.innerHTML,/ON6\./);
  assert.equal(card.queryByText('复制全部邀请码'),null);
  assert.equal(card.getAllByText(/内测邀请码.*待激活.*今日已用 3 份 · 不限量/).length,2);
  assert.equal(calls.length,2);
});

test('Spark beta issuance blocks double submission and requires list refresh after an uncertain write', async t => {
  let reject;
  const {view,card,click,calls,button} = await sparkPanel(t,input =>
    input.action === 'list' ? {members:[]} : new Promise((_,fail) => { reject = fail; }));
  await click('管理受邀用户');
  await click('批量创建邀请码');
  const submit = button('生成邀请码');
  fireEvent.click(submit);
  fireEvent.click(submit);
  assert.ok(submit.matches(':disabled'));
  await act(async () => reject(Object.assign(Error(inviteCode),{code:'spark_api_access_uncertain'})));
  assert.match(card.getByRole('alert').textContent,/刷新/);
  assert.equal(card.queryByText('批量创建邀请码'),null);
  assert.equal(view.container.innerHTML.includes(inviteCode),false);
  await click('刷新列表');
  assert.deepEqual(calls.map(item => item.action),['list','batchCodes','list']);
});

test('Spark beta capacity counts expired users and prevents issuing when all slots are occupied', async t => {
  const members = Array.from({length:24},(_,i) => ({...betaMember(i+1),expiresAt:1}));
  const {button,click,calls} = await sparkPanel(t,() => ({members}));
  await click('管理受邀用户');
  for (const name of ['批量创建邀请码','创建邀请码','邀请用户']) assert.ok(button(name).disabled);
  assert.equal(calls.length,1);
});

test('Spark beta members can change granted models, set a daily quota and return to unlimited usage', async t => {
  const member = betaMember(1);
  const {card,click,fill,check,calls,button} = await sparkPanel(t,input => {
    if (input.action === 'update') Object.assign(member,{quota:input.quota,models:input.models,revision:member.revision+1});
    return {members:[structuredClone(member)],...(input.action === 'addCode' ? {inviteCode} : {})};
  });
  await click('管理受邀用户');
  await click(/管理 内测/);
  assert.equal(card.getByText('3 / 不限').classList.contains('sa-full'),false);
  await click('修改权限与配额');
  assert.equal(card.queryByLabelText('每日用量（份）'),null);
  check('每日用量不限');
  check('H3 Image');
  check(/已核实受邀人/);
  check(/已核实所选模型/);
  fill('每日用量（份）','0');
  assert.ok(button('保存权限与配额').disabled);
  fill('每日用量（份）','20');
  await click('保存权限与配额');
  assert.deepEqual(calls[1].quota,{...sparkQuota,daily:20});
  assert.deepEqual(calls[1].models,['minimax-h3-veda','ace-music-v1-flash']);
  assert.ok(card.getByText('3 / 20'));
  assert.equal(card.queryByText(/最长 60 秒/),null);
  await click('修改权限与配额');
  check('每日用量不限');
  check(/已核实受邀人/);
  check(/已核实所选模型/);
  await click('保存权限与配额');
  assert.deepEqual(calls[2].quota,{...sparkQuota,daily:null});
  assert.ok(card.getByText('3 / 不限'));
  await click('添加设备');
  assert.equal(card.queryByText(/24 小时/),null);
  fill('设备名称','电脑二');
  check(/已核实受邀人/);
  check(/已核实所选模型/);
  await click('签发邀请码');
  assert.equal(card.queryByText(/24 小时/),null);
  assert.ok(card.getByText(/账号到期前打开/));
});

test('owner creates a one-time public invitation without sharing a private device, then manages pending devices', async t => {
  const device = {id:'d'.repeat(32),label:'电脑',pending:true,codeExpiresAt:Math.floor(Date.now()/1000)+100};
  const user = {...sparkUser(),channel:'funnel',devices:[device]};
  const {card,view,calls,click,button,fill,check} = await sparkPanel(t,input => {
    if (input.action === 'list' || input.action === 'revoke') return {members:[]};
    return {members:[user],inviteCode};
  });
  await click('管理受邀用户');
  await click('创建邀请码');
  fill('用户备注','小船');
  fill('受邀人邮箱','guest@example.org');
  fill('设备名称','电脑');
  check('ACE Music');
  check(/已核实所选模型/);
  assert.ok(button('签发邀请码').disabled);
  check(/已核实受邀人身份/);
  await click('签发邀请码');
  assert.equal(calls[1].action,'inviteCode');
  assert.equal(calls[1].login,'guest@example.org');
  assert.equal(calls[1].confirmed,true);
  assert.doesNotMatch(view.container.innerHTML,/guest@example.org|f{64}/);
  await click('显示邀请码');
  assert.equal(card.getByLabelText('一次性邀请码').value,inviteCode);
  await click('完成并关闭');
  assert.equal(view.container.innerHTML.includes(inviteCode),false);
  await click(/管理 小船/);
  assert.ok(card.getByText(/待激活/));
  await click('添加设备');
  fill('设备名称','平板');
  check(/已核实所选模型/);
  check(/已核实受邀人身份/);
  await click('签发邀请码');
  assert.equal(calls[2].action,'addCode');
  assert.equal(calls[2].id,user.id);
  await click('完成并关闭');
  await click(/管理 小船/);
  await click('撤销用户访问');
  assert.equal(card.queryByText(/同时在 Tailscale/),null);
  await click('确认撤销');
  assert.ok(card.getByText(/用户及其邀请码均已撤销/));
});

const quickImage = {version:1,create:['2048x2048'],edit:[],multi:[]};
const activated = {configured:true,status:'configured',channel:'funnel',endpoint:'https://spark.example.ts.net:8443'};
test('Beta keeps Spark quick creation separate when leaving and reopening a ChatGPT login', async t => {
  const calls = [];
  let flow = 0;
  t.mock.method(beta.api, 'call', async (name, body) => {
    calls.push([name,body]);
    if (name === 'model-settings') return {activeProvider:null, providers:[chatgpt]};
    if (name === 'model-oauth-start') return {authorizationUrl:'https://auth.openai.com/test-login', flowId:'flow-'+ ++flow};
    if (name === 'model-oauth-cancel') return {status:'failed', error:'oauth_cancelled'};
    if (name === 'media-credentials') return body?.provider === 'spark' ? activated : {status:'missing',configured:false};
    if (name === 'media-image-model') return {provider:'spark',revision:'1',available:{spark:true,ark:false}};
    if (name === 'media-credential-check') return {...activated,...betaMember(1),role:'guest',check:'ok',h3Image:quickImage,running:0,queued:0,vedaMemoryGiB:64};
    if (name === 'spark-quick') return {binding:ownerBinding,job:null};
    throw Error(name);
  });
  const view = render(React.createElement(beta.WorkbenchSettings, {onClose:()=>{}}));
  const click = name => act(async () => fireEvent.click(view.getByRole('button',{name})));
  await view.findByText('邀请码已激活');
  assert.ok(!calls.some(([name]) => name.startsWith('model-')));
  await click('模型');
  await click('编辑 ChatGPT');
  await click('使用 ChatGPT 账号授权');
  await click('媒体生成');
  assert.ok(view.queryByRole('link', {name:'打开 ChatGPT 授权页'}) === null);
  assert.deepEqual(calls.filter(([name])=>name==='model-oauth-cancel'), [
    ['model-oauth-cancel',{id:'chatgpt',flowId:'flow-1'}],
  ]);
  const spark = within(view.getByRole('article', {name:'Spark'}));
  await act(async () => fireEvent.click(spark.getByRole('button',{name:'测试连接'})));
  assert.ok(spark.getByRole('button',{name:'图片'}));
  assert.ok(spark.getByRole('button',{name:'视频 · 4 秒'}));
  assert.ok(spark.getByRole('button',{name:'纯音乐 · 30 秒'}));
  assert.equal(spark.queryByText(/管理受邀用户|高级连接设置/), null);
  await click('模型');
  await click('编辑 ChatGPT');
  await click('使用 ChatGPT 账号授权');
  await click('取消授权');
  assert.deepEqual(calls.at(-1), ['model-oauth-cancel',{id:'chatgpt',flowId:'flow-2'}]);
  assert.ok(calls.every(([name,body]) => !['spark-access','media-credential-save','media-credential-clear'].includes(name)
    && (name!=='spark-quick'||body.action==='state')));
});

async function invitationPanel(t, call) {
  const calls = [];
  t.mock.method(api,'call',async(name,body) => {
    if (name !== 'spark-quick' && body.provider !== 'spark') return {configured:false,status:'missing'};
    calls.push([name,body]);
    return call(name,body);
  });
  const view = render(React.createElement(WorkbenchSettings,{initialSection:'media', onClose:()=>{}}));
  const card = within(view.getByRole('article',{name:'Spark'}));
  const button = name => card.getByRole('button',{name});
  const click = name => act(async () => fireEvent.click(button(name)));
  const fill = (label,value) => fireEvent.change(card.getByLabelText(label),{target:{value}});
  const confirm = () => fireEvent.click(card.getByRole('checkbox',{name:/已核对机主/}));
  await card.findByText(/未连接|邀请码已激活|配置不可用|直连已启用/);
  return {view,card,calls,button,click,fill,confirm};
}

for (const [reason,probe] of [
  ['no binding',{binding:undefined}],
  ['different endpoint',{endpoint:'https://another.example.ts.net:9443'}],
  ['unverified role',{role:undefined}],
  ['missing successful check',{check:undefined}],
]) {
  test('Spark management stays hidden for ' + reason, async t => {
    const {card,calls} = await sparkPanel(t,null,probe);
    assert.equal(card.queryByText('管理受邀用户'),null);
    assert.deepEqual(calls,[]);
  });
}

test('a saved access summary cannot grant owner access and a funnel probe cannot authorize management', async t => {
  const checked = {...activated, check:'ok',role:'owner',binding:ownerBinding,
    models:['minimax-h3-image'],running:0,queued:0};
  const {card,calls,click} = await invitationPanel(t,name => name === 'spark-quick' ? {job:null} : checked);
  assert.equal(card.queryByText('管理受邀用户'),null);
  await click('测试连接');
  assert.equal(card.queryByText('管理受邀用户'),null);
  assert.ok(calls.every(([name]) => name !== 'spark-access'));
});

test('an unconfigured Spark never checks a host, loads a quick task or offers owner actions', async t => {
  const {card, calls} = await invitationPanel(t, () => ({configured:false,status:'missing'}));
  assertInviteDefault(card);
  assert.equal(card.queryByText('快速创作'),null);
  assert.equal(card.queryByText('管理受邀用户'),null);
  assert.deepEqual(calls,[['media-credentials',{provider:'spark'}]]);
});

for (const [label,models,h3Image,expected] of [
  ['1024 only',['minimax-h3-image'],{version:1,create:['1024x1024'],edit:['2048x2048'],multi:[]},null],
  ['no size grant',['minimax-h3-image'],undefined,null],
  ['video only',['minimax-h3-veda'],undefined,'视频 · 4 秒'],
  ['2048 image only',['minimax-h3-image'],quickImage,'图片'],
]) {
  test('Spark settings only present checked quick creation capabilities for ' + label, async t => {
    const probe = {...activated,...sparkUser(),role:'guest',check:'ok',models,h3Image,running:0,queued:0,vedaMemoryGiB:64};
    assert.deepEqual(sparkQuickProps(activated,probe),{models,h3Image,daily:probe.quota.daily});
    assert.deepEqual(sparkQuickProps(activated,{...probe,endpoint:'https://other.example.ts.net:8443'}),{});
    const {card,click,calls} = await invitationPanel(t,(name,body) => {
      if (name === 'media-credentials') return activated;
      if (name === 'media-credential-check') return probe;
      if (name === 'spark-quick' && body.action === 'state') return {binding:ownerBinding, job:null};
      throw Error('unexpected action');
    });
    await card.findByText(/获取当前可用的模型/);
    await click('测试连接');
    const quick = within(card.getByRole('group',{name:'Spark 快速创作'}));
    if (expected) assert.ok(quick.getByRole('button',{name:expected}));
    if (models.includes('minimax-h3-image')) {
      assert.equal(quick.queryByText(/^图片.*未获授权/),null);
      assert.equal(quick.queryByRole('button',{name:'视频 · 4 秒'}),null);
    } else assert.equal(quick.queryByRole('button',{name:'图片'}),null);
    assert.equal(quick.queryByRole('button',{name:'纯音乐 · 30 秒'}),null);
    assert.ok(calls.every(([name,body]) => name === 'media-credentials' || name === 'media-credential-check' ||
      (name === 'spark-quick' && body.action === 'state')));
  });
}

test('a legacy Beta marker preserves consent and never removes private Spark setup in the unified app', async t => {
  const {card,calls,button,click,fill,confirm} = await invitationPanel(t,name => {
    if (name === 'media-credentials') return {configured:false,status:'missing',friendsBeta:true};
    throw Object.assign(Error(inviteCode), {code:'spark_api_beta_music_missing'});
  });
  assertPrivateCollapsed(card);
  fill('一次性邀请码',inviteCode);
  assert.ok(card.getByText('spark.example.ts.net'));
  assert.ok(card.getByText(/钥匙串保护.*机主可查看/));
  assert.ok(card.getByText(/7 天.*缓存.*撤销访问/));
  assert.ok(button('激活并连接').disabled);
  confirm();
  await click('激活并连接');
  assert.deepEqual(calls[1],['media-credential-save',{provider:'spark',inviteCode,consentVersion:1}]);
  assert.match(card.getByRole('alert').textContent,/未获得 ACE Music/);
  assert.equal(card.queryByText('管理受邀用户'),null);
  assert.equal(card.getByLabelText('一次性邀请码').value,'');
  assert.ok(button('激活并连接').disabled);
});

test('switching between invitation and advanced Spark settings discards drafts and private test results', async t => {
  const endpoint = 'https://private.example.ts.net:9443', token = '6'.repeat(64);
  const {card,calls,button,click,fill,confirm} = await invitationPanel(t,name => {
    if (name === 'media-credentials') return {configured:false,status:'missing'};
    return {configured:false,status:'missing',check:'ok',models:['minimax-h3-image'],queued:0,running:0};
  });
  assertInviteDefault(card);
  fill('一次性邀请码',inviteCode);
  confirm();
  assert.equal(button('激活并连接').disabled,false);
  await click('高级连接设置');
  assert.equal(button('高级连接设置').getAttribute('aria-expanded'),'true');
  assert.equal(card.queryByLabelText('一次性邀请码'),null);
  assert.equal(card.queryByText('spark.example.ts.net'),null);
  assert.equal(card.getByLabelText('访问令牌').value,'');
  assert.equal(calls.length,1);
  fill('私网地址',endpoint);
  fill('访问令牌',token);
  await click('测试连接');
  assert.equal(button('启用直连').disabled,false);
  await click('高级连接设置');
  assertInviteDefault(card);
  assert.equal(card.queryByText(/H3 Image 可用/),null);
  await click('高级连接设置');
  assert.equal(card.getByLabelText('私网地址').value,'');
  assert.equal(card.getByLabelText('访问令牌').value,'');
  assert.ok(button('测试连接').disabled);
  await click('返回使用邀请码');
  assertInviteDefault(card);
  assert.deepEqual(calls,[['media-credentials',{provider:'spark'}],['media-credential-check',{provider:'spark',endpoint,token}]]);
});

test('collapsing edited Spark settings restores the saved private connection for testing', async t => {
  const profile = {endpoint:'https://private.example.ts.net:9443',configured:true,status:'configured'};
  const {card,calls,click,fill} = await invitationPanel(t,name => name === 'media-credentials' ? profile :
    {...profile,check:'ok',models:['minimax-h3-image'],queued:0,running:0,role:'owner',binding:ownerBinding});
  await click('高级连接设置');
  fill('私网地址','https://other.example.ts.net:9443');
  fill('访问令牌','8'.repeat(64));
  await click('高级连接设置');
  assertPrivateCollapsed(card);
  await click('测试连接');
  assert.deepEqual(calls.at(-1),['media-credential-check',{provider:'spark',endpoint:profile.endpoint}]);
  assert.ok(card.getByText('管理受邀用户'));
});

test('invalid Spark configuration needs explicit clearing before returning to the invite form', async t => {
  const {card,calls,click} = await invitationPanel(t,name => name === 'media-credentials' ?
    {configured:false,status:'invalid'} : {configured:false,status:'disconnected'});
  assert.equal(card.queryByLabelText('一次性邀请码'),null);
  assert.equal(card.queryByText('高级连接设置'),null);
  await click('清除无效配置');
  await click('取消');
  assert.equal(calls.length,1);
  await click('清除无效配置');
  await click('确认断开');
  assert.deepEqual(calls.at(-1),['media-credential-clear',{provider:'spark'}]);
  assertInviteDefault(card);
});

test('invite activation reviews the domain and consent, shows only granted media, and refresh never exposes the secret', async t => {
  const {view,card,calls,button,click,fill,confirm} = await invitationPanel(t,(name) => {
    if (name === 'media-credentials') return {configured:false,status:'missing'};
    if (name === 'media-credential-clear') return {configured:false,status:'disconnected'};
    if (name === 'spark-quick') return {binding:ownerBinding,job:null};
    return {...activated,check:'ok',role:'guest',queued:0,running:0,...sparkUser()};
  });
  assertInviteDefault(card);
  fill('一次性邀请码',inviteCode+'.invalid');
  assert.ok(button('激活并连接').disabled);
  assert.equal(card.queryByRole('checkbox',{name:/已核对机主/}),null);
  fill('一次性邀请码',inviteCode);
  assert.ok(card.getByText('spark.example.ts.net'));
  assert.ok(button('激活并连接').disabled);
  confirm();
  fill('一次性邀请码',' '+inviteCode);
  assert.ok(button('激活并连接').disabled);
  confirm();
  assert.equal(calls.length,1);
  await click('激活并连接');
  assert.deepEqual(calls[1],['media-credential-save',{provider:'spark',inviteCode,consentVersion:1}]);
  assert.equal(view.container.innerHTML.includes(inviteCode),false);
  assert.equal(card.queryByLabelText('访问令牌'),null);
  assert.equal(card.queryByText('高级连接设置'),null);
  assert.equal(card.queryByText('管理受邀用户'),null);
  assert.ok(card.getByText(/每首最长 60 秒/));
  assert.ok(button('纯音乐 · 30 秒'));
  assert.equal(card.queryByText('图片'),null);
  await click('测试连接');
  assert.deepEqual(calls.at(-1),['media-credential-check',{provider:'spark'}]);
  await click('断开并清除令牌');
  assert.ok(card.getByText(/需要机主签发/));
  await click('确认断开');
  assertInviteDefault(card);
});

test('lost activation response reloads local status without retry or leaking submitted invite', async t => {
  let pending = false, reject;
  const {view,card,button,click,fill,confirm,calls} = await invitationPanel(t,name => {
    if (name === 'media-credentials') return pending ? {...activated,configured:false,status:'pending'} : {configured:false,status:'missing'};
    if (name === 'media-credential-clear') return {configured:false,status:'disconnected'};
    pending = true;
    return new Promise((_,fail) => { reject = fail; });
  });
  fill('一次性邀请码',inviteCode);
  confirm();
  fireEvent.click(button('激活并连接'));
  assert.ok(button('高级连接设置').disabled);
  assert.ok(card.getByLabelText('一次性邀请码').matches(':disabled'));
  fireEvent.click(button('高级连接设置'));
  assert.equal(card.queryByLabelText('私网地址'),null);
  await act(async () => reject(Error(inviteCode)));
  assert.ok(card.getByText('激活待确认'));
  assert.ok(card.getByText('清除待确认的激活'));
  assert.equal(card.queryByText('测试连接'),null);
  assert.equal(view.container.innerHTML.includes(inviteCode),false);
  assert.ok(card.getByText(/继续激活/));
  assert.equal(card.queryByText('高级连接设置'),null);
  assert.equal(card.getByLabelText('一次性邀请码').value,'');
  await click('清除待确认的激活');
  assert.equal(card.queryByLabelText('一次性邀请码'),null);
  await click('取消');
  assert.ok(card.getByText('继续激活'));
  assert.equal(card.getByLabelText('一次性邀请码').value,'');
  assert.deepEqual(calls.map(c=>c[0]),['media-credentials','media-credential-save','media-credentials']);
  await click('清除待确认的激活');
  await click('确认断开');
  assert.deepEqual(calls.at(-1),['media-credential-clear',{provider:'spark'}]);
  assertInviteDefault(card);
});

test('beta guest sees usage without deductions or old duration limits, including quick submission and retry', async t => {
  const {card,button,click,fill} = await invitationPanel(t,(name,body) => {
    if (name === 'media-credentials') return activated;
    if (name === 'media-credential-check') return {...activated,...betaMember(1),role:'guest',check:'ok',h3Image:quickImage,
      running:0,queued:0,vedaMemoryGiB:64};
    if (body.action === 'state') return {binding:ownerBinding,job:null};
    return {binding:ownerBinding,job:{kind:'video',id:'beta-video',status:'missing'}};
  });
  await card.findByText(/获取当前可用的模型/);
  await click('测试连接');
  assert.ok(card.getByText('3 / 不限'));
  assert.ok(card.getByText(/每分钟可上传 60 MiB/));
  assert.ok(button('图片'));
  assert.ok(button('纯音乐 · 30 秒'));
  assert.equal(card.queryByText(/扣 1 份|最长 60 秒|每天最多生成|管理受邀用户/),null);
  await click('视频 · 4 秒');
  fill('创作提示词','测试');
  await click('开始生成');
  assert.ok(button('按原编号重试').disabled);
  assert.equal(card.queryByText(/接单后计入配额/),null);
});

test('Spark quick creation loads the original receipt and requires explicit refresh, same-id retry and download', async t => {
  const job = {kind:'video',id:'test-video'};
  const {card,button,click,fill,calls} = await invitationPanel(t,(name,body) => {
    if (name === 'media-credentials') return activated;
    if (name === 'media-credential-check') return {...activated,...sparkUser(),role:'guest',check:'ok',h3Image:quickImage,
      models:['minimax-h3-veda','minimax-h3-image','ace-music-v1-flash'],running:0,queued:0,vedaMemoryGiB:64};
    if (body.action === 'state') return {binding:ownerBinding,job:null};
    const status = {start:'uncertain',refresh:'missing',retry:'succeeded',download:'saved'}[body.action];
    return {binding:ownerBinding,job:{...job,status,path:status === 'saved' ? '/Downloads/example.mp4' : undefined}};
  });
  await card.findByText(/获取当前可用的模型/);
  await click('测试连接');
  assert.ok(button('图片'));
  assert.ok(button('纯音乐 · 30 秒'));
  await click('视频 · 4 秒');
  assert.ok(button('开始生成').disabled);
  fill('创作提示词',' 小船 ');
  await click('开始生成');
  assert.deepEqual(calls.at(-1),['spark-quick',{action:'start',kind:'video',binding:ownerBinding,prompt:'小船'}]);
  assert.equal(card.queryByText('开始生成'),null);
  await click('刷新进度');
  assert.ok(button('按原编号重试').disabled);
  fireEvent.click(card.getByRole('checkbox',{name:/已核对原任务/}));
  await click('按原编号重试');
  assert.deepEqual(calls.at(-1),['spark-quick',{action:'retry',id:job.id,confirmed:true}]);
  await click('保存到下载目录');
  assert.deepEqual(calls.at(-1),['spark-quick',{action:'download',id:job.id}]);
  assert.ok(card.getByText('/Downloads/example.mp4'));
  assert.equal(calls.filter(([,body]) => body.action === 'start').length,1);
});

test('default image model remains explicit across unavailable services, pending saves and stale revisions',async t=>{
  const calls=[];
  let current={provider:'spark',revision:'first',available:{spark:false,ark:true}};
  const delayed=Promise.withResolvers();
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='media-credentials')return {status:'missing',configured:false};
    assert.equal(name,'media-image-model');
    if(body.provider){
      calls.push(body);
      if(body.revision==='second')throw Object.assign(Error('changed'),{code:'image_model_changed'});
      await delayed.promise;
      current={provider:body.provider,revision:'second',available:{spark:true,ark:true}};
    }
    return current;
  });
  const view=render(React.createElement(WorkbenchSettings,{initialSection:'media',onClose(){}}));
  const area=within(view.getByRole('article',{name:'默认图片模型'}));
  const spark=await area.findByRole('radio',{name:/MiniMax H3/});
  const ark=area.getByRole('radio',{name:/Seedream 5.5/});
  assert.equal(spark.checked,true);
  assert.equal(spark.disabled,true);
  assert.equal(ark.checked,false);
  assert.ok(area.getByText(/提示词与所选图片发往火山方舟云端/));
  fireEvent.click(ark);
  const save=area.getByRole('button',{name:'保存默认模型'});
  fireEvent.click(save);
  fireEvent.click(save);
  assert.deepEqual(calls,[{provider:'ark',revision:'first'}]);
  await act(async()=>delayed.resolve());
  assert.ok(area.getByText(/已保存.*Seedream/));
  fireEvent.click(spark);
  await act(async()=>fireEvent.click(save));
  assert.match(area.getByRole('alert').textContent,/设置已更改/);
  assert.ok(save.disabled);
  await act(async()=>fireEvent.click(area.getByRole('button',{name:'刷新模型状态'})));
  assert.equal(ark.checked,true);
  assert.equal(calls.length,2);
});

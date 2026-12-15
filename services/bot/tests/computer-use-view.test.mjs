import test, {after, afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {build} from 'esbuild';

const root = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(root, 'engine/harness/packages/client/ui-primitives/package.json'));
const {JSDOM} = require('jsdom');
const dom = new JSDOM('<!doctype html><html><body></body></html>', {url:'http://localhost/', pretendToBeVisual:true});
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.HTMLDialogElement.prototype.showModal ??= function() { this.open = true; };
window.HTMLDialogElement.prototype.close ??= function() { this.open = false; };

const React = require('react');
const {render, fireEvent, act, cleanup, within} = require('@testing-library/react');
const dir = mkdtempSync(join(tmpdir(), 'nova-computer-use-'));
const bundle = await build({
  entryPoints:[join(root,'services/bot/web/computer-use.jsx')],
  bundle:true, write:false, platform:'node', format:'cjs', jsx:'automatic', loader:{'.css':'empty'},
  plugins:[{name:'shared-react', setup(builder) {
    builder.onResolve({filter:/^react(?:-dom)?(?:\/.*)?$/}, args => ({path:require.resolve(args.path), external:true}));
  }}],
});
writeFileSync(join(dir, 'computer-use.cjs'), bundle.outputFiles[0].text);
const {ComputerUse} = require(join(dir, 'computer-use.cjs'));
afterEach(() => { cleanup(); delete document.hidden; delete window.BroadcastChannel; });
after(() => { dom.window.close(); rmSync(dir, {recursive:true, force:true}); });

const base = {enabled:false, available:true, eligible:true, active:false, revision:1,
  model:'test-vision', provider:'test-provider', vision:true};
const request = {questionId:'q-1', app:'OpenNova Practice', kind:'input',
  summary:'填入「春天」', expiresAt:Date.now() + 60000};
const pending = {...base, enabled:true, active:true, runId:'run-1', question:request};
function fixture(t, initial = base) {
  const calls = [], timers = new Set();
  t.mock.method(globalThis, 'setInterval', (callback, delay) => {
    const item = {callback, delay};
    timers.add(item);
    return item;
  });
  t.mock.method(globalThis, 'clearInterval', item => timers.delete(item));
  const f = {
    calls, state:initial,
    api:{async call(name, body) {
      assert.equal(name,'computer-use');
      calls.push(body);
      return f.reply ? f.reply(body) : f.state;
    }},
    async mount() {
      let view;
      await act(async () => { view = render(React.createElement(ComputerUse, {api:f.api})); });
      return view;
    },
    async poll() {
      await act(async () => { for (const timer of timers) if (timer.delay === 1500) await timer.callback(); });
    },
    async hidden(value) {
      Object.defineProperty(document, 'hidden', {configurable:true, value});
      await act(async () => { document.dispatchEvent(new window.Event('visibilitychange')); });
    },
  };
  return f;
}
const click = button => act(async () => { fireEvent.click(button); });
const button = (view, name) => view.getByRole('button', {name});

test('computer controls stay off until enabled, gate practice and permissions, and never persist grants', async t => {
  const f = fixture(t);
  const view = await f.mount();
  assert.deepEqual(f.calls, [{action:'status'}]);
  await click(button(view,'电脑操作'));
  const toggle = () => view.getByRole('switch',{name:'电脑操作'});
  assert.equal(toggle().getAttribute('aria-checked'),'false');
  assert.equal(view.queryByText('打开练习应用'),null);
  assert.ok(view.getByText(/256 个字符的单行文本/));
  assert.ok(view.getByText(/每次输入和点击都需要单独确认/));
  f.state = {...base, eligible:false, reason:'当前模型不可用'};
  await f.poll();
  assert.ok(toggle().disabled);
  assert.ok(view.getByText('当前模型不可用'));
  f.state = base;
  await f.poll();
  f.state = {...base,enabled:true,revision:2,permission:'本次请求可读'};
  await click(toggle());
  assert.equal(toggle().getAttribute('aria-checked'),'true');
  await click(button(view,'检查系统权限'));
  await click(button(view,'在访达中显示辅助程序'));
  await click(button(view,'打开练习应用'));
  await click(button(view,'撤销授权'));
  f.state = {...base,revision:3};
  await click(toggle());
  assert.deepEqual(f.calls.slice(-6),['enable','permissions','reveal','practice','revoke','disable'].map(action => ({action})));
  assert.equal(toggle().getAttribute('aria-checked'),'false');
  assert.equal(window.localStorage.length+window.sessionStorage.length,0);
});

test('an answer binds the exact request and question and dismisses both windows without sharing the decision', async t => {
  const channels = new Set(), notices = [];
  window.BroadcastChannel = class {
    constructor(){ channels.add(this); }
    postMessage(value) { notices.push(value); for (const other of channels) if (other !== this) other.onmessage({data:value}); }
    close(){ channels.delete(this); }
  };
  const f = fixture(t,pending);
  const first = await f.mount(), second = await f.mount();
  const panels = first.getAllByRole('dialog');
  assert.equal(panels.length,2);
  f.state = {...pending, question:null, revision:2};
  await click(button(within(panels[0]),'允许这一步'));
  assert.deepEqual(f.calls.at(-2),{action:'answer', runId:'run-1',questionId:'q-1',decision:'allow'});
  assert.deepEqual(f.calls.at(-1),{action:'status'});
  assert.deepEqual(notices,['refresh']);
  assert.equal(second.queryByRole('dialog'),null);
  f.state = {...pending,revision:3,question:{...request,questionId:'q-2',kind:'screenshot',summary:'截取练习窗口'}};
  await f.poll();
  const prompt = within(second.getAllByRole('dialog')[1]);
  assert.ok(prompt.getByText('test-vision'));
  assert.ok(prompt.getByText('test-provider'));
  f.state = {...base,revision:4};
  await click(button(prompt,'拒绝'));
  assert.deepEqual(f.calls.at(-2),{action:'answer',runId:'run-1',questionId:'q-2',decision:'deny'});
  assert.equal(first.queryByRole('dialog'),null);
});

test('expired requests, missing input targets and screenshots without vision cannot be approved', async t => {
  const f = fixture(t,{...pending, question:{...request,expiresAt:Date.now()-1}});
  const view = await f.mount();
  assert.ok(button(view,'允许这一步').disabled);
  assert.ok(view.getByText('已超时'));
  f.state = {...pending,question:{...request,questionId:'other',app:'其他应用'}};
  await f.poll();
  assert.ok(button(view,'允许这一步').disabled);
  f.state = {...pending,vision:false,question:{...request,questionId:'image',kind:'screenshot'}};
  await f.poll();
  assert.ok(button(view,'允许这次截图').disabled);
  assert.equal(f.calls.some(c => c.action === 'answer'),false);
});

test('stop preempts an unanswered action and discards its late response', async t => {
  const f = fixture(t,pending);
  const view = await f.mount();
  const deferred = Promise.withResolvers();
  f.reply = body => body.action === 'answer' ? deferred.promise : {...base,revision:3};
  await click(button(view,'允许这一步'));
  const dialog = within(view.getByRole('dialog'));
  assert.ok(button(dialog,'允许这一步').disabled);
  await click(button(dialog,'停止电脑操作'));
  await act(async () => { deferred.resolve({...pending,revision:2}); });
  assert.deepEqual(f.calls.at(-1),{action:'stop'});
  assert.equal(view.queryByRole('dialog'),null);
  assert.ok(button(view,'电脑操作'));
});

test('a lost heartbeat disables approval and preserves the stop control, hidden pages send no heartbeat', async t => {
  const f = fixture(t,pending);
  await f.hidden(true);
  const view = await f.mount();
  await f.poll();
  assert.deepEqual(f.calls,[]);
  await f.hidden(false);
  assert.ok(!button(view,'允许这一步').disabled);
  f.reply = () => { throw Error('disconnected'); };
  await f.poll();
  assert.ok(button(view,'允许这一步').disabled);
  assert.ok(button(view,'重新连接'));
  assert.ok(!button(within(view.getByRole('dialog')),'停止电脑操作').disabled);
  f.reply = null;
  await click(button(view,'重新连接'));
  assert.ok(!button(view,'允许这一步').disabled);
  await f.hidden(true);
  const count = f.calls.length;
  await f.poll();
  assert.equal(f.calls.length,count);
  assert.ok(button(view,'允许这一步').disabled);
});

test('a preview needs an explicit click, rejects remote images and is discarded when hidden or superseded', async t => {
  const f = fixture(t, {...pending,question:null,previewId:'shot-1'});
  const view = await f.mount();
  await click(button(view,'电脑操作 · 操作中'));
  assert.equal(f.calls.some(c => c.action === 'preview'),false);
  let url = 'https://invalid.example/preview.png';
  f.reply = body => body.action === 'preview' ? {url} : f.state;
  await click(button(view,'查看本次截图'));
  assert.equal(view.queryByRole('img'),null);
  url = 'data:image/png;base64,AA==';
  await click(button(view,'查看本次截图'));
  assert.deepEqual(f.calls.at(-1),{action:'preview',runId:'run-1',previewId:'shot-1'});
  assert.equal(view.getByRole('img').src,url);
  await f.hidden(true);
  assert.equal(view.queryByRole('img'),null);
  await f.hidden(false);
  assert.equal(view.queryByRole('img'),null);
  await click(button(view,'查看本次截图'));
  f.state = {...f.state,previewId:'shot-2'};
  await f.poll();
  assert.equal(view.queryByRole('img'),null);
});

test('a pending permission guide never blocks stopping, revoking or disabling from the same window', async t => {
  const f = fixture(t,{...base,enabled:true,permission:'本次请求可读'});
  const view = await f.mount();
  await click(button(view,'电脑操作 · 已开启'));
  const panel = within(view.getByRole('dialog'));
  for (const action of ['stop','revoke','disable']) {
    const deferred = Promise.withResolvers();
    f.reply = body => body.action === 'permissions' ? deferred.promise : f.state;
    await click(button(panel,'检查系统权限'));
    const control = action === 'disable' ? panel.getByRole('switch') :
      button(panel,action === 'stop' ? '停止电脑操作' : '撤销授权');
    assert.equal(control.disabled,false);
    await click(control);
    assert.deepEqual(f.calls.at(-1),{action});
    await act(async () => { deferred.resolve(pending); });
    assert.equal(panel.queryByText('确认电脑操作'),null);
  }
});

test('read approval shows the source path and current route, and does not grant on a double click', async t => {
  const f = fixture(t,{...pending,question:{...request,kind:'read',summary:'读取当前窗口\n/Applications/Example.app'}});
  const view = await f.mount();
  assert.ok(view.getByText(/Applications\/Example\.app/));
  assert.ok(view.getByText('test-provider'));
  assert.ok(view.getByText('test-vision'));
  const allow = button(view,'允许本次请求');
  await act(async () => { fireEvent.click(allow,{detail:2}); });
  assert.deepEqual(f.calls,[{action:'status'}]);
  await click(allow);
  assert.deepEqual(f.calls.at(-1),{action:'answer',runId:'run-1',questionId:'q-1',decision:'allow'});
});

const appPath = '/Applications/Example.app/Contents/MacOS/Example';
const fillTarget = {action:'fill', windowId:'42', title:'计划草稿', role:'AXTextField', label:'备注',
  text:'  计划  <b>🍏</b>  ', previousLength:8};
const clickTarget = {action:'click', windowId:'43', title:'', role:'AXButton', label:'预览草稿'};
function ordinary(target, overrides={}) {
  return {...pending, app:'Example', permission:'本轮可读',
    question:{...request, app:'Example', summary:'只操作指定控件\n' + appPath, target, ...overrides}};
}

test('ordinary fill shows the exact replacement and app identity, then submits only the decision IDs', async t => {
  const f = fixture(t, ordinary(fillTarget));
  const view = await f.mount();
  const dialog = within(view.getByRole('dialog'));
  for (const value of ['Example', appPath, '计划草稿', '42', '单行文本框', '备注']) assert.ok(dialog.getByText(value));
  assert.ok(dialog.getByText(/覆盖原有的 8 个字符/));
  assert.ok(dialog.getByText(/自动保存或同步/));
  const preview = dialog.getByLabelText('将填入的完整文本');
  assert.equal(preview.textContent, fillTarget.text);
  assert.equal(preview.children.length, 0);
  assert.equal(dialog.queryByRole('textbox'), null);
  assert.equal(dialog.queryByRole('switch'), null);
  const allow = button(dialog, '允许覆盖');
  assert.equal(allow.disabled, false);
  await act(async () => {fireEvent.click(allow, {detail:2});});
  assert.deepEqual(f.calls, [{action:'status'}]);
  f.state = {...base, revision:2};
  await click(allow);
  assert.deepEqual(f.calls.at(-1), {action:'answer', runId:'run-1', questionId:'q-1', decision:'allow'});
  assert.equal(view.queryByRole('dialog'), null);
  assert.equal(window.localStorage.length + window.sessionStorage.length, 0);
});

test('fill accepts 256 Unicode characters in an empty area, but a hidden page cannot approve it', async t => {
  const text = '🌻'.repeat(256);
  const f = fixture(t, ordinary({...fillTarget, role:'AXTextArea', previousLength:0, text}));
  const view = await f.mount();
  assert.ok(view.getByText('多行文本框'));
  assert.equal(view.getByLabelText('将填入的完整文本').textContent, text);
  assert.ok(view.getByText('当前文本框为空。'));
  assert.equal(button(view, '允许填入').disabled, false);
  await f.hidden(true);
  assert.equal(button(view, '允许填入').disabled, true);
  await f.hidden(false);
  assert.equal(button(view, '允许填入').disabled, false);
  await click(button(within(view.getByRole('dialog')), '停止电脑操作'));
  assert.deepEqual(f.calls.at(-1), {action:'stop'});
  assert.equal(f.calls.some(c => c.action === 'answer'), false);
});

test('click approval identifies the exact control and untitled window and warns about real changes', async t => {
  const f = fixture(t, ordinary(clickTarget));
  const view = await f.mount();
  for (const [role, title] of [['AXButton', '按钮'], ['AXCheckBox', '复选框'], ['AXRadioButton', '单选按钮']]) {
    f.state = ordinary({...clickTarget, role}, {questionId:role});
    await f.poll();
    assert.ok(view.getByText(title));
    assert.ok(view.getByText('无标题窗口'));
    assert.ok(view.getByText('43'));
    assert.ok(view.getByText('预览草稿'));
    assert.ok(view.getByText(/可能立即更改数据或设置/));
    assert.equal(view.queryByLabelText('将填入的完整文本'), null);
    assert.equal(button(view, '允许点击').disabled, false);
  }
  await click(button(view, '允许点击'));
  assert.deepEqual(f.calls.at(-1), {action:'answer', runId:'run-1', questionId:'AXRadioButton', decision:'allow'});
});

test('incomplete or inconsistent app actions can be declined or stopped but never approved', async t => {
  const f = fixture(t, ordinary(null));
  const view = await f.mount();
  const invalid = [
    ...[null, {}, {...clickTarget, text:'hidden'}, {...clickTarget, previousLength:1},
      {...clickTarget, role:'AXTextField'}, {...clickTarget, action:'click_preview'},
      ...[{label:''}, {label:'a'.repeat(161)}, {title:'b'.repeat(513)}, {title:undefined}, {windowId:' '}, {label:'abc\u202edef'}, {title:'two\nlines'},
        {role:'AXSecureTextField'}, {role:'AXButton'}, {action:'send'}, {secure:true},
        {text:''}, {text:'  '}, {text:'abc\rdef'}, {text:'a\u2028b'}, {text:'🌻'.repeat(257)},
        {previousLength:undefined}, {previousLength:-1}, {previousLength:1.5}].map(patch => ({...fillTarget, ...patch})),
    ].map(target => ordinary(target)),
    ordinary(fillTarget, {summary:'没有路径'}), ordinary(fillTarget, {summary:'来源\n/../example'}),
    ordinary(fillTarget, {summary:'来源\n/Applications/Example.app'}),
    ordinary(fillTarget, {app:'OpenNova Practice'}), ordinary(fillTarget, {app:'别的应用'}),
    {...ordinary(fillTarget), active:false}, {...ordinary(fillTarget), provider:''},
  ];
  for (const [index, state] of invalid.entries()) {
    f.state = {...state, question:{...state.question, questionId:'bad-' + index}};
    await f.poll();
    const dialog = within(view.getByRole('dialog'));
    assert.ok(button(dialog, /^允许/).disabled, 'case ' + index);
    assert.equal(button(dialog, '拒绝').disabled, false);
    assert.equal(button(dialog, '停止电脑操作').disabled, false);
  }
  await click(button(view, '拒绝'));
  assert.deepEqual(f.calls.filter(call => call.action === 'answer'), [{
    action:'answer', runId:'run-1', questionId:'bad-' + (invalid.length - 1), decision:'deny',
  }]);
});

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
  stdin:{contents:"export * from './computer-use.jsx';export * from './computer-inline.jsx';",
    resolveDir:join(root,'services/bot/web'), loader:'jsx'},
  bundle:true, write:false, platform:'node', format:'cjs', jsx:'automatic', loader:{'.css':'empty'},
  plugins:[{name:'shared-react', setup(builder) {
    builder.onResolve({filter:/^react(?:-dom)?(?:\/.*)?$/}, args => ({path:require.resolve(args.path), external:true}));
  }}],
});
writeFileSync(join(dir, 'computer-use.cjs'), bundle.outputFiles[0].text);
const {ComputerUse, Approval, ComputerControls} = require(join(dir, 'computer-use.cjs'));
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
    api:{async call(name, body, retry) {
      assert.equal(name,'computer-use');
      calls.push(body);
      return f.reply ? f.reply(body, retry) : f.state;
    }},
    async mount(surface) {
      let view;
      const slot = surface && document.createElement('div');
      if (slot) {
        document.body.appendChild(slot);
        t.after(() => slot.remove());
      }
      await act(async () => {
        view = render(React.createElement(surface ? ComputerControls : ComputerUse, {api:f.api, surface, slot}));
      });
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

function mockChannels() {
  const channels = new Set(), notices = [];
  window.BroadcastChannel = class {
    constructor(){ channels.add(this); }
    postMessage(value) { notices.push(value); for (const other of channels) if (other !== this) other.onmessage({data:value}); }
    close(){ channels.delete(this); }
  };
  return notices;
}

test('an answer binds the exact request and question and dismisses both windows without sharing the decision', async t => {
  const notices = mockChannels();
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

for (const [accepted, choice, expected] of [
  ['allow','允许这一步','这一步已获允许，无需重复确认。'],
  ['deny','拒绝','这一步已被拒绝，无需重复确认。'],
]) test('a confirmed duplicate '+accepted+' dismisses both the approval and settings without replay', async t => {
  const f = fixture(t, pending), view = await f.mount();
  f.state = {...pending, question:null, revision:2};
  f.reply = (body,retry) => {
    if (body.action === 'status') return f.state;
    assert.equal(retry,false);
    throw Object.assign(Error(),{code:'computer_expired',acceptedDecision:accepted});
  };
  await click(button(view,choice));
  assert.equal(view.queryByRole('dialog'),null);
  assert.ok(view.getByText(expected));
  f.state = {...pending, revision:3, question:{...request,questionId:'q-2'}};
  await f.poll();
  assert.equal(view.queryByText(expected),null);
  assert.ok(button(view,'拒绝'));
  assert.equal(f.calls.filter(c => c.action === 'answer').length,1);
});

for (const [code,acceptedDecision,choice,warning] of [
  ['computer_expired','allow','拒绝',/上一条确认已获允许，本次拒绝未生效/],
  ['computer_expired','deny','允许这一步',/上一条确认已被拒绝，本次允许未生效/],
  ['computer_expired',undefined,'允许这一步',/上一条确认已失效/],
  ['network',undefined,'允许这一步',/未能确认这次决定/],
]) test('a late '+choice+' retains the correct warning for '+(acceptedDecision||code),async t=>{
  const f = fixture(t, pending), view = await f.mount();
  f.reply = body => {
    if (body.action === 'status') return {...pending,question:acceptedDecision==='allow'?{...request,questionId:'q-2'}:null,revision:2};
    throw Object.assign(Error(),{code,acceptedDecision});
  };
  await click(button(view,choice));
  assert.match(view.getByRole('alert').textContent,warning);
  if(acceptedDecision==='allow')assert.ok(button(view,'允许这一步'));
  assert.equal(view.queryByText(/无需重复确认/),null);
  assert.equal(f.calls.filter(c => c.action === 'answer').length,1);
});

test('expired requests, missing input targets and screenshots without vision cannot be approved', async t => {
  const f = fixture(t,{...pending, question:{...request,expiresAt:Date.now()-1}});
  const view = await f.mount();
  assert.ok(button(view,'允许这一步').disabled);
  assert.equal(view.getByRole('timer').textContent, '已超时');
  assert.equal(button(view, '电脑操作 · 待确认').querySelector('.cu-count').textContent, '已超时');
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

const chromeRead = {...pending, instanceId:'trial', app:'Google Chrome', question:{
  ...request, app:'Google Chrome', kind:'read',
  summary:'仅允许读取窗口标题。\n/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
}};
function mountedToolbar(status = chromeRead) {
  const records = [], displayed = [], sends = [];
  const state = {connection:'ready', pending:'', error:'', send:(...args) => sends.push(args),
    record:(event, current) => records.push([event, current.question.questionId])};
  const props = {api:{call:assert.fail}, onDialogChange:open => displayed.push(open)};
  const control = status => React.createElement(ComputerUse, {...props, state:{...state, status}});
  const view = render(control(status));
  return {view, records, displayed, sends, trigger:() => button(view, '电脑操作 · 待确认'),
    update:next => view.rerender(control(next))};
}

test('an unexpected dialog close releases the page and the same pending read can be opened again', async () => {
  const f = mountedToolbar();
  const original = f.view.getByRole('dialog');
  assert.ok(original.open);
  await act(async () => { original.close(); });
  assert.equal(f.view.queryByRole('dialog'), null);
  assert.equal(f.trigger().getAttribute('aria-expanded'), 'false');
  // Replay all the remaining polls of a 90-second approval. No focus loop.
  for (let i=0; i<58; i++) f.update(structuredClone(chromeRead));
  assert.deepEqual(f.displayed, [true, false]);
  await click(f.trigger());
  const current = f.view.getByRole('dialog');
  assert.ok(current.open && current !== original);
  assert.equal(button(f.view,'允许本次请求').disabled, false);
  await act(async () => { original.dispatchEvent(new window.Event('close')); });
  assert.equal(f.view.getByRole('dialog'), current);
  f.update(base);
  assert.equal(f.view.queryByRole('dialog'), null);
  assert.deepEqual(f.displayed, [true, false, true, false]);
  assert.deepEqual(f.records, [['shown','q-1'], ['closed','q-1'], ['reopened','q-1']]);
  assert.deepEqual(f.sends, []);
});

test('the pending toolbar can restore a lost modal before the browser delivers its close event', async () => {
  const f = mountedToolbar(), old = f.view.getByRole('dialog');
  await act(async () => {
    old.removeAttribute('open');
    fireEvent.click(f.trigger());
  });
  const current = f.view.getByRole('dialog');
  assert.ok(current.open && current !== old);
  assert.equal(f.trigger().getAttribute('aria-expanded'), 'true');
  assert.deepEqual(f.sends, []);
});

test('Escape and manual collapse are local to this prompt, never an answer or a permanent suppression', async () => {
  const f = mountedToolbar();
  await act(async () => { fireEvent(f.view.getByRole('dialog'), new window.Event('cancel',{cancelable:true})); });
  f.update(structuredClone(chromeRead));
  assert.equal(f.view.queryByRole('dialog'), null);
  await click(f.trigger());
  await click(button(f.view, '收起电脑操作'));
  f.update(structuredClone(chromeRead));
  assert.equal(f.view.queryByRole('dialog'), null);
  f.update({...chromeRead, question:{...chromeRead.question, kind:'screenshot', questionId:'q-2'}});
  assert.ok(f.view.getByRole('dialog').open);
  assert.ok(button(f.view, '允许这次截图'));
  assert.deepEqual(f.records, [['shown','q-1'], ['dismissed','q-1'], ['reopened','q-1'],
    ['dismissed','q-1'], ['shown','q-2']]);
  assert.deepEqual(f.sends, []);
});

for (const fault of ['throws','not open','not modal','empty bounds']) {
  test('dialog failure (' + fault + ') falls back without stealing focus on every poll and retries on demand', async t => {
    let attempts = 0;
    if (fault === 'not modal') {
      const previous = Object.getOwnPropertyDescriptor(window, 'CSS');
      Object.defineProperty(window, 'CSS', {configurable:true, value:{supports:query => query === 'selector(:modal)'}});
      t.after(() => { if (previous) Object.defineProperty(window,'CSS',previous); else delete window.CSS; });
    }
    if (fault === 'empty bounds') {
      const root = document.documentElement;
      Object.defineProperties(root, {clientWidth:{configurable:true,value:800}, clientHeight:{configurable:true,value:600}});
      t.after(() => { delete root.clientWidth; delete root.clientHeight; });
    }
    t.mock.method(window.HTMLDialogElement.prototype, 'showModal', function() {
      attempts++;
      if (attempts === 1 && fault === 'throws') throw Error('modal unavailable');
      if (attempts === 1 && fault === 'not open') return;
      this.open = true;
      if (fault === 'not modal') {
        const matches = this.matches.bind(this);
        this.matches = selector => selector === ':modal' ? attempts > 1 : matches(selector);
      }
      if (fault === 'empty bounds' && attempts > 1) {
        this.getBoundingClientRect = () => ({left:10, top:10, right:410, bottom:310, width:400, height:300});
      }
    });
    const f = mountedToolbar();
    for (let i=0; i<4; i++) f.update(structuredClone(chromeRead));
    assert.equal(attempts, 1);
    assert.equal(document.querySelector('.cu-dialog'), null);
    assert.equal(f.trigger().getAttribute('aria-expanded'), 'false');
    assert.equal(f.displayed.at(-1), false);
    await click(f.trigger());
    assert.ok(f.view.getByRole('dialog').open);
    assert.equal(f.displayed.at(-1), true);
    assert.equal(attempts, 2);
    assert.deepEqual(f.records, [['show_failed','q-1'], ['reopened','q-1']]);
    assert.deepEqual(f.sends, []);
  });
}

const appPath = '/Applications/Example.app/Contents/MacOS/Example';
const fillTarget = {action:'fill', windowId:'42', title:'计划草稿', role:'AXTextField', label:'备注',
  text:'  计划  <b>🍏</b>  ', previousLength:8};
const clickTarget = {action:'click', windowId:'43', title:'', role:'AXButton', label:'预览草稿'};
function ordinary(target, overrides={}) {
  return {...pending, app:'Example', permission:'本轮可读',
    question:{...request, app:'Example', summary:'只操作指定控件\n' + appPath, target, ...overrides}};
}

test('inline and modal decisions share one controller with distinct accessible names and exact previews', async () => {
  const sends = [], state = {status:ordinary(fillTarget), connection:'ready', pending:'', send:(...args) => sends.push(args)};
  const view = render(React.createElement(React.Fragment, null,
    React.createElement(ComputerUse, {state, api:{call:assert.fail}}),
    React.createElement('article', null, React.createElement(Approval, {...state, inline:true, ready:true}))));
  const ids = new Set();
  for (const item of [view.getByRole('dialog'), view.getByRole('article')]) {
    const scope = within(item), allow = button(scope, '允许覆盖');
    const refs = [scope.getByRole('region').getAttribute('aria-labelledby'),
      ...allow.getAttribute('aria-describedby').split(' ')];
    assert.equal(refs.length, 3);
    for (const ref of refs) {
      assert.ok(!ids.has(ref) && item.contains(document.getElementById(ref)));
      ids.add(ref);
    }
    assert.equal(scope.getByLabelText('将填入的完整文本').textContent, fillTarget.text);
  }
  await click(button(view, '收起电脑操作'));
  assert.equal(view.queryByRole('dialog'), null);
  await click(button(view, '允许覆盖'));
  assert.deepEqual(sends, [['answer', {runId:'run-1', questionId:'q-1', decision:'allow'}]]);
});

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

const reviewing = {...base, instanceId:'host-1', review:{action:'fill', id:'check-1'}, revision:5};
const clearReview = '已人工核对，清除提醒';
const panels = view => view.getAllByRole('dialog').map(node => within(node));

test('both windows keep an unresolved result visible until an explicit acknowledgement, without enabling or retrying', async t => {
  const notices = mockChannels();
  const f = fixture(t, reviewing), view = await f.mount();
  await f.mount();
  for (const dialog of panels(view)) {
    assert.ok(dialog.getByText('上次填入的内容待核对'));
    assert.ok(dialog.getByText(/文本框的实际内容/));
    assert.ok(dialog.getByRole('switch').disabled);
  }
  await click(button(panels(view)[0], '收起电脑操作'));
  await f.poll();
  assert.equal(view.getAllByRole('button', {name:'电脑操作 · 待核对'}).length, 2);
  assert.equal(panels(view).length, 1);
  assert.ok(f.calls.every(call => call.action === 'status'));
  const allow = button(panels(view)[0], clearReview);
  await act(async () => {fireEvent.click(allow, {detail:2});});
  assert.ok(f.calls.every(call => call.action === 'status'));
  f.state = {...reviewing, review:null, revision:6};
  await click(allow);
  assert.deepEqual(f.calls.filter(c => c.action !== 'status'), [{action:'acknowledge', id:'check-1'}]);
  assert.deepEqual(notices, ['refresh']);
  assert.equal(view.queryByRole('dialog'), null);
  assert.equal(view.getAllByRole('button', {name:'电脑操作'}).length, 2);
  assert.equal(window.localStorage.length + window.sessionStorage.length, 0);
});

test('a lost acknowledgement is never replayed, and reconnecting binds a fresh review ID', async t => {
  const f = fixture(t, reviewing), view = await f.mount();
  const attempts = [];
  f.reply = (body, retry) => {
    if (body.action !== 'status') attempts.push({body, retry});
    throw Object.assign(Error('offline'), {code:'network'});
  };
  await click(button(view, clearReview));
  assert.ok(button(view, clearReview).disabled);
  assert.ok(button(view, '电脑操作 · 待核对'));
  assert.ok(view.getByRole('switch').disabled);
  f.state = {...reviewing, revision:6, review:{action:'click', id:'check-2'}};
  f.reply = null;
  await click(button(view, '重新连接'));
  assert.ok(view.getByText('上次点击的结果待核对'));
  assert.deepEqual(attempts, [{body:{action:'acknowledge', id:'check-1'}, retry:false}]);
  await f.hidden(true);
  assert.ok(button(view, clearReview).disabled);
  await f.hidden(false);
  assert.ok(!button(view, clearReview).disabled);
  f.state = {...reviewing, revision:7, review:null};
  await click(button(view, clearReview));
  assert.deepEqual(f.calls.filter(c => c.action !== 'status'), [
    {action:'acknowledge', id:'check-1'}, {action:'acknowledge', id:'check-2'},
  ]);
  assert.equal(view.getByRole('switch').getAttribute('aria-checked'), 'false');
});

test('a service restart supersedes a pending decision even when the old response has a higher revision', async t => {
  const previous = {...ordinary(fillTarget), revision:42, instanceId:'old'};
  const f = fixture(t, previous), view = await f.mount();
  const first = Promise.withResolvers();
  f.reply = body => body.action === 'answer' ? first.promise : f.state;
  await click(button(view, '允许覆盖'));
  f.state = {...reviewing, revision:1, instanceId:'new'};
  await f.poll();
  assert.ok(!button(view, clearReview).disabled);
  await act(async () => {first.resolve({...previous, revision:43});});
  assert.equal(view.queryByText('允许覆盖'), null);
  assert.ok(view.getByText('上次填入的内容待核对'));
  assert.deepEqual(f.calls.filter(c => c.action === 'answer'), [
    {action:'answer', runId:'run-1', questionId:'q-1', decision:'allow'},
  ]);
});

test('a cross-window revoke blocks the stale prompt immediately and ignores late results from either window', async t => {
  const notices = mockChannels();
  const f = fixture(t, {...ordinary(fillTarget), instanceId:'host', revision:5});
  const view = await f.mount();
  await f.mount();
  const [one, two] = panels(view);
  for (const panel of [one, two]) {
    assert.equal(panel.getByLabelText('将填入的完整文本').textContent, fillTarget.text);
    for (const value of [appPath, fillTarget.label, fillTarget.title, fillTarget.windowId, 'test-provider', 'test-vision'])
      assert.ok(panel.getByText(value));
  }
  const next = Promise.withResolvers();
  f.state = {...base, revision:7, instanceId:'host', enabled:true};
  f.reply = body => body.action === 'status' ? next.promise : f.state;
  await click(button(two, '撤销授权'));
  assert.equal(panels(view).length, 1);
  assert.ok(button(one, '允许覆盖').disabled);
  assert.ok(!button(one, '停止电脑操作').disabled);
  await act(async () => {next.resolve(f.state);});
  assert.equal(view.queryByRole('dialog'), null);
  f.reply = null;
  f.state = {...ordinary(fillTarget), instanceId:'host', revision:6};
  await f.poll();
  assert.equal(view.queryByRole('dialog'), null);
  assert.deepEqual(notices, ['refresh']);
  assert.deepEqual(f.calls.filter(c => c.action !== 'status'), [{action:'revoke'}]);
});

test('stop from the second window wins over a late approval, and a new prompt must have a fresh decision', async t => {
  mockChannels();
  const f = fixture(t, {...ordinary(clickTarget), instanceId:'host', revision:5});
  const view = await f.mount();
  await f.mount();
  const [one, two] = panels(view), deferred = Promise.withResolvers();
  f.reply = body => body.action === 'answer' ? deferred.promise : f.state;
  await click(button(one, '允许点击'));
  f.state = {...base, enabled:true, revision:7, instanceId:'host'};
  await click(button(two, '停止电脑操作'));
  assert.equal(view.queryByRole('dialog'), null);
  await act(async () => {deferred.resolve({...ordinary(clickTarget), instanceId:'host', revision:6});});
  assert.equal(view.queryByRole('dialog'), null);
  f.state = {...ordinary(clickTarget, {questionId:'q-2'}), instanceId:'host', revision:8};
  f.reply = null;
  await f.poll();
  assert.equal(panels(view).length, 2);
  assert.deepEqual(f.calls.filter(c => c.action !== 'status'), [
    {action:'answer', runId:'run-1', questionId:'q-1', decision:'allow'}, {action:'stop'},
  ]);
});

test('practice shows exact control details and blocks changed or missing details until a new question', async t => {
  const path = '/Applications/OpenNova Practice.app/Contents/MacOS/OpenNova Practice';
  const practice = (target, questionId='first') => ({...pending, instanceId:'host', app:request.app,
    question:{...request, summary:'执行单步练习\n' + path, questionId, target}});
  const f = fixture(t, practice(fillTarget)), view = await f.mount();
  assert.equal(view.getByLabelText('将填入的完整文本').textContent, fillTarget.text);
  assert.ok(!button(view, '允许这一步').disabled);
  f.state = practice({...fillTarget, text:'意外变更'});
  await f.poll();
  assert.ok(button(view, '允许这一步').disabled);
  assert.ok(view.getByText(/操作详情已变化/));
  assert.ok(!button(view, '拒绝').disabled);
  f.state = practice(undefined, 'second');
  await f.poll();
  assert.ok(button(view, '允许这一步').disabled);
  f.state = practice({...fillTarget, text:'字'.repeat(65)}, 'over');
  await f.poll();
  assert.ok(button(view, '允许这一步').disabled);
  f.state = practice(clickTarget, 'third');
  await f.poll();
  assert.ok(view.getByText('预览草稿'));
  await click(button(view, '允许这一步'));
  assert.deepEqual(f.calls.at(-1), {action:'answer',runId:'run-1',questionId:'third',decision:'allow'});
});

test('reconnection only fetches status after an uncertain approval and does not repeat the decision', async t => {
  const f = fixture(t, {...ordinary(clickTarget), instanceId:'host', revision:8});
  const view = await f.mount();
  const attempts = [];
  f.reply = (body, retry) => {
    if (body.action !== 'status') attempts.push({body, retry});
    throw Object.assign(Error('offline'), {code:'network'});
  };
  await click(button(view, '允许点击'));
  assert.ok(button(view, '允许点击').disabled);
  assert.ok(!button(within(view.getByRole('dialog')), '停止电脑操作').disabled);
  f.state = {...reviewing, instanceId:'host', revision:9, review:{action:'click', id:'from-stop'}};
  f.reply = null;
  await f.poll();
  assert.equal(view.queryByText('允许点击'), null);
  assert.ok(view.getByText('上次点击的结果待核对'));
  assert.ok(view.getByRole('switch').disabled);
  assert.deepEqual(attempts, [{
    body:{action:'answer', runId:'run-1', questionId:'q-1', decision:'allow'}, retry:false,
  }]);
  assert.ok(f.calls.slice(2).every(c => c.action === 'status'));
});

const readPending = () => ({...pending,instanceId:'instance',app:'Google Chrome',
  question:{...request,app:'Google Chrome',kind:'read',expiresAt:Date.now()+14000,
    summary:'仅查看窗口标题。\n/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'}});

for (const surface of ['workbench','chat']) test(surface+' keeps an actionable approval when showModal fails', async t => {
  const f = fixture(t, readPending());
  t.mock.method(window.HTMLDialogElement.prototype, 'showModal', () => { throw Error('unavailable'); });
  t.mock.method(window.HTMLElement.prototype,'getBoundingClientRect',()=>({width:310,height:190}));
  const frames = new Set();
  t.mock.method(window,'requestAnimationFrame',callback=>{ frames.add(callback);return callback; });
  t.mock.method(window,'cancelAnimationFrame',callback=>frames.delete(callback));
  const view = await f.mount(surface);
  for (const callback of [...frames]) callback();
  const card = within(view.getByRole('region',{name:'对话中的电脑操作确认'}));
  assert.equal(view.queryByRole('dialog'),null);
  assert.ok(card.getByText('Google Chrome'));
  assert.ok(card.getByText(/仅查看窗口标题/));
  assert.ok(card.getByText(/即将超时/));
  assert.equal(card.getByRole('timer').dataset.urgent,'true');
  assert.equal(document.querySelector('.cu-count').dataset.urgent,'true');
  assert.equal(f.calls.filter(c=>c.action==='status').length,1);
  await f.poll();
  const reports = f.calls.filter(c=>c.action==='diagnostic');
  assert.deepEqual(reports.map(c=>c.event),['received','show_failed','inline_shown']);
  for(const c of reports)assert.deepEqual(c,{action:'diagnostic',event:c.event,surface,runId:'run-1',questionId:'q-1'});
  const answer = surface==='chat'?'deny':'allow';
  f.reply = () => ({...base,instanceId:'instance',revision:2});
  await click(button(card,answer==='deny'?'拒绝':'允许本次请求'));
  assert.deepEqual(f.calls.filter(c=>c.action==='answer'),[
    {action:'answer',runId:'run-1',questionId:'q-1',decision:answer}]);
  assert.equal(view.queryByRole('region',{name:'对话中的电脑操作确认'}),null);
});

test('a closed modal switches to the same inline question, stays in sync and never implicitly answers', async t=>{
  const f = fixture(t,readPending());
  f.reply = (body,retry) => {
    if(body.action==='diagnostic'){
      assert.equal(retry,false);
      throw Error('lost diagnostics');
    }
    return f.state;
  };
  const view=await f.mount('workbench');
  assert.equal(view.getAllByRole('button',{name:'允许本次请求'}).length,1);
  const original=view.getByRole('dialog');
  await act(async()=>{original.close();});
  assert.equal(view.queryByRole('dialog'),null);
  const card=within(view.getByRole('region',{name:'对话中的电脑操作确认'}));
  assert.ok(!button(card,'允许本次请求').disabled);
  await click(button(view,'电脑操作 · 待确认'));
  assert.notEqual(view.getByRole('dialog'),original);
  await click(button(view,'收起电脑操作'));
  await f.hidden(true);
  assert.ok(button(card,'允许本次请求').disabled);
  await f.hidden(false);
  f.state={...f.state,question:{...f.state.question,summary:'changed'}};
  await f.poll();
  assert.ok(button(card,'允许本次请求').disabled);
  assert.equal(f.calls.some(c=>c.action==='answer'),false);
  f.state={...f.state,active:false,question:null,revision:8};
  await f.poll();
  assert.equal(view.queryByText('电脑操作待确认'),null);
  assert.deepEqual(f.calls.filter(c=>c.action==='diagnostic').map(c=>c.event)
    .filter(e=>e!=='inline_shown'),['received','shown','closed','reopened','dismissed','hidden','visible']);
});

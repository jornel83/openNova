import test, {after, afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {build} from 'esbuild';

const root = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(root, 'engine/harness/packages/client/ui-primitives/package.json'));
const {JSDOM} = require('jsdom');
const dom = new JSDOM('<!doctype html><html><body></body></html>', {url:'http://localhost/'});
dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
dom.window.HTMLDialogElement.prototype.close = function () { this.open = false; };
Object.assign(globalThis, {window:dom.window, document:dom.window.document, HTMLElement:dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT:true});
const React = require('react');
const {render, fireEvent, act, cleanup, within} = require('@testing-library/react');
const directory = mkdtempSync(join(tmpdir(), 'nova-beauty-cards-'));
const bundle = await build({
  stdin:{
    contents:`export {BeautyConversation, useBeauty} from './services/bot/web/beauty-conversation.jsx';
      export {api} from './services/bot/web/workbench-data.mjs';`,
    resolveDir:root,
  },
  bundle:true, write:false, platform:'node', format:'cjs', jsx:'automatic',
  alias:{
    '@opennova/ds-bot':join(root,'engine/bot/ds-bot/src/client'),
    '@deepseek-ai/dsh-client-ui-primitives':join(root,'services/bot/web/harness-ui.jsx'),
  },
  loader:{'.css':'empty', '.module.css':'empty', '.wasm':'binary'},
  plugins:[{name:'shared-react', setup(builder) {
    builder.onResolve({filter:/^react(?:-dom)?(?:\/.*)?$/}, args => ({path:require.resolve(args.path), external:true}));
  }}],
});
writeFileSync(join(directory, 'views.cjs'), bundle.outputFiles[0].text);
const {BeautyConversation, useBeauty, api} = require(join(directory, 'views.cjs'));

afterEach(cleanup);
after(() => {
  dom.window.close();
  rmSync(directory, {recursive:true,force:true});
});

const input = (name, digest) => ({
  name:name+'.png', path:'images/'+name+'.png', sha256:digest.repeat(64), width:720, height:960,
});

const plan = (note, count = 1) => ({
  items:[
    {area:'肤色',description:'轻微提亮肤色',level:0,on:true},
    {area:'额头',description:'轻微收窄额头',level:1,on:false},
  ],
  note, count, keep:'保留人物表情',
});

function round(version, confirmed = plan('第' + version + '次要求', 3)) {
  return {version, plan:confirmed, count:confirmed.count, provider:'cloud',
    candidates:Array.from({length:confirmed.count}, (_, index) => ({
      index,status:'ready',...input(`美化-${version}-${index+1}`, String(index+1)),
    }))};
}

const portrait = (projectId, rounds = []) => ({
  projectId, rounds, revision:9, status:'ready', analysis:'ready', directory:'/tmp/portrait',
  base:input('原照','a'), brief:'希望自然一些', plan:plan('希望自然一些'), canCloud:true, canSpark:true,
});

async function fixture(t, initial, mutate) {
  let editor, current = initial;
  const calls = [], transfers = [], reads = [];
  t.mock.method(api, 'call', async (route, body) => {
    if (route === 'ai-edit-config') return {cloud:true,h3Image:{version:1,create:[],multi:[],edit:['1536x2048']}};
    if (route === 'beauty-state') return {workflow:current};
    if (route === 'projects') return {state:{projectId:current.projectId,revision:4}};
    if (route === 'project-media-preview') {
      reads.push(body);
      return new Blob([body.path], {type:'image/png'});
    }
    if (route === 'beauty-action') {
      calls.push(body);
      if (mutate) current = mutate(current, body);
      else if (body.action === 'generate') current = {...current, revision:current.revision + 1,
        rounds:[...current.rounds, {...round(current.rounds.length+1, body.plan),provider:body.provider}]};
      else if (body.action === 'finalize') current = {...current, revision:current.revision + 1,
        final:{version:body.version,index:body.index}};
      return {workflow:current};
    }
    throw Error(route);
  });
  function Example() {
    editor = useBeauty({projectId:initial.projectId,enabled:true,selectProject:async (id,state) => state,
      onRecast:(...files) => transfers.push(files)});
    return React.createElement(BeautyConversation, {editor});
  }
  let page;
  await act(async () => { page = render(React.createElement(Example)); });
  return {
    page, calls, transfers, reads,
    click:(name, node = page) => act(async () => fireEvent.click(node.getByRole('button', {name}))),
    async refresh(next) {
      current = next;
      await act(async () => editor.reload());
    },
  };
}

test('analysis is read only until explicit retry, and only 生成 submits one confirmed plan', async t => {
  const initial = portrait('beauty-analysis');
  const {page, click, calls, refresh} = await fixture(t,{...initial,status:'running',analysis:'reading'});
  assert.ok(page.getByText(/正在整理美化建议/));
  await refresh({...initial,analysis:'replace',reason:'照片中有多人'});
  assert.equal(page.getByRole('link',{name:'更换原照'}).hash,'#/work/new/film/beauty');
  assert.equal(page.queryByRole('button',{name:'生成'}),null);
  await refresh({...initial,analysis:'failed',reason:'请检查模型设置'});
  assert.equal(calls.length,0);
  await click('重新分析');
  assert.equal(calls[0].allowVision,true);
  assert.equal(calls[0].allowGeneration,undefined);
  await refresh(initial);
  await click('4 张');
  assert.equal(calls.length,1);
  await click('生成');
  assert.deepEqual(calls.map(c => c.action),['reanalyze','generate']);
  const {actionId, ...body} = calls[1];
  assert.ok(actionId);
  assert.deepEqual(body, {action:'generate',plan:{...initial.plan,count:4},provider:'spark',allowGeneration:true,
    revision:9, expectedProject:{projectId:initial.projectId,revision:4}});
  assert.equal(within(page.getByRole('group',{name:'美化候选图'})).getAllByRole('button').length,4);
});

test('a preview, a saved file and the chosen after state stay distinct across versions', async t => {
  const initial = portrait('beauty-history',[round(1),round(2)]);
  const {page,click,calls,transfers,reads} = await fixture(t,initial);
  assert.deepEqual(reads.find(r => r.path === initial.base.path),{projectId:initial.projectId,
    path:initial.base.path,expectedSha256:initial.base.sha256});
  const original = page.getByAltText('原照 · 前状态').src;
  const download = () => page.getByRole('link',{name:'保存美化图'}).download;
  await click('候选图 2');
  assert.equal(download(),'美化-2-2.png');
  assert.equal(calls.length,0);
  assert.equal(page.queryByRole('button',{name:'用这组图换角色'}),null);
  await click('选定后状态');
  assert.deepEqual(calls.map(c=>[c.action,c.version,c.index,c.revision]),[['finalize',2,1,9]]);
  await click('候选图 1');
  assert.equal(page.queryByRole('button',{name:'用这组图换角色'}),null);
  assert.ok(page.getByText('已选后状态'));
  await click('第 1 版');
  assert.equal(download(),'美化-1-1.png');
  await click(/第 2 版.*已选/);
  assert.equal(page.getByAltText('原照 · 前状态').src,original);
  assert.equal(download(),'美化-2-2.png');
  await click('用这组图换角色');
  assert.equal(transfers.length,1);
  const [workflow, current, after] = transfers[0];
  assert.equal(workflow.base,initial.base);
  assert.equal(after,initial.rounds[1].candidates[1]);
  assert.equal(current,initial.rounds[1]);
  assert.equal(calls.length,1);
});

test('the splitter is keyboard accessible, zoom and pan are shared, cancel returns to the original comparison', async t => {
  const {page,click,calls} = await fixture(t,portrait('beauty-compare',[round(1)]));
  const original = page.getByAltText('原照 · 前状态').src;
  await click('候选图 3');
  const after = page.getByAltText('美化 · 后状态').src;
  await click('滑动');
  let handle = page.getByRole('slider',{name:'拖动对比原照与美化图'});
  fireEvent.keyDown(handle, {key:'ArrowLeft',shiftKey:true});
  assert.equal(handle.getAttribute('aria-valuenow'),'40');
  await click('继续调整');
  assert.equal(page.getByLabelText('补充要求').value,'第1次要求');
  fireEvent.change(page.getByLabelText('补充要求'),{target:{value:'取消这项修订'}});
  await click('返回对比');
  handle = page.getByRole('slider',{name:'拖动对比原照与美化图'});
  assert.equal(handle.getAttribute('aria-valuenow'),'40');
  assert.equal(page.getByAltText('美化 · 后状态').src,after);
  assert.equal(page.getByAltText('原照 · 前状态').src,original);
  await click('放大对比');
  const modal = within(page.getByRole('dialog',{name:'放大对比'}));
  const zoom = modal.getByRole('slider',{name:'同步缩放'});
  fireEvent.change(zoom, {target:{value:'2'}});
  assert.ok(modal.getByText('200%'));
  await click('并排',modal);
  const frame = modal.getByAltText('原照 · 前状态').closest('.bcmp-frame');
  const canvas = modal.getByAltText('美化 · 后状态').closest('.bcmp-canvas');
  assert.equal(canvas,frame.closest('.bcmp-canvas'));
  assert.equal(canvas.style.getPropertyValue('--bcmp-ratio'),String(720/960));
  frame.getBoundingClientRect = () => ({left:0,top:0,width:100,height:150});
  frame.setPointerCapture = () => {};
  dom.window.PointerEvent = dom.window.MouseEvent;
  fireEvent.pointerDown(frame, {button:0,clientX:50,clientY:50});
  fireEvent.pointerMove(frame, {clientX:70,clientY:35});
  assert.equal(canvas.style.getPropertyValue('--bcmp-origin'),'30% 60%');
  await click('滑动',modal);
  await click('复位',modal);
  assert.equal(zoom.value,'1');
  assert.equal(canvas.style.getPropertyValue('--bcmp-origin'),'50% 50%');
  assert.equal(modal.getByRole('slider',{name:'拖动对比原照与美化图'}).getAttribute('aria-valuenow'),'50');
  await click('关闭',modal);
  assert.equal(calls.length,0);
});

test('a historical cloud plan defaults to Spark when branching from the initial portrait', async t => {
  const rounds = [round(1),round(2)];
  const {page,click,calls} = await fixture(t,portrait('beauty-branch',rounds));
  await click('第 1 版');
  await click('候选图 2');
  await click('本轮方案');
  const dialog = within(page.getByRole('dialog',{name:'第 1 版 · 美化方案'}));
  assert.ok(dialog.getByText('第1次要求'));
  assert.ok(dialog.getByText('轻微提亮肤色'));
  assert.equal(dialog.queryByText('轻微收窄额头'),null);
  await click('关闭',dialog);
  await click('继续调整');
  assert.ok(page.getByRole('button',{name:'切换到云端'}));
  assert.equal(page.getByLabelText('补充要求').value,'第1次要求');
  assert.equal(page.getByRole('button',{name:'3 张'}).getAttribute('aria-pressed'),'true');
  fireEvent.change(page.getByLabelText('补充要求'),{target:{value:'沿用原照光线'}});
  await click('1 张');
  await click('生成');
  assert.equal(calls.length,1);
  const {actionId, ...body} = calls[0];
  assert.ok(actionId);
  assert.deepEqual(body,{action:'generate',plan:plan('沿用原照光线'),provider:'spark',fromVersion:1,
    expectedProject:{projectId:'beauty-branch',revision:4},revision:9,allowGeneration:true});
  assert.equal(page.getByRole('button',{name:'第 3 版'}).getAttribute('aria-pressed'),'true');
  assert.equal(page.queryByRole('group',{name:'美化候选图'}),null);
  assert.equal(page.getByRole('link',{name:'保存美化图'}).download,'美化-3-1.png');
  await click('第 1 版');
  await click('本轮方案');
  assert.ok(page.getByText('第1次要求'));
});

test('unknown jobs only recover existing receipts and failed slots retry individually after confirmation', async t => {
  const partial = round(1);
  partial.candidates[0] = {index:0,status:'unknown',canRecover:true};
  partial.candidates[2] = {index:2,status:'failed',reason:'未收到有效图片'};
  const {page,click,calls} = await fixture(t,portrait('beauty-recover',[partial]));
  assert.equal(page.getByRole('link',{name:'保存美化图'}).download,'美化-1-2.png');
  assert.equal(page.queryByRole('button',{name:'补生成图 1'}),null);
  await click('取回图 1 的结果');
  await click('补生成图 3');
  await click('取消');
  assert.equal(calls.length,1);
  await click('补生成图 3');
  await click('确认补生成');
  assert.deepEqual(calls.map(c => [c.action,c.index,c.allowGeneration]),[['recover',0,undefined],['retry',2,true]]);
});

test('a rejected generation keeps edited inputs editable and stale pending results cannot auto-submit', async t => {
  const initial = portrait('beauty-intent',[round(1)]);
  const {page,click,calls,refresh} = await fixture(t,initial,() => { throw Error('timeout'); });
  await click('继续调整');
  fireEvent.change(page.getByLabelText('补充要求'), {target:{value:'保留新要求'}});
  await click('生成');
  assert.ok(page.getByRole('alert'));
  assert.equal(page.getByLabelText('补充要求').value,'保留新要求');
  assert.equal(page.getByRole('button',{name:'生成'}).disabled,false);
  const running = round(2,plan('保留新要求'));
  running.candidates = [{index:0,status:'running'}];
  await refresh({...initial,status:'running',rounds:[...initial.rounds,running]});
  assert.equal(page.queryByRole('region',{name:'美化建议'}),null);
  assert.equal(page.getByRole('button',{name:'选定后状态'}).disabled,true);
  assert.equal(calls.length,1);
});

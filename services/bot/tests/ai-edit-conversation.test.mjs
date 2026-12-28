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
const {render, fireEvent, act, cleanup, within, waitFor} = require('@testing-library/react');
const directory = mkdtempSync(join(tmpdir(), 'nova-edit-cards-'));
const bundle = await build({
  stdin:{
    contents:`export {AiEditConversation, useAiEdit} from './services/bot/web/ai-edit-conversation.jsx';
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
const {AiEditConversation, useAiEdit, api} = require(join(directory, 'views.cjs'));

afterEach(cleanup);
after(() => {
  dom.window.close();
  rmSync(directory, {recursive:true,force:true});
});

const input = (name, width = 600, height = 600) => ({
  name:name+'.png', path:'input/'+name+'.png', sha256:'a'.repeat(64), width, height,
});
function batch(projectId) {
  const original = input('人像');
  return {
    projectId, revision:8, status:'ready', final:null, directory:'/tmp/results',
    rounds:[{
      version:1, brief:'使用图 3 的背景', ratio:'16:9', quality:'4K', count:4, provider:'cloud',
      base:original, original, refs:[{number:3, ...input('窗景')}],
      candidates:[0,1,2,3].map(index => ({index,status:'ready',...input('横图'+(index+1),5472,3072)})),
    }],
  };
}

async function fixture(t, initial, replace) {
  let current = initial, editor;
  const calls = [];
  t.mock.method(api,'call',async (route, body) => {
    if (route === 'ai-edit-config') return {cloud:true};
    if (route === 'ai-edit-state') return {workflow:current};
    if (route === 'projects') return {state:{projectId:current.projectId, revision:4}};
    if (route === 'project-media-preview') return new Blob([body.path], {type:'image/png'});
    if (route === 'ai-edit-action') {
      calls.push(body);
      current = replace ? replace(current,body) :
        {...current,revision:current.revision+1,final:{version:body.version,index:body.index}};
      return {workflow:current};
    }
    throw Error(route);
  });
  function Example() {
    editor = useAiEdit({projectId:initial.projectId,enabled:true,selectProject:async (id,state)=>state});
    return React.createElement(AiEditConversation,{editor});
  }
  let page;
  await act(async () => { page = render(React.createElement(Example)); });
  const click = (name, node=page) => act(async () => fireEvent.click(node.getByRole('button',{name})));
  return {
    page, calls, click, get editor(){return editor;},
    async update(value) {
      current = value;
      await act(async()=>editor.reload());
    },
  };
}

test('candidate selection keeps the chosen file and ratio independent from finalization and follow-up requests', async t => {
  const w = batch('project-one');
  const {page, calls, click} = await fixture(t, w);
  const gallery = page.getByRole('group',{name:'本轮候选图'});
  assert.equal(gallery.querySelectorAll('.ae-photo').length,4);
  for (const tile of gallery.querySelectorAll('.ae-photo')) assert.equal(Number(tile.style.getPropertyValue('--ae-ar')),16/9);
  await click('预览图 3');
  assert.equal(page.getByRole('link',{name:'另存为 · 第 1 版 · 图 3'}).download,'横图3.png');
  await click('选定图 3');
  assert.deepEqual(calls.map(x=>[x.action,x.index,x.version,x.revision]),[['finalize',2,1,8]]);
  assert.deepEqual(calls[0].expectedProject,{projectId:w.projectId,revision:4});
  await click('预览图 2');
  assert.match(page.getByRole('button',{name:'预览图 3'}).textContent,/定稿/);
  assert.equal(page.getByRole('button',{name:'预览图 2'}).getAttribute('aria-pressed'),'true');
  await click('对比原图');
  const compare = within(page.getByRole('dialog',{name:'对比细节'}));
  const slider = compare.getByRole('slider');
  fireEvent.change(slider,{target:{value:'2'}});
  assert.ok(compare.getByText('200%'));
  await click('复位',compare);
  assert.equal(slider.value,'1');
  await click('关闭',compare);
  await click('接着改这张');
  const form = within(page.getByRole('region',{name:'核对改图要求'}));
  assert.match(form.getByText(/^本轮底图/).textContent,/第 1 版 · 图 2/);
  assert.equal(form.getByRole('textbox').value,'');
  assert.equal(calls.length,1);
  fireEvent.change(form.getByRole('textbox'),{target:{value:'去耳饰'}});
  assert.equal(form.queryByRole('button',{name:'9:16'}),null);
  assert.equal(form.getByRole('button',{name:'生成'}).disabled,true);
  await click('切换到云端',form);
  await click('9:16',form);
  await click('生成',form);
  assert.deepEqual(calls[1].source,{kind:'continue',version:1,index:1});
  assert.equal(calls[1].base.path,'input/横图2.png');
  assert.equal(calls[1].ratio,'9:16');
  assert.equal(calls[1].quality,'4K');
  assert.equal(calls[1].revision,9);
});

test('original redo only inherits the selected branch and never silently submits a drafted instruction', async t => {
  const w = batch('project-two');
  const first = w.rounds[0];
  w.rounds.push({
    ...first,version:2,source:{kind:'continue',version:1,index:2},base:first.candidates[2],
    brief:'去掉耳环',refs:[],count:1,candidates:[{index:0,status:'ready',...input('新图',1000,1500)}],ratio:'auto',
  });
  const f = await fixture(t, w);
  const {page, calls, click} = f;
  assert.match(page.getByRole('button',{name:'与第 1 版 · 图 3'}).textContent,/第 1 版/);
  await click('与原图');
  assert.ok(page.getByRole('button',{name:'放大 原图'}));
  await click('用原图重做');
  assert.equal(f.editor.draft.base.path,first.original.path);
  assert.equal(f.editor.draft.source.kind,'original');
  assert.equal(f.editor.draft.parent.inherit,'使用图 3 的背景\n去掉耳环');
  assert.deepEqual(f.editor.draft.refs,first.refs);
  await click('取消');
  await click('第 1 版');
  await click('预览图 4');
  await act(async()=>assert.equal(f.editor.submitBrief('换成浅色毛衣'),true));
  assert.equal(f.editor.draft.base.path,first.candidates[3].path);
  assert.equal(f.editor.draft.parent.inherit,first.brief);
  assert.equal(page.getByRole('textbox').value,'换成浅色毛衣');
  await click('取消');
  await click('原图');
  await click('从原图开始');
  assert.equal(f.editor.draft.source.kind,'reset');
  assert.equal(f.editor.draft.parent,undefined);
  assert.equal(calls.length,0);
});

test('unknown slots are recovery-only and confirmed failures never repeat the entire batch', async t => {
  const w = batch('project-three');
  const r = w.rounds[0];
  r.candidates=[r.candidates[3],{index:0,status:'failed'},{index:1,status:'unknown',canRecover:true},
    {index:2,status:'unknown'}];
  const {page, calls, click} = await fixture(t,w,current=>current);
  assert.ok(page.getByRole('button',{name:'选定图 4'}));
  assert.equal(page.getAllByRole('button',{name:/^取回图/}).length,1);
  await click('取回图 2 的结果');
  assert.equal(calls[0].action,'recover');
  assert.equal(calls[0].index,1);
  assert.equal(calls[0].allowGeneration,undefined);
  await click('补生成图 1');
  assert.equal(calls.length,1);
  const confirm = within(page.getByRole('dialog',{name:'确认补生成'}));
  await click('确认补生成',confirm);
  assert.equal(calls[1].action,'retry');
  assert.equal(calls[1].index,0);
  assert.equal(calls[1].allowGeneration,true);
});

test('active batches reload by polling without leaving the version under review', async t => {
  const w = batch('project-four');
  w.status = 'running';
  const r = w.rounds[0];
  w.rounds.push({...r,version:2,brief:'新要求',count:1,candidates:[{index:0,status:'pending'}]});
  const f = await fixture(t,w);
  await f.click('第 1 版');
  await f.click('预览图 3');
  w.status = 'ready';
  w.rounds[1].candidates=[{index:0,status:'ready',...input('新图')}];
  await waitFor(()=>assert.equal(f.editor.running,false), {timeout:3000});
  assert.equal(f.editor.round.version,1);
  assert.equal(f.editor.selected.index,2);
  assert.equal(f.calls.length,0);
  assert.ok(f.page.getByRole('button',{name:/第 2 版已有更新/}));
});

test('a split photo enters the inline confirmation form without an existing edit workflow or new project', async t => {
  const split = batch('from-split');
  const f = await fixture(t,split);
  await f.update(null);
  const base = input('合图_后状态');
  const source = {kind:'split',index:1,piece:1,revision:7};
  await act(async()=>assert.equal(f.editor.openDraft({
    base, directory:split.directory, assets:[base], brief:'换衣服', source,
  }),true));
  assert.equal(f.editor.draft.revision,0);
  assert.equal(f.editor.draft.directory,split.directory);
  assert.deepEqual(f.editor.draft.source,source);
  const form = within(f.page.getByRole('region',{name:'核对改图要求'}));
  assert.equal(form.getByRole('textbox').value,'换衣服');
  assert.equal(f.calls.length,0);
  await f.click('取消',form);
  assert.equal(f.editor.draft,null);
  assert.equal(f.calls.length,0);
});

test('failed actions refresh safely, release their busy lock, and keep the same candidate in view', async t => {
  const w = batch('action-failed');
  const f = await fixture(t,w,()=>{ throw Error('project_state_changed'); });
  await f.click('预览图 2');
  await f.click('选定图 2');
  assert.equal(f.editor.locked,false);
  assert.equal(f.editor.workflow.final,null);
  assert.equal(f.editor.selected.index,1);
  assert.ok(f.page.getByRole('alert'));
  assert.equal(f.calls.length,1);
});

test('different references using the same display number stay on their own branch and preserve the original text', async t => {
  const w = batch('branch-references');
  const first = w.rounds[0];
  first.refs.push({...input('未提到的图片'),number:4,sha256:'c'.repeat(64)});
  w.rounds.push({
    ...first,version:2,source:{kind:'continue',version:1,index:0},base:first.candidates[0],
    brief:'采用图 3 的毛衣',refs:[{...input('毛衣'),number:3,sha256:'b'.repeat(64)}],
  });
  const f = await fixture(t,w);
  await f.click('用原图重做');
  assert.deepEqual(f.editor.draft.refs.map(r=>[r.number,r.name]),[[2,'毛衣.png'],[3,'窗景.png']]);
  assert.equal(f.editor.draft.parent.inherit,'使用图 3 的背景\n采用图 3 的毛衣');
  assert.equal(f.calls.length,0);
});

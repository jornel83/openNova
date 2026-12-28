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
globalThis.window = dom.window;
globalThis.document = window.document;
globalThis.HTMLElement = window.HTMLElement;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
window.HTMLDialogElement.prototype.close = function () { this.open = false; };
globalThis.Image = class { naturalWidth = 627; naturalHeight = 627; async decode() {} };
const React = require('react');
const {render, cleanup, act, fireEvent, within} = require('@testing-library/react');
const folder = mkdtempSync(join(tmpdir(),'beauty-studio-'));
const bundle = await build({
  stdin:{
    contents:"export * from './beauty-studio.jsx'; export {api} from './workbench-data.mjs';",
    resolveDir:join(root,'services/bot/web'),
  },
  bundle:true, write:false, platform:'node', format:'cjs', jsx:'automatic',
  alias:{'@opennova/ds-bot':join(root,'engine/bot/ds-bot/src/client'),
    '@deepseek-ai/dsh-client-ui-primitives':join(root,'services/bot/web/harness-ui.jsx')},
  loader:{'.css':'empty','.module.css':'empty','.wasm':'binary'},
  plugins:[{name:'shared-react',setup(builder) {
    builder.onResolve({filter:/^react(?:-dom)?(?:\/.*)?$/},args=>({path:require.resolve(args.path),external:true}));
  }}],
});
writeFileSync(join(folder,'suite.cjs'),bundle.outputFiles[0].text);
const {BeautyStudio,BeautyPlanCard,api} = require(join(folder,'suite.cjs'));
afterEach(cleanup);
after(() => { dom.window.close(); rmSync(folder,{recursive:true,force:true}); });

const button = (view,name) => view.getByRole('button',{name});
const click = (view,name) => act(async () => fireEvent.click(button(view,name)));
const fill = (view,name,value) => fireEvent.change(view.getByRole('textbox',{name}),{target:{value}});
const base = {name:'原照.png',path:'inputs/原照.png',sha256:'a'.repeat(64)};
const item = {area:'眼周',description:'轻微提亮眼下',level:0,on:true,point:[35,47]};
const second = {area:'额头',description:'淡化额纹',level:1,on:false};
const plan = {items:[item,second],keep:'人物辨识度',note:'希望看起来更有精神',count:1};
const workflow = {projectId:'p',base:{...base,width:627,height:627},plan,canSpark:true,canCloud:true};

test('beauty accepts one local portrait, then analyzes without generating and deduplicates retries',async t=>{
  const file = new File(['portrait'],base.name,{type:'image/png'});
  const created = [], uploads = [], actions = [], opened = [];
  const state = {projectId:'p',revision:8};
  t.mock.method(api,'call',async (name,body) => {
    switch (name) {
      case 'ai-edit-config':
        assert.deepEqual(body,{action:'h3'});
        return {h3Image:{version:1,create:[],edit:['1536x2048'],multi:[]}};
      case 'model-settings': return {providers:[{active:true,model:'模拟视觉'}]};
      case 'project-directory-pick': return {directory:'/mock/portraits'};
      case 'project-action': created.push(body); return {result:{id:'p'}};
      case 'projects': return {state};
      case 'beauty-action':
        actions.push(body);
        if (actions.length === 1) throw Error('模拟响应中断');
        return {workflow};
      default: throw Error(name);
    }
  });
  t.mock.method(api,'uploadProjectAsset',async input => {
    uploads.push(input);
    if (uploads.length === 1) throw Error('模拟上传中断');
    return {relativePath:base.path,originalName:base.name,sha256:base.sha256};
  });
  const props = {selectProject:async (id,current) => current,onCreated:id => opened.push(id)};
  let view = render(React.createElement(BeautyStudio,props));
  await view.findByText(/模拟视觉/);
  assert.doesNotMatch(view.container.textContent,/生成比例|清晰度|参考图|生成方式|生成数量/);
  assert.match(view.container.textContent,/默认用本地 Spark 生成美化版/);
  assert.ok(button(view,'分析美化建议').disabled);
  const paste = files => act(async () => fireEvent.paste(document,{clipboardData:{files}}));
  await paste([file,file]);
  assert.match(view.getByRole('alert').textContent,/一张原照/);
  await paste([{name:'huge.png',size:21*1024**2,type:'image/png'}]);
  assert.match(view.getByRole('alert').textContent,/20 MiB/);
  await paste([file]);
  assert.match(view.container.textContent,/当前 Spark 不支持原照画幅。可单独分析美化建议/);
  assert.equal(actions.length+uploads.length,0);
  await click(view,'移除原照');
  await act(async () => fireEvent.drop(view.container.querySelector('.ai-mat'),{dataTransfer:{files:[file]}}));
  await click(view,'选择目录');
  assert.equal(button(view,'分析美化建议').disabled,false);
  fill(view,'输入你的想法','  希望看起来更有精神  ');
  assert.equal(uploads.length,0);
  view.unmount();
  view = render(React.createElement(BeautyStudio,props));
  assert.ok(view.getByText(base.name));
  await view.findByText(/可单独分析美化建议/);
  await click(view,'分析美化建议');
  assert.ok(view.getByRole('alert'));
  await click(view,'分析美化建议');
  await click(view,'分析美化建议');
  assert.equal(created.length,1);
  assert.equal(created[0].directory,'/mock/portraits');
  assert.equal(created[0].name,'角色美化 · 原照');
  assert.equal(uploads.length,2);
  assert.equal(uploads[0].slot,'beauty-base');
  assert.equal(uploads[0].actionId,uploads[1].actionId);
  assert.equal(actions.length,2);
  assert.deepEqual(actions[0],actions[1]);
  assert.deepEqual(actions[0],{action:'analyze',base,brief:plan.note,revision:0,allowVision:true,
    actionId:actions[0].actionId,expectedProject:state});
  assert.deepEqual(opened,['p']);
  assert.ok(button(view,'分析美化建议').disabled);
});

function renderCard(t,props={},cloud=false) {
  const sent = [], config = [];
  t.mock.method(api,'call',async (name,body) => {
    if (name === 'project-media-preview') return new Blob(['preview']);
    if (name === 'ai-edit-config') {
      if(body.action==='h3')return {h3Image:{version:1,create:[],multi:[],edit:['1536x2048','2048x2048','2048x1536']}};
      config.push(body.action || 'read');
      return {cloud:body.action ? body.action === 'set' : cloud};
    }
    throw Error(name);
  });
  const view = render(React.createElement(BeautyPlanCard,{
    workflow,plan,onGenerate:(plan,provider) => sent.push({plan,provider}),...props,
  }));
  return {view,sent,config};
}

test('suggestion controls locate, validate and reversibly edit a single shared plan',async t=>{
  const {view,sent} = renderCard(t);
  await view.findByText(/本地 Spark/);
  assert.doesNotMatch(view.container.textContent,/比例|清晰度|参考图|生成方式|不同程度/);
  assert.ok(view.getByText('已选 1 / 2 项'));
  const eye = view.getByRole('checkbox',{name:'启用眼周'});
  fireEvent.focus(eye);
  assert.equal(view.container.querySelector('.bt-focus').style.left,'35%');
  fireEvent.blur(eye);
  assert.equal(view.container.querySelector('.bt-focus'),null);
  fireEvent.click(eye);
  assert.match(view.getByRole('status').textContent,/至少一个/);
  assert.ok(button(view,'生成').disabled);
  await click(within(view.getByRole('group',{name:'眼周程度'})),'明显');
  assert.ok(eye.checked);
  fill(view,'保持不变','眼周和背景');
  assert.match(view.getByRole('status').textContent,/眼周/);
  assert.ok(button(view,'生成').disabled);
  fill(view,'保持不变','背景');
  await click(view,'编辑眼周');
  const editor = within(view.getByRole('dialog'));
  fill(editor,'希望呈现的变化','提亮暗沉，保留笑纹');
  await click(editor,'保存修改');
  await click(view,'删除眼周');
  assert.ok(button(view,'生成').disabled);
  await click(view,'撤销删除「眼周」');
  assert.ok(view.getByText('提亮暗沉，保留笑纹'));
  await click(view,'添加美化项目');
  const dialog = within(view.getByRole('dialog'));
  assert.ok(button(dialog,'添加').disabled);
  fill(dialog,'美化项目','眉形');
  fill(dialog,'希望呈现的变化','眉尾稍微上扬');
  await click(dialog,'适中');
  await click(dialog,'添加');
  await click(view,'4 张');
  fill(view,'补充要求','整体自然一点');
  await click(view,'恢复初始建议');
  assert.ok(view.getByText(item.description));
  assert.ok(view.getByText('已选 1 / 2 项'));
  await click(view,'撤销恢复');
  assert.ok(view.getByText('已选 2 / 3 项'));
  assert.equal(sent.length,0);
  await click(view,'生成');
  assert.deepEqual(sent,[{provider:'spark',plan:{count:4,keep:'背景',note:'整体自然一点',
    items:[{...item,description:'提亮暗沉，保留笑纹',level:2},second,{area:'眉形',description:'眉尾稍微上扬',on:true,level:1}]}}]);
  assert.equal(plan.items[0].level,0);
  assert.equal(plan.count,1);
});

test('landscape photos use Spark without checking a stored cloud key, and switching keeps edits',async t=>{
  const {view,sent,config} = renderCard(t,{workflow:{...workflow,base:{...base,width:1280,height:960}}},true);
  await view.findByText(/保留原照尺寸/);
  assert.match(view.container.textContent,/保留原照尺寸 1280 × 960/);
  assert.doesNotMatch(view.container.textContent,/配置云端|云端设置|放大至原照尺寸/);
  assert.equal(button(view,'生成').disabled,false);
  await click(view,'2 张');
  fill(view,'补充要求','保留发型');
  assert.match(view.container.textContent,/依次生成 2 张/);
  assert.deepEqual(config,[]);
  await click(view,'切换到云端');
  assert.deepEqual(config,['read']);
  assert.match(view.container.textContent,/原照和本轮方案，可能产生费用/);
  assert.equal(button(view,'生成').disabled,false);
  await click(view,'切回本地 Spark');
  assert.deepEqual(sent,[]);
  await click(view,'生成');
  assert.deepEqual(sent,[{provider:'spark',plan:{...plan,count:2,note:'保留发型'}}]);
});

test('large originals disclose local resizing back to upright dimensions',async t=>{
  const {view,sent,config} = renderCard(t,{workflow:{...workflow,base:{...base,width:3024,height:4032},sparkUpscale:true}});
  await view.findByText(/在本机放大至原照尺寸 3024 × 4032/);
  assert.match(view.container.textContent,/等比放大不会增加真实细节/);
  assert.doesNotMatch(view.container.textContent,/生成比例|清晰度/);
  await click(view,'生成');
  assert.deepEqual(sent,[{provider:'spark',plan}]);
  assert.deepEqual(config,[]);
});

test('restored plan keeps the previous amount, shares cloud settings and never silently falls back',async t=>{
  let canceled = false;
  const previous = {...plan,items:[second],count:3,note:'保留细纹'};
  const {view,sent,config} = renderCard(t,{editing:true,plan:previous,workflow:{...workflow,canSpark:false},
    onCancel:() => { canceled = true; }});
  await view.findByText(/当前 Spark 不支持/);
  assert.equal(view.getByRole('textbox',{name:'补充要求'}).value,previous.note);
  assert.equal(button(view,'3 张').getAttribute('aria-pressed'),'true');
  await click(view,'恢复初始建议');
  assert.ok(button(view,'生成').disabled);
  assert.deepEqual(config,[]);
  await click(view,'切换到云端');
  assert.ok(button(view,'生成').disabled);
  await click(view,'配置云端');
  const settings = within(view.getByRole('dialog'));
  fireEvent.change(settings.getByLabelText('MiniMax API Key'),{target:{value:'test-only'}});
  await click(settings,'保存到本机');
  assert.deepEqual(config,['read','set']);
  assert.match(view.container.textContent,/原照和本轮方案，可能产生费用/);
  await click(view,'生成');
  assert.equal(sent[0].provider,'cloud');
  assert.equal(sent[0].plan.count,3);
  assert.deepEqual(sent[0].plan.items,plan.items);
  await click(view,'返回对比');
  assert.ok(canceled);
});

test('unsupported cloud sizes stay local until explicitly switched and cannot be submitted to cloud',async t=>{
  const {view,sent} = renderCard(t,{workflow:{...workflow,canCloud:false}},true);
  await view.findByText(/保留原照尺寸/);
  assert.equal(button(view,'生成').disabled,false);
  await click(view,'切换到云端');
  await view.findByText(/超出生成规格/);
  assert.ok(button(view,'生成').disabled);
  await click(view,'切回本地 Spark');
  assert.equal(button(view,'生成').disabled,false);
  assert.deepEqual(sent,[]);
});

test('an empty analysis allows a custom plan, and a pending generation locks edits',async t=>{
  const empty = {...plan,items:[],note:''};
  const props = {workflow:{...workflow,plan:empty},plan:empty};
  const {view,sent} = renderCard(t,props);
  await view.findByText(/本地 Spark/);
  assert.ok(button(view,'生成').disabled);
  assert.equal(view.queryAllByRole('checkbox').length,0);
  await click(view,'添加美化项目');
  const editor = within(view.getByRole('dialog'));
  fill(editor,'美化项目','眉形');
  fill(editor,'希望呈现的变化','   ');
  assert.ok(button(editor,'添加').disabled);
  fill(editor,'希望呈现的变化','稍微上扬');
  await click(editor,'添加');
  assert.equal(button(view,'生成').disabled,false);
  view.rerender(React.createElement(BeautyPlanCard,{...props,busy:true}));
  assert.ok(button(view,'生成').disabled);
  assert.ok(button(view,'切换到云端').disabled);
  assert.ok(button(view,'恢复初始建议').disabled);
  assert.ok(button(view,'编辑眉形').disabled);
  assert.ok(button(view,'删除眉形').disabled);
  assert.ok(view.getByRole('textbox',{name:'补充要求'}).disabled);
  assert.deepEqual(sent,[]);
});

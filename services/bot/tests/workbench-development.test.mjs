import test, {after, afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {build} from 'esbuild';
import {workbenchRoute} from '../web/workbench-navigation.mjs';
import {sceneMeta} from '../web/workbench-workflows.mjs';
import {projectScenes} from '../projects/scenes.mjs';

const root = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(root, 'engine/harness/packages/client/ui-primitives/package.json'));
const {JSDOM} = require('jsdom');
const dom = new JSDOM('<!doctype html><html><body></body></html>', {url: 'http://localhost/'});
Object.assign(globalThis, {window:dom.window, document:dom.window.document, HTMLElement:dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT:true});
const React = require('react');
const {render, fireEvent, act, cleanup} = require('@testing-library/react');
const directory = mkdtempSync(join(tmpdir(), 'nova-workbench-development-'));
afterEach(() => { cleanup(); delete window.webkit; });
after(() => { dom.window.close(); rmSync(directory, {recursive:true, force:true}); });
const bundle = await build({
  stdin:{contents:[
    "export {DevelopmentHome} from './development-home.jsx';",
    "export {DeveloperModeContext} from './developer-mode.jsx';",
    "export {ProjectContext} from './projects.jsx';",
    "export {ProjectPage} from './workbench-projects.jsx';",
    "export {api} from './workbench-data.mjs';",
  ].join('\n'),resolveDir:join(root, 'services/bot/web')},
  alias:{'@opennova/ds-bot':join(root,'engine/bot/ds-bot/src/client'),
    '@deepseek-ai/dsh-client-ui-primitives':join(root,'services/bot/web/harness-ui.jsx')},
  bundle:true, write:false, platform:'node', format:'cjs', jsx:'automatic', loader:{'.css':'empty','.module.css':'empty','.wasm':'binary'},
  plugins:[{name:'shared-react',setup(builder){
    builder.onResolve({filter:/^react(?:-dom)?(?:\/.*)?$/},args=>({path:require.resolve(args.path),external:true}));
  }}],
});
writeFileSync(join(directory, 'views.cjs'), bundle.outputFiles[0].text);
const {DevelopmentHome, DeveloperModeContext, ProjectPage, ProjectContext, api} = require(join(directory, 'views.cjs'));

function withMode(view, enabled) {
  return React.createElement(DeveloperModeContext.Provider, {value:{enabled}}, view);
}

function fixture(call, enabled = true) {
  const opened = [], calls = [];
  api.call = async (name, body) => {
    calls.push({name, body});
    return call?.(name,body) ?? {result:{id:'selected',name:'打开的项目'},state:{focus:'work',projectId:'selected'}};
  };
  const home = React.createElement(DevelopmentHome, {catalogState:{revision:8},onCreated:id=>opened.push(id)});
  const ui = render(withMode(home,enabled));
  const mode = value => ui.rerender(withMode(home,value));
  const click = name => act(async()=>{fireEvent.click(ui.getByRole('button',{name}));});
  return {ui, opened, calls, click, mode};
}

test('development enters the authorized project without a kickoff chat or an employee action', async()=>{
  assert.equal(sceneMeta.development.name,projectScenes.development);
  assert.deepEqual(workbenchRoute('#/work/new/development'),{menu:'work',view:'new',scene:'development',mode:null});
  const {click,calls,opened}=fixture();
  await click('OpenNova 自主开发');
  assert.deepEqual(opened,['selected']);
  assert.equal(calls.length,1);
  assert.equal(calls[0].name,'project-development-open');
  assert.equal(calls[0].body.kind,'opennova');
  assert.equal(calls[0].body.revision,8);
  assert.equal(calls[0].body.directory,undefined);
  assert.ok(calls[0].body.actionId);
});

test('native picker cancellation is a no-op and double clicks share one selection', async()=>{
  let selections=0, resolvePicker;
  window.webkit={messageHandlers:{openNovaDirectoryPicker:{postMessage:()=>{
    ++selections;return new Promise(resolve=>{resolvePicker=resolve;});
  }}}};
  const {click,calls,opened}=fixture();
  await click('打开本地项目');
  await click('打开本地项目');
  assert.equal(selections,1);
  await act(async()=>resolvePicker({cancelled:true}));
  assert.deepEqual(calls,[]);
  await click('打开本地项目');
  await act(async()=>resolvePicker({directory:'/test/项目 1'}));
  assert.deepEqual(opened,['selected']);
  assert.equal(calls.length,1);
  assert.equal(calls[0].body.directory,'/test/项目 1');
  assert.equal(calls[0].body.kind,'local');
});

test('an unmounted directory picker cannot open a project in a different scene', async()=>{
  let finish;
  const {click,ui,calls,opened}=fixture(()=>new Promise(resolve=>{finish=resolve;}));
  await click('打开本地项目');
  ui.unmount();
  await act(async()=>finish({directory:'/late'}));
  assert.deepEqual(calls.map(c=>c.name),['project-directory-pick']);
  assert.deepEqual(opened,[]);
});

test('source fallback retains self-development mode while manual local projects stay ordinary',async()=>{
  const {click,ui,calls,opened}=fixture((_,body)=>{
    if(body.kind==='opennova'&&!body.directory)throw Error('self_development_source_required');
  });
  await click('OpenNova 自主开发');
  assert.match(ui.getByRole('alert').textContent,/源码根目录/);
  assert.match(ui.getByRole('alert').textContent,/完整的 Git 仓库/);
  assert.deepEqual(opened,[]);
  fireEvent.change(ui.getByLabelText('OpenNova 源码目录'),{target:{value:'/dev/openNova'}});
  await click('打开项目');
  assert.equal(calls[1].body.kind,'opennova');
  assert.equal(calls[1].body.directory,'/dev/openNova');
  await click('取消');
  await click('手动输入本地项目路径');
  fireEvent.change(ui.getByLabelText('本地项目目录'),{target:{value:'/test/工程'}});
  await click('打开项目');
  assert.equal(calls[2].body.kind,'local');
  assert.equal(calls[2].body.directory,'/test/工程');
  assert.equal(opened.length,2);
});

test('unavailable Git gives a runtime diagnostic and does not ask for a different checkout',async()=>{
  const {click,ui,opened}=fixture(()=>{throw Error('self_development_git_unavailable');});
  await click('OpenNova 自主开发');
  assert.match(ui.getByRole('alert').textContent,/Git 未能启动或校验超时/);
  assert.equal(ui.queryByLabelText('OpenNova 源码目录'),null);
  assert.deepEqual(opened,[]);
});

test('a stale selection cannot navigate to the wrong conversation',async()=>{
  const {click,ui,opened}=fixture(()=>({result:{id:'one'},state:{focus:'work',projectId:'two'}}));
  await click('OpenNova 自主开发');
  assert.match(ui.getByRole('alert').textContent,/项目/);
  assert.deepEqual(opened,[]);
});

test('standard mode offers ordinary projects and removes a pending source picker on revocation',async()=>{
  let finish;
  window.webkit={messageHandlers:{openNovaDirectoryPicker:{postMessage:()=>new Promise(resolve=>{finish=resolve;})}}};
  const {click,ui,calls,mode,opened}=fixture((_,body)=>{
    if(body.kind==='opennova') throw Error('self_development_source_required');
  },false);
  assert.doesNotMatch(sceneMeta.development.summary,/OpenNova/);
  assert.doesNotMatch(ui.container.textContent,/自主开发|源码/);
  mode(true);
  await click('OpenNova 自主开发');
  await click('选择目录');
  mode(false);
  assert.doesNotMatch(ui.container.textContent,/自主开发|源码/);
  assert.equal(ui.queryByRole('alert'),null);
  assert.equal(ui.getByRole('button',{name:'打开本地项目'}).disabled,false);
  await act(async()=>finish({directory:'/dev/openNova'}));
  assert.equal(calls.length,1);
  assert.deepEqual(opened,[]);
  await click('手动输入本地项目路径');
  fireEvent.change(ui.getByLabelText('本地项目目录'),{target:{value:'/test/普通项目'}});
  await click('打开项目');
  assert.equal(calls[1].body.kind,'local');
  assert.equal(calls[1].body.directory,'/test/普通项目');
  assert.deepEqual(opened,['selected']);
});

test('a self-development project keeps history and previews but cannot submit or apply a patch after switching off',async()=>{
  const project={id:'dev',sceneId:'development',name:'工作台改进',selfDevelopment:true};
  const state={projectId:project.id,revision:4,focus:'work'};
  const calls=[];
  let resume;
  api.call=async(name,body)=>{
    calls.push(name);
    if(name==='project-detail') return {project,tasks:[]};
    if(name==='snapshot') return {messages:[{id:'m',projectId:project.id,input:'检查布局',createdAt:1,status:'completed',text:'已检查页面布局。'}],
      projects:{projects:[project],state},deliveries:{items:[{id:'change',projectId:project.id,kind:'patch',createdAt:2,title:'修改记录',
        status:'ready',version:'v',source:{type:'report',taskId:'work'},capabilities:{open:true,apply:true,feedback:true}}]}};
    if(name==='model-settings') return {providers:[]};
    if(name==='projects') return new Promise(resolve=>{resume=resolve;});
    throw Error(name);
  };
  const page=React.createElement(ProjectPage,{id:project.id,catalogProject:project,catalogState:state});
  const ui=render(withMode(page,false));
  assert.equal(ui.queryByLabelText('项目输入'),null);
  await ui.findByText('已检查页面布局。');
  assert.ok(ui.getByRole('button',{name:'查看文件'}));
  assert.doesNotMatch(ui.container.textContent,/应用此补丁|提修改意见/);
  ui.rerender(withMode(page,true));
  assert.ok(ui.getByRole('button',{name:'应用此补丁'}));
  fireEvent.change(ui.getByLabelText('项目输入'),{target:{value:'继续检查'}});
  await act(async()=>fireEvent.click(ui.getByRole('button',{name:'发送'})));
  ui.rerender(withMode(page,false));
  await act(async()=>resume({state}));
  assert.equal(ui.queryByLabelText('项目输入'),null);
  assert.doesNotMatch(ui.container.textContent,/应用此补丁|提修改意见/);
  assert.ok(ui.getByText('已检查页面布局。'));
  assert.equal(calls.includes('ask'),false);
});

test('the chat project picker opens the old overview without selecting the protected project',async()=>{
  const legacy={id:'old',name:'旧工作台',status:'active',selfDevelopment:true,directory:'/dev/old'};
  const catalog={projects:[{id:'code',name:'普通工程',status:'active'},legacy],state:{projectId:'code',focus:'work',revision:5}};
  const task={id:'t',title:'修复工作台布局',selfDevelopment:true,status:'completed',reviewStatus:'accepted'};
  const actions=[];
  const mock={call:async name=>{
    if(name==='projects')return catalog;
    if(name==='project-detail')return {project:legacy,tasks:[task],summary:{tasks:[task]}};
    actions.push(name);
  }};
  const panel=React.createElement(ProjectContext,{mode:'dock',api:mock,view:catalog});
  const ui=render(withMode(panel,false));
  await act(async()=>fireEvent.click(ui.getByRole('button',{name:/普通工程/})));
  await act(async()=>fireEvent.click(ui.getByRole('option',{name:/查看项目历史/})));
  assert.ok(ui.getByRole('heading',{name:'旧工作台'}));
  assert.equal(ui.getByRole('button',{name:'接续项目'}).disabled,true);
  assert.doesNotMatch(ui.container.textContent,/待应用|升级/);
  assert.ok(ui.getByText('修复工作台布局 · 已完成'));
  ui.rerender(withMode(panel,true));
  assert.equal(ui.getByRole('button',{name:'接续项目'}).disabled,false);
  assert.ok(ui.getByText('修复工作台布局 · 已验收 · 待应用'));
  assert.deepEqual(actions,[]);
});

test('legacy candidate review deliveries are read-only alongside ordinary code edits in the same project',async()=>{
  const project={id:'code',name:'本地项目',sceneId:'development'};
  const state={projectId:'code',focus:'work',revision:1};
  const tasks=[{id:'old',projectId:'code',candidateReview:true},{id:'normal',projectId:'code'}];
  const items=tasks.map(({id},i)=>({id,projectId:'code',kind:'patch',version:'v',createdAt:i+1,
    status:'ready',source:{type:'report',taskId:id},title:id,capabilities:{open:true,apply:true,feedback:true}}));
  api.call=async name=>{
    if(name==='project-detail')return {project,tasks};
    if(name==='snapshot')return {projects:{projects:[project],state},messages:[],deliveries:{items}};
    if(name==='model-settings')return {providers:[]};
    throw Error(name);
  };
  const page=React.createElement(ProjectPage,{id:project.id,catalogProject:project,catalogState:state});
  const ui=render(withMode(page,false));
  await ui.findByText('normal',{selector:'.wb-gen-title'});
  assert.ok(ui.getByLabelText('项目输入'));
  assert.doesNotMatch(ui.container.querySelector('#delivery-old').textContent,/应用此补丁|提修改意见/);
  assert.match(ui.container.querySelector('#delivery-normal').textContent,/应用此补丁/);
  ui.rerender(withMode(page,true));
  assert.equal(ui.getAllByText('应用此补丁').length,2);
});

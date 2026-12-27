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
  stdin:{contents:"export {DevelopmentHome} from './development-home.jsx';export {api} from './workbench-data.mjs';",
    resolveDir:join(root, 'services/bot/web')},
  bundle:true, write:false, platform:'node', format:'cjs', jsx:'automatic', loader:{'.css':'empty'},
  plugins:[{name:'shared-react',setup(builder){
    builder.onResolve({filter:/^react(?:\/.*)?$/},args=>({path:require.resolve(args.path),external:true}));
  }}],
});
writeFileSync(join(directory, 'views.cjs'), bundle.outputFiles[0].text);
const {DevelopmentHome, api} = require(join(directory, 'views.cjs'));

function fixture(call) {
  const opened = [], calls = [];
  api.call = async (name, body) => {
    calls.push({name, body});
    return call?.(name,body) ?? {result:{id:'selected',name:'打开的项目'},state:{focus:'work',projectId:'selected'}};
  };
  const ui = render(React.createElement(DevelopmentHome, {catalogState:{revision:8},onCreated:id=>opened.push(id)}));
  const click = name => act(async()=>{fireEvent.click(ui.getByRole('button',{name}));});
  return {ui, opened, calls, click};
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

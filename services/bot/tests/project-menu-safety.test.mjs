import test, {after, afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {build} from 'esbuild';
import {ProjectStore} from '../projects/store.mjs';

const require = createRequire(new URL('../../../engine/harness/packages/client/ui-primitives/package.json', import.meta.url));
const {JSDOM} = require('jsdom');
const dom = new JSDOM('<!doctype html><body></body>', {url:'http://localhost/',pretendToBeVisual:true});
Object.assign(globalThis, {window:dom.window, document:dom.window.document, HTMLElement:dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT:true, requestAnimationFrame:()=>0});
for (const key of ['location','history','localStorage','sessionStorage']) globalThis[key] = window[key];
window.matchMedia = () => ({matches:false, addEventListener(){}, removeEventListener(){}});
window.HTMLDialogElement.prototype.showModal = function(){this.open=true;};
window.HTMLDialogElement.prototype.close = function(){this.open=false;};
const React = require('react');
const {render, within, fireEvent, cleanup, act} = require('@testing-library/react');
afterEach(() => {cleanup();localStorage.clear();sessionStorage.clear();});
after(() => dom.window.close());
const bundle = await build({
  stdin:{contents:`import '../web/workbench.jsx';
    export {ProjectNav} from '../web/workbench-projects.jsx';
    export {api} from '../web/workbench-data.mjs'`, resolveDir:import.meta.dirname},
  bundle:true, write:false, platform:'node', format:'cjs', jsx:'automatic', loader:{'.css':'empty','.module.css':'empty','.wasm':'binary'},
  alias:{'@deepseek-ai/dsh-client-ui-primitives':import.meta.dirname+'/../web/harness-ui.jsx',
    '@opennova/ds-bot':import.meta.dirname+'/../../../engine/bot/ds-bot/src/client'},
  plugins:[{name:'shared-react', setup(builder){
    builder.onResolve({filter:/^react-dom\/client$/}, () => ({path:'root', namespace:'test'}));
    builder.onLoad({filter:/^root$/,namespace:'test'}, () => ({
      contents:'export const createRoot = () => ({render(tree) { window.workbench = tree; }});'
    }));
    builder.onResolve({filter:/^react(?:-dom)?(?:\/.*)?$/}, args=>({path:require.resolve(args.path),external:true}));
    builder.onLoad({filter:/computer-inline\.jsx$/}, () => ({contents:'export const ComputerControls = () => null;'}));
  }}],
});
const mod = {exports:{}};
new Function('module','require',bundle.outputFiles[0].text)(mod,require);
const {ProjectNav,api} = mod.exports;

test('direct unconfirmed delete and trash cannot bypass the service through metadata operations', () => {
  const store = {action(){assert.fail('unexpected mutation');}};
  for (const action of ['delete','trash']) {
    assert.throws(() => ProjectStore.prototype.mutate.call(store, {
      action, actionId:'test-'+action, projectId:'ordinary', revision:2,
    }), /^Error: invalid_project_action$/);
  }
});

test('only ordinary rows offer deletion after project info and tasks, including pins and renamed projects', () => {
  const projects = [
    {id:'current',name:'当前项目'},
    {id:'ordinary',name:'另一个项目'},
    {id:'protected',name:'已改名',selfDevelopment:true},
    {id:'project-opennova',name:'内置项目'},
  ].map(p=>({...p,sceneId:'development',revision:2,status:'active'}));
  const calls = [];
  const ui = render(React.createElement(ProjectNav, {
    projects, pins:['protected','ordinary'], route:{menu:'work',view:'project',id:'current'},
    onDelete:p=>calls.push(['delete',p.id]),
    onArchive:p=>calls.push(['archive',p.id]), onInspectInfo:id=>calls.push(['info',id]),
    onOpenTasks:id=>calls.push(['tasks',id]), onTogglePin:id=>calls.push(['pin',id]),
  }));
  const rows = ui.container.querySelectorAll('.wb-project-row');
  assert.equal(rows.length,6);
  const click = (row,name)=>fireEvent.click(within(row).getByRole('button',{name}));
  for (const row of rows) {
    click(row,'更多操作');
    const safe = ['当前项目','另一个项目'].includes(row.querySelector('.wb-project-main span').textContent);
    assert.deepEqual([...row.querySelectorAll('.wb-row-menu button')].map(b=>b.textContent),
      ['项目资料与摘要','查看关联任务',...(safe ? ['删除'] : [])]);
    fireEvent.click(document.body);
    assert.equal(row.querySelector('.wb-row-menu'),null);
  }
  assert.deepEqual(calls,[]);
  const other = ui.getAllByText('另一个项目')[0].closest('.wb-project-row');
  for (const name of ['项目资料与摘要','查看关联任务','删除']) {
    click(other,'更多操作');
    click(ui.getByRole('group',{name:'项目「另一个项目」的操作'}),name);
  }
  click(other,'归档项目');
  assert.deepEqual(calls,[['info','ordinary'],['tasks','ordinary'],['delete','ordinary'],['archive','ordinary']]);
});

async function fixture(t, {selected='current', prepare, remove} = {}) {
  const other = {id:'other', name:'一个外部项目', workspace:'/Users/test/客户 资料/项目文件', revision:8, status:'active'};
  const current = {id:'current', name:'当前项目', workspace:'/Users/test/当前项目', revision:1, status:'active'};
  const target = {name:other.name, projectId:other.id, revision:other.revision, directory:other.workspace,
    confirmationId:'host-confirmation', managedWorkspace:false};
  const projects = [other,current], calls = [];
  const state = {projectId:selected, revision:4, focus:'work'};
  const result = {result:{id:other.id,status:'deleted'},projects:[current],
    state:selected==='other'?{projectId:'project-opennova',focus:'daily',revision:5}:state};
  history.replaceState(null,'','#/work/project/'+selected);
  localStorage.setItem('opennova.workbench.pins',JSON.stringify(['other']));
  t.mock.method(api,'call',async (name,body)=>{
    if (name==='projects') return {projects,state}; // Force a stale poll after deletion.
    if (name==='snapshot') return {messages:[],approvals:[],projects:{state,projects}};
    if (name==='project-detail') return {project:projects.find(p=>p.id===body.projectId),tasks:[]};
    if (name==='project-action') {
      calls.push(body);
      if (body.action==='prepare-delete') return prepare ? prepare(target) : {target};
      if (body.action==='delete') return remove ? remove(result) : result;
      assert.fail('unexpected project mutation');
    }
    return {};
  });
  const ui = render(window.workbench);
  await ui.findAllByText(other.name);
  async function open(pin=true) {
    const rows = [...ui.container.querySelectorAll('.wb-project-row')].filter(row=>row.textContent.includes(other.name));
    fireEvent.click(within(rows[pin?0:1]).getByRole('button',{name:'更多操作'}));
    await act(async()=>fireEvent.click(ui.getByRole('button',{name:'删除'})));
    return ui.getByRole('dialog');
  }
  return {ui,other,open,calls,projects,target};
}

test('preflight uses the clicked row, shows the complete directory and focuses cancel; escape and cancel do not submit', async t=>{
  const {ui,open,calls,other} = await fixture(t);
  for (const pin of [true,false]) {
    const dialog = await open(pin);
    assert.deepEqual(calls.at(-1),{action:'prepare-delete',projectId:'other',revision:8});
    assert.match(dialog.textContent,/一个外部项目/);
    assert.match(dialog.textContent,/整个目录及其中的所有文件/);
    assert.equal(dialog.querySelector('code').textContent,other.workspace);
    const cancel = within(dialog).getByRole('button',{name:'取消'});
    assert.equal(document.activeElement,cancel);
    if (pin) fireEvent.keyDown(cancel,{key:'Escape'});
    else fireEvent.click(cancel);
    assert.equal(ui.queryByRole('dialog'),null);
    assert.equal(location.hash,'#/work/project/current');
  }
  assert.equal(calls.length,2);
});

for (const selected of ['current','other']) test('one confirmed move removes both rows, pin and only the deleted route · '+selected, async t=>{
  const move = Promise.withResolvers();
  const {ui,open,calls} = await fixture(t,{selected,remove:async result=>{await move.promise;return result;}});
  const dialog = await open();
  const button = within(dialog).getByRole('button',{name:'移至废纸篓'});
  fireEvent.click(button);
  fireEvent.click(button);
  fireEvent.keyDown(dialog,{key:'Escape'});
  assert.ok(dialog.open && button.disabled);
  assert.equal(calls.length,2);
  const {actionId,...body} = calls[1];
  assert.ok(actionId);
  assert.deepEqual(body,{action:'delete',projectId:'other',revision:8,confirmationId:'host-confirmation'});
  assert.equal(location.hash,'#/work/project/'+selected);
  assert.equal(ui.container.querySelectorAll('.wb-project-row').length,3);
  await act(async()=>move.resolve());
  assert.equal(ui.queryByRole('dialog'),null);
  assert.equal(ui.container.querySelectorAll('.wb-project-row').length,1);
  assert.deepEqual(JSON.parse(localStorage.getItem('opennova.workbench.pins')),[]);
  assert.equal(location.hash,selected==='current'?'#/work/project/current':'#/work');
  assert.equal(localStorage.getItem('opennova.workbench.lastRoute'),JSON.stringify(location.hash));
  assert.ok(ui.getByText('项目「一个外部项目」已移至废纸篓'));
  history.replaceState(null,'','#/work/project/other');
  await act(async()=>window.dispatchEvent(new window.HashChangeEvent('hashchange')));
  assert.equal(location.hash,'#/work');
});

test('a project changed by a refresh loses its confirm button', async t=>{
  const {open,other,projects,calls} = await fixture(t);
  const dialog = await open();
  assert.ok(within(dialog).getByRole('button',{name:'移至废纸篓'}));
  projects[0] = {...other,revision:other.revision+1};
  await act(async()=>window.dispatchEvent(new window.Event('focus')));
  assert.ok(!within(dialog).queryByRole('button',{name:'移至废纸篓'}));
  assert.ok(document.activeElement === within(dialog).getByRole('button',{name:'关闭'}));
  assert.equal(calls.length,1);
});

test('a late preflight for a cancelled dialog cannot authorize a later request', async t=>{
  const old = Promise.withResolvers(), fresh = Promise.withResolvers();
  let first = true;
  const {ui,open,calls,target} = await fixture(t,{prepare:()=>{
    if (first) {first=false;return old.promise;}
    return fresh.promise;
  }});
  fireEvent.click(within(await open()).getByRole('button',{name:'取消'}));
  const dialog = await open();
  await act(async()=>old.resolve({target}));
  assert.equal(within(dialog).queryByRole('button',{name:'移至废纸篓'}),null);
  await act(async()=>fresh.resolve({target:{...target,projectId:'current'}}));
  assert.match(within(dialog).getByRole('alert').textContent,/重新核对/);
  assert.equal(ui.queryByRole('button',{name:'移至废纸篓'}),null);
  assert.equal(calls.length,2);
});

for (const [label, options, message] of [
  ['protected', {prepare:()=>{throw Error('project_delete_protected');}}, /受保护/],
  ['shared', {prepare:()=>{throw Error('project_delete_shared');}}, /其他项目/],
  ['busy', {prepare:()=>{throw Error('project_delete_busy');}}, /仍在使用/],
  ['wrong directory', {prepare:target=>({target:{...target,directory:'/somewhere/else'}})}, /重新核对/],
  ['changed revision', {prepare:target=>({target:{...target,revision:9}})}, /重新核对/],
  ['failed move', {remove:()=>{throw Error('project_trash_failed');}}, /未能将项目目录/],
  ['lost response', {remove:()=>{throw Object.assign(Error('network'),{code:'network'});}}, /无法确认移动结果/],
  ['archive fallback', {remove:response=>({...response,result:{id:'other',status:'archived'}})}, /无法确认移动结果/],
  ['wrong result', {remove:response=>({...response,result:{id:'current',status:'deleted'}})}, /无法确认移动结果/],
]) test('no success or local removal on '+label, async t=>{
  const {ui,open,calls} = await fixture(t,options);
  const dialog = await open();
  if (options.remove) await act(async()=>fireEvent.click(within(dialog).getByRole('button',{name:'移至废纸篓'})));
  assert.match(within(dialog).getByRole('alert').textContent,message);
  assert.equal(calls.length,options.remove ? 2 : 1);
  assert.equal(ui.queryByRole('button',{name:'移至废纸篓'}),null);
  assert.equal(ui.queryByText(/已移至废纸篓/),null);
  assert.equal(ui.container.querySelectorAll('.wb-project-row').length,3);
  assert.deepEqual(JSON.parse(localStorage.getItem('opennova.workbench.pins')),['other']);
  assert.equal(location.hash,'#/work/project/current');
});

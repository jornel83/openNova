import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {build} from 'esbuild';
import {featurePreview} from '../tasks/feature-preview.mjs';
import {git,prepareWorkspace,workspaceDiff} from '../tasks/workspace.mjs';

const style='services/bot/web/team-board.css';
const before='.plan-lane { flex: 1; }';
const after='.plan-lane[data-owner] { flex: 0 0 256px; }';
function temporary(t){
  const directory=realpathSync(mkdtempSync(join(tmpdir(),'nova-preview-')));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  return directory;
}

test('preview is bound to the displayed Git trees even when the worktree subsequently changes',async t=>{
  const dir=temporary(t),source=join(dir,'source'),home=join(dir,'task');
  mkdirSync(join(source,'services/bot/web'),{recursive:true});
  writeFileSync(join(source,style),before);
  await git(source,['init','-q']);
  await git(source,['add','.']);
  await git(source,['-c','user.name=Fixture','-c','user.email=test@localhost','commit','-qm','fixture']);
  const {path}=await prepareWorkspace({source,home,taskId:'preview',mode:'edit'});
  mkdirSync(join(path,'services/bot/tests'));
  writeFileSync(join(path,'services/bot/tests/preview.test.mjs'),'throw Error("must not execute")');
  writeFileSync(join(path,style),after);
  const diff=await workspaceDiff(home,{candidate:true});
  writeFileSync(join(path,style),'other text');
  assert.deepEqual(await featurePreview(diff),{kind:'team-board',before,after});
  assert.equal(await featurePreview({...diff,files:[...diff.files,'services/bot/web/team-board.jsx']}),null);
  assert.equal(await featurePreview({...diff,files:['services/bot/web/unrelated.css']}),null);
  writeFileSync(join(path,style),'x'.repeat(150000));
  assert.equal(await featurePreview(await workspaceDiff(home,{candidate:true})),null);
  rmSync(join(path,style));
  symlinkSync(join(source,style),join(path,style));
  assert.equal(await featurePreview(await workspaceDiff(home,{candidate:true})),null);
});

test('preview renders a trusted sample board in an offline, scriptless frame with before/after and due views',async t=>{
  const root=resolve(import.meta.dirname,'../../..');
  const require=createRequire(join(root,'engine/harness/packages/client/ui-primitives/package.json'));
  const {JSDOM}=require('jsdom');
  const dom=new JSDOM('<!doctype html><html><body></body></html>',{url:'http://localhost/'});
  globalThis.window=dom.window;
  globalThis.document=dom.window.document;
  globalThis.HTMLElement=dom.window.HTMLElement;
  globalThis.IS_REACT_ACT_ENVIRONMENT=true;
  const dialog=window.HTMLDialogElement.prototype;
  dialog.showModal??=function(){this.open=true;};
  dialog.close??=function(){this.open=false;this.dispatchEvent(new window.Event('close'));};
  const React=require('react'),{render,cleanup,fireEvent}=require('@testing-library/react');
  t.after(()=>{cleanup();dom.window.close();});
  const outfile=join(temporary(t),'preview.cjs');
  await build({outfile,stdin:{
    contents:"export {BoardPreviewContext, FeaturePreview} from './feature-preview.jsx'; export {TeamBoard} from './team-board.jsx';",
    resolveDir:join(root,'services/bot/web'),
  },bundle:true,platform:'node',format:'cjs',jsx:'automatic',plugins:[{name:'shared-react',setup(builder){
    builder.onLoad({filter:/workbench-projects\.jsx$/},()=>({contents:'export const ReadState=()=>null;'}));
    builder.onResolve({filter:/^react(?:\/.*)?$/},args=>({path:require.resolve(args.path),external:true}));
  }}]});
  const {FeaturePreview,BoardPreviewContext,TeamBoard}=require(outfile);
  const component=preview=>React.createElement(BoardPreviewContext.Provider,{value:TeamBoard},
    React.createElement(FeaturePreview,{diff:{revision:'v1',preview}}));
  const ui=render(component({kind:'team-board',before,after:after+'/* </StYle><script>alert(1)</script> */'}));
  assert.equal(ui.container.querySelector('iframe'),null);
  fireEvent.click(ui.getByText('预览团队看板'));
  const frame=ui.getByTitle('修改后的看板');
  assert.equal(frame.getAttribute('sandbox'),'');
  assert.equal(frame.getAttribute('src'),null);
  const page=()=>new window.DOMParser().parseFromString(frame.getAttribute('srcdoc'),'text/html');
  assert.match(page().querySelector('meta[http-equiv]').content,/default-src 'none'/);
  assert.equal(page().querySelector('script'),null);
  assert.equal(page().querySelectorAll('.plan-lane[data-owner]').length,2);
  assert.match(page().querySelector('.plan-card').textContent,/审核本周内容计划/);
  assert.ok(page().querySelector('head').textContent.includes(after));
  assert.ok(!document.querySelector('head').textContent.includes(after));
  fireEvent.click(ui.getByText('修改前'));
  assert.ok(page().querySelector('head').textContent.includes(before));
  assert.ok(!page().querySelector('head').textContent.includes(after));
  fireEvent.change(ui.getByLabelText('预览分列方式'),{target:{value:'due'}});
  assert.equal(page().querySelectorAll('.plan-lane[data-owner]').length,0);
  assert.match(page().querySelector('.plan-lane').textContent,/2026\/12\/24/);
  fireEvent.click(ui.getByText('关闭'));
  assert.equal(ui.container.querySelector('iframe'),null);
  ui.rerender(component(null));
  assert.equal(ui.queryByText('预览团队看板'),null);
  assert.ok(ui.getByText(/请查看文件差异/));
});

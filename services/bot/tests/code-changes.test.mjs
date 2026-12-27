import test from 'node:test';
import {createRequire} from 'node:module';
import {join,resolve} from 'node:path';
import {build} from 'esbuild';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
import {codeGroups,changePage,changeSummary,reviewPatch} from '../web/code-changes.mjs';

const file = (name,runId='r',taskId='t') => ({id:name,name,taskId,kind:name.endsWith('.patch')?'patch':'file',
  source:{type:'report',artifactId:name,runId,reportId:runId}});
const section = path => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,2 +1,3 @@\n keep\n---old\n+++new\n+next\n`;

test('group generated patches by task and execution, excluding logs and other deliveries',()=>{
  const one=file('changes.patch'), two=file('changes-2.patch','next'), js=file('main.js'), log=file('candidate/workbench-feature.log');
  const groups=codeGroups([one,two,js,log,file('another.js','r','other'),file('manual.patch'),{...file('photo.jpg'),kind:'image'}]);
  assert.deepEqual(groups,[{patch:one,files:[js],logs:[log]},{patch:two,files:[],logs:[]}]);
  assert.deepEqual(codeGroups([js]),[]);
  assert.deepEqual(changeSummary(section(log.name)+section(js.name),[js]).total,{added:2,removed:1});
});

test('count hunk lines not headers, merge source and patch by full path, retain deletions and fold after three',()=>{
  const files=['a/main.js','b/main.js','new.js'].map(name=>file(name));
  const text=files.map(f=>section(f.name)).join('')+'diff --git a/old b/old\n--- a/old\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n';
  const {entries,total}=changeSummary(text,files);
  assert.deepEqual(total,{added:6,removed:4});
  assert.deepEqual(entries.map(e=>e.path),['a/main.js','b/main.js','new.js','old']);
  assert.equal(entries[1].items[0],files[1]);
  assert.deepEqual(entries[3].stats,{added:0,removed:1});
  assert.equal(changePage(entries,false).extra,1);
  assert.equal(changePage(entries,true).visible.length,4);
  assert.equal(changePage(entries,false).visible.length,3);
  assert.equal(changePage(entries.slice(0,3),false).extra,0);
});

test('missing, binary and clipped data do not invent totals',()=>{
  const f=file('a.js');
  assert.equal(changeSummary(null,[f]).total,null);
  const partial=changeSummary(section('a.js')+section('b.js'),[f],true);
  assert.equal(partial.total,null);
  assert.deepEqual(partial.entries[0].stats,{added:2,removed:1});
  assert.equal(changeSummary(section('a.js').slice(0,-6),[f]).total,null);
  assert.equal(changeSummary('diff --git a/b b/b\nGIT binary patch\n',[]).total,null);
});

test('only display a full task diff matching this exact archived version',async()=>{
  const patch={...file('changes.patch'),version:'a'.repeat(64)};
  const call=async(name,body)=>{
    assert.equal(name,'background-task-diff');
    assert.deepEqual(body,{id:'t',runId:'r'});
    return {patchSha256:patch.version,patch:'verified'};
  };
  assert.equal(await reviewPatch(call,patch),'verified');
  assert.equal(await reviewPatch(call,{...patch,version:'b'.repeat(64)}),null);
});

test('conversation renders a folded card and opens only the requested diff or source with original actions',async t=>{
  const root=resolve(import.meta.dirname,'../../..');
  const require=createRequire(join(root,'engine/harness/packages/client/ui-primitives/package.json'));
  const {JSDOM}=require('jsdom');
  const dom=new JSDOM('<body/>',{url:'http://localhost/'});
  Object.assign(globalThis,{window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true});
  const React=require('react');
  const {render,fireEvent,cleanup,within}=require('@testing-library/react');
  const dir=mkdtempSync(join(tmpdir(),'nova-changes-'));
  t.after(()=>{cleanup();dom.window.close();rmSync(dir,{recursive:true,force:true});});
  const bundle=await build({stdin:{resolveDir:join(root,'services/bot/web'),contents:`
    export {DeliveryContext,DeliveryGroupView} from './workbench-deliveries.jsx';
    export {FilmReviewContext} from './film-review-card.jsx';
    export {api} from './workbench-data.mjs';`},
    bundle:true,write:false,platform:'node',format:'cjs',jsx:'automatic',loader:{'.css':'empty','.module.css':'empty','.wasm':'binary'},
    alias:{'@opennova/ds-bot':join(root,'engine/bot/ds-bot/src/client'),'@deepseek-ai/dsh-client-ui-primitives':join(root,'services/bot/web/harness-ui.jsx')},
    plugins:[{name:'shared-react',setup(builder){builder.onResolve({filter:/^react(?:-dom)?(?:\/.*)?$/},args=>({path:require.resolve(args.path),external:true}));}}]});
  writeFileSync(join(dir,'view.cjs'),bundle.outputFiles[0].text);
  const {DeliveryContext,DeliveryGroupView,FilmReviewContext,api}=require(join(dir,'view.cjs'));
  const paths=['src/a.js','src/b.js','src/c.js','src/d.js'];
  const byId=new Map(['changes.patch',...paths].map(name=>[name,{...file(name),projectId:'p',status:'ready',version:'v',title:name,capabilities:{preview:true,feedback:true,open:true}}]));
  let feedback;
  const reads=[];
  api.call=async(name,{id})=>{reads.push([name,id]);return new Blob([id==='changes.patch'?paths.map(section).join(''):'source excerpt']);};
  const h=React.createElement;
  const ui=render(h(FilmReviewContext.Provider,{value:{online:true,state:{focus:'work',projectId:'p',revision:1}}},
    h(DeliveryContext.Provider,{value:{byId,feedback:item=>{feedback=item.id;}}},h(DeliveryGroupView,{ids:[...byId.keys()]}))));
  await ui.findByText('4 个文件变更');
  assert.equal(ui.getByText('+8').textContent,'+8');
  assert.equal(ui.container.querySelector('pre'),null);
  assert.deepEqual(reads,[['delivery-preview','changes.patch']]);
  assert.equal(ui.queryByText('d.js'),null);
  fireEvent.click(ui.getByText('再显示 1 个文件'));
  fireEvent.click(ui.getByText('d.js'));
  await ui.findByText('source excerpt');
  const detail=within(ui.container.querySelector('details[open]'));
  assert.ok(detail.getByText('查看文件'));
  fireEvent.click(detail.getByText('提修改意见'));
  assert.equal(feedback,'src/d.js');
  fireEvent.click(ui.getByText('查看变更'));
  assert.match(ui.container.querySelector('pre').textContent,/diff --git a\/src\/a.js/);
  fireEvent.click(ui.getByText('收起变更'));
  fireEvent.click(ui.getByText('收起文件'));
  assert.equal(ui.queryByText('d.js'),null);
  assert.equal(ui.container.querySelector('pre'),null);
  cleanup();
  const version='b'.repeat(64);
  byId.get('changes.patch').version=version;
  api.call=async name=>name==='delivery-preview' ? new Blob([section('src/a.js')+'\n…']) : {patchSha256:version,patch:paths.map(section).join('')};
  const partial=render(h(DeliveryContext.Provider,{value:{byId}},h(DeliveryGroupView,{ids:[...byId.keys()]})));
  await partial.findByText(/统计不完整/);
  assert.equal(partial.queryByText('+8'),null);
  fireEvent.click(partial.getByText('查看变更'));
  await partial.findByText('+8');
  assert.match(partial.container.querySelector('pre').textContent,/src\/d.js/);
});

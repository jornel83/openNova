import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import test,{after,afterEach} from 'node:test';
import {build} from 'esbuild';
import {pendingUploadDraft,saveUploadDraft,readUploadDraft,restoreUploadDraft} from '../web/project-image-upload-draft.mjs';

const root=resolve(import.meta.dirname,'../../..');
const require=createRequire(join(root,'engine/harness/packages/client/ui-primitives/package.json'));
const {JSDOM}=require('jsdom');
const dom=new JSDOM('<!doctype html><html><body></body></html>',{url:'http://localhost'});
Object.assign(globalThis,{window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true});
const React=require('react');
const {render,fireEvent,act,cleanup,waitFor}=require('@testing-library/react');
const dir=mkdtempSync(join(tmpdir(),'nova-chat-upload-'));
const bundle=await build({
  stdin:{contents:"export {ProjectPage} from './services/bot/web/workbench-projects.jsx'; export {api} from './services/bot/web/workbench-data.mjs';",resolveDir:root},
  bundle:true,write:false,platform:'node',format:'cjs',jsx:'automatic',loader:{'.css':'empty','.module.css':'empty','.wasm':'binary'},
  alias:{'@opennova/ds-bot':join(root,'engine/bot/ds-bot/src/client'),
    '@deepseek-ai/dsh-client-ui-primitives':join(root,'services/bot/web/harness-ui.jsx')},
  plugins:[{name:'shared-react',setup(builder){
    builder.onResolve({filter:/^react(?:-dom)?(?:\/.*)?$/},args=>({path:require.resolve(args.path),external:true}));
  }}],
});
writeFileSync(join(dir,'view.cjs'),bundle.outputFiles[0].text);
const {ProjectPage,api}=require(join(dir,'view.cjs'));
afterEach(()=>{cleanup();window.localStorage.clear();});
after(()=>{dom.window.close();rmSync(dir,{recursive:true,force:true});});
const scope='a'.repeat(64),project={id:'photos',name:'动作'},state={projectId:project.id,revision:4,focus:'work'};
const text='将参考图中的角色改为射箭动作，保留 1K';
const hash=s=>createHash('sha256').update(s).digest('hex');
const photo=s=>new File([s],s+'.png',{type:'image/png'});
const refs=['elf','pose'].map(name=>({id:'img-'+hash('id-'+name),sha256:hash(name),projectId:project.id}));

for(const failuresAt of [1,2])test('an interrupted photo upload at position '+failuresAt+' survives remount and requires explicit reattachment',async t=>{
  const sent=[],uploaded=[];
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='snapshot')return {messages:[]};
    if(name==='project-detail')return body.uploadDraft?{uploadScope:scope}:{project,tasks:[]};
    if(name==='projects')return {state};
    if(name==='model-settings')return {providers:[]};
    if(name==='project-chat-image-preview'){assert.equal(body.id,refs[0].id);return photo('elf');}
    if(name==='ask'){sent.push(body);return {id:body.id};}
    throw Error(name);
  });
  t.mock.method(api,'uploadProjectChatImage',async({file})=>{
    uploaded.push(file.name);
    if(uploaded.length===failuresAt)throw Object.assign(Error('network'),{code:'network'});
    return refs[file.name==='elf.png'?0:1];
  });
  const page=()=>render(React.createElement(ProjectPage,{id:project.id}));
  let view=page();
  const attach=files=>act(async()=>fireEvent.change(view.getByLabelText('选择参考图片'),{target:{files}}));
  const send=()=>view.getByRole('button',{name:'发送'});
  const files=[photo('elf'),photo('pose')];
  await attach(files);
  fireEvent.change(view.getByLabelText('项目输入'),{target:{value:text}});
  await act(async()=>fireEvent.click(send()));
  await waitFor(()=>assert.ok(pendingUploadDraft(project.id)));
  assert.doesNotMatch(JSON.stringify(window.localStorage),/射箭|elf|pose|参考图|img-/);
  view.unmount();view=page();
  const restore=await view.findByRole('button',{name:'恢复图片草稿'});
  assert.equal(uploaded.length,failuresAt);
  assert.equal(sent.length,0);
  await act(async()=>fireEvent.click(restore));
  await waitFor(()=>assert.equal(view.getByLabelText('项目输入').value,text));
  assert.equal(send().disabled,true);
  assert.equal(sent.length,0);
  assert.equal(uploaded.length,failuresAt);
  await attach(files.slice(failuresAt-1));
  await act(async()=>fireEvent.click(send()));
  await waitFor(()=>assert.equal(sent.length,1));
  assert.equal(sent[0].text,text);
  assert.deepEqual(sent[0].imageIds,refs.map(r=>r.id));
  assert.equal(uploaded.length,3);
  assert.equal(pendingUploadDraft(project.id),undefined);
});

test('retry cache isolates accounts and projects, declines secrets, expires and rejects replaced bytes',async()=>{
  const images=[photo('elf')],uploaded=new WeakMap([[images[0],{...refs[0],imageId:refs[0].id}]]);
  const save=(content,live=()=>true)=>saveUploadDraft(project.id,scope,{text:content,images,uploaded},live);
  await save('api_key=private');
  await save('密码是 private');
  await save(text,()=>false);
  assert.equal(window.localStorage.length,0);
  await save(text);
  assert.equal(await readUploadDraft(project.id,'b'.repeat(64)),undefined);
  assert.equal(await readUploadDraft('other',scope),undefined);
  assert.equal((await readUploadDraft(project.id,scope)).text,text);
  const restored=await restoreUploadDraft({call:async n=>n==='project-detail'?{uploadScope:scope}:photo('other')},project.id,()=>true);
  assert.equal(restored.images.length,0);
  assert.equal(restored.requiredImages,1);
  window.localStorage.setItem(window.localStorage.key(0),JSON.stringify({...pendingUploadDraft(project.id),expires:Date.now()-100}));
  assert.equal(await readUploadDraft(project.id,scope),undefined);
  assert.equal(window.localStorage.length,0);
});

test('a restored message cannot be sent under a new scope and can be explicitly discarded',async t=>{
  let uploadScope=scope;
  let calls=0,asks=0;
  await saveUploadDraft(project.id,scope,{text,images:[photo('elf')]},()=>true);
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='snapshot')return {messages:[]};
    if(name==='project-detail')return body.uploadDraft?{uploadScope}:{project,tasks:[]};
    if(name==='projects')return {state};
    if(name==='model-settings')return {providers:[]};
    if(name==='ask')asks++;
    throw Error(name);
  });
  t.mock.method(api,'uploadProjectChatImage',async()=>{calls++;return refs[0];});
  const view=render(React.createElement(ProjectPage,{id:project.id}));
  fireEvent.click(await view.findByRole('button',{name:'恢复图片草稿'}));
  await waitFor(()=>assert.equal(view.getByLabelText('项目输入').value,text));
  await act(async()=>fireEvent.change(view.getByLabelText('选择参考图片'),{target:{files:[photo('elf')]}}));
  uploadScope='c'.repeat(64);
  await act(async()=>fireEvent.click(view.getByRole('button',{name:'发送'})));
  assert.equal(calls,0);assert.equal(asks,0);
  await act(async()=>fireEvent.click(view.getByRole('button',{name:'放弃图片草稿'})));
  assert.equal(view.getByLabelText('项目输入').value,'');
  assert.equal(view.queryByLabelText('待发送参考图'),null);
  assert.equal(pendingUploadDraft(project.id),undefined);
});

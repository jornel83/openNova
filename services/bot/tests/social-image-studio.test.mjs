import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import {newDraft,invalidDraft,useExample,moveReference,removeReference,effectiveReferences,
  restoredDraft,imageSession,submitImageAction,referencePrompt} from '../web/social-image-draft.mjs';

const root = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(root, 'engine/harness/packages/client/ui-primitives/package.json'));
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.requestAnimationFrame = cb => cb();
const React = require('react');
const { render, fireEvent, act, cleanup, within } = require('@testing-library/react');

const directory = mkdtempSync(join(tmpdir(), 'nova-social-image-view-'));
const bundle = await build({
  stdin: {
    contents: [
      "export { SocialImageStudio, SocialImageProject } from './services/bot/web/social-image-studio.jsx';",
      "export { api } from './services/bot/web/workbench-data.mjs';",
    ].join('\n'),
    resolveDir: root,
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  alias: {
    '@opennova/ds-bot': join(root, 'engine/bot/ds-bot/src/client'),
    '@deepseek-ai/dsh-client-ui-primitives': join(root,'services/bot/web/harness-ui.jsx'),
  },
  loader: { '.css': 'empty', '.module.css': 'empty', '.wasm': 'binary' },
  plugins: [
    {
      name: 'shared-react',
      setup(builder) {
        builder.onResolve({ filter: /^react(?:-dom)?(?:\/.*)?$/ }, (args) => ({
          path: require.resolve(args.path),
          external: true,
        }));
      },
    },
  ],
});
writeFileSync(join(directory, 'views.cjs'), bundle.outputFiles[0].text);
const { SocialImageStudio, SocialImageProject, api } = require(join(directory, 'views.cjs'));

afterEach(()=>cleanup());
after(()=>{
  dom.window.close();
  rmSync(directory,{recursive:true,force:true});
});

const projectId='project-a';
const binding={projectId,revision:91};
const selectProject=async()=>binding;
const file=n=>({id:'photo-'+n,name:'photo-'+n+'.png',width:888,height:1184});
const media=id=>({name:id+'.png',url:'data:image/png;base64,AAAA'});
const workflow=(statuses=['ready','ready'],revision=3)=>({
  projectId,revision,rounds:[{
    ...newDraft('cover'),id:'round-a',width:888,height:1184,selected:null,
    candidates:statuses.map((status,index)=>({status,index,file:status==='ready'?file(index):undefined})),
  }],
});
const read=workflow=>({value:{workflow},reload(){}});
async function mount(Component,props){
  let view;
  await act(async()=>{view=render(React.createElement(Component,props));});
  return view;
}
async function click(view,name){
  await act(async()=>fireEvent.click(view.getByRole('button',{name})));
}
const updateProject=(view,props)=>act(async()=>{
  view.rerender(React.createElement(SocialImageProject,{projectId,selectProject,...props}));
});

test('templates keep personal text, validate reference tokens, and cap legacy drafts at two',()=>{
  const draft={...newDraft(),refs:[file(1),file(2),file(3)],prompt:'让 @图3 靠近 @图1，保留 @图3 的光影'};
  assert.deepEqual(effectiveReferences(draft),[file(3),file(1)]);
  const moved=moveReference(draft,2,0);
  assert.equal(moved.prompt,'让 @图1 靠近 @图2，保留 @图1 的光影');
  assert.deepEqual(effectiveReferences(moved),effectiveReferences(draft));
  assert.equal(useExample(draft,2).prompt,draft.prompt);
  assert.equal(useExample(draft,3).ratio,'1:1');
  assert.equal(removeReference(draft,1).prompt,'让 @图2 靠近 @图1，保留 @图2 的光影');
  assert.equal(removeReference({...draft,prompt:referencePrompt,refs:[file(1)]},0).prompt,'');
  assert.ok(invalidDraft({...draft,prompt:'@图4'}));
  assert.ok(invalidDraft({...draft,prompt:'A'.repeat(1401)}));
  assert.ok(invalidDraft({...draft,count:4}));
  assert.equal(restoredDraft({...draft,count:4}).count,2);
  assert.equal(newDraft('cover').scene,2);
  assert.equal(newDraft().scene,-1);
});

test('a lost receipt reuses the original upload and action IDs, then reads the recorded workflow',async()=>{
  const created=[],uploads=[],submitted=[];
  let existing=null;
  const service={
    async call(method,request){
      if(method==='social-image-config')return {configured:true};
      if(method==='project-action'){created.push(request);return {result:{id:projectId}};}
      if(method==='projects')return {state:binding};
      if(method==='social-image-state')return {workflow:existing};
      assert.equal(method,'social-image-action');
      submitted.push(request);
      throw Error('timeout');
    },
    async uploadProjectAsset(request){
      uploads.push(request);
      if(uploads.length===1)throw Error('timeout');
      return {reference:{id:'asset'}};
    },
  };
  const task={api:service,session:imageSession(),revision:0,selectProject,progress(){},active:()=>true,
    draft:{...newDraft(),refs:[{file:{name:'test.jpg'}}]}};
  for(let i=0;i<3;i++)await assert.rejects(submitImageAction(task),/timeout/);
  existing=workflow();
  assert.equal(await submitImageAction(task),existing);
  assert.equal(created.length,1);
  assert.equal(created[0].socialImage,true);
  assert.match(created[0].goal,/^\[图片创作\] .+/);
  assert.equal(uploads.length,2);
  assert.equal(uploads[0].actionId,uploads[1].actionId);
  assert.equal(submitted.length,2);
  assert.equal(submitted[0].actionId,submitted[1].actionId);
  assert.deepEqual(submitted[0].refs,['asset']);
  assert.equal(submitted[0].prompt,referencePrompt);
});

test('switching projects while submitting prevents a request for a mismatched binding',async()=>{
  const calls=[];
  await assert.rejects(submitImageAction({api:{call:async method=>calls.push(method)},session:imageSession(projectId),
    selectProject:async()=>({projectId:'other'}),active:()=>true,progress(){},draft:newDraft('cover'),revision:1}),
    /project_state_changed/);
  assert.deepEqual(calls,['projects']);
});

test('new creation switches scenes, builds a prompt with uploads and three look categories, and submits once',async t=>{
  const requests=[],uploads=[],opened=[];
  globalThis.Image=class{naturalWidth=1600;naturalHeight=900;async decode(){}};
  t.after(()=>{delete globalThis.Image;});
  t.mock.method(api,'call',async(method,body)=>{
    if(method==='projects')return {state:binding};
    if(method==='social-image-config')return {configured:true};
    if(method==='project-action')return {result:{id:projectId}};
    if(method!=='social-image-action')throw Error('Unexpected API '+method);
    requests.push(body);
    return {workflow:workflow()};
  });
  t.mock.method(api,'uploadProjectAsset',async body=>{
    uploads.push(body);
    return {reference:{id:'upload-'+uploads.length}};
  });
  const view=await mount(SocialImageStudio,{mode:'write',selectProject,onCreated:id=>opened.push(id)});
  const prompt=view.getByRole('textbox',{name:'图片描述'});
  assert.equal(prompt.placeholder,'上传参考图、输入文字或 @ 主体，描述你想生成的图片。');
  assert.equal(view.getByRole('button',{name:'生成图片'}).disabled,true);
  await click(view,'换一组');
  await click(view,'试一试插画头像');
  assert.match(prompt.value,/旧书店/);
  await click(view,'换一组');
  await click(view,'试一试旅行笔记封面');
  assert.match(prompt.value,/秋日来信/);
  const upload=(...files)=>act(async()=>fireEvent.change(view.container.querySelector('input[type=file]'),{target:{files}}));
  const image=new File(['image'],'item.png',{type:'image/png'});
  await upload(new File(['a'],'bad.gif',{type:'image/gif'}));
  assert.match(view.getByRole('alert').textContent,/JPG/);
  await upload(...Array(5).fill(image));
  assert.match(view.getByRole('alert').textContent,/4 张/);
  fireEvent.change(prompt,{target:{value:''}});
  await upload(image);
  assert.equal(prompt.value,referencePrompt);
  await act(async()=>fireEvent.paste(prompt,{clipboardData:{files:[new File(['img'],'two.png',{type:'image/png'})]}}));
  fireEvent.change(prompt,{target:{value:'文字为「春天」 @'}});
  await click(view,/图2 · two.png/);
  assert.match(prompt.value,/@图2/);
  const refs=view.container.querySelectorAll('.si-ref');
  fireEvent.keyDown(refs[1],{key:'ArrowLeft'});
  assert.match(prompt.value,/@图1/);
  const dataTransfer={setData:()=>{},types:[]};
  fireEvent.dragStart(refs[0],{dataTransfer});
  fireEvent.drop(refs[1],{dataTransfer});
  assert.match(prompt.value,/@图2/);
  await click(view,'生成张数');
  assert.deepEqual([...view.container.querySelectorAll('.si-menu-count button')].map(el=>el.textContent),['1 张','2 张']);
  await click(view,'1 张');
  await click(view,'比例与清晰度');
  await click(view,'2.35:1');
  await click(view,'比例与清晰度');
  await click(view,'2K');
  await click(view,'画面风格');
  for(const name of ['治愈日漫风','相机','人像特写','配色','暖调','关闭画面风格'])await click(view,name);
  assert.equal(view.container.querySelectorAll('.si-chips img').length,3);
  const generate=view.getByRole('button',{name:'生成图片'});
  await act(async()=>{fireEvent.click(generate);fireEvent.click(generate);});
  assert.deepEqual(opened,[projectId]);
  assert.equal(uploads.length,2);
  assert.ok(uploads.every(req=>req.slot==='social-image'&&req.projectId===projectId));
  assert.equal(requests.length,1);
  const [request]=requests;
  assert.deepEqual(request.refs,['upload-1','upload-2']);
  assert.deepEqual(request.expectedProject,binding);
  assert.equal(request.revision,0);
  assert.equal(request.prompt,'文字为「春天」 @图2 ');
  assert.deepEqual([request.count,request.ratio,request.quality,request.camera,request.tone,request.style],[1,'2.35:1','2K',1,2,2]);
});


test('a disconnected Spark account keeps the cover draft and creates no empty project',async t=>{
  const calls=[];
  t.mock.method(api,'call',async method=>{calls.push(method);return {configured:false};});
  const view=await mount(SocialImageStudio,{mode:'cover',selectProject});
  const prompt=view.getByRole('textbox').value;
  await click(view,'生成图片');
  assert.deepEqual(calls,['social-image-config']);
  assert.match(view.getByRole('alert').textContent,/重新连接/);
  assert.equal(view.getByRole('textbox').value,prompt);
});

function mockProject(t,handler){
  const requests=[],downloads=[],files=[];
  let revoked=false;
  t.mock.method(api,'call',async(method,body)=>{
    if(method==='projects')return {state:binding};
    if(method==='social-image-media'){
      files.push(body);
      if(revoked)throw Error('social_image_file_changed');
      return media(body.id);
    }
    if(method!=='social-image-action')throw Error('Unexpected API '+method);
    requests.push(body);
    return {workflow:await handler(body)};
  });
  t.mock.method(dom.window.HTMLAnchorElement.prototype,'click',function(){downloads.push(this.download);});
  return {requests,downloads,files,revoke:()=>{revoked=true;}};
}

test('preview navigates and selects, reads fresh bytes for downloads, and refuses a moved file',async t=>{
  const {requests,downloads,files,revoke}=mockProject(t,body=>{
    const next=workflow(undefined,body.revision+1);
    next.rounds[0].selected=body.index;
    return next;
  });
  const props={projectId,selectProject,read:read(workflow())};
  const view=await mount(SocialImageProject,props);
  await click(view,'放大第 1 张');
  const preview=within(view.getByRole('dialog',{name:'图片预览'}));
  await click(preview,'下一张');
  assert.ok(preview.getByText('2 / 2'));
  await click(preview,'选定');
  assert.equal(requests[0].index,1);
  assert.equal(requests[0].action,'select');
  await updateProject(view,props); // late poll must not overwrite a newer selection receipt
  assert.ok(preview.getByRole('button',{name:'取消选定'}));
  const before=files.length;
  await click(preview,'下载');
  assert.equal(files.length,before+1);
  assert.deepEqual(files.at(-1),{projectId,id:'photo-1'});
  assert.deepEqual(downloads,['photo-1.png']);
  revoke();
  await click(preview,'下载');
  assert.equal(downloads.length,1);
  assert.match(preview.getByRole('alert').textContent,/文件不可用/);
  await click(preview,'关闭');
  assert.ok(view.getByRole('button',{name:'下载已选图'}));
});

test('existing projects restore settings and references, repeat without erasing edits, and use results for a new draft',async t=>{
  const prior=workflow();
  Object.assign(prior.rounds[0],{refs:[file(11)],prompt:'保持 @图1 的构图',style:2,tone:2});
  const {requests}=mockProject(t,body=>({...prior,revision:body.revision+1}));
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(prior)});
  const prompt=view.getByRole('textbox');
  await click(view,'重新编辑');
  assert.equal(prompt.value,prior.rounds[0].prompt);
  assert.ok(view.getByRole('button',{name:'清除治愈日漫风'}));
  fireEvent.change(prompt,{target:{value:'留在输入框里的草稿'}});
  await click(view,'再来一组');
  assert.equal(prompt.value,'留在输入框里的草稿');
  assert.deepEqual(requests[0].refs,['photo-11']);
  assert.equal(requests[0].style,2);
  assert.equal(requests[0].prompt,'保持 @图1 的构图');
  await click(view,'放大第 1 张');
  await click(within(view.getByRole('dialog')),'用作参考');
  assert.equal(prompt.value,referencePrompt);
  fireEvent.change(prompt,{target:{value:'把背景改为蓝色'}});
  await click(view,'生成图片');
  assert.deepEqual(requests[1].refs,['photo-0']);
  assert.equal(requests[1].count,1);
  assert.equal(requests[1].revision,prior.revision+1);
});

test('stop waiting, recover unknown by original task, retry only the cancelled candidate',async t=>{
  const {requests}=mockProject(t,body=>{
    const results={stop:['unknown','cancelled'],recover:['ready','cancelled'],retry:['ready','running']};
    return workflow(results[body.action],body.revision+1);
  });
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(workflow(['running','pending']))});
  assert.equal(view.getByRole('button',{name:'再来一组'}).disabled,true);
  await click(view,'停止等待');
  assert.equal(view.getByRole('button',{name:'再来一组'}).disabled,true);
  assert.equal(view.queryByRole('button',{name:'重试第 1 张'}),null);
  await click(view,'取回结果');
  await click(view,'重试第 2 张');
  assert.deepEqual(requests.map(x=>[x.action,x.roundId,x.index,x.revision]),[
    ['stop','round-a',undefined,3],['recover','round-a',0,4],['retry','round-a',1,5],
  ]);
  assert.ok(view.getByText(/第 2 张 · 正在生成/));
});

test('a stale retry after polling never submits another round or resets an edited draft',async t=>{
  const {requests}=mockProject(t,()=>{throw Error('timeout');});
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(workflow())});
  const prompt=view.getByRole('textbox');
  fireEvent.change(prompt,{target:{value:'晴天里的小狗'}});
  await click(view,'生成图片');
  assert.equal(requests.length,1);
  const newer=workflow(undefined,7);
  newer.rounds.push({...newer.rounds[0],id:'b',prompt:'晴天里的小狗'});
  await updateProject(view,{read:read(newer)});
  await click(view,'生成图片');
  assert.equal(requests.length,1);
  assert.equal(prompt.value,'晴天里的小狗');
  assert.match(view.getByRole('alert').textContent,/未重复提交/);
});

test('empty project, failed poll and project changes keep drafts isolated',async t=>{
  mockProject(t,()=>{throw Error('unexpected');});
  const drafts=new Map(),onBack=t.mock.fn(),reload=t.mock.fn();
  const view=await mount(SocialImageProject,{projectId,selectProject,drafts,read:{loading:true}});
  assert.match(view.getByRole('status').textContent,/正在读取/);
  await updateProject(view,{drafts,read:{error:'not found',reload}});
  await click(view,'重新读取');
  assert.equal(reload.mock.callCount(),1);
  await updateProject(view,{drafts,read:read(null),onBack});
  await click(view,'项目对话');
  assert.equal(onBack.mock.callCount(),1);
  fireEvent.change(view.getByRole('textbox'),{target:{value:'项目甲的草稿'}});
  await updateProject(view,{projectId:'other',drafts,read:read(null)});
  assert.equal(view.getByRole('textbox').value,'');
  await updateProject(view,{projectId,drafts,read:read(null)});
  assert.equal(view.getByRole('textbox').value,'项目甲的草稿');
});


test('macOS saves through the native picker, handles cancellation, and never navigates to the data URL',async t=>{
  const saves=[],links=[];
  window.webkit={messageHandlers:{openNovaWindow:{}}};
  t.after(()=>{delete window.webkit;});
  t.mock.method(api,'call',async(method,request)=>{
    if(method==='social-image-media')return media(request.id);
    if(method!=='social-image-save')throw Error('Unexpected API '+method);
    saves.push(request);
    if(saves.length===1)return {cancelled:true};
    if(saves.length===2)return {saved:{name:'封面.png',path:'/temp/封面.png'}};
    throw Error('social_image_file_changed');
  });
  t.mock.method(dom.window.HTMLAnchorElement.prototype,'click',function(){links.push(this.href);});
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(workflow())});
  await click(view,'放大第 2 张');
  const preview=within(view.getByRole('dialog'));
  await click(preview,'下载');
  assert.equal(preview.queryByRole('status'),null);
  assert.equal(preview.queryByRole('alert'),null);
  await click(preview,'下载');
  assert.equal(preview.getByRole('status').textContent,'已保存 封面.png');
  await click(preview,'下载');
  assert.match(preview.getByRole('alert').textContent,/文件不可用/);
  assert.equal(links.length,0);
  assert.equal(saves.length,3);
  assert.ok(saves.every(request=>request.projectId===projectId&&request.id==='photo-1'));
  assert.equal(new Set(saves.map(request=>request.actionId)).size,3);
});


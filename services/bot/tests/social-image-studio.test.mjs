import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import {newDraft,invalidDraft,nativeSelection,useExample,moveReference,removeReference,effectiveReferences,
  restoredDraft,imageSession,submitImageAction,referencePrompt,insertImageMention,withHistoryImage} from '../web/social-image-draft.mjs';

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
const allSizes=['1536x2048','2048x2048','2048x1536','1152x2048','2048x1152'];
const config=(overrides={})=>({configured:true,h3Image:{version:1,create:nativeSizes,edit:nativeSizes,multi:nativeSizes,...overrides}});
const selectProject=async()=>binding;
const file=n=>({id:'photo-'+n,name:'photo-'+n+'.png',width:888,height:1184});
const media=id=>({name:id+'.png',url:'data:image/png;base64,AAAA'});
const workflow=(statuses=['ready','ready'],revision=3)=>({
  projectId,revision,rounds:[{
    ...newDraft('cover'),count:2,id:'round-a',width:888,height:1184,selected:null,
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
function noReviewControls(view){
  assert.equal(view.container.querySelector('.si-review-control,.wb-image-opt,[aria-label="AI 审图说明"]'),null);
  assert.doesNotMatch(view.container.textContent,/AI 审图|成图审阅|不发送成图预览/);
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
  assert.match(invalidDraft({...draft,prompt:'一张海报 token=example'}),/密钥/);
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
      if(method==='social-image-config')return config();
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
    draft:{...newDraft(),refs:[{file:{name:'test.jpg'},width:1200,height:1600}]}};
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
  await assert.rejects(submitImageAction({api:{call:async method=>method==='social-image-config'?config():calls.push(method)},session:imageSession(projectId),
    selectProject:async()=>({projectId:'other'}),active:()=>true,progress(){},draft:newDraft('cover'),revision:1}),
    /project_state_changed/);
  assert.deepEqual(calls,['projects']);
});

test('new creation switches scenes, builds a prompt with uploads and three look categories, and submits once',async t=>{
  const requests=[],uploads=[],opened=[];
  globalThis.Image=class{naturalWidth=1600;naturalHeight=900;async decode(){}};
  t.after(()=>{delete globalThis.Image;});
  t.mock.method(api,'call',async(method,body)=>{
    if(method==='social-image-config')return config();
    if(method==='projects')return {state:binding};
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
  noReviewControls(view);
  const back=view.getByRole('link',{name:'返回'});
  assert.equal(back.getAttribute('href'),'#/work/new/social');
  assert.equal(view.container.querySelector('a,button,input,textarea'),back);
  assert.ok(back.querySelector('svg[aria-hidden=true]'));
  const prompt=view.getByRole('textbox',{name:'图片描述'});
  assert.equal(prompt.placeholder,'上传参考图、输入文字或 @ 主体，描述你想生成的图片。');
  assert.equal(view.getByRole('button',{name:'生成图片'}).disabled,true);
  await click(view,'换一组');
  await click(view,'试一试插画头像');
  assert.match(prompt.value,/旧书店/);
  assert.equal(view.getByRole('link',{name:'返回'}),back);
  assert.deepEqual([...view.container.querySelectorAll('a[href="#/work/new/social"]')],[back]);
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
  assert.match(view.container.querySelector('.si-analysis-note').textContent,/所选图片的预览发给当前模型/);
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
  assert.equal(view.queryByRole('button',{name:'2.35:1'}),null);
  await click(view,'1K 1536 × 864 px');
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
  assert.equal(request.allowVision,true);
  assert.equal(request.allowReview,false);
  assert.deepEqual(request.expectedProject,binding);
  assert.equal(request.revision,0);
  assert.equal(request.prompt,'文字为「春天」 @图2 ');
  assert.deepEqual([request.count,request.ratio,request.quality,request.camera,request.tone,request.style],[1,'16:9','1K',1,2,2]);
});


test('a disconnected Spark account keeps the cover draft and creates no empty project',async t=>{
  const calls=[];
  t.mock.method(api,'call',async method=>{calls.push(method);return {configured:false};});
  const view=await mount(SocialImageStudio,{mode:'cover',selectProject});
  noReviewControls(view);
  assert.equal(toolValue(view,'scene'),'旅行笔记封面');
  assert.equal(ratioText(view),'3:4 · 2K · 1536×2048');
  noRequestSummary(view);
  assert.equal(view.getByRole('link',{name:'返回'}).getAttribute('href'),'#/work/new/social');
  const prompt=view.getByRole('textbox').value;
  await click(view,'生成图片');
  assert.deepEqual(calls,['social-image-config']);
  assert.match(view.container.querySelector('.si-connection').textContent,/未连接/);
  assert.ok(view.getByRole('button',{name:'刷新连接'}));
  assert.equal(view.queryByRole('alert'),null);
  assert.equal(view.getByRole('textbox').value,prompt);
});

function mockProject(t,handler,capabilities=config()){
  const requests=[],downloads=[],files=[];
  let revoked=false;
  t.mock.method(api,'call',async(method,body)=>{
    if(method==='social-image-config')return capabilities;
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

test('only a viewable text-removal result asks for review, without scheduling another action',async t=>{
  const {requests}=mockProject(t,()=>{throw Error('unexpected action');});
  const cases=[
    ['remove',['running','pending'],'去除文字'],
    ['remove',['failed','cancelled'],'去除文字'],
    ['remove',['unknown','failed'],'去除文字'],
    ['remove',['failed','ready'],'去字效果请核对'],
    ['remove',['ready','ready'],'去字效果请核对'],
    ['none',['ready'],'无文字'],
    ['preserve',['ready'],'保留文字'],
    ['add',['ready'],'添加文字'],
  ];
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  for(const [i,[textMode,statuses,label]] of cases.entries()){
    const saved=workflow(statuses,i+1);
    Object.assign(saved.rounds[0],{intent:'edit',textMode,count:statuses.length});
    await updateProject(view,{read:read(saved)});
    const meta=view.container.querySelector('.si-meta').textContent.split(' · ');
    assert.ok(meta.includes(label),meta.join(' · '));
    assert.equal(meta.includes('去字效果请核对'),label==='去字效果请核对');
    assert.equal(requests.length,0);
  }
});

test('stop waiting, recover unknown by original task, retry only the cancelled candidate',async t=>{
  const {requests}=mockProject(t,body=>{
    const results={stop:['unknown','cancelled'],recover:['ready','cancelled'],retry:['ready','running']};
    const w=workflow(results[body.action],body.revision+1);
    w.rounds[0].allowReview=true;
    return w;
  });
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(workflow(['running','pending']))});
  assert.equal(view.getByRole('button',{name:'再来一组'}).disabled,true);
  await click(view,'停止等待');
  assert.equal(view.getByRole('button',{name:'再来一组'}).disabled,true);
  assert.equal(view.queryByRole('button',{name:'重试第 1 张'}),null);
  await click(view,'取回结果');
  noReviewControls(view);
  await click(view,'重试第 2 张');
  assert.deepEqual(requests.map(r=>r.allowReview),[undefined,undefined,false]);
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
  assert.equal(view.queryByRole('link',{name:'返回'}),null);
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
    if(method==='social-image-config')return config();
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


const removeText='帮我将图片里的文字删掉';
const typePrompt=(view,value)=>act(async()=>fireEvent.change(view.getByRole('textbox'),{target:{value}}));

function analysisWorkflow(state='failed',revision=10,patch={}){
  const w=workflow([],revision),r=w.rounds[0];
  const failed=state==='failed';
  Object.assign(r,{count:1,allowReview:true,prompt:'在图1里加一句表达清爽的广告语',refs:[file(8)],report:{
    state,attempted:true,model:'Astra 测试模型',executionModel:'minimax-h3-image',
    stage:failed?'读取参考图':'核对修改范围',reason:failed?'只读取了部分画面。':'',
    canDirect:failed,direct:false,summary:'给产品图加一句广告语',visible:'蓝色瓶身和天空',
    roles:['图 1 提供产品'],changes:'在留白处添加手写字',keep:'瓶身标签与构图',
    creative:'画面上方留白',copy:failed?'':'清爽一夏',prompts:[failed?'添加一行清爽广告语':'在上方写「清爽一夏」'],...patch,
  }});
  if(state==='submitted')r.candidates=[{index:0,status:'ready',file:file(9),dispatch:'submitted',prompt:'已发送的最终指令'}];
  return w;
}

test('retry analyzes the saved references only; a separate confirmation submits the reviewed plan',async t=>{
  const service=mockProject(t,body=>analysisWorkflow(body.action==='reanalyze'?'planned':'submitted',body.revision+1));
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(analysisWorkflow())});
  const plan=()=>view.container.querySelector('.si-plan');
  noReviewControls(view);
  assert.match(plan().textContent,/分析未通过.*尚未提交生成.*只读取了部分画面/);
  assert.ok(view.queryByRole('button',{name:'再来一组'})===null);
  assert.ok(!view.container.querySelector('.si-grid'));
  assert.match(plan().textContent,/重试只分析本轮要求.*所选图片的预览发给当前模型分析/);
  await typePrompt(view,'下一轮想做一张贺卡');
  await click(view,'重试分析');
  assert.equal(service.requests.length,1);
  assert.equal(service.requests[0].action,'reanalyze');
  assert.equal(service.requests[0].roundId,'round-a');
  assert.equal(service.requests[0].allowVision,true);
  assert.equal(service.requests[0].prompt,undefined);
  assert.equal(plan().querySelector('details').open,true);
  assert.match(plan().textContent,/已发起.*Astra 测试模型.*核对修改范围.*产品图.*蓝色瓶身.*图 1 提供产品.*添加手写字.*标签与构图.*上方留白.*清爽一夏.*minimax-h3-image/);
  assert.match(plan().textContent,/拟用提示词，未发送.*在上方写「清爽一夏」/);
  assert.doesNotMatch(plan().textContent,/已发送/);
  assert.equal(view.queryByRole('button',{name:'直接生成'}),null);
  assert.equal(view.getByRole('textbox').value,'下一轮想做一张贺卡');
  noReviewControls(view);
  await click(view,'确认方案并生成');
  assert.deepEqual(service.requests.map(r=>[r.action,r.revision]),[['reanalyze',10],['confirmPlan',11]]);
  assert.deepEqual(service.requests.map(r=>r.allowReview),[false,false]);
  assert.match(plan().textContent,/图 1 · 已发送.*已发送的最终指令/);
  assert.doesNotMatch(plan().textContent,/拟用提示词|在上方写「清爽一夏」/);
  assert.equal(view.getByRole('textbox').value,'下一轮想做一张贺卡');
});

for(const code of ['conflict','unchanged'])test('a legacy '+code+' result is historical and never resubmits without confirmation',async t=>{
  const saved=analysisWorkflow('failed',10,{code,reason:'旧记录中的原因。'});
  const prompt='在左上角添加广告语「清爽怡人」。不重复绘制。保留罐身原有的「柚子」字样。';
  const {requests}=mockProject(t,body=>{
    const w=analysisWorkflow(body.action==='reanalyze'?'planned':'submitted',body.revision+1,
      {copy:'清爽怡人',prompts:[prompt]});
    if(body.action==='confirmPlan')w.rounds[0].candidates[0].prompt=prompt;
    return w;
  });
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(saved)});
  const details=()=>view.container.querySelector('.si-plan').textContent;
  assert.match(details(),/上次分析未通过旧版校验。旧记录中的原因/);
  assert.equal(requests.length,0);
  await click(view,'重试分析');
  assert.deepEqual(requests.map(r=>[r.action,r.roundId,r.allowVision]),[['reanalyze','round-a',true]]);
  assert.doesNotMatch(details(),/旧版校验|已发送/);
  assert.ok(details().includes('拟用提示词，未发送'+prompt));
  await click(view,'确认方案并生成');
  assert.deepEqual(requests.map(r=>r.action),['reanalyze','confirmPlan']);
  assert.ok(details().includes('已发送'+prompt));
});

test('direct generation displays exact prompts and needs a second confirmation tied to the latest revision',async t=>{
  const {requests}=mockProject(t,body=>analysisWorkflow('submitted',body.revision+1,{direct:true,reason:'未能读取参考图。'}));
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(analysisWorkflow())});
  await click(view,'直接生成');
  const check=view.getByRole('group',{name:'核对直接生成'});
  noReviewControls(view);
  assert.match(check.textContent,/可能产生费用.*拟用提示词，未发送.*添加一行清爽广告语/);
  await click(view,'取消');
  assert.equal(requests.length,0);
  await click(view,'直接生成');
  await updateProject(view,{read:read(analysisWorkflow('failed',11))});
  assert.equal(view.queryByRole('button',{name:'确认直接生成'}),null);
  await click(view,'直接生成');
  assert.equal(requests.length,0);
  await click(view,'确认直接生成');
  assert.equal(requests.length,1);
  const [{action,confirmed,roundId,revision,allowVision}]=requests;
  assert.equal(requests[0].allowReview,false);
  assert.deepEqual({action,confirmed,roundId,revision,allowVision},{action:'direct',confirmed:true,roundId:'round-a',revision:11,allowVision:undefined});
  assert.match(view.container.querySelector('.si-plan').textContent,/已确认跳过分析.*未能读取参考图/);
});

test('no direct bypass for blocked analysis, text-only retry does not authorize images and duplicate clicks share a turn',async t=>{
  const w=analysisWorkflow('failed',3,{attempted:false,canDirect:false,reason:'没有启用分析模型。',prompts:[]});
  Object.assign(w.rounds[0],{refs:[],prompt:'低饱和度的远山'});
  const waiter=Promise.withResolvers();
  const {requests}=mockProject(t,()=>waiter.promise);
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(w)});
  assert.match(view.container.querySelector('.si-plan').textContent,/未发起/);
  assert.equal(view.queryByRole('button',{name:'直接生成'}),null);
  const retry=view.getByRole('button',{name:'重试分析'});
  await act(async()=>{fireEvent.click(retry);fireEvent.click(retry);});
  assert.equal(retry.disabled,true);
  assert.equal(requests.length,1);
  assert.equal(requests[0].action,'reanalyze');
  assert.equal(requests[0].allowVision,undefined);
  await act(async()=>waiter.resolve({...w,revision:4}));
});

test('unconfirmed, queued and unsent prompts are distinct from sent prompts and unknown legacy data',async t=>{
  const {requests}=mockProject(t,()=>{throw Error('unexpected action');});
  const w=workflow(['ready']);
  w.rounds[0].analysis='fallback';
  const prior=analysisWorkflow('failed').rounds[0];
  w.rounds.push({...prior,id:'earlier'});
  const submitted=analysisWorkflow('submitted').rounds[0];
  for(const [index,dispatch] of ['unconfirmed','pending','not_sent'].entries()){
    w.rounds.push({...submitted,id:'s-'+index,candidates:[{index:0,dispatch,status:['unknown','pending','cancelled'][index],prompt:'指令'+index}]});
  }
  w.rounds.push({...prior,id:'latest'});
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(w)});
  const cards=[...view.container.querySelectorAll('.si-plan')];
  assert.match(cards[0].textContent,/未保存原因.*发送状态未记录.*未保存提示词/);
  assert.doesNotMatch(cards[1].textContent,/重试分析|直接生成/);
  for(const [i,label] of ['发送待核对','排队中，尚未发送','未发送'].entries()){
    assert.ok(cards[i+2].textContent.includes(label+'指令'+i));
    assert.doesNotMatch(cards[i+2].textContent,/已发送/);
  }
  assert.ok(view.getByRole('button',{name:'直接生成'}).disabled);
  assert.equal(requests.length,0);
});

test('project switch during retry cannot select the old project or send an analysis action',async t=>{
  const state=Promise.withResolvers(),actions=[],select=t.mock.fn(selectProject);
  t.mock.method(api,'call',async(method,body)=>{
    if(method==='social-image-config')return config();
    if(method==='social-image-media')return media(body.id);
    if(method==='projects')return state.promise;
    actions.push(body);throw Error('unexpected action');
  });
  const view=await mount(SocialImageProject,{projectId,selectProject:select,read:read(analysisWorkflow())});
  await click(view,'重试分析');
  await updateProject(view,{projectId:'other',read:read(null)});
  await act(async()=>state.resolve({state:binding}));
  assert.equal(select.mock.callCount(),0);
  assert.equal(actions.length,0);
  assert.equal(view.container.querySelector('.si-plan'),null);
});

test('only image planning gets the longer web deadline. Lost results do not assert cancellation or change the action id',async t=>{
  const client=Object.assign(Object.create(api),{csrf:'mock'}),timeouts=[],calls=[];
  const raw='not-for-display';
  t.mock.method(AbortSignal,'timeout',ms=>{timeouts.push(ms);return new AbortController().signal;});
  t.mock.method(globalThis,'fetch',async(url,{body})=>{
    const request=JSON.parse(body);
    calls.push(request);
    if(request.action==='generate'&&calls.length===2)return {ok:true,json:async()=>({workflow:workflow()})};
    if(request.action==='reanalyze')return {ok:true,json:async()=>{throw new DOMException(raw,'TimeoutError');}};
    if(request.action==='confirmPlan')throw Error(raw);
    throw new DOMException(raw,'TimeoutError');
  });
  const session=imageSession(projectId);
  const send=()=>submitImageAction({session,api:{call:(method,body)=>method==='projects'?{state:binding}:method==='social-image-config'?config():client.call(method,body)},
    selectProject,revision:0,draft:newDraft('cover'),active:()=>true,progress(){}});
  const safe=error=>{
    assert.equal(error.code,'social_image_wait_timeout');
    assert.match(error.message,/超时.*核对/);
    assert.doesNotMatch(error.message,/已取消|未提交|not-for-display/);
    return true;
  };
  await assert.rejects(send(),safe);
  await send();
  assert.ok(calls[0].actionId);
  assert.equal(calls[0].actionId,calls[1].actionId);
  await assert.rejects(client.call('social-image-action',{action:'reanalyze'}),safe);
  await assert.rejects(client.call('social-image-action',{action:'confirmPlan'}),{code:'network'});
  await assert.rejects(client.call('social-image-state',{projectId}),{code:'network'});
  assert.deepEqual(timeouts,[185000,185000,185000,30000,30000]);
});

test('analysis timing distinguishes model invocation from entering analysis, with no inferred dispatch for legacy reports',async t=>{
  mockProject(t,()=>assert.fail('view only'));
  const startedAt=Date.now()-120500;
  const timing={startedAt,elapsedMs:120017,requestStartedAt:startedAt+17,requestElapsedMs:120000};
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(analysisWorkflow('failed',10,
    {timing,code:'timeout',reason:'等待模型分析超时。'}))});
  const details=()=>view.container.querySelector('.si-plan dl').textContent;
  assert.match(details(),/分析开始.*\d+:\d+.*分析耗时120.02 秒.*模型调用.*\d+:\d+.*调用耗时120.00 秒/);
  assert.doesNotMatch(details(),/已发送|已收到/);
  await updateProject(view,{read:read(analysisWorkflow('failed',11,
    {timing:{startedAt,elapsedMs:91},code:'cancelled',reason:'已停止分析。',canDirect:false,attempted:false}))});
  assert.match(view.container.querySelector('.si-plan').textContent,/分析已取消.*尚未提交生成/);
  assert.match(details(),/模型调用未确认调用/);
  assert.doesNotMatch(details(),/调用耗时|120.00/);
  assert.equal(view.queryByRole('button',{name:'直接生成'}),null);
  await updateProject(view,{read:read(analysisWorkflow('failed',12))});
  assert.match(details(),/旧版未记录调用时间/);
  assert.doesNotMatch(details(),/分析耗时|调用耗时|已发送/);
});

test('generation timing includes analysis and last-byte delivery across polling, suspension, project switches and remount',async t=>{
  const start=Date.now(),timers=new Map(),requests=[];
  const plan=Promise.withResolvers(),image=Promise.withResolvers();
  let now=start,serial=0,generationId;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'setInterval',(fn,ms)=>{
    assert.equal(ms,1000);
    timers.set(++serial,fn);
    return serial;
  });
  t.mock.method(globalThis,'clearInterval',id=>timers.delete(id));
  t.mock.method(api,'call',async (name,body)=>{
    requests.push(name);
    if(name==='social-image-config')return config();
    if(name==='projects'){now+=5000;return {state:binding};}
    if(name==='social-image-action'){generationId=body.actionId;return plan.promise;}
    if(name==='social-image-media')return image.promise;
    assert.fail(name);
  });
  const w=analysisWorkflow('submitted',2,{timing:{startedAt:start-95000,elapsedMs:12330}});
  const round=w.rounds[0];
  round.refs=[];
  round.createdAt=start-70000;
  let view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  await typePrompt(view,'清晨的绿叶与水珠');
  await act(async()=>fireEvent.keyDown(view.getByRole('textbox'),{key:'Enter',metaKey:true}));
  assert.match(view.container.querySelector('.si-progress').textContent,/生成中 · 已用 0 秒/);
  await act(async()=>{now+=12000;for(const tick of timers.values())tick();});
  assert.match(view.container.querySelector('.si-progress').textContent,/生成中 · 已用 12 秒/);
  round.generationId=generationId;
  round.candidates=[{status:'running',index:0,generationTiming:{startedAt:now},prompt:'绿叶与水珠'}];
  now+=1100;
  await act(async()=>plan.resolve({workflow:w}));
  const props={projectId,selectProject,read:read(w)};
  const summary=()=>view.container.querySelector('.si-plan summary');
  assert.equal(summary().parentElement.open,false);
  assert.equal(summary().textContent,'生成中 · 已用 13 秒');
  assert.equal(timers.size,1);
  const runningTimer=serial;
  const before=[...requests];
  await act(async()=>{now+=1000;timers.get(runningTimer)();});
  assert.equal(view.getByRole('timer').textContent,'已用 14 秒');
  fireEvent.click(summary());
  assert.match(view.container.querySelector('.si-plan dl').textContent,/分析耗时12.33 秒/);
  assert.match(view.container.querySelector('.si-plan-prompt').textContent,/绿叶与水珠/);
  await updateProject(view,{read:read(structuredClone(w))});
  assert.equal(serial,runningTimer);
  assert.equal(summary().parentElement.open,true);
  await act(async()=>{now+=41000;document.dispatchEvent(new window.Event('visibilitychange'));});
  assert.match(summary().textContent,/已用 55 秒/);
  assert.deepEqual(requests,before);
  await updateProject(view,{read:{...read(w),error:'offline'}});
  assert.match(summary().textContent,/等待同步/);
  assert.equal(timers.size,0);
  await updateProject(view,{projectId:'another',read:read(null)});
  assert.equal(timers.size,0);
  now+=4000;
  await updateProject(view,props);
  assert.match(summary().textContent,/已用 59 秒/);
  assert.equal(timers.size,1);
  view.unmount();
  assert.equal(timers.size,0);
  now+=10000;
  view=await mount(SocialImageProject,props);
  assert.match(summary().textContent,/已用 69 秒/);
  assert.equal(timers.size,1);
  const done=structuredClone(w);
  done.revision++;
  Object.assign(done.rounds[0].candidates[0],{status:'ready',file:file(0),visualReview:{status:'pending'},
    generationTiming:{startedAt:start+17000,finishedAt:now+1000}});
  now+=4000;
  await updateProject(view,{read:read(done)});
  await act(async()=>{now+=2000;window.dispatchEvent(new window.Event('pageshow'));});
  assert.equal(summary().textContent,'生成中 · 已用 75 秒');
  await act(async()=>{now+=3200;image.resolve(media('result'));});
  assert.equal(summary().textContent,'生成完成 · 用时 78 秒');
  assert.equal(timers.size,0);
  assert.equal(requests.filter(name=>name==='social-image-media').length,1);
  now+=60000;
  delete done.rounds[0].candidates[0].visualReview;
  await updateProject(view,{read:read(done)});
  assert.equal(summary().textContent,'生成完成 · 用时 78 秒');
  view.unmount();
  view=await mount(SocialImageProject,{...props,read:read(done)});
  assert.equal(summary().textContent,'生成完成 · 用时 78 秒');
  assert.equal(requests.filter(name=>name==='social-image-action').length,1);
  assert.equal(timers.size,0);
});

test('one client interval spans both sequential candidates and a retry starts a new one for its own slot',async t=>{
  const start=Date.now()-100000;
  let now=start;
  t.mock.method(Date,'now',()=>now);
  const w=workflow(['ready','pending']);
  const r=w.rounds[0];
  const {requests,files}=mockProject(t,body=>{
    r.generationId=body.actionId;
    if(body.action==='retry'){
      r.retryIndex=1;
      b.status='running';
      b.generationTiming={startedAt:now+300};
      now+=1800;
    }else now+=21000;
    w.revision++;
    return structuredClone(w);
  });
  r.report={state:'submitted',timing:{elapsedMs:12330}};
  const [a,b]=r.candidates;
  a.generationTiming={startedAt:start,finishedAt:start+8750};
  a.visualReview={status:'pending'};
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  await typePrompt(view,'春天的森林');
  await click(view,'生成张数');
  await click(view,'2 张');
  await click(view,'生成图片');
  assert.equal(requests[0].count,2);
  const refresh=()=>updateProject(view,{read:read(structuredClone(w))});
  const summary=()=>view.container.querySelector('.si-plan summary').textContent;
  assert.equal(summary(),'生成中 · 已用 21 秒');
  delete a.visualReview;
  now+=45000;
  b.status='running';
  b.generationTiming={startedAt:now-5250};
  await refresh();
  await act(async()=>window.dispatchEvent(new window.Event('pageshow')));
  assert.equal(summary(),'生成中 · 已用 66 秒');
  b.generationTiming.finishedAt=now;
  b.status='failed';
  await refresh();
  assert.equal(summary(),'部分生成失败');
  assert.equal(view.queryByRole('timer'),null);
  now+=300000;
  await click(view,'重试第 2 张');
  assert.notEqual(requests[0].actionId,requests[1].actionId);
  assert.match(summary(),/第 2 张重试 · 生成中 · 已用 1 秒/);
  b.status='ready';b.file=file(1);
  b.generationTiming.finishedAt=now+600;
  now+=10000;
  await refresh();
  assert.equal(summary(),'第 2 张重试 · 生成完成 · 用时 11 秒');
  assert.deepEqual(requests.map(r=>r.action),['generate','retry']);
  assert.deepEqual(files.map(f=>f.id),['photo-0','photo-1']);
  assert.equal(view.queryByRole('timer'),null);
});

test('the last response while away belongs to the original request, not the next project or its repaint',async t=>{
  let now=Date.now(),sends=0;
  t.mock.method(Date,'now',()=>now);
  const w=workflow(),r=w.rounds[0],reads=[];
  r.refs=[file(8)];
  const deferred=[Promise.withResolvers(),Promise.withResolvers()];
  t.mock.method(api,'call',async (name,body)=>{
    if(name==='social-image-config')return config();
    if(name==='projects')return {state:binding};
    if(name==='social-image-media'){
      if(body.projectId!==projectId||body.id==='photo-8')return media(body.id);
      reads.push(body.id);
      return reads.length<=2?deferred[Number(body.id.at(-1))].promise:media(body.id);
    }
    assert.equal(name,'social-image-action');
    sends++;
    r.generationId=body.actionId;
    now+=24000;
    return {workflow:w};
  });
  const props={projectId,selectProject,read:read(null)};
  const view=await mount(SocialImageProject,props);
  const summary=()=>view.container.querySelector('.si-plan summary').textContent;
  await typePrompt(view,'一片云');
  await click(view,'生成张数');
  await click(view,'2 张');
  await click(view,'生成图片');
  assert.equal(summary(),'生成中 · 已用 24 秒');
  await act(async()=>{now+=2000;deferred[0].resolve(media('photo-0'));});
  assert.match(summary(),/^生成中/);
  const other={...structuredClone(w),projectId:'different'};
  await updateProject(view,{projectId:'different',read:read(other)});
  assert.equal(summary(),'生成完成');
  await act(async()=>{now+=3000;deferred[1].resolve(media('photo-1'));});
  assert.equal(summary(),'生成完成');
  now+=180000;
  await updateProject(view,{read:read(w)});
  assert.equal(summary(),'生成完成 · 用时 29 秒');
  assert.equal(sends,1);
  assert.deepEqual(reads,['photo-0','photo-1','photo-0','photo-1']);
});

test('a failed transfer stops the clock, only the missing slot is read again, and neither reference previews nor zoom count',async t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const w=workflow(),r=w.rounds[0],requests=[],files=[];
  const left=Promise.withResolvers(),right=Promise.withResolvers();
  r.refs=[file(8)];
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='social-image-config')return config();
    if(name==='projects')return {state:binding};
    if(name==='social-image-media'){
      files.push(body.id);
      if(files.length===2)return left.promise;
      if(files.length===3)return right.promise;
      return media(body.id);
    }
    assert.equal(name,'social-image-action');
    requests.push(body);
    r.generationId=body.actionId;
    return {workflow:w};
  });
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  const summary=()=>view.container.querySelector('.si-plan summary').textContent;
  await typePrompt(view,'一片云');
  await click(view,'生成张数');
  await click(view,'2 张');
  await click(view,'生成图片');
  assert.deepEqual(files,['photo-8','photo-0','photo-1']);
  await click(view,'放大第 1 张');
  await click(view,'关闭');
  await act(async()=>{now+=18000;right.resolve(media('photo-1'));});
  assert.match(summary(),/^生成中/);
  await act(async()=>{now+=5000;left.reject(Error('network'));});
  assert.equal(summary(),'图片读取失败');
  assert.equal(view.queryByRole('timer'),null);
  now+=15000;
  await click(view,'重新读取图片');
  assert.equal(summary(),'生成完成 · 用时 38 秒');
  assert.equal(requests.length,1);
  assert.deepEqual(files,['photo-8','photo-0','photo-1','photo-0','photo-0']);
});

test('a matching result poll can finish while an inspiration submission is still waiting for its reply',async t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const receipt=Promise.withResolvers();
  const {requests,files}=mockProject(t,()=>receipt.promise);
  const old=workflow(['ready']);
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(old)});
  await click(view,'新建图片');
  await typePrompt(view,'落日下的城市天际线');
  await click(view,'生成图片');
  now+=19300;
  const polled=structuredClone(old);
  polled.revision+=2;
  polled.rounds.push({...old.rounds[0],id:'next',generationId:requests[0].actionId,
    candidates:[{status:'ready',index:0,file:file(4)}]});
  await updateProject(view,{read:read(polled)});
  const summary=()=>view.container.querySelector('.si-round:last-child .si-plan summary').textContent;
  assert.equal(summary(),'生成完成 · 用时 19 秒');
  assert.equal(view.queryByRole('timer'),null);
  now+=60000;
  await act(async()=>receipt.reject(Error('social_image_wait_lost')));
  assert.equal(summary(),'生成完成 · 用时 19 秒');
  assert.equal(requests.length,1);
  assert.equal(files.filter(f=>f.id==='photo-4').length,1);
});

for(const mode of ['write','cover'])test(mode+' creation carries one client clock through navigation and a fresh app bundle',async t=>{
  let now=Date.now(),opened;
  t.mock.method(Date,'now',()=>now);
  const submit=Promise.withResolvers(),calls=[];
  const w=workflow(['running']),r=w.rounds[0];
  r.count=1;
  const service=async(method,body)=>{
    if(method==='social-image-config')return config();
    if(method==='project-action'){now+=57000;return {result:{id:projectId}};}
    if(method==='projects')return {state:binding};
    if(method==='social-image-state')return {workflow:mode==='cover'?w:null};
    if(method==='social-image-media')return media(body.id);
    assert.equal(method,'social-image-action');
    calls.push(body);
    r.generationId=body.actionId;
    return submit.promise;
  };
  t.mock.method(api,'call',service);
  const home=await mount(SocialImageStudio,{mode,selectProject,onCreated:id=>{opened=id;}});
  await typePrompt(home,'一棵松树和云海');
  await click(home,'生成图片');
  assert.equal(home.getByRole('timer').textContent,'已用 0 秒');
  assert.equal(!!home.queryByRole('button',{name:'取消分析'}),mode==='write');
  await act(async()=>{now+=12330;submit.resolve({workflow:w});});
  assert.equal(opened,projectId);
  home.unmount();
  const project=await mount(SocialImageProject,{projectId,selectProject,read:{loading:true}});
  assert.match(project.getByRole('status').textContent,/生成中 · 已用 12 秒/);
  now+=2000;
  await updateProject(project,{read:read(w)});
  assert.equal(project.getByRole('timer').textContent,'已用 14 秒');
  project.unmount();
  const reload=async n=>{
    const path=join(directory,mode+'-'+n+'.cjs');
    writeFileSync(path,bundle.outputFiles[0].text);
    const fresh=require(path);
    t.mock.method(fresh.api,'call',service);
    return mount(fresh.SocialImageProject,{projectId,selectProject,read:read(w)});
  };
  now+=10000;
  Object.assign(r.candidates[0],{status:'ready',file:file(3)});
  const after=await reload(1);
  assert.equal(after.container.querySelector('.si-plan summary').textContent,'生成完成 · 用时 24 秒');
  after.unmount();
  now+=90000;
  const again=await reload(2);
  assert.equal(again.container.querySelector('.si-plan summary').textContent,'生成完成 · 用时 24 秒');
  assert.equal(calls.length,1);
  assert.doesNotMatch(window.sessionStorage.getItem('opennova.social-image.delivery.v1'),/一棵松树|base64|\.png/);
});

for(const action of ['direct','confirmPlan'])test(action+' starts after the user decision, even while authorization is pending',async t=>{
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const response=Promise.withResolvers(),w=analysisWorkflow('submitted',11);
  const {requests}=mockProject(t,body=>{
    w.rounds[0].generationId=body.actionId;
    return response.promise;
  });
  const draft=analysisWorkflow(action==='direct'?'failed':'planned',10,{timing:{startedAt:now-12330,elapsedMs:12330}});
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(draft)});
  if(action==='direct')await click(view,'直接生成');
  assert.equal(view.queryByRole('timer'),null);
  now+=240000;
  await click(view,action==='direct'?'确认直接生成':'确认方案并生成');
  assert.equal(view.getByRole('timer').textContent,'已用 0 秒');
  await act(async()=>{now+=6300;response.resolve(w);});
  assert.equal(view.container.querySelector('.si-plan summary').textContent,'生成完成 · 用时 6 秒');
  assert.deepEqual(requests.map(r=>r.action),[action]);
});

test('generation timing never conflates pending, interrupted, lookup or old records with an active generation',async t=>{
  mockProject(t,()=>assert.fail('view only'));
  const start=Date.now()-360000;
  const w=workflow(['pending']);
  const r=w.rounds[0];
  r.createdAt=start;
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(w)});
  for(const [status,generationTiming,label] of [
    ['pending',undefined,'等待生成'],['running',undefined,'生成中'],['ready',undefined,'生成完成'],
    ['ready',{startedAt:start},'生成完成'],['ready',{startedAt:start,finishedAt:start-1},'生成完成'],
    ['running',{startedAt:start,finishedAt:start+5000,stopped:true},'已停止等待'],
    ['unknown',{startedAt:start,finishedAt:start+7000},'待核对'],
    ['running',{lookupOnly:true},'正在取回原图'],['ready',{lookupOnly:true},'已取回原图'],
    ['failed',{startedAt:start,finishedAt:start+9000},'生成失败'],
    ['cancelled',undefined,'已取消'],
  ]){
    r.candidates=[{index:0,status,generationTiming,createdAt:start,...status==='ready'&&{file:file(0)}}];
    await updateProject(view,{read:read(structuredClone(w))});
    assert.equal(view.container.querySelector('.si-plan summary').textContent,label);
    assert.equal(view.queryByRole('timer'),null);
  }
});

test('a first text creation polls only its own action, ticks locally and cancels once without restarting generation',async t=>{
  const originalWidth=window.innerWidth;
  window.innerWidth=390;
  document.documentElement.dataset.theme='dark';
  t.after(()=>{window.innerWidth=originalWidth;delete document.documentElement.dataset.theme;});
  const startedAt=Date.now()-38000,job=Promise.withResolvers(),cancel=Promise.withResolvers();
  let tick,now=startedAt+38000;
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'setInterval',(fn,ms)=>{assert.equal(ms,1000);tick=fn;return -1;});
  const requests=[],opened=[];
  t.mock.method(api,'call',async(method,body)=>{
    if(method==='social-image-config')return config();
    if(method==='projects')return {state:binding};
    if(method==='project-action')return {result:{id:projectId}};
    if(method==='social-image-state'){
      assert.deepEqual(body,{projectId});
      return {workflow:null,planning:{id:requests[0].actionId,projectId,startedAt,stage:'正在等待模型返回方案',elapsedMs:38000}};
    }
    assert.equal(method,'social-image-action');
    requests.push(body);
    return body.action==='cancelAnalysis'?cancel.promise:job.promise;
  });
  const view=await mount(SocialImageStudio,{mode:'write',selectProject,onCreated:id=>opened.push(id)});
  const prompt='给柚子气泡水做一张夏日海报。易拉罐悬在空中，周围是新鲜柚子切片、绿叶和透明气泡，清爽明亮。';
  await typePrompt(view,prompt);
  await click(view,'生成图片');
  const status=view.getByRole('group',{name:'图片分析进度'});
  assert.equal(view.getByRole('link',{name:'返回'}).getAttribute('aria-disabled'),'true');
  assert.equal(view.container.querySelector('a[href="#/work/new/social"]'),null);
  assert.match(status.textContent,/正在等待模型返回方案.*生成中 · 已用 0 秒/);
  await act(async()=>{now+=2000;tick();});
  assert.equal(within(status).getByRole('timer').textContent,'已用 2 秒');
  assert.equal(requests[0].prompt,prompt);
  const stop=within(status).getByRole('button',{name:'取消分析'});
  await act(async()=>{fireEvent.click(stop);fireEvent.click(stop);});
  assert.ok(stop.disabled);
  assert.deepEqual(requests[1],{action:'cancelAnalysis',projectId,planningId:requests[0].actionId});
  assert.equal(requests.length,2);
  await act(async()=>cancel.resolve({}));
  assert.match(status.textContent,/正在取消分析/);
  await act(async()=>job.resolve({workflow:analysisWorkflow('failed',1,{code:'cancelled',canDirect:false})}));
  assert.deepEqual(opened,[projectId]);
  assert.equal(view.getByRole('link',{name:'返回'}).getAttribute('href'),'#/work/new/social');
  assert.equal(view.queryByRole('timer'),null);
});

test('reopening a project follows the backend stage, blocks other actions and ignores cancellation updates after switching',async t=>{
  const now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const pending=Promise.withResolvers(),reload=t.mock.fn(),requests=[],select=t.mock.fn(selectProject);
  t.mock.method(api,'call',async(method,body)=>{
    if(method==='social-image-config')return config();
    if(method==='social-image-media')return media(body.id);
    requests.push(body);
    return pending.promise;
  });
  const planning={id:'old-plan',projectId,startedAt:Date.now()-45000,elapsedMs:45500,stage:'正在核对图片'};
  const readStage=stage=>({value:{workflow:analysisWorkflow(),planning:{...planning,stage}},reload});
  const view=await mount(SocialImageProject,{projectId,selectProject:select,read:readStage(planning.stage)});
  assert.match(view.container.querySelector('.si-progress').textContent,/正在核对图片.*已用 45 秒/);
  assert.ok(view.getByRole('button',{name:'重试分析'}).disabled);
  assert.ok(view.getByRole('button',{name:'直接生成'}).disabled);
  assert.ok(view.getByRole('textbox').closest('fieldset').disabled);
  await updateProject(view,{read:readStage('正在检查方案'),selectProject:select});
  assert.match(view.container.querySelector('.si-progress').textContent,/正在检查方案/);
  await click(view,'取消分析');
  await updateProject(view,{projectId:'project-b',read:{value:{workflow:null,planning},reload},selectProject:select});
  await act(async()=>pending.reject(Error('private-not-to-display')));
  assert.equal(view.queryByRole('button',{name:'取消分析'}),null);
  assert.doesNotMatch(view.container.textContent,/private|取消尚未确认/);
  assert.equal(select.mock.callCount(),0);
  assert.equal(reload.mock.callCount(),0);
  assert.deepEqual(requests,[{action:'cancelAnalysis',projectId,planningId:'old-plan'}]);
});

test('a slow visual retry retains both the source and current draft, late progress cannot revive the finished analysis',async t=>{
  const now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const job=Promise.withResolvers();
  const {requests}=mockProject(t,()=>job.promise);
  const old=analysisWorkflow(),r=old.rounds[0];
  r.prompt='帮我在图1里加一句广告语，类似心情气爽的意思';
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(old)});
  await typePrompt(view,'下一张做成蓝色');
  await click(view,'重试分析');
  const planning={projectId,id:requests[0].actionId,stage:'正在等待模型返回方案',startedAt:Date.now()-95000};
  await updateProject(view,{read:{value:{workflow:old,planning},reload(){}}});
  assert.match(view.container.querySelector('.si-progress').textContent,/已用 95 秒/);
  assert.match(view.container.querySelector('.si-plan').textContent,/正在重新分析.*上次结果.*上次分析与提示词/);
  assert.deepEqual(requests.map(r=>[r.action,r.allowVision,r.roundId]),[['reanalyze',true,r.id]]);
  assert.equal(view.getByRole('textbox').value,'下一张做成蓝色');
  const reviewed=analysisWorkflow('planned',11);
  reviewed.rounds[0].prompt=r.prompt;
  reviewed.rounds[0].report.priorFailures=[{timing:{startedAt:now-100000,elapsedMs:100000},reason:'上次读取失败。'}];
  await act(async()=>job.resolve(reviewed));
  assert.equal(view.queryByRole('timer'),null);
  assert.ok(!view.getByRole('button',{name:'确认方案并生成'}).disabled);
  assert.match(view.container.querySelector('.si-plan dl').textContent,/此前分析.*100.00 秒.*上次读取失败/);
  assert.equal(requests.length,1);
  assert.equal(view.getByRole('textbox').value,'下一张做成蓝色');
});

test('analysis history reopens without candidates, displays only actual references in order and can be edited',async t=>{
  const w=analysisWorkflow();
  const round=w.rounds[0];
  delete round.candidates;
  Object.assign(round,{refs:[file(0),file(1),file(2)],order:[1,0],prompt:'把 @图2 的风格用于 @图1'});
  const {requests,files}=mockProject(t,()=>w);
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(w)});
  assert.match(view.container.querySelector('.si-plan').textContent,/按顺序引用图2、图1/);
  assert.match(view.container.querySelector('.si-plan dl').textContent,/引用顺序图2、图1（方案按此顺序重新编号）/);
  assert.deepEqual(files.map(f=>f.id),['photo-1','photo-0']);
  assert.equal(view.container.querySelector('.si-grid'),null);
  await click(view,'重新编辑');
  assert.equal(view.getByRole('textbox').value,round.prompt);
  assert.equal(view.container.querySelectorAll('.si-ref').length,3);
  assert.match(view.container.querySelector('.si-analysis-note').textContent,/按顺序引用图2、图1.*当前模型分析/);
  assert.equal(requests.length,0);
});

test('two distinct historical roles bind both images, while a previous version follows its actual upload',async t=>{
  const w=workflow();
  w.rounds[0].selected=1;
  const {requests}=mockProject(t,()=>({...w,revision:4}));
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(w)});
  await typePrompt(view,'用图2的风格改图1');
  assert.match(view.getByRole('status').textContent,/自动关联第 1 组 · 图 1、第 1 组 · 图 2/);
  assert.deepEqual([...view.container.querySelectorAll('.si-ref img')].map(img=>img.alt),['photo-0.png','photo-1.png']);
  await click(view,'生成图片');
  assert.deepEqual(requests[0].refs,['photo-0','photo-1']);
  assert.equal(requests[0].allowVision,true);
  assert.equal(requests[0].prompt,'用图2的风格改图1');
  const earlier=workflow(['ready'],5);
  Object.assign(earlier.rounds[0],{refs:[file(8),file(9)],order:[1]});
  await updateProject(view,{read:read(earlier)});
  await typePrompt(view,'上一版只改衣服颜色');
  assert.match(view.getByRole('status').textContent,/上一版所用的上传图/);
  assert.equal(view.container.querySelector('.si-ref img').alt,'photo-9.png');
  await click(view,'生成图片');
  assert.deepEqual(requests[1].refs,['photo-9']);
});

test('an unavailable bare 图2 cannot send a single upload; a bound historical candidate 2 can',async t=>{
  const w=workflow(),{requests}=mockProject(t,()=>({...w,revision:4}));
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(w)});
  globalThis.Image=class{naturalWidth=1600;naturalHeight=900;async decode(){}};
  t.after(()=>{delete globalThis.Image;});
  const uploads=t.mock.method(api,'uploadProjectAsset',async()=>({reference:{id:'unused'}}));
  await act(async()=>fireEvent.change(view.container.querySelector('input[type=file]'),
    {target:{files:[new File(['mock'],'solo.jpg',{type:'image/jpeg'})]}}));
  await typePrompt(view,'把图2背景改成白色');
  assert.match(view.getByRole('alert').textContent,/图号与所选图片不符/);
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  await act(async()=>fireEvent.keyDown(view.getByRole('textbox'),{key:'Enter',metaKey:true}));
  assert.equal(uploads.mock.callCount(),0);
  assert.equal(requests.length,0);
  await click(view,'移除参考图 1');
  await click(view,'恢复自动关联');
  await click(view,'生成图片');
  assert.deepEqual(requests[0].refs,['photo-1']);
  assert.equal(requests[0].allowVision,true);
});

test('a lone portrait is attached while editing, but typing a fresh idea or clearing the prompt drops it',async t=>{
  const saved=workflow(['ready']);
  Object.assign(saved.rounds[0],{frame:'9:16',ratio:'auto',quality:'2K',intent:'create',textMode:'none'});
  const {requests}=mockProject(t,()=>({...saved,revision:4}));
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(saved)});
  assert.match(view.container.querySelector('.si-meta').textContent,/第 1 组 · 全新创作.*无文字/);
  await typePrompt(view,'将上面文字去掉');
  assert.match(view.getByRole('status').textContent,/本轮引用.*自动关联第 1 组 · 图 1/);
  assert.match(view.container.querySelector('.si-analysis-note').textContent,/当前模型分析/);
  assert.equal(view.container.querySelector('.si-ref img').alt,'photo-0.png');
  assert.equal(toolValue(view,'count'),'1 张');
  assert.match(ratioText(view),/3:4.*960×1280/);
  await typePrompt(view,'');
  assert.equal(view.container.querySelector('.si-ref'),null);
  assert.equal(view.container.querySelector('.si-analysis-note'),null);
  await typePrompt(view,'将上面文字去掉');
  await typePrompt(view,'再帮我画一组雪山风景');
  assert.equal(view.container.querySelector('.si-ref'),null);
  assert.equal(toolValue(view,'count'),'1 张');
  await click(view,'生成图片');
  assert.equal(requests.length,1);
  assert.deepEqual(requests[0].refs,[]);
  assert.equal(requests[0].count,1);
});

test('ambiguous edit displays choices and blocks both submit paths until a specific image is chosen',async t=>{
  const {requests}=mockProject(t,()=>workflow(undefined,4));
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(workflow())});
  await typePrompt(view,removeText);
  const submit=view.getByRole('button',{name:'生成图片'});
  assert.ok(submit.disabled);
  const choices=within(view.getByRole('group',{name:'选择要修改的图片'}));
  assert.equal(choices.getAllByRole('button').length,2);
  fireEvent.click(submit);
  fireEvent.keyDown(view.getByRole('textbox'),{key:'Enter',metaKey:true});
  assert.equal(requests.length,0);
  await click(choices,'修改第 1 组 · 图 2');
  assert.equal(view.getByRole('textbox').value,removeText);
  assert.ok(!submit.disabled);
  assert.match(view.getByRole('status').textContent,/已关联第 1 组 · 图 2/);
  await click(view,'生成图片');
  assert.equal(requests.length,1);
  assert.deepEqual(requests[0].refs,['photo-1']);
  assert.equal(requests[0].prompt,removeText);
  assert.equal(requests[0].count,1);
  assert.equal(view.getByRole('textbox').value,'');
});

test('an explicit old group and index override the latest selection and preserve user-chosen settings',async t=>{
  const prior=workflow();
  prior.rounds.push({...prior.rounds[0],id:'b',selected:1,
    candidates:prior.rounds[0].candidates.map(c=>({...c,file:file(c.index+8)}))});
  const {requests}=mockProject(t,()=>({...prior,revision:4}));
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(prior)});
  await typePrompt(view,'把上面的文字去掉');
  assert.match(view.getByRole('status').textContent,/自动关联第 2 组 · 图 2/);
  await click(view,'生成张数');
  await click(view,'2 张');
  await click(view,'比例与清晰度');
  assert.equal(view.queryByRole('button',{name:'1:1'}),null);
  assert.match(view.container.querySelector('.si-menu-ratio').textContent,/匹配原图比例3:4原生尺寸2K 1536 × 2048 px/);
  assert.ok(!view.getByRole('button',{name:'1K 960 × 1280 px'}).disabled);
  await click(view,'2K 1536 × 2048 px');
  await typePrompt(view,'把第一组图1的文字去掉');
  assert.match(view.getByRole('status').textContent,/自动关联第 1 组 · 图 1/);
  await click(view,'生成图片');
  assert.deepEqual(requests[0].refs,['photo-0']);
  assert.equal(requests[0].allowVision,true);
  assert.deepEqual([requests[0].ratio,requests[0].quality,requests[0].count],['3:4','2K',2]);
});

test('manual detachment survives typing and project switches until explicit relink, new creations stay independent',async t=>{
  const saved=workflow(['ready']),drafts=new Map();
  const {requests}=mockProject(t,()=>({...saved,revision:4}));
  const props={projectId,selectProject,drafts,read:read(saved)};
  const view=await mount(SocialImageProject,props);
  await typePrompt(view,removeText);
  await click(view,'移除参考图 1');
  assert.equal(view.getByRole('textbox').value,removeText);
  assert.equal(view.container.querySelector('.si-ref'),null);
  await updateProject(view,{projectId:'other',drafts,read:read(null)});
  await updateProject(view,props);
  await typePrompt(view,'请把文字去掉');
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  assert.equal(view.container.querySelector('.si-ref'),null);
  await click(view,'恢复自动关联');
  assert.match(view.getByRole('status').textContent,/自动关联第 1 组/);
  await click(view,'移除参考图 1');
  await typePrompt(view,'一棵松树');
  await click(view,'生成图片');
  assert.equal(requests.length,1);
  assert.equal(requests[0].detached,true);
  assert.deepEqual(requests[0].refs,[]);
  assert.equal(requests[0].allowVision,undefined);
});

test('cold start requests an original before an edit and does not create an empty project',async t=>{
  const calls=[];
  t.mock.method(api,'call',async name=>name==='social-image-config'?config():calls.push(name));
  const view=await mount(SocialImageStudio,{mode:'write',selectProject});
  await typePrompt(view,removeText);
  assert.match(view.getByRole('status').textContent,/上传要修改的原图/);
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  await click(view,'生成图片');
  assert.deepEqual(calls,[]);
  await typePrompt(view,'国风人像写真，月白色衣衫，无文字');
  assert.ok(!view.getByRole('button',{name:'生成图片'}).disabled);
  await typePrompt(view,'');
});

for(const count of [1,2])test('planner requests confirmation of '+count+' visible choices before sending an inferred original',async t=>{
  const requests=[],saved=workflow(Array(count).fill('ready'));
  t.mock.method(api,'call',async(method,body)=>{
    if(method==='social-image-config')return config();
    if(method==='social-image-media')return media(body.id);
    if(method==='projects')return {state:binding};
    assert.equal(method,'social-image-action');
    requests.push(body);
    if(requests.length===1)return {workflow:saved,needsReference:true,
      choices:saved.rounds[0].candidates.map(c=>({group:1,index:c.index+1,file:c.file}))};
    return {workflow:workflow(undefined,4)};
  });
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(saved)});
  const prompt='想让裙摆看起来轻盈一些';
  await typePrompt(view,prompt);
  await click(view,'生成图片');
  assert.equal(requests.length,1);
  assert.deepEqual(requests[0].refs,[]);
  assert.equal(within(view.getByRole('group',{name:'选择要修改的图片'})).getAllByRole('button').length,count);
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  assert.equal(view.getByRole('textbox').value,prompt);
  await click(view,'修改第 1 组 · 图 1');
  assert.equal(requests.length,1);
  assert.equal(view.container.querySelector('.si-ref img').alt,'photo-0.png');
  await click(view,'生成图片');
  assert.equal(requests.length,2);
  assert.deepEqual(requests[1].refs,['photo-0']);
  assert.equal(requests[1].count,1);
  assert.equal(requests[1].prompt,prompt);
  assert.notEqual(requests[0].actionId,requests[1].actionId);
});

test('a lost edit reply and new polling result never silently replace the source in a retry',async t=>{
  const saved=workflow(['ready']);
  const {requests}=mockProject(t,()=>{throw Error('timeout');});
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(saved)});
  await typePrompt(view,removeText);
  await click(view,'生成图片');
  assert.equal(requests.length,1);
  const newer=workflow(['ready'],5);
  newer.rounds.push({...newer.rounds[0],id:'b',prompt:removeText,candidates:[{status:'ready',index:0,file:file(4)}]});
  await updateProject(view,{read:read(newer)});
  await click(view,'生成图片');
  assert.equal(requests.length,1);
  assert.ok(view.getByRole('alert').textContent.includes('未重复提交'));
  assert.equal(view.getByRole('textbox').value,removeText);
  assert.equal(view.container.querySelector('.si-ref img').alt,'photo-0.png');
});

test('re-edit and repeat restore a text-only creation without linking its result',async t=>{
  const saved=workflow(['ready']);
  saved.rounds[0].prompt='画一张国风人像';
  const {requests}=mockProject(t,body=>({...saved,revision:body.revision+1}));
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(saved)});
  await click(view,'重新编辑');
  await click(view,'再来一组');
  await click(view,'生成图片');
  assert.deepEqual(requests.map(r=>[r.detached,r.refs]),[[true,[]],[true,[]]]);
});

test('an unresolved @图 reference cannot silently pick a historical image, an explicit attachment takes priority',async t=>{
  const saved=workflow(['ready','ready']);
  saved.rounds[0].selected=0;
  const {requests}=mockProject(t,()=>({...saved,revision:4}));
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(saved)});
  await typePrompt(view,'删除 @图1 的文字');
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  assert.match(view.getByRole('alert').textContent,/找不到引用的参考图/);
  await typePrompt(view,removeText);
  await click(view,'放大第 2 张');
  await click(within(view.getByRole('dialog')),'用作参考');
  assert.equal(view.getByRole('textbox').value,removeText);
  await click(view,'生成图片');
  assert.deepEqual(requests[0].refs,['photo-1']);
});

for(const method of ['upload','paste','drop','mention'])test('an inferred original survives a new reference via '+method,async t=>{
  const saved=workflow(['ready']);
  Object.assign(saved.rounds[0],{frame:'9:16',ratio:'auto',quality:'2K'});
  Object.assign(saved.rounds[0].candidates[0].file,{width:864,height:1536});
  const {requests}=mockProject(t,()=>({...saved,revision:4}));
  globalThis.Image=class{naturalWidth=1600;naturalHeight=900;async decode(){}};
  t.after(()=>{delete globalThis.Image;});
  t.mock.method(api,'uploadProjectAsset',async()=>({reference:{id:'upload-2'}}));
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(saved)});
  const field=view.getByRole('textbox'),input=view.container.querySelector('input[type=file]');
  const files=[new File(['img'],'reference.jpg',{type:'image/jpeg'})];
  await typePrompt(view,'把上面的背景换成蓝天');
  assert.equal(view.container.querySelectorAll('.si-ref').length,1);
  if(method==='upload'){
    await click(view,'上传参考图');
    await act(async()=>fireEvent.change(input,{target:{files:Array(4).fill(files[0])}}));
    assert.match(view.getByRole('alert').textContent,/4 张/);
    assert.equal(view.container.querySelectorAll('.si-ref').length,1);
  }
  if(method==='mention'){
    await typePrompt(view,field.value+' 参考 @');
    await click(within(view.container.querySelector('.si-menu-mention')),'上传参考图');
  }
  await act(async()=>{
    if(method==='paste')fireEvent.paste(field,{clipboardData:{files}});
    else if(method==='drop')fireEvent.drop(field,{dataTransfer:{types:['Files'],files}});
    else fireEvent.change(input,{target:{files}});
  });
  assert.deepEqual([...view.container.querySelectorAll('.si-ref img')].map(img=>img.alt),['photo-0.png','reference.jpg']);
  if(method==='mention')assert.match(field.value,/^@图1 .*@图2/);
  await click(view,'生成图片');
  assert.equal(requests.length,1);
  const [request]=requests;
  assert.deepEqual(request.refs,['photo-0','upload-2']);
  assert.deepEqual(effectiveReferences(request),request.refs);
  assert.deepEqual([request.count,request.ratio,request.quality],[1,'9:16','1K']);
});

const replaceSky='把这张的背景换成蓝天';
test('mentioning the original itself never adds a second token, ordinary references remain selective',()=>{
  const prompt='参考 @的天空',at=prompt.indexOf('@');
  const chosen=withHistoryImage({...newDraft(),prompt},file(3));
  assert.deepEqual(insertImageMention(chosen,at,1),{prompt:'参考 @图1 的天空',caret:'参考 @图1 '.length});
  const manual={...newDraft(),prompt,refs:[file(4),file(5)]};
  const mention=insertImageMention(manual,at,2);
  assert.equal(mention.prompt,'参考 @图2 的天空');
  assert.deepEqual(effectiveReferences({...manual,...mention}),[file(5)]);
});

async function originalAndUpload(t,via='choice'){
  const saved=workflow();
  const {requests}=mockProject(t,body=>({...saved,revision:body.revision+1}));
  globalThis.Image=class{naturalWidth=1600;naturalHeight=900;async decode(){}};
  t.after(()=>{delete globalThis.Image;});
  t.mock.method(api,'uploadProjectAsset',async({file})=>({reference:{id:'upload-'+file.name}}));
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(saved)});
  if(via==='choice'){
    await typePrompt(view,replaceSky);
    await click(view,'修改第 1 组 · 图 2');
  }else if(via==='preview'){
    await click(view,'放大第 2 张');
    await click(within(view.getByRole('dialog')),'用作参考');
    await typePrompt(view,replaceSky);
  }
  const addFile=async(name,mention=false)=>{
    if(mention)await click(within(view.container.querySelector('.si-menu-mention')),'上传参考图');
    const files=[new File(['img'],name,{type:'image/jpeg'})];
    await act(async()=>fireEvent.change(view.container.querySelector('input[type=file]'),{target:{files}}));
  };
  return {view,requests,addFile};
}

test('denied transfer blocks both submission paths before any upload; keeping a source unchanged permits reference',async t=>{
  const {view,requests,addFile}=await originalAndUpload(t);
  await addFile('sky.jpg');
  const submit=view.getByRole('button',{name:'生成图片'});
  for(const prompt of [
    '不要把图2发给模型，只修改图1','不要将图2上传，只修改图1','只改图1，图2不要上传',
    '不要把图2作为参考，给图1加字','请勿将 @图2 上传，只改 @图1','只改 @图2，@图1 别发给模型',
  ]){
    await typePrompt(view,prompt);
    assert.ok(submit.disabled,prompt);
    assert.match(view.getByRole('alert').textContent,/移除不参与的图片/);
    await act(async()=>{
      fireEvent.click(submit);
      fireEvent.keyDown(view.getByRole('textbox'),{key:'Enter',metaKey:true});
    });
    assert.equal(api.uploadProjectAsset.mock.callCount(),0,prompt);
    assert.equal(requests.length,0,prompt);
  }
  const prompt='图2保持原样，参照图2修改图1';
  await typePrompt(view,prompt);
  assert.ok(!submit.disabled);
  await click(view,'生成图片');
  assert.equal(requests.length,1);
  assert.equal(requests[0].prompt,prompt);
  assert.deepEqual(requests[0].refs,['photo-1','upload-sky.jpg']);
  assert.equal(requests[0].allowVision,true);
});

test('two bound sources can reach analysis without selecting roles, while excluded or missing sources block upload',async t=>{
  const {view,requests,addFile}=await originalAndUpload(t);
  await addFile('sky.jpg');
  const submit=view.getByRole('button',{name:'生成图片'});
  for(const text of ['图1和图2都换背景','参考图1，不要用图2','把图1的天空换成第三张的天空']){
    await typePrompt(view,text);
    assert.ok(submit.disabled,text);
    await act(async()=>fireEvent.keyDown(view.getByRole('textbox'),{key:'Enter',metaKey:true}));
    assert.equal(api.uploadProjectAsset.mock.callCount(),0);
    assert.equal(requests.length,0);
  }
  const prompt='帮我加上广告语，类似清爽怡人的意思';
  await typePrompt(view,prompt);
  assert.equal(view.getByRole('status').textContent,'本轮引用');
  assert.match(view.container.querySelector('.si-analysis-note').textContent,/本轮按顺序引用图1、图2.*当前模型分析/);
  assert.ok(!submit.disabled);
  await click(view,'生成图片');
  assert.equal(requests.length,1);
  assert.deepEqual(requests[0].refs,['photo-1','upload-sky.jpg']);
  assert.equal(requests[0].prompt,prompt);
  assert.equal(requests[0].allowVision,true);
});

for(const via of ['choice','preview'])test('a historical image picked via '+via+' stays first when @ uploads a sky',async t=>{
  const {view,requests,addFile}=await originalAndUpload(t,via);
  await typePrompt(view,replaceSky+'，天空参考 @');
  await addFile('sky.jpg',true);
  const expected='@图1 '+replaceSky+'，天空参考 @图2 ';
  assert.equal(view.getByRole('textbox').value,expected);
  assert.deepEqual([...view.container.querySelectorAll('.si-ref img')].map(img=>img.alt),['photo-1.png','sky.jpg']);
  await click(view,'生成图片');
  assert.equal(requests.length,1);
  const [request]=requests;
  assert.equal(request.prompt,expected);
  assert.equal(request.originalId,undefined);
  assert.deepEqual(request.refs,['photo-1','upload-sky.jpg']);
  assert.deepEqual(effectiveReferences(request),request.refs);
});

test('the original follows its file across a drag and adding a mention from the menu',async t=>{
  const {view,requests,addFile}=await originalAndUpload(t);
  await addFile('sky.jpg');
  const [base,sky]=view.container.querySelectorAll('.si-ref');
  const dataTransfer={setData(){},types:[]};
  fireEvent.dragStart(base,{dataTransfer});
  fireEvent.drop(sky,{dataTransfer});
  await typePrompt(view,replaceSky+'，天空参考 @');
  await click(within(view.container.querySelector('.si-menu-mention')),/图1 · sky.jpg/);
  assert.equal(view.getByRole('textbox').value,'@图2 '+replaceSky+'，天空参考 @图1 ');
  await click(view,'生成图片');
  assert.deepEqual(requests[0].refs,['upload-sky.jpg','photo-1']);
  assert.deepEqual(effectiveReferences(requests[0]),['photo-1','upload-sky.jpg']);
});

test('removal before another upload clears original identity and never promotes an ordinary upload',async t=>{
  const {view,requests,addFile}=await originalAndUpload(t);
  await addFile('one.jpg');
  await click(view,'移除参考图 1');
  await typePrompt(view,'只看 @');
  await addFile('two.jpg',true);
  await click(view,'生成图片');
  assert.equal(requests[0].prompt,'只看 @图2 ');
  assert.deepEqual(requests[0].refs,['upload-one.jpg','upload-two.jpg']);
  assert.deepEqual(effectiveReferences(requests[0]),['upload-two.jpg']);
});

for(const order of ['@图2 @图1','@图2'])test('an existing explicit list '+order+' wins over the inherited original on the next upload',async t=>{
  const {view,requests,addFile}=await originalAndUpload(t);
  await addFile('one.jpg');
  await typePrompt(view,order+' 还有 @');
  await addFile('two.jpg',true);
  await click(view,'生成图片');
  assert.equal(requests[0].prompt,order+' 还有 @图3 ');
  const original=order.includes('图1')?['photo-1']:[];
  assert.deepEqual(effectiveReferences(requests[0]),['upload-one.jpg',...original,'upload-two.jpg']);
});

for(const scenario of ['only','selected','empty','new'])test('fresh portrait and poster ideas submit without an old image in '+scenario+' history',async t=>{
  const saved=workflow(scenario==='only'?['ready']:undefined);
  if(scenario==='empty')saved.rounds=[];
  if(scenario==='selected')saved.rounds[0].selected=1;
  const {requests}=mockProject(t,body=>({...saved,revision:body.revision+1}));
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(saved)});
  const ideas=['画一张国风人像，背景柔和一点','生成一张全新的人像写真，衣服颜色浅一些','国风海报，加上标题「春日」',
    '画一张海报，把标题加上「春日」','生成一张海报，不要在图片里写字',
    '古风女子，第一张正脸近景，第二张侧脸半身。','生成两张国风人像，第一张正面近景，第二张背影全身。',
    '国风女子，第一张是回眸，第二张是正面。','国风人像：第１张正面近景；第２张全身背影。','古风女子，竹林背景，第二张背影全身，第一张正面近景。晨光柔和。',
    '不要把两张图拼成一张，国风女子，近景、半身切换','国风人像，不要把它们拼成一张，正脸近景，侧脸半身'];
  for(const prompt of ideas){
    if(scenario==='new')await click(view,'新建图片');
    await typePrompt(view,prompt);
    assert.ok(!view.container.querySelector('.si-ref,.si-targets'),prompt);
    assert.ok(!view.getByRole('button',{name:'生成图片'}).disabled,prompt);
    await click(view,'生成图片');
    assert.equal(requests.at(-1).prompt,prompt);
    assert.deepEqual(requests.at(-1).refs,[]);
    if(scenario==='new')assert.equal(requests.at(-1).detached,true);
  }
  assert.equal(requests.length,ideas.length);
});

test('a plural edit does not silently reuse a selected candidate',async t=>{
  const saved=workflow();
  saved.rounds[0].selected=0;
  const {requests}=mockProject(t,body=>({...saved,revision:body.revision+1}));
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(saved)});
  for(const prompt of [
    '修改第一张和第二张','国风女子，第一张去字，第二张换背景','国风人像，第一张的人物，第二张的背景',
    '生成两张国风人像，参考第一张、第二张','国风女子，第一张亮一点，第二张暗一点','上面两张都去字',
  ]){
    await typePrompt(view,prompt);
    assert.ok(view.getByRole('button',{name:'生成图片'}).disabled,prompt);
    await click(view,'生成图片');
    assert.equal(requests.length,0);
  }
  await click(view,'修改第 1 组 · 图 2');
  assert.equal(requests.length,0);
  assert.match(view.getByRole('alert').textContent,/批量修改请分次提交/);
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  await typePrompt(view,'只将这张图上的文字去掉');
  await click(view,'生成图片');
  assert.deepEqual(requests[0].refs,['photo-1']);
  assert.deepEqual(effectiveReferences(requests[0]),['photo-1']);
});

for(const selected of [null,0,1])for(const prompt of [
  '不要把这两张图拼成一张，分别去掉字幕',
  '国风人像，第一张不动，第二张提亮',
  '国风女子，第一张保持原样，第二张提亮',
])test('history edit requires an explicit choice with selected='+selected+' · '+prompt,async t=>{
  const saved=workflow(['ready','ready']);
  saved.rounds[0].selected=selected;
  const {requests}=mockProject(t,body=>({...saved,revision:body.revision+1}));
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(saved)});
  await typePrompt(view,prompt);
  const submit=view.getByRole('button',{name:'生成图片'});
  assert.ok(submit.disabled);
  assert.equal(view.container.querySelector('.si-ref'),null);
  const choices=within(view.getByRole('group',{name:'选择要修改的图片'}));
  for(const index of [1,2])assert.ok(!choices.getByRole('button',{name:'修改第 1 组 · 图 '+index}).disabled);
  const input=view.getByRole('textbox');
  await act(async()=>{
    fireEvent.click(submit);
    fireEvent.keyDown(input,{key:'Enter',metaKey:true});
    fireEvent.keyDown(input,{key:'Enter',ctrlKey:true});
  });
  assert.equal(requests.length,0);
  assert.equal(input.value,prompt);
});

test('native canvas options use exact ratios and the actual first @ slot, independently for create, edit and multi',()=>{
  const dimensions=[
    ['1:1',2048,2048],['3:4',1536,2048],['4:3',2048,1536],['9:16',1152,2048],['16:9',2048,1152],
  ];
  for(const [ratio,width,height] of dimensions){
    const size=width+'x'+height;
    const first={...file(1),width:width/2,height:height/2};
    for(const [mode,refs] of [['create',[]],['edit',[first]],['multi',[first,file(2)]]]){
      const h3={version:1,create:[],edit:[],multi:[],[mode]:[size]};
      const draft={...newDraft(),refs,ratio:'auto',quality:'2K',prompt:'柚子气泡水'};
      assert.deepEqual(nativeSelection(draft,h3).size,{frame:ratio,quality:'2K',width,height,size});
      assert.deepEqual(nativeSelection({...draft,ratio},h3).size,nativeSelection(draft,h3).size);
      assert.equal(nativeSelection({...draft,ratio:'2.35:1'},h3).size,undefined);
      assert.equal(nativeSelection(draft,{...h3,[mode]:[]}).size,undefined);
      if(refs.length)assert.equal(nativeSelection({...draft,refs:[{...first,width:first.width+1},...refs.slice(1)]},h3).size,undefined);
    }
  }
  const other={...file(2),width:1600,height:900};
  const draft={...newDraft(),quality:'2K',prompt:'@图2 @图1',refs:[file(1),other]};
  assert.equal(nativeSelection(draft,config().h3Image).size.size,'2048x1152');
  assert.equal(nativeSelection({...draft,prompt:'@图1 @图2'},config().h3Image).size.size,'1536x2048');
  const editOnly=config({multi:[]}).h3Image;
  assert.equal(nativeSelection(draft,editOnly).size,undefined);
  assert.equal(nativeSelection({...draft,prompt:'@图2'},editOnly).size.size,'2048x1152');
  const invalid={...draft,refs:[{...file(1),width:1504,height:640},other]};
  assert.equal(nativeSelection(invalid,config().h3Image).size,undefined);
  assert.equal(nativeSelection({...invalid,prompt:'@图2'},editOnly).size.size,'2048x1152');
});

test('a 2K-only service requires an explicit choice and templates keep the chosen size',async t=>{
  let capabilities=config({create:allSizes});
  const requests=[];
  t.mock.method(api,'call',async(method,body)=>{
    if(method==='social-image-config')return capabilities;
    if(method==='projects')return {state:binding};
    if(method==='social-image-media')return media(body.id);
    assert.equal(method,'social-image-action');
    requests.push(body);
    return {workflow:workflow(['ready'])};
  });
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  await click(view,'试一试创意产品海报');
  assert.match(view.getByRole('textbox').value,/柚子气泡水/);
  assert.match(ratioText(view),/1:1.*1024×1024/);
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  assert.match(view.getByRole('alert').textContent,/1K.*重新选择/);
  await click(view,'比例与清晰度');
  await click(view,'3:4 · 2K');
  await click(view,'比例与清晰度');
  const menu=view.container.querySelector('.si-menu-ratio');
  assert.deepEqual([...menu.querySelectorAll('.si-ratios button')].map(el=>el.textContent),['智能比例','1:1','3:4','4:3','9:16','16:9']);
  assert.equal(view.getByRole('button',{name:'2K 1536 × 2048 px'}).disabled,false);
  assert.ok(view.getByRole('button',{name:'1K 960 × 1280 px'}).disabled);
  assert.doesNotMatch(menu.textContent,/2\.35:1|864/);
  await click(view,'智能比例');
  assert.match(ratioText(view),/智能.*3:4.*1536×2048/);
  await click(view,'比例与清晰度');
  await click(view,'3:4');
  await click(view,'试一试旅行笔记封面');
  capabilities=config({create:['2048x2048']});
  Object.defineProperty(document,'hidden',{value:false,configurable:true});
  t.after(()=>{delete document.hidden;});
  await act(async()=>window.dispatchEvent(new window.Event('focus')));
  assert.equal(view.getByRole('button',{name:'生成图片'}).disabled,true);
  assert.match(view.getByRole('alert').textContent,/重新选择/);
  await click(view,'比例与清晰度');
  assert.deepEqual([...view.container.querySelectorAll('.si-ratios button:enabled')].map(el=>el.textContent),['智能比例','1:1']);
  await click(view,'1:1');
  assert.match(ratioText(view),/1:1.*2048×2048/);
  assert.equal(requests.length,0);
  await click(view,'生成图片');
  assert.equal(requests.length,1);
  assert.deepEqual([requests[0].ratio,requests[0].quality],['1:1','2K']);
});

test('9:16 editing offers only its verified pixel sizes, including the original 864×1536 path',async t=>{
  const saved=workflow(['ready']);
  Object.assign(saved.rounds[0].candidates[0].file,{width:720,height:1280});
  const {requests}=mockProject(t,()=>({...saved,revision:4}));
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(saved)});
  await typePrompt(view,'去掉文字');
  await click(view,'比例与清晰度');
  const choices=[...view.container.querySelectorAll('.si-menu-ratio button')].map(el=>el.textContent);
  assert.deepEqual(choices,['2K 1152 × 2048 px','1K 864 × 1536 px']);
  await click(view,'1K 864 × 1536 px');
  await click(view,'生成图片');
  assert.equal(requests.length,1);
  assert.deepEqual([requests[0].ratio,requests[0].quality],['9:16','1K']);
  const h3=config({edit:['864x1536']}).h3Image;
  const draft={...newDraft(),refs:[saved.rounds[0].candidates[0].file]};
  assert.equal(nativeSelection(draft,h3).size.size,'864x1536');
  assert.equal(nativeSelection({...draft,ratio:'9:16',chosen:{ratio:'9:16',quality:'2K'}},h3).size,undefined);
});

test('a saved 1K cover needs a new canvas choice, while using its old file as a new reference follows its pixels',async t=>{
  const saved=workflow(['ready']);
  Object.assign(saved.rounds[0],{frame:'3:4',quality:'1K'});
  const {requests}=mockProject(t,()=>({...saved,revision:4}),config({create:[...allSizes,'1024x1024']}));
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(saved)});
  await click(view,'再来一组');
  assert.equal(requests.length,0);
  assert.match(view.getByRole('alert').textContent,/重新编辑/);
  await click(view,'重新编辑');
  assert.match(view.getByRole('alert').textContent,/重新选择/);
  assert.equal(view.getByRole('button',{name:'生成图片'}).disabled,true);
  await click(view,'比例与清晰度');
  await click(view,'2K 1536 × 2048 px');
  assert.match(ratioText(view),/1536×2048/);
  await click(view,'用作参考');
  await click(view,'生成图片');
  assert.equal(requests.length,1);
  assert.deepEqual([requests[0].ratio,requests[0].quality,requests[0].refs],['3:4','2K',['photo-0']]);
  assert.equal(saved.rounds[0].quality,'1K');
});

test('an almost 3:4 reference is refused before project creation, upload or analysis, then replaced with oriented 3:4',async t=>{
  let width=889;
  globalThis.Image=class{naturalWidth=width;naturalHeight=1184;async decode(){}};
  t.after(()=>{delete globalThis.Image;});
  const requests=[],uploads=[];
  t.mock.method(api,'call',async(method,body)=>{
    if(method==='social-image-config')return config({edit:['1536x2048']});
    if(method==='social-image-state')return {workflow:null};
    requests.push([method,body]);
    if(method==='project-action')return {result:{id:projectId}};
    if(method==='projects')return {state:binding};
    if(method==='social-image-action')return {workflow:workflow(['ready'])};
    throw Error('unexpected request');
  });
  t.mock.method(api,'uploadProjectAsset',async request=>{
    uploads.push(request);
    return {reference:{id:'image-id'}};
  });
  const view=await mount(SocialImageStudio,{selectProject,onCreated(){}});
  await typePrompt(view,'给商品添上广告语');
  const upload=()=>act(async()=>fireEvent.change(view.container.querySelector('input[type=file]'),{
    target:{files:[new File(['sample'],'oriented.jpg',{type:'image/jpeg'})]}}));
  await upload();
  assert.match(view.getByRole('alert').textContent,/原始比例/);
  assert.equal(view.getByRole('button',{name:'生成图片'}).disabled,true);
  await click(view,'生成图片');
  await act(async()=>fireEvent.keyDown(view.getByRole('textbox'),{key:'Enter',metaKey:true}));
  assert.deepEqual([requests.length,uploads.length],[0,0]);
  await click(view,'移除参考图 1');
  width=888;
  await upload();
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  await click(view,'比例与清晰度');
  await click(view,'2K 1536 × 2048 px');
  assert.match(ratioText(view),/3:4.*1536×2048/);
  await click(view,'生成图片');
  assert.deepEqual(requests.map(([name])=>name),['project-action','projects','social-image-action']);
  assert.equal(uploads.length,1);
  assert.equal(requests.at(-1)[1].ratio,'3:4');
});

test('an auxiliary 500×520 blocks every native mode; 19:20 cannot use legacy 864×1536 and no files upload',async t=>{
  const requests=[],uploads=[];
  const sizes=[[720,1280],[500,520],[570,600]];
  globalThis.Image=class{async decode(){[this.naturalWidth,this.naturalHeight]=sizes.shift();}};
  t.after(()=>{delete globalThis.Image;});
  let capabilities=config({multi:['864x1536']});
  t.mock.method(api,'call',async(method,body)=>{
    if(method==='social-image-config')return capabilities;
    if(method==='projects')return {state:binding};
    if(method==='social-image-media')return media(body.id);
    assert.equal(method,'social-image-action');
    requests.push(body);
    return {workflow:workflow(['ready'])};
  });
  t.mock.method(api,'uploadProjectAsset',async({file})=>{
    uploads.push(file.name);
    return {reference:{id:file.name}};
  });
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  const input=view.container.querySelector('input[type=file]');
  const upload=(...names)=>act(async()=>fireEvent.change(input,{target:{
    files:names.map(name=>new File(['sample'],name,{type:'image/jpeg'}))}}));
  await upload('base.jpg','unsupported.jpg');
  assert.equal(view.getByRole('button',{name:'生成图片'}).disabled,true);
  await click(view,'生成图片');
  assert.equal(uploads.length+requests.length,0);
  await click(view,'移除参考图 2');
  await upload('supported.jpg');
  assert.equal(view.getByRole('button',{name:'生成图片'}).disabled,true);
  await act(async()=>fireEvent.keyDown(view.getByRole('textbox'),{key:'Enter',ctrlKey:true}));
  assert.equal(uploads.length+requests.length,0);
  capabilities=config();
  await click(view,'刷新连接');
  await click(view,'比例与清晰度');
  const menu=view.container.querySelector('.si-menu-ratio');
  assert.match(menu.textContent,/1152 × 2048/);
  assert.doesNotMatch(menu.textContent,/864 × 1536/);
  await click(view,'2K 1152 × 2048 px');
  await click(view,'生成图片');
  assert.deepEqual(uploads,['base.jpg','supported.jpg']);
  assert.equal(requests.length,1);
  assert.deepEqual([requests[0].ratio,requests[0].quality],['9:16','2K']);
});

test('offline and legacy services retain the picker and original-task recovery without authorizing generation',async t=>{
  let caps=null;
  const sent=[];
  t.mock.method(api,'call',async(method,body)=>{
    if(method==='social-image-config'){
      if(!caps)throw Error('offline');
      return caps;
    }
    if(method==='projects')return {state:binding};
    if(method==='social-image-media')return media(body.id);
    assert.equal(method,'social-image-action');
    sent.push(body.action);
    return {workflow:workflow(['ready','cancelled'],4)};
  });
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(workflow(['unknown','cancelled']))});
  await typePrompt(view,'柚子气泡水');
  await click(view,'取回结果');
  assert.deepEqual(sent,['recover']);
  assert.equal(view.getByRole('button',{name:'重试第 2 张'}).disabled,true);
  assert.equal(view.getByRole('button',{name:'再来一组'}).disabled,true);
  await click(view,'放大第 1 张');
  await click(within(view.getByRole('dialog')),'关闭');
  for(const old of [{configured:true},{configured:true,h3Image:{version:2,create:allSizes}},config({create:[]}),config({create:['2048x2048','864x1536','999x111']})]){
    caps=old;
    await click(view,'刷新连接');
    assert.equal(view.getByRole('button',{name:'比例与清晰度'}).disabled,false);
    assert.equal(view.getByRole('button',{name:'生成图片'}).disabled,true);
    assert.equal(view.getByRole('textbox').value,'柚子气泡水');
    await click(view,'生成图片');
  }
  assert.deepEqual(sent,['recover']);
  caps=config();
  await click(view,'刷新连接');
  assert.equal(view.getByRole('button',{name:'生成图片'}).disabled,false);
  assert.equal(view.getByRole('textbox').value,'柚子气泡水');
  assert.deepEqual(sent,['recover']);
});

test('a capability change between display and click cannot silently move an auto request to another size',async t=>{
  let caps=config();
  const requests=[];
  t.mock.method(api,'call',async(method,body)=>{
    if(method==='social-image-config')return caps;
    if(method==='projects')return {state:binding};
    if(method==='social-image-media')return media(body.id);
    assert.equal(method,'social-image-action');
    requests.push(body);
    return {workflow:workflow(['ready'])};
  });
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  await typePrompt(view,'柚子气泡水');
  await click(view,'比例与清晰度');
  await click(view,'智能比例');
  assert.match(ratioText(view),/3:4/);
  caps=config({create:['1024x1024']});
  await click(view,'生成图片');
  assert.equal(requests.length,0);
  assert.equal(view.getByRole('textbox').value,'柚子气泡水');
  assert.match(view.getByRole('alert').textContent,/重新编辑/);
  assert.match(ratioText(view),/1:1/);
  await click(view,'生成图片');
  assert.equal(requests.length,1);
  assert.equal(requests[0].ratio,'1:1');
});

test('preflight refuses unsupported or stale requests before project creation and file upload',async()=>{
  for(const value of [null,{configured:false},config({edit:[]}),config({edit:['2048x2048']})]){
    const calls=[];
    const service={async call(name){calls.push(name);return value;},
      async uploadProjectAsset(){calls.push('upload');}};
    const task={api:service,session:imageSession(),revision:0,selectProject,progress(){},active:()=>true,
      draft:{...newDraft(),refs:[{file:{name:'source.jpg'},width:888,height:1184}]}};
    await assert.rejects(submitImageAction(task),/spark_image_capabilities_unavailable|unsupported_spark_image_size|spark_api_disconnected/);
    assert.deepEqual(calls,['social-image-config']);
  }
  const deferred=Promise.withResolvers(),calls=[];
  let active=true;
  const api={call(name){calls.push(name);return deferred.promise;}};
  const pending=submitImageAction({api,session:imageSession(),revision:0,selectProject,progress(){},active:()=>active,
    draft:newDraft('cover')});
  active=false;
  deferred.resolve(config());
  await pending;
  assert.deepEqual(calls,['social-image-config']);
});

test('a lost receipt cannot become another generation when new capabilities change the auto size',async()=>{
  let caps=config();
  const calls=[];
  const service={async call(method,body){
    if(method==='social-image-config')return caps;
    if(method==='projects')return {state:binding};
    calls.push(body);
    throw Error('timeout');
  }};
  const task={api:service,session:imageSession(projectId),revision:1,selectProject,progress(){},active:()=>true,
    draft:{...newDraft(),ratio:'auto',quality:'2K',prompt:'一杯苏打水'}};
  await assert.rejects(submitImageAction(task),/timeout/);
  caps=config({create:['2048x2048']});
  await assert.rejects(submitImageAction(task),/social_image_recheck/);
  assert.equal(calls.length,1);
  assert.equal(calls[0].ratio,'3:4');
});

function modelService(t,{provider='spark',history=workflow(['ready']),available={spark:true,ark:true}}={}){
  const requests=[];
  const settings={...config(),provider,revision:'r1',available};
  t.mock.method(api,'call',async(method,body)=>{
    if(method==='social-image-config')return structuredClone(settings);
    if(method==='social-image-media')return media(body.id);
    if(method==='projects')return {state:binding};
    assert.equal(method,'social-image-action');
    requests.push(body);
    return {workflow:{...history,revision:body.revision+1}};
  });
  return {requests,settings};
}

const smallSizes={'1:1':'1024x1024','3:4':'960x1280','4:3':'1280x960','9:16':'864x1536','16:9':'1536x864'};
const nativeSizes=[...Object.values(smallSizes),...allSizes];
const nativeConfig=()=>config({create:nativeSizes,edit:nativeSizes,multi:nativeSizes}).h3Image;
const refreshModel=()=>act(async()=>window.dispatchEvent(new window.Event('opennova.image-settings.changed')));
function toolValue(view,key){
  const tool=view.container.querySelector('.si-'+key+'-tool');
  const value=tool.getAttribute('aria-description');
  assert.equal(tool.textContent,key==='style'?'画面风格':value);
  assert.equal(tool.querySelectorAll('svg[aria-hidden=true]').length,key==='scene'?2:1);
  return value;
}
function noRequestSummary(view){
  const base=view.container.querySelector('.si-base');
  assert.equal(base.querySelector('.si-request-note'),null);
  assert.doesNotMatch(base.textContent,/原生 \d+ ×|Spark 分两次生成|生成 [12] 张图片/);
}
const ratioText=view=>toolValue(view,'ratio');
const modelButton=view=>view.getByRole('button',{name:/^切换图片模型/});
async function pickModel(view,provider){
  await click(view,/^切换图片模型/);
  const list=within(view.getByRole('group',{name:'本轮图片模型'}));
  await click(list,provider==='ark'?/^方舟 · Seedream/:provider==='spark'?/^Spark · MiniMax/:/^跟随媒体生成默认/);
}

test('the four tools show their labels at rest and keep their menu selections and keyboard descriptions',async t=>{
  const {requests}=modelService(t);
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  const controls=view.container.querySelector('.si-controls');
  const tools=[
    ['scene','创作场景','图片生成','创意产品海报'],
    ['ratio','比例与清晰度','1:1 · 1K · 1024×1024','3:4'],
    ['count','生成张数','1 张','2 张'],
    ['style','画面风格','未选择','治愈日漫风'],
  ];
  assert.deepEqual([...controls.querySelectorAll('.si-tool')].map(button=>button.textContent),
    ['图片生成','1:1 · 1K · 1024×1024','1 张','画面风格']);
  noRequestSummary(view);
  for(const [key,name,initial,option] of tools){
    const button=within(controls).getByRole('button',{name});
    assert.equal(toolValue(view,key),initial);
    fireEvent.mouseEnter(button);
    assert.equal(view.getByRole('tooltip').textContent,name+' · '+initial);
    fireEvent.mouseLeave(button);
    assert.equal(view.queryByRole('tooltip'),null);
    await act(async()=>button.focus());
    assert.equal(view.getByRole('tooltip').textContent,name+' · '+initial);
    await click(view,name);
    assert.equal(button.getAttribute('aria-expanded'),'true');
    assert.equal(view.queryByRole('tooltip'),null);
    assert.ok(view.container.querySelector('.si-menu').contains(document.activeElement));
    await click(view,option);
    if(key!=='style')await click(view,name);
    const selected=within(view.container.querySelector('.si-menu')).getByRole('button',{name:option});
    assert.equal(selected.getAttribute('aria-pressed'),'true');
    fireEvent.keyDown(selected,{key:'Escape'});
    assert.equal(document.activeElement,button);
    assert.equal(button.getAttribute('aria-expanded'),'false');
    assert.ok(toolValue(view,key).includes(option));
    fireEvent.mouseEnter(button);
    assert.ok(view.getByRole('tooltip').textContent.includes(option));
    fireEvent.mouseLeave(button);
  }
  assert.equal(ratioText(view),'3:4 · 1K · 960×1280');
  assert.equal(toolValue(view,'count'),'2 张');
  noRequestSummary(view);
  await click(view,'生成图片');
  assert.deepEqual(requests.map(r=>[r.scene,r.ratio,r.quality,r.count,r.style]),[[1,'3:4','1K',2,2]]);
});

test('Ark shows its destination for a bound reference only, including after a failed refresh',async t=>{
  const {settings,requests}=modelService(t,{provider:'ark',available:{spark:false,ark:true}});
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(workflow(['ready']))});
  const status=()=>view.container.querySelector('.si-model-bar').textContent;
  assert.match(status(),/方舟.*Seedream 5.5.*已配置/);
  assert.doesNotMatch(status(),/发往/);
  assert.equal(view.container.querySelector('.si-model-bar [title*="发往"]'),null);
  await click(view,'用作参考');
  assert.match(status(),/提示词和引用图发往火山方舟云端/);
  assert.match(view.container.querySelector('.si-composer').textContent,/所选图片的预览发给当前模型分析/);
  settings.available.ark=false;
  await refreshModel();
  assert.match(status(),/暂不可用.*引用图发往火山方舟云端/);
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  settings.available.ark=true;
  await click(view,'刷新连接');
  assert.match(status(),/已配置.*引用图发往火山方舟云端/);
  await click(view,'移除参考图 1');
  assert.doesNotMatch(status(),/发往/);
  assert.equal(requests.length,0);
});

test('new project selects an in-place model for this draft and keeps its exact native square through creation',async t=>{
  const calls=[],requests=[],opened=[];
  const settings={provider:'spark',revision:'initial',available:{spark:true,ark:true},h3Image:nativeConfig()};
  t.mock.method(api,'call',async(name,body)=>{
    calls.push(name);
    if(name==='social-image-config')return structuredClone(settings);
    if(name==='project-action')return {result:{id:projectId}};
    if(name==='projects')return {state:binding};
    if(name==='social-image-state')return {workflow:null};
    assert.equal(name,'social-image-action');
    requests.push(body);
    return {workflow:workflow(['ready'])};
  });
  const view=await mount(SocialImageStudio,{selectProject,onCreated:id=>opened.push(id)});
  assert.equal(toolValue(view,'scene'),'图片生成');
  assert.equal(view.container.querySelector('.si-style-tool').textContent,'画面风格');
  noRequestSummary(view);
  assert.equal(ratioText(view),'1:1 · 1K · 1024×1024');
  assert.equal(toolValue(view,'count'),'1 张');
  await click(view,'试一试创意产品海报');
  assert.equal(toolValue(view,'scene'),'创意产品海报');
  await click(view,'比例与清晰度');
  await click(view,'1K 1024 × 1024 px');
  await pickModel(view,'ark');
  assert.match(modelButton(view).textContent,/Seedream 5.5/);
  assert.match(view.container.querySelector('.si-provider').textContent,/方舟.*已配置/);
  assert.doesNotMatch(view.container.querySelector('.si-provider').textContent,/提示词发往火山方舟云端/);
  assert.equal(ratioText(view),'1:1 · 2K · 2048×2048');
  noRequestSummary(view);
  await pickModel(view,'spark');
  assert.equal(ratioText(view),'1:1 · 1K · 1024×1024');
  await pickModel(view,'ark');
  assert.deepEqual(calls,['social-image-config']);
  await click(view,'生成图片');
  assert.deepEqual(opened,[projectId]);
  assert.deepEqual(requests.map(r=>[r.provider,r.modelChoice,r.ratio,r.quality,r.count]),[['ark','ark','1:1','2K',1]]);
  assert.equal(ratioText(view),'1:1 · 1K · 1024×1024');
  assert.match(modelButton(view).textContent,/MiniMax H3/);
});

test('a manual provider stays in its own project draft until sent, and the next round follows settings',async t=>{
  const {settings,requests}=modelService(t,{provider:'ark'});
  const props={projectId,selectProject,read:read(null),drafts:new Map()};
  const view=await mount(SocialImageProject,props);
  assert.equal(ratioText(view),'1:1 · 2K · 2048×2048');
  await pickModel(view,'spark');
  await typePrompt(view,'做一张 16:9 的风景插画');
  assert.equal(ratioText(view),'16:9 · 1K · 1536×864');
  await click(view,'生成张数');
  await click(view,'2 张');
  await updateProject(view,{...props,projectId:'different'});
  assert.equal(ratioText(view),'1:1 · 2K · 2048×2048');
  await updateProject(view,props);
  assert.equal(ratioText(view),'16:9 · 1K · 1536×864');
  await click(view,'生成图片');
  assert.deepEqual(requests.map(r=>[r.provider,r.modelChoice,r.ratio,r.quality,r.count]),[['spark','spark','16:9','1K',2]]);
  assert.equal(settings.provider,'ark');
  assert.equal(ratioText(view),'1:1 · 2K · 2048×2048');
  assert.equal(toolValue(view,'count'),'1 张');
  await typePrompt(view,'画一张草地');
  await click(view,'生成图片');
  assert.deepEqual(requests.map(r=>[r.provider,r.modelChoice,r.count]),[['spark','spark',2],['ark',undefined,1]]);
});

test('choosing Ark directly or returning to its default does not overwrite the Spark tier or an explicit 1K request',async t=>{
  const {requests}=modelService(t,{provider:'ark'});
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  await typePrompt(view,'竹林里的小鹿');
  const go=()=>view.getByRole('button',{name:'生成图片'});
  for(const target of ['default','ark']){
    await pickModel(view,'spark');
    await click(view,'比例与清晰度');
    await click(view,'1K 1024 × 1024 px');
    await pickModel(view,target);
    assert.equal(ratioText(view),'1:1 · 2K · 2048×2048');
    assert.ok(!go().disabled);
    for(const size of ['1K','1024×1024']){
      await typePrompt(view,'竹林里的小鹿，要求 '+size);
      assert.ok(go().disabled);
      assert.match(view.getByRole('alert').textContent,/1K 尺寸不可用/);
    }
    await typePrompt(view,'竹林里的小鹿');
    await pickModel(view,'spark');
    assert.equal(ratioText(view),'1:1 · 1K · 1024×1024');
  }
  await pickModel(view,'default');
  await click(view,'生成图片');
  assert.deepEqual(requests.map(r=>[r.provider,r.modelChoice,r.quality,r.count]),[['ark',undefined,'2K',1]]);
});

test('a settings refresh cannot reuse a previous Ark selection to upgrade a restored Spark 1K choice',async t=>{
  const {settings,requests}=modelService(t);
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  await typePrompt(view,'竹林里的小鹿');
  await click(view,'比例与清晰度');
  await click(view,'1K 1024 × 1024 px');
  await pickModel(view,'ark');
  await click(view,'比例与清晰度');
  await click(view,'1:1');
  await pickModel(view,'default');
  assert.equal(ratioText(view),'1:1 · 1K · 1024×1024');
  Object.assign(settings,{provider:'ark',revision:'updated'});
  await refreshModel();
  assert.match(view.getByRole('alert').textContent,/1K 尺寸不可用/);
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  assert.equal(requests.length,0);
  await pickModel(view,'default');
  assert.equal(ratioText(view),'1:1 · 2K · 2048×2048');
  await pickModel(view,'spark');
  assert.equal(ratioText(view),'1:1 · 1K · 1024×1024');
});

test('a manual choice conflicts with a different named model and returning to automatic uses the text then default',async t=>{
  const {requests}=modelService(t,{provider:'ark'});
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  await pickModel(view,'ark');
  await typePrompt(view,'请用 Spark 画一张写有「方舟」的海报');
  assert.match(modelButton(view).textContent,/Seedream/);
  assert.match(view.getByRole('alert').textContent,/不一致/);
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  fireEvent.keyDown(view.getByRole('textbox'),{key:'Enter',metaKey:true});
  assert.equal(requests.length,0);
  await pickModel(view,'default');
  assert.match(modelButton(view).textContent,/MiniMax H3/);
  assert.equal(ratioText(view),'1:1 · 1K · 1024×1024');
  await click(view,'生成图片');
  assert.deepEqual(requests.map(r=>[r.provider,r.modelChoice]),[['spark',undefined]]);
  assert.match(modelButton(view).textContent,/Seedream/);
});

test('temporary provider failure and revocation retain the choice and never authorize another destination',async t=>{
  const {settings,requests}=modelService(t,{provider:'ark'});
  settings.providersConfigured={spark:true,ark:true};
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  await typePrompt(view,'一杯柚子汁');
  await pickModel(view,'spark');
  settings.available.spark=false;
  settings.sparkError='spark_api_image_not_granted';
  await click(view,'生成图片');
  assert.equal(requests.length,0);
  assert.match(modelButton(view).textContent,/MiniMax H3/);
  assert.match(view.container.querySelector('.si-connection').textContent,/未授权图片/);
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  await click(view,/^切换图片模型/);
  const item=view.getByRole('button',{name:/^Spark · MiniMax.*未授权图片/});
  assert.equal(item.getAttribute('aria-pressed'),'true');
  fireEvent.keyDown(item,{key:'Escape'});
  assert.equal(document.activeElement,modelButton(view));
  assert.equal(modelButton(view).getAttribute('aria-expanded'),'false');
  await pickModel(view,'default');
  settings.available.ark=false;
  await refreshModel();
  assert.match(modelButton(view).textContent,/Seedream/);
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  assert.equal(requests.length,0);
});

test('a historical Ark round restores its model and original count while repeating leaves the active draft alone',async t=>{
  const history=workflow();
  Object.assign(history.rounds[0],{provider:'ark',frame:'3:4',count:2,quality:'2K'});
  const {requests}=modelService(t,{history});
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(history)});
  await pickModel(view,'spark');
  await click(view,'再来一组');
  assert.match(modelButton(view).textContent,/MiniMax H3/);
  await click(view,'重新编辑');
  assert.match(modelButton(view).textContent,/Seedream/);
  assert.equal(ratioText(view),'3:4 · 2K · 1536×2048');
  assert.equal(toolValue(view,'count'),'2 张');
  await click(view,'生成图片');
  assert.deepEqual(requests.map(r=>[r.provider,r.modelChoice,r.ratio,r.count]),Array(2).fill(['ark','ark','3:4',2]));
});

test('only the quantity control changes the number of generated candidates',async t=>{
  const {requests}=modelService(t);
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  for(const prompt of ['画两张椅子，一张桌子，正面视角','帮我画两张扑克牌放在同一个画面里','不要 生成两张，只要一张','生成两张风景照片']){
    await typePrompt(view,prompt);
    assert.equal(toolValue(view,'count'),'1 张');
    await click(view,'生成图片');
    assert.equal(requests.at(-1)?.prompt,prompt);
  }
  assert.deepEqual(requests.map(r=>r.count),[1,1,1,1]);
});

test('changing a draft model after an uncertain submit requires checking the previous receipt before another send',async t=>{
  const sends=[];
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='social-image-config')return {provider:'spark',revision:'r1',available:{spark:true,ark:true},h3Image:nativeConfig()};
    if(name==='projects')return {state:binding};
    assert.equal(name,'social-image-action');
    sends.push(body);
    throw Error('network');
  });
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  await typePrompt(view,'创作秋日插画');
  await pickModel(view,'ark');
  await click(view,'生成图片');
  await pickModel(view,'spark');
  assert.deepEqual(sends.map(r=>r.provider),['ark']);
  await click(view,'生成图片');
  assert.match(view.getByRole('alert').textContent,/未重复提交/);
  assert.equal(sends.length,1);
});

for(const [frame,small] of Object.entries(smallSizes))test('Spark offers '+frame+' 1K for creation and both reference modes, keeping the 1K default',async t=>{
  const {requests,settings}=modelService(t);
  settings.h3Image=nativeConfig();
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  await typePrompt(view,'画一张柚子气泡水海报');
  await click(view,'比例与清晰度');
  await click(view,frame);
  assert.match(ratioText(view),/1K/);
  await click(view,'比例与清晰度');
  const sizeButtons=view.container.querySelectorAll('.si-sizes button');
  assert.equal(sizeButtons.length,2);
  assert.equal(sizeButtons[1].getAttribute('aria-pressed'),'true');
  await click(view,'1K '+small.replace('x',' × ')+' px');
  assert.equal(ratioText(view),frame+' · 1K · '+small.replace('x','×'));
  await click(view,'生成图片');
  assert.deepEqual(requests.map(r=>[r.provider,r.ratio,r.quality,r.refs]),[['spark',frame,'1K',[]]]);
  const [width,height]=small.split('x').map(Number);
  const first={...file(3),width,height};
  for(const refs of [[first],[file(1),first]]){
    const prompt=refs.length===2?'将 @图2 背景换成 @图1 的背景':'换背景';
    const draft={...newDraft(),prompt,refs,ratio:frame,quality:'1K',chosen:{quality:'1K'}};
    const mode=refs.length===2?'multi':'edit';
    assert.equal(nativeSelection(draft,settings.h3Image).size.size,small);
    assert.equal(nativeSelection(draft,{...settings.h3Image,[mode]:allSizes}).size,undefined);
  }
});

test('an explicit tier survives smart aspect, scene changes, project reopen and temporary loss of 1K or Spark',async t=>{
  const {requests,settings}=modelService(t);
  settings.h3Image=nativeConfig();
  const props={projectId,selectProject,read:read(null),drafts:new Map()};
  let view=await mount(SocialImageProject,props);
  await click(view,'试一试创意产品海报');
  await click(view,'比例与清晰度');
  await click(view,'3:4');
  await click(view,'比例与清晰度');
  await click(view,'智能比例');
  assert.match(ratioText(view),/智能.*3:4 · 1K · 960×1280/);
  await click(view,'试一试旅行笔记封面');
  view.unmount();
  view=await mount(SocialImageProject,props);
  assert.match(ratioText(view),/3:4 · 1K · 960×1280/);
  settings.h3Image=config({create:allSizes}).h3Image;
  await click(view,'生成图片');
  assert.equal(requests.length,0);
  assert.equal(view.getByRole('button',{name:'生成图片'}).disabled,true);
  Object.assign(settings,{provider:'ark',revision:'r2',h3Image:nativeConfig()});
  await refreshModel();
  assert.match(view.container.textContent,/Seedream 5.5/);
  assert.equal(view.getByRole('button',{name:'生成图片'}).disabled,true);
  await click(view,'比例与清晰度');
  assert.doesNotMatch(view.container.querySelector('.si-menu-ratio').textContent,/1K|960 × 1280/);
  await click(view,'比例与清晰度');
  Object.assign(settings,{provider:'spark',revision:'r3'});
  await refreshModel();
  assert.match(ratioText(view),/3:4 · 1K · 960×1280/);
  await click(view,'生成图片');
  assert.deepEqual(requests.map(r=>[r.provider,r.modelRevision,r.ratio,r.quality]),[['spark','r3','3:4','1K']]);
});

test('a 1K-only service uses the scene ratio, but cannot replace a saved or chosen 2K tier',()=>{
  const caps=config({create:Object.values(smallSizes)}).h3Image;
  for(const original of [newDraft(),newDraft('cover')]){
    assert.equal(nativeSelection(original,caps).size.size,original.scene===2?'960x1280':'1024x1024');
    assert.equal(nativeSelection({...original,chosen:{quality:'2K'}},caps).size,undefined);
  }
  assert.equal(nativeSelection(restoredDraft(workflow().rounds[0]),caps).size,undefined);
});

test('unquoted tier requests are visible and cannot fall back; explicit composer choices take precedence',async t=>{
  const {requests,settings}=modelService(t);
  settings.h3Image=nativeConfig();
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  await typePrompt(view,'画一张海报，写上「1K」');
  assert.match(ratioText(view),/1K · 1024×1024/);
  await typePrompt(view,'画一张 1k 海报');
  assert.match(ratioText(view),/1K · 1024×1024/);
  await typePrompt(view,'画一张 1024×1024 海报');
  assert.match(ratioText(view),/1:1 · 1K · 1024×1024/);
  await typePrompt(view,'画一张 16:9 的 1K 海报');
  assert.match(ratioText(view),/16:9 · 1K · 1536×864/);
  await typePrompt(view,'画一张 16:9 的 1024×1024 海报');
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  await typePrompt(view,'画一张 1K 或 2K 海报');
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  await typePrompt(view,'使用方舟画一张 1K 海报');
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  assert.match(view.getByRole('alert').textContent,/1K 尺寸不可用/);
  await typePrompt(view,'画一张 1K 海报');
  await click(view,'比例与清晰度');
  await click(view,'2K 2048 × 2048 px');
  assert.match(ratioText(view),/2K · 2048×2048/);
  await click(view,'生成图片');
  assert.deepEqual(requests.map(r=>[r.provider,r.quality,r.ratio]),[['spark','2K','1:1']]);
});

test('after a lost 1K reply the same native pixels reuse the receipt ID even when picked manually, and changing tiers needs review',async()=>{
  const requests=[],settings=config({create:['960x1280']});
  const service={async call(name,body){
    if(name==='social-image-config')return settings;
    if(name==='projects')return {state:binding};
    requests.push(body);
    throw Error('timeout');
  }};
  const draft={...newDraft(),ratio:'auto',quality:'2K',prompt:'画一张柚子气泡水海报'};
  const task={api:service,session:imageSession(projectId),revision:1,selectProject,progress(){},active:()=>true,draft};
  await assert.rejects(submitImageAction(task),/timeout/);
  settings.h3Image=nativeConfig();
  const chosen={ratio:'3:4',quality:'1K'};
  await assert.rejects(submitImageAction({...task,draft:{...draft,...chosen,chosen}}),/timeout/);
  assert.equal(requests.length,2);
  assert.equal(requests[0].quality,'1K');
  assert.deepEqual(requests[1],requests[0]);
  await assert.rejects(submitImageAction(task),/social_image_recheck/);
  assert.equal(requests.length,2);
});

const nativeHistory=()=>{
  const history=workflow(['ready']),r=history.rounds[0];
  const dims={width:960,height:1280};
  Object.assign(r,{...dims,provider:'spark',frame:'3:4',quality:'1K'});
  Object.assign(r.candidates[0].file,dims);
  return history;
};

test('following up on a native 1K picture and re-editing or repeating it prefer its original tier, with explicit choice first',async t=>{
  const history=nativeHistory();
  const {requests,settings}=modelService(t,{history});
  settings.h3Image=nativeConfig();
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(history)});
  assert.match(view.container.querySelector('.si-meta').textContent,/3:4 · 1K · 960 × 1280 px/);
  await typePrompt(view,'去掉上面的文字');
  assert.match(ratioText(view),/3:4 · 1K · 960×1280/);
  await click(view,'生成图片');
  await click(view,'再来一组');
  await click(view,'重新编辑');
  assert.match(ratioText(view),/3:4 · 1K · 960×1280/);
  await click(view,'用作参考');
  assert.match(ratioText(view),/3:4 · 1K · 960×1280/);
  await click(view,'比例与清晰度');
  await click(view,'2K 1536 × 2048 px');
  await click(view,'用作参考');
  await click(view,'生成图片');
  assert.deepEqual(requests.map(r=>[r.ratio,r.quality,r.refs]),[
    ['3:4','1K',['photo-0']],['3:4','1K',[]],['3:4','2K',['photo-0']]]);
});

test('repair and retry check the original tier and mode; recovery remains read-only even with withdrawn sizes',async t=>{
  const history=nativeHistory(),round=history.rounds[0];
  round.candidates[0].visualReview={status:'failed',suggestion:'还原文字'};
  const {requests,settings}=modelService(t,{history});
  settings.h3Image=nativeConfig();
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(history)});
  await click(view,'按建议再改一版');
  settings.h3Image.edit=allSizes;
  await click(view,'确认修改并生成');
  assert.equal(requests.length,0);
  assert.match(view.getByRole('alert').textContent,/尺寸/);
  settings.h3Image.edit=['960x1280'];
  settings.h3Image.create=allSizes;
  await click(view,'按建议再改一版');
  await click(view,'确认修改并生成');
  assert.deepEqual(requests.map(r=>[r.action,r.roundId,r.index]),[['repair',round.id,0]]);
  const task={api,session:imageSession(projectId),revision:4,selectProject,progress(){},active:()=>true,rounds:history.rounds};
  const retry={action:'retry',roundId:round.id,index:0};
  await assert.rejects(submitImageAction({...task,fields:retry}),/unsupported_spark_image_size/);
  settings.h3Image=null;
  await submitImageAction({...task,fields:{...retry,action:'recover'}});
  assert.deepEqual(requests.map(r=>r.action),['repair','recover']);
});

test('an 888 × 1184 poster keeps Spark 3:4 and authorizes source planning only',async t=>{
  const {requests}=modelService(t);
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(workflow(['ready']))});
  await click(view,'用作参考');
  await typePrompt(view,'给柚子气泡水加一句广告语');
  assert.match(view.container.querySelector('.si-model').textContent,/MiniMax H3.*已连接.*引用图发往 Spark/);
  noReviewControls(view);
  assert.match(view.container.querySelector('.si-analysis-note').textContent,/所选图片的预览发给当前模型分析.*可能使用云端服务/);
  assert.match(ratioText(view),/3:4.*960×1280/);
  await click(view,'生成图片');
  assert.equal(requests.length,1);
  const {provider,modelRevision,ratio,quality,allowVision,allowReview,refs}=requests[0];
  assert.deepEqual({provider,modelRevision,ratio,quality,allowVision,allowReview,refs},
    {provider:'spark',modelRevision:'r1',ratio:'3:4',quality:'1K',allowVision:true,allowReview:false,refs:['photo-0']});
});

test('partial Spark access reports the missing image grant without selecting an available cloud model',async t=>{
  const {requests,settings}=modelService(t,{available:{spark:false,ark:true}});
  settings.configured=false;
  settings.sparkError='spark_api_image_not_granted';
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  await typePrompt(view,'画一张柚子海报');
  assert.match(view.container.textContent,/未获 H3 Image 图片权限/);
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  assert.equal(requests.length,0);
  await typePrompt(view,'请用方舟画一张柚子海报');
  assert.doesNotMatch(view.container.textContent,/未获 H3 Image/);
  await click(view,'生成图片');
  assert.deepEqual(requests.map(r=>r.provider),['ark']);
});

test('explicit model overrides are visible before sending and never replace an unavailable default on their own',async t=>{
  const {requests,settings}=modelService(t,{available:{spark:false,ark:true}});
  settings.configured=false;
  settings.h3Image=null;
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  const generate=()=>view.getByRole('button',{name:'生成图片'});
  await typePrompt(view,'画一张柚子海报');
  assert.ok(generate().disabled);
  assert.match(view.container.textContent,/暂不可用/);
  await typePrompt(view,'使用 Seedream 5.5 画一张柚子海报');
  assert.equal(generate().disabled,false);
  assert.match(view.container.textContent,/Seedream 5.5.*按描述指定.*已配置/);
  assert.doesNotMatch(view.container.querySelector('.si-provider').textContent,/发往火山方舟云端/);
  await click(view,'比例与清晰度');
  assert.doesNotMatch(view.container.querySelector('.si-menu').textContent,/864/);
  await click(view,'比例与清晰度');
  await typePrompt(view,'用 Seedream 5.5 画一张柚子海报，使用 Spark');
  assert.ok(generate().disabled);
  assert.equal(requests.length,0);
  await typePrompt(view,'用方舟画一张柚子海报');
  await click(view,'生成图片');
  assert.deepEqual(requests.map(r=>[r.provider,r.modelRevision,r.allowReview,r.allowVision]),[['ark','r1',false,undefined]]);
});

test('a changed default cancels the previous click and requires a fresh decision',async t=>{
  const {requests,settings}=modelService(t);
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  await typePrompt(view,'画一张柚子海报');
  Object.assign(settings,{provider:'ark',revision:'r2'});
  await click(view,'生成图片');
  assert.equal(requests.length,0);
  assert.match(view.container.textContent,/设置已更改/);
  assert.match(view.container.textContent,/Seedream 5.5/);
  await click(view,'生成图片');
  assert.deepEqual(requests.map(r=>[r.provider,r.modelRevision]),[['ark','r2']]);
});

const flashTarget={provider:'deepseek',model:'deepseek-flash',key:'a'.repeat(64),vision:true,thinking:false};
const reviewConfig=(target=flashTarget)=>({...config(),provider:'spark',available:{spark:true,ark:false},
  revision:'r1',analysisTarget:target});
const reviewButton=(view,n)=>view.queryByRole('button',{name:'审阅第 '+n+' 张'});

test('manual review is opt-in for a single saved candidate, without a renderer, a new generation or a timer',async t=>{
  const history=workflow(),round=history.rounds[0];
  round.candidates[1].visualReview={status:'not_checked',reason:'仅取回原图'};
  const settings={...reviewConfig(),h3Image:null,configured:false,available:{spark:false,ark:false}};
  const {requests}=mockProject(t,body=>{
    const next=structuredClone(history);
    next.revision=body.revision+1;
    Object.assign(next.rounds[0].candidates[1],{manualReview:true,
      visualReview:{status:'passed',model:flashTarget.model,reason:'文字完整，边界清楚。',issues:[]}});
    return next;
  },settings);
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(history)});
  await typePrompt(view,'保留未提交的要求');
  assert.ok(reviewButton(view,1));
  await click(view,'审阅第 2 张');
  const tile=within(view.container.querySelectorAll('.si-tile')[1]);
  const text=tile.getByRole('group',{name:'确认审阅第 2 张'}).textContent;
  assert.match(text,/deepseek-flash/);
  assert.match(text,/压缩预览.*DeepSeek 云端.*分析费用.*不会重新生成/);
  assert.doesNotMatch(text,/引用图/);
  assert.doesNotMatch(text,/a{64}/);
  await click(tile,'取消');
  assert.equal(requests.length,0);
  await click(view,'审阅第 2 张');
  const confirm=tile.getByRole('button',{name:'确认审图'});
  await act(async()=>{fireEvent.click(confirm);fireEvent.click(confirm);});
  assert.equal(requests.length,1);
  const [{actionId,...payload}]=requests;
  assert.ok(actionId);
  assert.deepEqual(payload,{action:'review',analysisKey:flashTarget.key,roundId:round.id,index:1,fileId:file(1).id,
    confirmed:true,allowReview:true,revision:history.revision,expectedProject:binding});
  assert.equal(reviewButton(view,2),null);
  assert.ok(tile.getByText('文字完整，边界清楚。'));
  assert.ok(reviewButton(view,1));
  assert.equal(view.getByRole('textbox').value,'保留未提交的要求');
  assert.equal(view.queryByRole('timer'),null);
  assert.equal(view.container.querySelector('.si-progress,.wb-image-opt'),null);
});

test('review of a referenced result discloses the comparison, and only explicit repair can generate',async t=>{
  const history=nativeHistory(),round=history.rounds[0];
  Object.assign(round,{order:[1],refs:[file(3),file(4)],allowReview:true});
  const {requests}=mockProject(t,body=>{
    const next=structuredClone(history);
    next.revision=body.revision+1;
    Object.assign(next.rounds[0].candidates[0],{manualReview:true,canRepair:true,
      visualReview:{status:'failed',model:flashTarget.model,reason:'商品标签不清楚',issues:['标签模糊'],suggestion:'恢复清晰的商品标签'}});
    return next;
  },reviewConfig());
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(history)});
  await click(view,'审阅第 1 张');
  assert.match(view.getByRole('group',{name:'确认审阅第 1 张'}).textContent,/1 张引用图/);
  assert.equal(requests.length,0);
  await click(view,'确认审图');
  const [{actionId,...payload}]=requests;
  assert.ok(actionId);
  assert.deepEqual(payload,{action:'review',analysisKey:flashTarget.key,roundId:round.id,index:0,fileId:file(0).id,
    confirmed:true,allowReview:true,allowVision:true,revision:history.revision,expectedProject:binding});
  assert.equal(reviewButton(view,1),null);
  assert.ok(view.getByText('标签模糊'));
  await click(view,'按建议再改一版');
  assert.equal(requests.length,1);
  assert.equal(view.container.querySelector('.wb-image-opt'),null);
  await click(view,'确认修改并生成');
  assert.deepEqual(requests.map(r=>[r.action,r.allowVision,r.allowReview,r.analysisKey]),
    [['review',true,true,flashTarget.key],['repair',true,false,flashTarget.key]]);
});

test('a changed analysis binding revokes an open manual confirmation and a nonvisual model cannot send',async t=>{
  const history=nativeHistory(),{settings,requests}=modelService(t,{history});
  settings.analysisTarget=flashTarget;
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(history)});
  await click(view,'审阅第 1 张');
  settings.analysisTarget={...flashTarget,key:'b'.repeat(64),thinking:true};
  await refreshModel();
  assert.equal(view.queryByRole('button',{name:'确认审图'}),null);
  await click(view,'审阅第 1 张');
  assert.ok(view.getByText(/deepseek-flash.*深度思考/));
  settings.analysisTarget={...flashTarget,model:'deepseek-v4-pro',vision:false,key:'c'.repeat(64)};
  await refreshModel();
  assert.equal(view.queryByRole('button',{name:'确认审图'}),null);
  assert.equal(reviewButton(view,1),null);
  assert.ok(view.getByText(/当前分析模型不支持审图/));
  assert.equal(requests.length,0);
});

test('a pending review confirmation cannot follow the user to another project or auto-send on return',async t=>{
  const pending=Promise.withResolvers(),drafts=new Map(),requests=[],select=t.mock.fn(selectProject);
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='social-image-config')return reviewConfig();
    if(name==='social-image-media')return media(body.id);
    if(name==='projects')return pending.promise;
    requests.push(body);
    throw Error('unexpected request');
  });
  const props={projectId,selectProject:select,drafts,read:read(nativeHistory())};
  const view=await mount(SocialImageProject,props);
  await click(view,'审阅第 1 张');
  await click(view,'确认审图');
  assert.equal(view.queryByRole('timer'),null);
  await updateProject(view,{projectId:'project-b',read:read(null),drafts,selectProject:select});
  await act(async()=>pending.resolve({state:binding}));
  await updateProject(view,props);
  assert.equal(select.mock.callCount(),0);
  assert.equal(requests.length,0);
  assert.equal(view.queryByRole('button',{name:'确认审图'}),null);
  assert.equal(reviewButton(view,1).disabled,false);
});

test('lost manual review replies keep their action id and never turn polling or another confirmation into generation',async t=>{
  const history=nativeHistory();
  let drop=true;
  const {requests}=mockProject(t,body=>{
    if(drop)throw Error('timeout');
    const next=structuredClone(history);
    next.revision=body.revision+1;
    Object.assign(next.rounds[0].candidates[0],{manualReview:true,visualReview:{status:'pending'}});
    return next;
  },reviewConfig());
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(history)});
  await click(view,'审阅第 1 张');await click(view,'确认审图');
  assert.equal(requests.length,1);
  await updateProject(view,{read:read(structuredClone(history))});
  await click(view,'审阅第 1 张');
  assert.equal(requests.length,1);
  drop=false;
  await click(view,'确认审图');
  assert.equal(requests.length,2);
  assert.equal(requests[0].action,'review');
  assert.deepEqual(requests[1],requests[0]);
  assert.equal(reviewButton(view,1),null);
  assert.ok(view.getByRole('button',{name:'停止审阅'}));
});

test('stopping a manual review retains the image and has no implicit generation or repair',async t=>{
  const history=nativeHistory(),item=history.rounds[0].candidates[0];
  Object.assign(item,{manualReview:true,visualReview:{status:'pending',model:flashTarget.model}});
  const {requests}=mockProject(t,body=>{
    const next=structuredClone(history);
    next.revision=body.revision+1;
    next.rounds[0].candidates[0].visualReview={status:'not_checked',reason:'审阅已停止，已保留成图。'};
    return next;
  },reviewConfig());
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(history)});
  assert.doesNotMatch(view.container.textContent,/停止审阅会取消本轮未提交的图片/);
  await click(view,'停止审阅');
  const [{actionId,...payload}]=requests;
  assert.ok(actionId);
  assert.deepEqual(payload,{action:'stop',roundId:history.rounds[0].id,expectedProject:binding,revision:history.revision});
  assert.ok(view.getByRole('button',{name:'放大第 1 张'}));
  assert.equal(view.queryByRole('button',{name:'按建议再改一版'}),null);
  assert.equal(reviewButton(view,1).disabled,false);
  assert.equal(requests.length,1);
});

test('reference planning binds the shown analysis settings without authorizing a review of the next result',async t=>{
  const history=nativeHistory(),{settings,requests}=modelService(t,{history});
  settings.analysisTarget=flashTarget;
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(history)});
  await click(view,'用作参考');
  await typePrompt(view,'把图1的衣服换成蓝色');
  settings.analysisTarget={...flashTarget,key:'b'.repeat(64),thinking:true};
  await click(view,'生成图片');
  assert.equal(requests.length,0);
  assert.match(view.getByRole('alert').textContent,/已更改/);
  await click(view,'生成图片');
  assert.deepEqual(requests.map(r=>[r.action,r.refs,r.allowVision,r.allowReview,r.analysisKey]),
    [['generate',[file(0).id],true,false,settings.analysisTarget.key]]);
});

for(const status of ['failed','uncertain','passed','not_checked','pending']){
  test('visual review '+status+' leaves the source intact and only offers an explicit eligible repair',async t=>{
    const history=workflow(['ready']);
    const round=history.rounds[0];
    Object.assign(round,{provider:'ark',allowReview:true});
    round.candidates[0].visualReview={status,issues:['缺少柚子切片'],suggestion:'补上果肉细节',model:'vision-demo'};
    const {requests}=modelService(t,{history});
    const view=await mount(SocialImageProject,{projectId,selectProject,read:read(history)});
    const review=within(view.container.querySelector('.wb-image-review'));
    noReviewControls(view);
    assert.equal(requests.length,0);
    if(!['failed','uncertain'].includes(status)){
      assert.equal(review.queryByRole('button',{name:'按建议再改一版'}),null);
      return;
    }
    assert.ok(review.getByText('缺少柚子切片'));
    assert.ok(review.getByText(/补上果肉细节/));
    await click(review,'按建议再改一版');
    assert.equal(requests.length,0);
    assert.match(review.getByRole('group',{name:'确认修改本图'}).textContent,/保留原图.*1 张.*火山方舟云端/);
    await click(review,'取消');
    assert.equal(requests.length,0);
    await click(review,'按建议再改一版');
    noReviewControls(view);
    assert.match(review.getByRole('group',{name:'确认修改本图'}).textContent,/本图的压缩预览将发给当前分析模型规划修改/);
    await click(review,'确认修改并生成');
    assert.equal(requests.length,1);
    const {action,index,roundId,provider,modelRevision,allowVision,allowReview,confirmed}=requests[0];
    assert.deepEqual({action,index,roundId,provider,modelRevision,allowVision,allowReview,confirmed},
      {action:'repair',index:0,roundId:round.id,provider:'ark',modelRevision:'r1',allowVision:true,allowReview:false,confirmed:true});
    assert.ok(view.getByRole('button',{name:'放大第 1 张'}));
  });
}

test('review stop preserves the ready picture and cancels the remaining queue without authorizing generation',async t=>{
  const history=workflow(['ready','pending']);
  history.rounds[0].candidates[0].visualReview={status:'pending'};
  const {requests}=mockProject(t,body=>workflow(['ready','cancelled'],body.revision+1));
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(history)});
  assert.match(view.container.textContent,/停止审阅会取消本轮未提交的图片/);
  await click(view,'停止审阅');
  assert.equal(requests.length,1);
  const {action,roundId,allowReview,provider}=requests[0];
  assert.deepEqual({action,roundId,allowReview,provider},{action:'stop',roundId:'round-a',allowReview:undefined,provider:undefined});
  assert.ok(view.getByRole('button',{name:'放大第 1 张'}));
  assert.ok(view.getByRole('button',{name:'重试第 2 张'}));
});

test('H3 exposes all ten local canvases before the first read and offline, without submitting on reconnect',async t=>{
  const first=Promise.withResolvers(),actions=[],calls=[];
  let live=null;
  t.mock.method(api,'call',async(method,body)=>{
    calls.push(method);
    if(method==='social-image-config'){
      if(calls.length===1)return first.promise;
      return {provider:'spark',revision:'test',available:{spark:true},h3Image:live};
    }
    if(method==='projects')return {state:binding};
    if(method==='social-image-media')return media(body.id);
    assert.equal(method,'social-image-action');
    actions.push(body);
    return {workflow:workflow(['ready'])};
  });
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  const send=()=>view.getByRole('button',{name:'生成图片'});
  const status=()=>view.container.querySelector('.si-connection').textContent;
  await typePrompt(view,'画一张柚子海报');
  assert.equal(status(),'检查中');
  assert.ok(send().disabled);
  await click(view,'比例与清晰度');
  await click(view,'3:4');
  await act(async()=>first.reject(Error('offline')));
  assert.equal(status(),'连接待确认');
  assert.doesNotMatch(view.container.textContent,/画幅不可用|检查 Spark 连接|刷新画幅|压缩预览/);
  assert.equal(ratioText(view),'3:4 · 1K · 960×1280');
  const sizes=new Set();
  for(const frame of Object.keys(smallSizes)){
    await click(view,'比例与清晰度');
    await click(view,frame);
    await click(view,'比例与清晰度');
    for(const btn of view.container.querySelectorAll('.si-sizes button')){
      assert.equal(btn.disabled,false);
      sizes.add(btn.querySelector('span').textContent.replace(' × ','x').replace(' px',''));
    }
    await click(view,'比例与清晰度');
  }
  assert.deepEqual(sizes,new Set(nativeSizes));
  assert.equal(ratioText(view),'16:9 · 1K · 1536×864');
  await click(view,'生成图片');
  await act(async()=>fireEvent.keyDown(view.getByRole('textbox'),{key:'Enter',metaKey:true}));
  assert.deepEqual(calls,['social-image-config']);
  await click(view,'刷新连接');
  assert.equal(status(),'连接待确认');
  assert.ok(send().disabled);
  live=config({create:allSizes}).h3Image;
  await click(view,'刷新连接');
  assert.equal(status(),'已连接');
  assert.equal(ratioText(view),'16:9 · 1K · 1536×864');
  assert.ok(send().disabled);
  assert.match(view.getByRole('alert').textContent,/重新选择/);
  live=config({create:[]}).h3Image;
  await refreshModel();
  assert.match(view.getByRole('alert').textContent,/暂无匹配的画幅/);
  await click(view,'比例与清晰度');
  assert.equal(view.container.querySelectorAll('.si-menu-ratio button:enabled').length,0);
  assert.equal(ratioText(view),'16:9 · 1K · 1536×864');
  await click(view,'比例与清晰度');
  assert.ok(send().disabled);
  live=nativeConfig();
  await refreshModel();
  assert.equal(send().disabled,false);
  assert.equal(view.getByRole('textbox').value,'画一张柚子海报');
  assert.equal(ratioText(view),'16:9 · 1K · 1536×864');
  assert.deepEqual(actions,[]);
  await click(view,'生成图片');
  assert.deepEqual(actions.map(a=>[a.provider,a.ratio,a.quality,a.allowReview]),[['spark','16:9','1K',false]]);
});

test('a previous smart default is display-only on failure and cannot authorize an upload or cross providers',async t=>{
  globalThis.Image=class{naturalWidth=888;naturalHeight=1184;async decode(){}};
  t.after(()=>{delete globalThis.Image;});
  const calls=[],uploads=[];
  let settings={...config({edit:['960x1280']}),provider:'spark',revision:'r1',available:{spark:true,ark:true}};
  t.mock.method(api,'call',async method=>{
    calls.push(method);
    if(!settings)throw Error('offline');
    return structuredClone(settings);
  });
  t.mock.method(api,'uploadProjectAsset',async request=>uploads.push(request));
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  await act(async()=>fireEvent.change(view.container.querySelector('input[type=file]'),{
    target:{files:[new File(['mock'],'source.png',{type:'image/png'})]}}));
  assert.equal(ratioText(view),'3:4 · 1K · 960×1280');
  settings.h3Image=null;
  await refreshModel();
  assert.equal(ratioText(view),'3:4 · 1K · 960×1280');
  await click(view,'比例与清晰度');
  assert.equal(view.queryByRole('button',{name:'1:1'}),null);
  await click(view,'2K 1536 × 2048 px');
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  await act(async()=>fireEvent.keyDown(view.getByRole('textbox'),{key:'Enter',ctrlKey:true}));
  assert.equal(calls.length,2);
  Object.assign(settings,{provider:'ark',revision:'r2'});
  await refreshModel();
  assert.equal(view.getByRole('button',{name:'生成图片'}).disabled,false);
  settings=null;
  await refreshModel();
  assert.match(view.container.querySelector('.si-provider').textContent,/方舟.*连接待确认.*引用图发往火山方舟云端/);
  assert.doesNotMatch(view.container.textContent,/Spark/);
  await click(view,'比例与清晰度');
  assert.doesNotMatch(view.container.querySelector('.si-menu-ratio').textContent,/1K|960 × 1280/);
  await click(view,'比例与清晰度');
  await click(view,'生成图片');
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  assert.deepEqual(calls,Array(4).fill('social-image-config'));
  assert.deepEqual(uploads,[]);
});

test('repeat, re-edit and both shortcuts ignore old review consent and retain pre-generation planning',async t=>{
  const history=workflow(['ready']);
  const round=history.rounds[0];
  Object.assign(round,{allowReview:true,provider:'spark',refs:[file(7)],count:1,prompt:'给图1换背景'});
  round.candidates[0].visualReview={status:'passed',reason:'历史构图完整。'};
  const {requests}=modelService(t,{history});
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(history)});
  assert.equal(restoredDraft(round).allowReview,undefined);
  noReviewControls(view);
  await click(view,'再来一组');
  for(const key of ['metaKey','ctrlKey']){
    await click(view,'重新编辑');
    await refreshModel();
    noReviewControls(view);
    assert.ok(view.getByText('历史构图完整。'));
    await act(async()=>fireEvent.keyDown(view.getByRole('textbox'),{key:'Enter',[key]:true}));
  }
  assert.deepEqual(requests.map(r=>[r.action,r.provider,r.refs,r.allowVision,r.allowReview]),
    Array(3).fill(['generate','spark',['photo-7'],true,false]));
  assert.equal(round.allowReview,true);
});

for(const [portrait,square,tier] of [['1536x2048','1024x1024','1K'],['960x1280','2048x2048','2K']]){
  test('mixed H3 sizes announce the new tier before selecting '+square+' from '+portrait,async t=>{
    const {settings,requests}=modelService(t);
    settings.h3Image.create=[portrait,square];
    const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
    await typePrompt(view,'画一张柚子海报');
    await click(view,'比例与清晰度');
    await click(view,tier==='2K'?'3:4':'3:4 · 2K');
    assert.ok(ratioText(view).includes(portrait.replace('x','×')));
    await click(view,'比例与清晰度');
    assert.ok(view.getByRole('button',{name:'9:16'}).disabled);
    await click(view,'1:1 · '+tier);
    assert.equal(ratioText(view),'1:1 · '+tier+' · '+square.replace('x','×'));
    assert.equal(view.getByRole('button',{name:'生成图片'}).disabled,false);
    await click(view,'比例与清晰度');
    const enabled=view.container.querySelectorAll('.si-sizes button:enabled');
    assert.equal(enabled.length,1);
    assert.equal(enabled[0].getAttribute('aria-pressed'),'true');
    assert.equal(enabled[0].textContent,tier+' '+square.replace('x',' × ')+' px');
    await click(view,'比例与清晰度');
    assert.deepEqual(requests,[]);
    await click(view,'生成图片');
    assert.deepEqual(requests.map(r=>[r.provider,r.ratio,r.quality]),[['spark','1:1',tier]]);
  });
}

test('smart and explicit ratios retain the chosen tier until the user clicks an advertised alternative',async t=>{
  const {settings,requests}=modelService(t);
  settings.h3Image=nativeConfig();
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(null)});
  await typePrompt(view,'画一张花园海报');
  const pick=async name=>{await click(view,'比例与清晰度');await click(view,name);};
  await pick('3:4');
  await pick('1:1');
  assert.equal(ratioText(view),'1:1 · 1K · 1024×1024');
  settings.h3Image.create=['1536x2048','1024x1024'];
  await refreshModel();
  await pick('智能比例');
  assert.equal(ratioText(view),'智能 · 1:1 · 1K · 1024×1024');
  settings.h3Image=nativeConfig();
  await refreshModel();
  await pick('智能比例');
  assert.equal(ratioText(view),'智能 · 3:4 · 1K · 960×1280');
  await pick('1:1');
  await click(view,'比例与清晰度');
  settings.h3Image.create=['1536x2048','2048x2048'];
  await refreshModel();
  assert.equal(ratioText(view),'1:1 · 1K · 1024×1024');
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  assert.ok(view.getByRole('button',{name:'1K 1024 × 1024 px'}).disabled);
  assert.equal(view.getByRole('button',{name:'1:1 · 2K'}).getAttribute('aria-pressed'),'false');
  await click(view,'智能比例 · 2K');
  assert.equal(ratioText(view),'智能 · 3:4 · 2K · 1536×2048');
  settings.h3Image.create=['960x1280'];
  await refreshModel();
  assert.equal(ratioText(view),'智能 · 3:4 · 2K · 1536×2048');
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  await pick('智能比例 · 1K');
  assert.equal(ratioText(view),'智能 · 3:4 · 1K · 960×1280');
  assert.equal(view.getByRole('button',{name:'生成图片'}).disabled,false);
  assert.deepEqual(requests,[]);
});

test('editing retains a withdrawn manual size and offers only the source aspect and eligible edit tier',async t=>{
  const {settings,requests}=modelService(t);
  settings.h3Image=nativeConfig();
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(workflow(['ready']))});
  await click(view,'用作参考');
  await click(view,'比例与清晰度');
  await click(view,'2K 1536 × 2048 px');
  settings.h3Image.edit=['960x1280','2048x2048'];
  await refreshModel();
  assert.equal(ratioText(view),'3:4 · 2K · 1536×2048');
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  await click(view,'比例与清晰度');
  assert.equal(view.container.querySelector('.si-ratios'),null);
  assert.ok(view.getByRole('button',{name:'2K 1536 × 2048 px'}).disabled);
  await click(view,'1K 960 × 1280 px');
  assert.equal(ratioText(view),'3:4 · 1K · 960×1280');
  assert.deepEqual(requests,[]);
  await click(view,'生成图片');
  assert.deepEqual(requests.map(r=>[r.refs,r.ratio,r.quality,r.allowVision]),[[['photo-0'],'3:4','1K',true]]);
});

const referenceConfig=()=>({...nativeConfig(),reference:nativeSizes});
const elf={id:'archer',width:567,height:800,name:'elf.png'};
const archerRequest='参考图片里的角色，生成一个射箭的动作';
async function uploadElf(t,view){
  globalThis.Image=class{naturalWidth=elf.width;naturalHeight=elf.height;async decode(){}};
  t.after(()=>{delete globalThis.Image;});
  const uploads=[];
  t.mock.method(api,'uploadProjectAsset',async request=>{
    uploads.push(request);
    return {reference:{id:elf.id}};
  });
  await act(async()=>fireEvent.change(view.container.querySelector('input[type=file]'),{
    target:{files:[new File(['sample'],elf.name,{type:'image/png'})]}}));
  return uploads;
}

test('new project lets the planner decide the use of a 567×800 reference and forwards an explicit native canvas',async t=>{
  const actions=[],created=[];
  t.mock.method(api,'call',async(method,body)=>{
    if(method==='social-image-config')return config(referenceConfig());
    if(method==='social-image-state')return {workflow:null};
    if(method==='project-action')return {result:{id:projectId}};
    if(method==='projects')return {state:binding};
    assert.equal(method,'social-image-action');
    actions.push(body);
    return {workflow:workflow(['ready'])};
  });
  const view=await mount(SocialImageStudio,{selectProject,onCreated:id=>created.push(id)});
  await typePrompt(view,archerRequest);
  const uploads=await uploadElf(t,view);
  assert.equal(view.getByRole('button',{name:'AI 判断'}).getAttribute('aria-pressed'),'true');
  assert.ok(view.getByRole('button',{name:'原图修改'}).disabled);
  assert.match(view.container.textContent,/此画幅仅支持参考创作。.*透明区域按白底处理/);
  assert.match(view.container.textContent,/预览发给当前模型分析/);
  assert.equal(ratioText(view),'智能 · 3:4 · 1K · 960×1280');
  await click(view,'比例与清晰度');
  await click(view,'1K 960 × 1280 px');
  await click(view,'比例与清晰度');
  await click(view,'16:9');
  assert.equal(ratioText(view),'16:9 · 1K · 1536×864');
  assert.equal(uploads.length,0);
  await click(view,'生成图片');
  assert.deepEqual(created,[projectId]);
  assert.deepEqual(uploads.map(r=>[r.projectId,r.file.name]),[[projectId,elf.name]]);
  assert.deepEqual(actions.map(r=>[r.referenceMode,r.prompt,r.ratio,r.quality,r.refs,r.allowVision]),
    [['auto',archerRequest,'16:9','1K',[elf.id],true]]);
});

test('all native H3 reference frames use the ordered active slots and independent grant, not edit or create',()=>{
  const caps={version:1,create:[],edit:[],multi:[],reference:nativeSizes};
  const unrelated={...file(2),width:9000,height:400};
  for(const referenceMode of ['auto','reference'])for(const size of nativeSizes){
    const [w,h]=size.split('x').map(Number);
    const ratio=Object.keys(smallSizes).find(r=>{
      const [x,y]=r.split(':').map(Number);return x*h===y*w;
    });
    const quality=smallSizes[ratio]===size?'1K':'2K';
    const draft={...newDraft(),refs:[file(0),elf,unrelated],prompt:'以 @图2 为人物，风格参考 @图1',referenceMode,ratio,quality,chosen:{ratio,quality}};
    assert.equal(nativeSelection(draft,caps).size?.size,size);
    assert.equal(nativeSelection({...draft,prompt:'参考 @图2 和 @图3'},caps).size,undefined);
    assert.equal(nativeSelection({...draft,referenceMode:'edit'},caps).size,undefined);
    assert.equal(nativeSelection(draft,nativeConfig()).size,undefined);
  }
});

test('explicit edit restricts a previous result to its own aspect, independent reference preserves the user’s frame and words',async t=>{
  const {settings,requests}=modelService(t);
  settings.h3Image=referenceConfig();
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(workflow(['ready']))});
  await click(view,'用作参考');
  await typePrompt(view,archerRequest);
  await click(view,'参考创作');
  await click(view,'比例与清晰度');
  await click(view,'9:16');
  await click(view,'原图修改');
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  await click(view,'比例与清晰度');
  assert.equal(view.queryByRole('button',{name:'9:16'}),null);
  assert.ok(view.getByRole('button',{name:'3:4'}));
  await click(view,'参考创作');
  assert.equal(ratioText(view),'9:16 · 1K · 864×1536');
  await click(view,'生成图片');
  assert.deepEqual(requests.map(r=>[r.referenceMode,r.prompt,r.ratio,r.quality,r.refs]),
    [['reference',archerRequest,'9:16','1K',['photo-0']]]);
});

test('a withdrawn reference grant blocks upload before the click arrives, retaining the bound draft across reopens',async t=>{
  const {settings,requests}=modelService(t);
  settings.h3Image=referenceConfig();
  const props={projectId,selectProject,read:read(null),drafts:new Map()};
  const view=await mount(SocialImageProject,props);
  const uploads=await uploadElf(t,view);
  await click(view,'参考创作');
  await typePrompt(view,archerRequest);
  await click(view,'比例与清晰度');
  await click(view,'1K 960 × 1280 px');
  settings.h3Image=nativeConfig();
  await click(view,'生成图片');
  assert.deepEqual([uploads.length,requests.length],[0,0]);
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  view.unmount();
  settings.h3Image=referenceConfig();
  const reopened=await mount(SocialImageProject,props);
  assert.equal(reopened.getByRole('textbox').value,archerRequest);
  assert.equal(reopened.getByRole('button',{name:'参考创作'}).getAttribute('aria-pressed'),'true');
  assert.equal(ratioText(reopened),'3:4 · 1K · 960×1280');
  await click(reopened,'生成图片');
  assert.deepEqual([uploads.length,requests.length],[1,1]);
  assert.equal(requests[0].referenceMode,'reference');
});

test('failed AI decisions retry only analysis and a completed reference round exposes actual checks and mode',async t=>{
  const history=workflow([]);
  const [round]=history.rounds;
  Object.assign(round,{refs:[elf],prompt:archerRequest,ratio:'16:9',quality:'1K',referenceMode:'auto',
    width:1536,height:864,count:1,report:{state:'failed',reason:'请先指定图片用途。',canDirect:true,prompts:['test']}});
  const {settings,requests}=modelService(t,{history});
  settings.h3Image={...referenceConfig(),create:[],edit:[],multi:[]};
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(history)});
  assert.equal(view.queryByRole('button',{name:'直接生成'}),null);
  await click(view,'重试分析');
  assert.deepEqual(requests.map(r=>[r.action,r.allowVision]),[['reanalyze',true]]);
  const complete=structuredClone(history);
  complete.revision+=3;
  Object.assign(complete.rounds[0],{imageMode:'reference',report:{state:'applied',imageMode:'reference'},
    candidates:[{index:0,status:'ready',file:file(0),visualReview:{status:'failed',
      checks:{identity:'passed',action:'uncertain',framing:'failed'}}}]});
  await updateProject(view,{read:read(complete)});
  assert.match(view.container.textContent,/第 1 组 · 参考创作/);
  assert.match(view.container.textContent,/主体一致性 通过 · 动作 待核对 · 构图边界 未通过/);
  assert.equal(requests.length,1);
});

test('changing model cannot turn a chosen independent reference into a same-ratio edit without a new selection',async t=>{
  const {settings,requests}=modelService(t);
  settings.h3Image=referenceConfig();
  const view=await mount(SocialImageProject,{projectId,selectProject,read:read(workflow(['ready']))});
  await click(view,'用作参考');
  await click(view,'参考创作');
  assert.match(view.getByRole('textbox').value,/重新构图/);
  Object.assign(settings,{provider:'ark',revision:'r2'});
  await refreshModel();
  assert.match(view.container.textContent,/当前模型未开放独立参考创作/);
  assert.ok(view.getByRole('button',{name:'生成图片'}).disabled);
  assert.ok(view.getByRole('button',{name:'AI 判断'}).disabled);
  await click(view,'原图修改');
  assert.equal(view.getByRole('textbox').value,referencePrompt);
  await click(view,'生成图片');
  assert.deepEqual(requests.map(r=>[r.provider,r.ratio,r.refs,Object.hasOwn(r,'referenceMode')]),
    [['ark','3:4',['photo-0'],false]]);
});

test('changing the permission or actual route on a lost reply never replays a second independent image job',async t=>{
  const calls=[];
  const caps=referenceConfig();
  t.mock.method(api,'call',async(method,body)=>{
    if(method==='social-image-config')return config(caps);
    if(method==='projects')return {state:binding};
    assert.equal(method,'social-image-action');
    calls.push(body);
    throw Error('response_lost');
  });
  const task={api,session:imageSession(projectId),revision:2,selectProject,progress(){},active:()=>true};
  const draft={...newDraft(),prompt:archerRequest,refs:[file(0)],ratio:'3:4',referenceMode:'auto'};
  await assert.rejects(submitImageAction({...task,draft}),/response_lost/);
  await assert.rejects(submitImageAction({...task,draft:{...draft,referenceMode:'reference'}}),/social_image_recheck/);
  assert.equal(calls.length,1);
  const round={...draft,id:'previous',imageMode:'reference',ratio:'3:4',quality:'2K'};
  const retry={...task,rounds:[round],fields:{action:'retry',roundId:round.id,index:0}};
  caps.reference=[];
  await assert.rejects(submitImageAction(retry),/unsupported_spark_image_size/);
  assert.equal(calls.length,1);
  await assert.rejects(submitImageAction({...retry,fields:{...retry.fields,action:'recover'}}),/response_lost/);
  assert.deepEqual(calls.map(c=>c.action),['generate','recover']);
});

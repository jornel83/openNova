import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { PROJECT_CONTINUATION_TEXT } from '../projects/continuation.mjs';

const root = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(root, 'engine/harness/packages/client/ui-primitives/package.json'));
const { JSDOM } = require('jsdom');
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
globalThis.window = dom.window;
globalThis.document = dom.window.document;
globalThis.HTMLElement = dom.window.HTMLElement;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const React = require('react');
const { render, renderHook, fireEvent, act, cleanup, waitFor, within } = require('@testing-library/react');

const directory = mkdtempSync(join(tmpdir(), 'nova-gen-cards-view-'));
const bundle = await build({
  stdin: {
    contents: [
      "export { DeveloperModeContext } from './services/bot/web/developer-mode.jsx';",
      "export { ProjectConversationStream } from './services/bot/web/workbench-conversation.jsx';",
      "export { ConversationMessage } from './services/bot/web/conversation-message.jsx';",
      "export { NewProject, ProjectPage, ProjectNav } from './services/bot/web/workbench-projects.jsx';",
      "export { ReviewVideo } from './services/bot/web/review-video.jsx';",
      "export { api, useProjectConversation } from './services/bot/web/workbench-data.mjs';",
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
const { DeveloperModeContext, ProjectConversationStream, ConversationMessage, NewProject, ProjectPage, ProjectNav, ReviewVideo, api, useProjectConversation } = require(join(directory, 'views.cjs'));

afterEach(() => cleanup());
after(() => {
  dom.window.close();
  rmSync(directory, { recursive: true, force: true });
});

test('a verified report can open native upgrade directly, with live evidence and no implicit writes',async t=>{
  const task={id:'dev',projectId:'p',kind:'agent',runId:'run',reportId:'report',reviewVersion:'review',assignmentVersion:1,
    selfDevelopment:true,status:'completed',canContinue:true,reviewStatus:'accepted',workspaceMode:'code',mode:'edit'};
  const message={id:'notice',kind:'task_notification',projectId:'p',taskId:'dev',runId:'run',reportId:'report',reviewId:'review',
    assignmentVersion:1,notificationStatus:'accepted',text:'验收完成。',createdAt:10};
  const report={runId:'run',id:'report',evidence:{candidateReview:{status:'passed',patchCurrent:true,patchSha256:'sha'}}};
  const patch={revision:'rev',patchSha256:'sha'};
  let detail={task,teamReview:{current:report},applications:[]},diff=patch,resolveDiff;
  const calls=[],opened=[];
  t.mock.method(api,'call',async(name,body)=>{
    calls.push({name,body});
    if(name==='background-task')return detail;
    if(name==='background-task-diff')return diff;
    if(name==='background-task-feature-upgrade')return {cancelled:true};
    throw Error(name);
  });
  const stream=(current=task,options={},enabled=true)=>React.createElement(DeveloperModeContext.Provider,{value:{enabled}},React.createElement(ProjectConversationStream,{
    project:{id:'p'},tasks:[current],messages:[message],online:true,onOpenTask:id=>opened.push(id),...options}));
  const view=render(stream(task,{},false));
  assert.ok(view.getByText('查看关联任务'));
  assert.equal(view.queryByRole('button',{name:/升级|安装/}),null);
  view.rerender(stream());
  const button=()=>view.getByRole('button',{name:'应用并升级正式版…'});
  const click=()=>act(async()=>{fireEvent.click(button());});
  fireEvent.click(view.getByText('查看任务详情'));
  assert.deepEqual(opened,['dev']);
  assert.equal(calls.length,0);
  for(const options of [{busy:true},{online:false},{loading:true}]){
    view.rerender(stream(task,options));
    assert.ok(button().disabled);
  }
  view.rerender(stream());
  await click();
  assert.deepEqual(calls.map(c=>c.name),['background-task','background-task-diff','background-task-feature-upgrade']);
  assert.deepEqual(calls[2].body,{id:'dev',runId:'run',reportId:'report',patchSha256:'sha',revision:'rev',actionId:calls[2].body.actionId});
  assert.ok(calls[2].body.actionId);
  assert.ok(!button().disabled);
  calls.length=0;
  detail={...detail,task:{...task,reportId:'changed'}};
  await click();
  assert.equal(calls.length,1);
  detail={...detail,task};
  diff={...patch,patchSha256:'changed'};
  await click();
  assert.match(view.getByRole('alert').textContent,/差异已变化/);
  assert.deepEqual(calls.map(c=>c.name),['background-task','background-task','background-task-diff']);
  diff=new Promise(resolve=>{resolveDiff=resolve;});
  await click();
  assert.ok(view.getByText('正在核对修改…').disabled);
  fireEvent.click(view.getByText('正在核对修改…'));
  view.rerender(stream(task,{online:false}));
  await act(async()=>resolveDiff(patch));
  assert.equal(calls.length,5);
  view.rerender(stream());
  diff=new Promise(resolve=>{resolveDiff=resolve;});
  await click();
  view.rerender(stream({...task,runId:'next'}));
  await act(async()=>resolveDiff(patch));
  assert.equal(calls.length,7);
  const applied={...task,canContinue:false,featureRelease:{phase:'applied'}};
  detail={...detail,task:applied,applications:[{status:'applied',...patch}]};
  view.rerender(stream(applied));
  await act(async()=>{fireEvent.click(view.getByText('构建并安装正式版…'));});
  assert.deepEqual(calls.slice(7).map(c=>c.name),['background-task','background-task-feature-upgrade']);
  view.rerender(stream({...task,featureRelease:{phase:'installed',build:85,version:'26.1226.85'}}));
  assert.ok(view.getByText('已生效 · 版本 26.1226.85'));
  assert.equal(view.queryByText('应用并升级正式版…'),null);
  const before=calls.length;
  view.rerender(stream({...task,featureRelease:{phase:'failed',message:'备份失败。'}}));
  assert.ok(view.getByRole('button',{name:'重新安装…'}));
  const history={phase:'superseded',message:'当前 Build 77 已高于原目标 Build 75，无需重新安装。'};
  view.rerender(stream({...task,featureRelease:history}));
  assert.ok(view.getByText('已有更新版本').closest('[data-phase="superseded"]'));
  assert.ok(view.getByText(history.message));
  assert.equal(view.queryByRole('button',{name:/升级|安装/}),null);
  assert.doesNotMatch(view.container.textContent,/备份失败|升级未完成|未提交的改动/);
  fireEvent.click(view.getByText('查看任务详情'));
  assert.deepEqual(opened,['dev','dev']);
  assert.equal(calls.length,before);
  detail={task,teamReview:{current:report},applications:[]};
  view.rerender(stream());
  diff=new Promise(resolve=>{resolveDiff=resolve;});
  await click();
  assert.ok(view.getByText('正在核对修改…'));
  view.rerender(stream(task,{},false));
  await act(async()=>resolveDiff(patch));
  assert.equal(view.queryByRole('button',{name:/升级|安装/}),null);
  assert.deepEqual(calls.slice(before).map(c=>c.name),['background-task','background-task-diff']);
});

test('a Spark card updates from queued to failed and the follow-up shows the receipt independently of the film task', () => {
  const project = { id:'film-project' };
  const pending = { id:'image-s02', projectId:project.id, requestId:'make', kind:'tool', operation:'image_generate',
    status:'pending', targetPath:'/film/s02.png', generation:{provider:'spark', taskId:'h3-image-receipt', status:'queued'} };
  const failed = {...pending, status:'failed', error:'spark_image_generation_failed'};
  const make = {id:'make',input:'生成 S02',status:'completed',text:'提交时正在排队'};
  const check = {id:'check',input:'现在进度如何',status:'failed',error:'routing_timeout'};
  const film = {id:'film',projectId:project.id,requestId:'older',title:'旧样片',filmProduction:{version:'v1'}};
  const stream = (record, messages) => React.createElement(ProjectConversationStream, {
    project, tasks:[film], messages, approvals:[record,{...record,id:'foreign',projectId:'other'}],
  });
  const view = render(stream(pending,[make]));
  const card = view.getByRole('region',{name:'Spark 图片生成'});
  assert.match(card.textContent,/Spark 排队中/);
  view.rerender(stream(failed,[make]));
  assert.equal(view.getByRole('region',{name:'Spark 图片生成'}),card);
  assert.match(card.textContent,/执行失败.*目标文件.*s02.png.*h3-image-receipt.*spark_image_generation_failed/s);
  assert.doesNotMatch(card.textContent,/已保存|排队中/);
  view.rerender(stream(failed,[make,check]));
  assert.equal(view.getAllByRole('region',{name:'Spark 图片生成'}).length,2);
  assert.ok(view.getByRole('button',{name:/^项目影片 · 旧样片/}));
  view.rerender(stream(failed,[make,check,{id:'new',input:'另一个问题',status:'completed'}]));
  assert.equal(view.getAllByRole('region',{name:'Spark 图片生成'}).length,1);
});

test('related project tasks update the same image card outside the conversation window', async t => {
  const project = {id:'film-project', name:'测试项目'};
  const image = {id:'job',createdAt:1,status:'pending',provider:'spark',providerStatus:'queued',
    providerTaskId:'h3-image-receipt',targetPath:'/film/s02.png'};
  let approvals = [];
  let notify;
  t.mock.method(api,'events',async (_cursor,onEvent) => { notify = onEvent; });
  t.mock.method(api,'call',async name => {
    if (name === 'project-detail') return {project,summary:{imageGenerations:[image]},tasks:[]};
    if (name === 'snapshot') return {messages:[],approvals,cursor:{seq:1}};
    if (name === 'model-settings') return {providers:[]};
    throw Error(name);
  });
  const view = render(React.createElement(ProjectPage,{id:project.id,showInfo:'tasks'}));
  const card = await view.findByRole('region',{name:'Spark 图片生成'});
  assert.match(card.textContent,/Spark 排队中/);
  approvals = [{id:'job',createdAt:1,projectId:project.id,operation:'image_generate',status:'failed',targetPath:image.targetPath,
    generation:{provider:'spark',taskId:image.providerTaskId},error:'spark_image_generation_failed'}];
  notify({type:'operation.updated'});
  await view.findByText('执行失败');
  assert.equal(view.getByRole('region',{name:'Spark 图片生成'}),card);
  assert.match(card.textContent,/执行失败.*s02.png.*h3-image-receipt.*spark_image_generation_failed/s);
});

test('dismissing film and Spark cards independently survives a remount and keeps history recoverable', () => {
  const messages=[
    {id:'make',input:'生成图片和样片',status:'completed'},
    {id:'follow',input:'查看进度',status:'completed'},
  ];
  const stream=(projectId, taskId='shared', imageId='shared', status='pending')=>React.createElement(ProjectConversationStream,{
    project:{id:projectId},messages,
    tasks:[{id:taskId,projectId,requestId:'make',title:'样片',filmProduction:{version:'v1'}}],
    approvals:[{id:imageId,projectId,requestId:'make',operation:'image_generate',status,
      targetPath:'/film/result.png',generation:{provider:'spark',status:'queued'}}],
  });
  const film={name:/^项目影片 · 样片/},image={name:'Spark 图片生成'};
  const projectId='dismiss-history';
  const first=render(stream(projectId));
  fireEvent.click(first.getByRole('button',{name:/^关闭任务卡片：项目影片/}));
  assert.equal(first.queryByRole('button',film),null);
  assert.equal(first.getAllByRole('region',image).length,2);
  fireEvent.click(first.getAllByRole('button',{name:/^关闭图片卡片/}).at(-1));
  assert.equal(first.queryByRole('region',image),null);
  assert.ok(first.getByText('生成图片和样片'));
  first.unmount();

  const restored=render(stream(projectId));
  assert.ok(restored.getByRole('button',{name:/^展开任务卡片/}));
  assert.ok(restored.getByRole('button',{name:/^展开图片卡片/}));
  restored.rerender(stream(projectId,'shared','shared','completed'));
  assert.equal(restored.queryByRole('region',image),null);
  restored.rerender(stream('dismiss-other'));
  assert.ok(restored.getByRole('button',film));
  assert.equal(restored.getAllByRole('region',image).length,2);
  restored.rerender(stream(projectId,'new-task','new-image'));
  assert.ok(restored.getByRole('button',film));
  assert.equal(restored.getAllByRole('region',image).length,2);
  restored.rerender(stream(projectId));
  fireEvent.click(restored.getByRole('button',{name:/^展开图片卡片/}));
  assert.equal(restored.getAllByRole('region',image).length,2);
  assert.equal(restored.queryByRole('button',film),null);
  fireEvent.click(restored.getByRole('button',{name:/^展开任务卡片/}));
  assert.ok(restored.getByRole('button',film));
});

test('project related tasks retain a dismissed film and its independently dismissed image receipt',async t=>{
  const project={id:'dismiss-related',sceneId:'film',name:'样片制作'};
  const task={id:'master',projectId:project.id,requestId:'old',title:'测试样片',filmProduction:{version:'v1'}};
  const job={id:'frame',projectId:project.id,requestId:'old',operation:'image_generate',status:'pending',
    targetPath:'/film/frame.png',generation:{provider:'spark',status:'queued'}};
  t.mock.method(api,'call',async name=>{
    if(name==='project-detail')return {project,filmTasks:[task]};
    if(name==='snapshot')return {messages:[{id:'check',input:'还有什么任务',status:'completed'}],approvals:[job]};
    if(name==='model-settings')return {providers:[]};
    throw Error(name);
  });
  const opened=[];
  const page=showInfo=>React.createElement(ProjectPage,{id:project.id,showInfo,onTask:id=>opened.push(id)});
  const view=render(page(false));
  fireEvent.click(await view.findByRole('button',{name:/^关闭任务卡片/}));
  assert.deepEqual(opened,[]);
  fireEvent.click(view.getByRole('button',{name:/^关闭图片卡片/}));
  assert.equal(view.queryByRole('region',{name:'Spark 图片生成'}),null);
  view.rerender(page('tasks'));
  const drawer=within(view.getByRole('region',{name:'最近图片生成'}));
  assert.match(drawer.getByRole('region',{name:'Spark 图片生成'}).textContent,/frame\.png/);
  fireEvent.click(view.getByRole('button',{name:/测试样片.*v1/}));
  assert.deepEqual(opened,['master']);
});

test('a finished film shot appears live in its project conversation, reopens, and accepts the displayed file', async t => {
  const project = {id:'inline-review', name:'样片测试', sceneId:'film'};
  const state = {projectId:project.id, focus:'work', revision:7};
  const expectedProject = {projectId:project.id, revision:7};
  const taskId = 'film-master';
  const item = {projectId:project.id, taskId, version:'v2', shotId:'S05', sha256:'5'.repeat(64), createdAt:200, accepted:false};
  const expectedCall = {id:taskId, expectedProject, shotId:item.shotId, sha256:item.sha256};
  const task = {id:taskId, projectId:project.id, requestId:'previous', status:'waiting_event', title:'阶段二',
    updatedAt:10, filmProduction:{version:item.version, reviewItems:[]}};
  const message = {id:'start', input:'生成 S05', text:'S05 已提交。', status:'completed', createdAt:100};
  const previews = [], approvals = [];
  let live = task, notify;
  t.mock.method(api,'events',async (_cursor, callback)=>{notify=callback;});
  t.mock.method(api,'call',async (name,body)=>{
    if (name==='project-detail') return {project,filmTasks:[task]}; // The detail poll still has the old revision.
    if (name==='projects') return {state};
    if (name==='snapshot') return {messages:[message],projects:{state},tasks:{tasks:[live]},cursor:{seq:1}};
    if (name==='model-settings') return {providers:[]};
    if (name==='background-film-production-preview') {previews.push(body);return new Blob(['clip'],{type:'video/mp4'});}
    if (name==='background-film-production-review') {
      approvals.push(body);
      live={...live,updatedAt:300,filmProduction:{...live.filmProduction,reviewItems:[{...item,accepted:true}]}};
      return {...live.filmProduction,projectId:project.id,taskId,shots:[{id:'S05',review:{status:'accepted',sha256:item.sha256}}]};
    }
    throw Error(name);
  });
  const page=()=>React.createElement(ProjectPage,{id:project.id,catalogState:state});
  const region={name:'S05 样片审阅'};
  const view=render(page());
  await view.findByText('S05 已提交。');
  assert.equal(view.queryByRole('region',region),null);
  live={...task,updatedAt:200,filmProduction:{...task.filmProduction,reviewItems:[item]}};
  await act(async()=>notify({type:'task.updated'}));
  const card=await view.findByRole('region',region);
  await waitFor(()=>assert.ok(card.querySelector('video')?.controls));
  assert.deepEqual(previews,[expectedCall]);
  await act(async()=>notify({type:'task.updated'}));
  assert.equal(view.getAllByRole('region',region).length,1);
  view.unmount();
  const reopened=render(page());
  const restored=await reopened.findByRole('region',region);
  assert.equal(reopened.getAllByRole('region',region).length,1);
  await act(async()=>fireEvent.click(within(restored).getByRole('button',{name:'认可 S05 样片'})));
  assert.deepEqual(approvals,[expectedCall]);
  assert.match(restored.textContent,/已认可/);
});

test('inline shot feedback checks the latest version before opening a draft',async t=>{
  const project={id:'review-feedback',sceneId:'film'},state={projectId:project.id,revision:1,focus:'work'};
  const item={projectId:project.id,taskId:'main',version:'v3',shotId:'S05',sha256:'a'.repeat(64),createdAt:300,accepted:false};
  const task={id:item.taskId,projectId:project.id,title:'S05',status:'completed',updatedAt:300,filmProduction:{version:item.version,reviewItems:[item]}};
  let currentHash=item.sha256;
  const checked=[],feedback=[];
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='project-detail')return {project,filmTasks:[task]};
    if(name==='snapshot')return {messages:[{id:'prior',createdAt:200,input:'生成 S05',status:'completed'}],projects:{state}};
    if(name==='projects')return {state};
    if(name==='model-settings')return {providers:[]};
    if(name==='background-film-production-preview')return new Blob(['clip'],{type:'video/mp4'});
    if(name==='background-film-production-status'){
      checked.push(body);
      return {projectId:project.id,taskId:task.id,version:item.version,shots:[{id:item.shotId,kind:'generate',fileStatus:'available',artifact:{sha256:currentHash}}]};
    }
    throw Error(name);
  });
  const view=render(React.createElement(ProjectPage,{id:project.id,catalogState:state,onRequestShotChange:shot=>feedback.push(shot)}));
  const button=await view.findByRole('button',{name:'S05 提修改意见'});
  await act(async()=>fireEvent.click(button));
  const {accepted,createdAt,...target}=item;
  assert.deepEqual(feedback,[target]);
  currentHash='b'.repeat(64);
  await act(async()=>fireEvent.click(button));
  assert.equal(feedback.length,1);
  assert.deepEqual(checked,[1,2].map(()=>({id:task.id,expectedProject:{projectId:project.id,revision:1}})));
});

test('a supervisor notice reveals the matching closed review in place and never links an older file to a new take',async t=>{
  const project={id:'inline-notification'};
  const item={projectId:project.id,taskId:'film',shotId:'S05',version:'v2',sha256:'5'.repeat(64),createdAt:200,accepted:false};
  const task={id:item.taskId,title:'阶段 2',projectId:project.id,filmProduction:{
    version:item.version,reviewItems:[item],progress:{phase:'review_shots',reviewShotIds:[item.shotId]},
  }};
  const notice={id:'chief',createdAt:300,projectId:project.id,kind:'task_notification',taskId:task.id,
    text:'S05 可以审阅',filmReviewTargets:[{shotId:item.shotId,sha256:item.sha256}]};
  const opened=[];
  t.mock.method(api,'call',async name=>{
    assert.equal(name,'background-film-production-preview');return new Blob(['clip'],{type:'video/mp4'});
  });
  const stream=(messages)=>React.createElement(ProjectConversationStream,{
    project,tasks:[task],messages,onOpenTask:id=>opened.push(id),online:true,
    filmReview:{state:{projectId:project.id,revision:1,focus:'work'}},
  });
  const view=render(stream([notice]));
  const region={name:'S05 样片审阅'};
  await waitFor(()=>assert.ok(view.getByRole('region',region).querySelector('video')));
  fireEvent.click(view.getByRole('button',{name:/关闭审阅卡片/}));
  assert.equal(view.queryByRole('region',region),null);
  const link={name:'审阅 S05 样片'};
  await act(async()=>fireEvent.click(view.getByRole('button',link)));
  await waitFor(()=>assert.ok(document.activeElement===view.getByRole('region',region),'review receives focus'));
  await waitFor(()=>assert.equal(view.container.querySelectorAll('video').length,1));
  assert.deepEqual(opened,[]);
  view.rerender(stream([{...notice,filmReviewTargets:[{shotId:item.shotId,sha256:'a'.repeat(64)}]}]));
  assert.equal(view.queryByRole('button',link),null);
  await act(async()=>fireEvent.click(view.getByRole('button',{name:/^阶段 2/})));
  assert.deepEqual(opened,[task.id]);
});

test('an older film master opens from the project conversation even after its failed dispatch leaves recent tasks',async t=>{
  const project={id:'film-project',sceneId:'film',name:'医美制作'},opened=[];
  const master={id:'master-id',projectId:project.id,status:'failed',title:'换角样片',filmProduction:{version:'v1',progress:{phase:'review_shots',label:'S06 新版待审阅',summary:'S06 可播放并审阅。'}}};
  const accepted={...master,id:'old-master',filmProduction:{version:'v0',progress:{phase:'accepted',label:'成片已认可',summary:'已保存认可。',hideFromDock:true}}};
  t.mock.method(api,'call',async name=>{
    if(name==='project-detail')return {project,tasks:[],filmTasks:[master,accepted]};
    if(name==='snapshot')return {messages:[{id:'today',input:'继续查看',status:'completed',kind:'request',text:'已查看'}]};
    if(name==='model-settings')return {providers:[]};
    throw Error(name);
  });
  const view=render(React.createElement(ProjectPage,{id:project.id,onTask:id=>opened.push(id)}));
  const card=await view.findByRole('button',{name:/^项目影片 · 换角样片/});
  assert.match(card.textContent,/S06 新版待审阅.*v1.*S06 可播放并审阅/);
  await act(async()=>fireEvent.click(card));
  assert.deepEqual(opened,['master-id']);
  view.rerender(React.createElement(ProjectPage,{id:project.id,showInfo:true,onTask:id=>opened.push(id)}));
  await act(async()=>fireEvent.click(view.getByRole('button',{name:/换角样片.*v0.*成片已认可/})));
  assert.deepEqual(opened,['master-id','old-master']);
});

test('workbench keeps the practice failure and reply distinct, handles disabled, busy and uncertain launches without replay',async t=>{
  const row={id:'read',kind:'request',projectId:'p',input:'练习',status:'completed',text:'电脑操作结果被隐藏了。',computerOnly:true,
    computerOutcome:{status:'not_executed',reason:'app_unavailable',practice:true}};
  const replies=[{code:'computer_disabled'},{code:'computer_busy'},{practiceOpened:false,notice:'private text'},
    {code:'private text'},{practiceOpened:true}];
  t.mock.method(api,'call',async()=>{const next=replies.shift();if(next.code)throw next;return next;});
  const show=(message,extra={})=>React.createElement(ProjectConversationStream,{project:{id:'p'},messages:[message],online:true,...extra});
  const view=render(show(row));
  const panel=()=>view.getByRole('region',{name:'电脑操作记录'});
  assert.match(panel().textContent,/未执行.*请先打开目标应用/);
  assert.ok(view.getByText(row.text));
  assert.equal(api.call.mock.calls.length,0);
  const launch=()=>view.getByRole('button',{name:'打开练习应用'});
  for(const options of [{online:false},{busy:true},{project:{id:'other'}}]){
    view.rerender(show(row,options));
    assert.ok(launch().disabled);
  }
  view.rerender(show(row));
  for(const notice of [/开启电脑操作/,/稍后再试/,/无法确认是否打开/,/无法确认是否打开/,/手动发送/]){
    await act(async()=>fireEvent.click(launch()));
    assert.match(panel().textContent,notice);
    assert.doesNotMatch(panel().textContent,/private text/);
  }
  assert.equal(api.call.mock.calls.length,5);
  for(const call of api.call.mock.calls)assert.deepEqual(call.arguments,['computer-use',{action:'practice'},false]);
  view.rerender(show({...row,computerOutcome:{status:'not_executed',reason:'app_unavailable'}}));
  assert.equal(view.queryByRole('button',{name:'打开练习应用'}),null);
  view.rerender(show({...row,text:'',computerOutcome:{status:'failed'},computerReceipts:['read']}));
  assert.match(panel().textContent,/执行失败.*已读取窗口控件/);
  assert.doesNotMatch(view.container.textContent,/本轮已完成|仅重试总结/);
});

test('workbench offers retry only for a safe timeout and discloses the model call before submitting',async t=>{
  const row={id:'timeout',kind:'request',projectId:'p',input:'查看示例窗口',status:'cancelled',computerOnly:true,
    computerOutcome:{status:'not_executed',reason:'timeout'},computerRetryAvailable:true};
  const replies=['computer_disabled','computer_retry_model_changed','computer_retry_unavailable','private detail'];
  t.mock.method(api,'call',async()=>{throw Error(replies.shift());});
  const show=(message,extra={})=>React.createElement(ProjectConversationStream,{project:{id:'p'},messages:[message],online:true,...extra});
  const view=render(show(row));
  const panel=()=>view.getByRole('region',{name:'电脑操作记录'});
  const action=()=>view.queryByRole('button',{name:'重新发起请求'});
  assert.match(panel().textContent,/确认超时.*重新调用原模型.*模型额度.*重新确认/);
  for(const options of [{online:false},{busy:true},{project:{id:'other'}}]){
    view.rerender(show(row,options));
    assert.ok(action().disabled);
  }
  for(const patch of [{computerRetryAvailable:undefined},{computerOnly:false},{status:'completed'},
    {computerReceipts:['read']},{computerOutcome:{status:'not_executed',reason:'denied'}},{computerOutcome:{status:'uncertain'}}]){
    view.rerender(show({...row,...patch}));
    assert.equal(action(),null);
  }
  view.rerender(show(row));
  assert.equal(api.call.mock.calls.length,0);
  for(const notice of [/开启电脑操作/,/选回原来的提供商和模型/,/最新记录/,/无法确认是否已发起/]){
    await act(async()=>fireEvent.click(action()));
    assert.match(view.getByRole('alert').textContent,notice);
    assert.doesNotMatch(panel().textContent,/private detail/);
  }
  assert.equal(api.call.mock.calls.length,4);
  for(const call of api.call.mock.calls)assert.deepEqual(call.arguments,['computer-retry',{id:row.id},false]);
});

test('workbench uses only the computer summary endpoint and renders durable results as inert text',async t=>{
  const project={id:'p'},state={projectId:project.id,focus:'work',revision:2};
  const failed={id:'failed',kind:'request',input:'填写并预览',projectId:project.id,binding:state,status:'failed',computerOnly:true,
    diagnostic:{code:'model_provider_failed',stage:'conversation',modelStep:4},
    computerReceipts:['read','fill_verified','preview_matched'],computerSummary:{status:'ready',attempt:0}};
  const calls=[],pending=Promise.withResolvers();
  t.mock.method(api,'call',(...args)=>{calls.push(args);return pending.promise;});
  const stream=(message)=>React.createElement(ProjectConversationStream,{project,online:true,messages:[message],approvals:[],tasks:[]});
  const view=render(stream(failed));
  const panel=view.getByRole('region',{name:'电脑操作记录'});
  assert.match(panel.textContent,/已读取窗口控件.*已填写并回读.*预览结果与输入框内容一致/);
  assert.equal(view.queryByRole('button',{name:'继续未完成的任务'}),null);
  const button=view.getByRole('button',{name:'仅重试总结'});
  await act(async()=>{fireEvent.click(button);fireEvent.click(button);});
  assert.ok(button.disabled);
  assert.deepEqual(calls,[['computer-summary',{id:'failed',attempt:0}]]);
  const text='[链接](https://example.org)\n```json-render\n{"root":"button"}\n```';
  const done={...failed,computerSummary:{status:'completed',attempt:1,text}};
  await act(async()=>pending.resolve({computerSummary:done.computerSummary}));
  assert.equal(view.getByLabelText('模型总结').querySelector('p').textContent,text);
  assert.equal(panel.querySelector('button,a'),null);
  view.unmount();
  const restored=render(stream(done));
  assert.equal(restored.getByLabelText('模型总结').querySelector('p').textContent,text);
  assert.match(restored.container.querySelector('details').textContent,/model_provider_failed/);
  assert.equal(calls.length,1);
});

test('a rejected summary submission refreshes the record, hides remote errors and never resubmits on its own',async t=>{
  const row={id:'x',kind:'request',input:'电脑操作',status:'failed',projectId:'p',computerOnly:true,
    computerReceipts:['click_dispatched'],computerSummary:{status:'failed',attempt:2}};
  const errors=['computer_summary_model_changed','computer_summary_stale','unknown_secret_text'];
  let refreshed=0;
  t.mock.method(api,'call',async()=>{throw Error(errors.shift());});
  const view=render(React.createElement(ProjectConversationStream,{project:{id:'p'},messages:[row],online:true,onRefresh:()=>{refreshed++;}}));
  for(const label of [/选回原模型/,/总结状态已更新/,/无法确认总结进度/]){
    await act(async()=>fireEvent.click(view.getByRole('button',{name:'仅重试总结'})));
    assert.match(view.getByRole('alert').textContent,label);
    assert.doesNotMatch(view.container.textContent,/unknown_secret_text/);
  }
  assert.equal(refreshed,3);
  assert.equal(api.call.mock.calls.length,3);
  for(const call of api.call.mock.calls)assert.deepEqual(call.arguments,['computer-summary',{id:'x',attempt:2}]);
});

test('a timed-out project turn continues on click and an uncertain submission reuses its request ID',async t=>{
  const project={id:'film',name:'医美05'},state={projectId:project.id,focus:'work',revision:4};
  const failed={id:'probe',input:'读取模板后等待确认',source:'web',kind:'request',projectId:project.id,
    binding:state,entryProject:state,projectScoped:true,status:'failed',diagnostic:{code:'model_endpoint_timeout',stage:'conversation',modelStep:2}};
  const asks=[],messages=[failed];
  const pending=Promise.withResolvers();
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='project-detail')return {project};
    if(name==='model-settings')return {providers:[]};
    if(name==='projects')return {state};
    if(name==='snapshot')return {messages:[...messages],projects:{state}};
    if(name==='ask'){
      asks.push(body);
      if(asks.length===1)return pending.promise;
      messages.push({id:body.id,kind:'request',input:body.text,status:'running'});
      return {id:body.id};
    }
    throw Error(name);
  });
  const view=render(React.createElement(ProjectPage,{id:project.id}));
  const name='继续未完成的任务';
  const button=await view.findByRole('button',{name});
  assert.equal(asks.length,0);
  await act(async()=>{fireEvent.click(button);fireEvent.click(button);});
  assert.equal(asks.length,1);
  assert.equal(button.disabled,true);
  await act(async()=>pending.reject(Object.assign(Error('network'),{code:'network'})));
  await act(async()=>fireEvent.click(button));
  assert.deepEqual(asks[1],asks[0]);
  assert.deepEqual(asks[0],{id:asks[0].id,text:PROJECT_CONTINUATION_TEXT,source:'web',projectScoped:true,
    expectedProject:{projectId:project.id,revision:4},continuationOf:failed.id});
  assert.notEqual(asks[0].id,failed.id);
  await waitFor(()=>assert.equal(view.queryByRole('button',{name}),null));
});

test('viewing B ignores A’s detached drafts from snapshots and global events, then streams B normally',async t=>{
  const draft=(id,text)=>({requestId:id,attemptId:'attempt',revision:1,status:'streaming',text});
  let notify;
  t.mock.method(api,'events',async(_,onEvent)=>{notify=onEvent;});
  t.mock.method(api,'call',async(name,body)=>{
    assert.equal(name,'snapshot');
    assert.equal(body.projectId,'B');
    return {messages:[{id:'request-B'}],cursor:{hostEpoch:'host',seq:1},replyStream:draft('request-A','后台任务 A')};
  });
  const view=renderHook(()=>useProjectConversation('B'));
  await waitFor(()=>assert.ok(view.result.current.online));
  assert.equal(view.result.current.replyStream.draft,null);
  const send=(id,seq,text)=>notify({type:'reply.stream',hostEpoch:'host',requestId:id,seq,payload:draft(id,text)});
  await act(async()=>send('request-A',2,'A 正在接续'));
  assert.equal(view.result.current.replyStream.draft,null);
  await act(async()=>send('request-B',3,'B 的回复'));
  assert.equal(view.result.current.replyStream.draft.text,'B 的回复');
  await act(async()=>send('request-A',4,'A 再次接续'));
  assert.equal(view.result.current.replyStream.draft.text,'B 的回复');
});

test('a parked project shows its reconnect time, leaves the composer free, and can cancel while another project runs',async t=>{
  const project={id:'parked',name:'医美05'},state={projectId:project.id,revision:4,focus:'work'};
  const message={id:'original',projectId:project.id,kind:'request',input:'检查模板',status:'waiting_network',
    networkWait:{step:2,attempt:3,nextRetryAt:Date.now()+60_000}};
  const pending=Promise.withResolvers(),cancelled=[];
  let busy=false,notify;
  t.mock.method(api,'events',async(_,onEvent)=>{notify=onEvent;});
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='project-detail')return {project};
    if(name==='model-settings')return {providers:[]};
    if(name==='snapshot')return {messages:[{...message}],projects:{state},busy,activeId:busy?'other-project-turn':null,cursor:{seq:1}};
    if(name==='cancel'){
      cancelled.push(body.id);
      await pending.promise;
      message.status='cancelled';
      return message;
    }
    throw Error(name);
  });
  const view=render(React.createElement(ProjectPage,{id:project.id}));
  await view.findByText(/第 2 个模型步骤正在等待网络.*预计 \d\d:\d\d:\d\d 重连/);
  fireEvent.change(view.getByPlaceholderText('继续围绕当前项目提要求…'),{target:{value:'另一条消息'}});
  assert.equal(view.getByRole('button',{name:'发送'}).disabled,false);
  busy=true;notify({type:'request.updated'});
  await waitFor(()=>assert.equal(view.getByRole('button',{name:'发送'}).disabled,true));
  assert.equal(view.queryByRole('button',{name:'停止生成'}),null);
  const cancel=view.getByRole('button',{name:'取消等待'});
  assert.equal(cancel.disabled,false);
  await act(async()=>{fireEvent.click(cancel);fireEvent.click(cancel);});
  assert.deepEqual(cancelled,[message.id]);
  assert.equal(cancel.disabled,true);
  await act(async()=>pending.resolve());
  await view.findByText('已取消本轮回答。');
  assert.equal(view.queryByRole('button',{name:'取消等待'}),null);
});

test('a project message uploads selected files once and retries the same images and text', async t=>{
  const project={id:'pictures',name:'参考图'},state={projectId:project.id,revision:4,focus:'work'};
  const sent=[],uploaded=[];
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='snapshot')return {messages:[]};
    if(name==='project-detail')return {project,tasks:[]};
    if(name==='projects')return {state};
    if(name==='model-settings')return {providers:[]};
    if(name==='ask'){
      sent.push(body);
      if(sent.length===1)throw Error('network');
      return {};
    }
    throw Error(name);
  });
  t.mock.method(api,'uploadProjectChatImage',async({projectId,file})=>{
    assert.equal(projectId,project.id);
    uploaded.push(file.name);
    return {id:'picture-'+uploaded.length};
  });
  const view=render(React.createElement(ProjectPage,{id:project.id}));
  const files=['模板.png','成片.png'].map(n=>new dom.window.File([n],n,{type:'image/png'}));
  await act(async()=>fireEvent.change(view.getByLabelText('选择参考图片'),{target:{files}}));
  fireEvent.change(view.getByLabelText('项目输入'),{target:{value:'对比两张图的光线'}});
  const send=()=>act(async()=>fireEvent.click(view.getByRole('button',{name:'发送'})));
  await send();
  assert.ok(view.getByRole('list',{name:'待发送参考图'}));
  state.revision++;
  await send();
  assert.deepEqual(uploaded,['模板.png','成片.png']);assert.deepEqual(sent[0],sent[1]);
  assert.deepEqual(sent[0].imageIds,['picture-1','picture-2']);
  assert.deepEqual(sent[0].expectedProject,{projectId:project.id,revision:4});
  assert.equal(sent[0].projectScoped,true);
  assert.equal(sent[0].text,'对比两张图的光线');
  assert.equal(view.queryByRole('list',{name:'待发送参考图'}),null);
});

test('project composer and follow-up actions use the viewed project after a verified selection', async t=>{
  const project={id:'viewed',name:'美脸04'}, asks=[], selects=[];
  let state={projectId:'elsewhere',focus:'work',revision:5}, confirm=false;
  const chip={type:'ActionChip',props:{label:'查看进度'},on:{press:{action:'sendPrompt',params:{text:'查看进度'}}}};
  const reply=['```json-render',JSON.stringify({root:'chip',elements:{chip}}),'```'].join('\n');
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='project-detail')return {project};
    if(name==='snapshot')return {messages:[{id:'earlier',status:'completed',input:'生成 S02',text:reply}],projects:{state}};
    if(name==='model-settings')return {providers:[]};
    if(name==='projects')return {state};
    if(name==='project-action'){
      selects.push(body);
      if(confirm)state={projectId:project.id,focus:'work',revision:6};
      return {state};
    }
    if(name==='ask'){
      asks.push(body);
      if(body.text==='查看进度'&&asks.length===2)throw Object.assign(Error('network'),{code:'network'});
      return {id:body.id};
    }
    throw Error(name);
  });
  const view=render(React.createElement(ProjectPage,{id:project.id}));
  const click=async name=>act(async()=>fireEvent.click(view.getByRole('button',{name})));
  fireEvent.change(view.getByLabelText('项目输入'),{target:{value:'接下来呢'}});
  await click('发送');
  assert.ok(view.getByRole('alert'));
  assert.equal(asks.length,0);
  confirm=true;
  await click('发送');
  await click('查看进度');
  state={projectId:'other-tab',focus:'work',revision:9};
  await click('查看进度');
  assert.deepEqual(asks.map(a=>a.text),['接下来呢','查看进度','查看进度']);
  assert.deepEqual(asks[2],asks[1]);
  for(const ask of asks){
    assert.equal(ask.projectScoped,true);
    assert.deepEqual(ask.expectedProject,{projectId:project.id,revision:6});
  }
  assert.deepEqual(selects.map(s=>[s.projectId,s.revision]),[[project.id,5],[project.id,5]]);
});

function enableDialog(t) {
  const proto=window.HTMLDialogElement.prototype;
  if(!proto.showModal){
    proto.showModal=function(){this.open=true;};
    proto.close=function(){this.open=false;};
    t.after(()=>{delete proto.showModal;delete proto.close;});
  }
}

test('completed image receipts load a checked preview, zoom, and drop outstanding requests when changing projects',async t=>{
  enableDialog(t);
  const calls=[],created=[],revoked=[],delayed=Promise.withResolvers();
  t.mock.method(api,'call',async(name,body)=>{
    assert.equal(name,'image-preview');
    calls.push(body);
    if(body.operationId==='late')return delayed.promise;
    if(body.projectId==='other')throw Error('image_artifact_changed');
    return new Blob(['image'],{type:'image/png'});
  });
  t.mock.method(URL,'createObjectURL',()=>{const url='blob:result'+created.length;created.push(url);return url;});
  t.mock.method(URL,'revokeObjectURL',url=>revoked.push(url));
  const job=(id,status,projectId='film')=>({id,status,projectId,requestId:'turn',kind:'tool',operation:'image_generate',
    targetPath:'/project/'+id+'.png',...(status==='completed'?{artifact:{path:'/project/'+id+'.png'}}:{})});
  const stream=(projectId,approvals)=>React.createElement(ProjectConversationStream,{
    project:{id:projectId},messages:[{id:'turn',status:'completed',input:'生成单图'}],approvals,
  });
  const view=render(stream('film',[job('result','pending'),job('failed','failed')]));
  assert.equal(view.queryByRole('img'),null);
  assert.deepEqual(calls,[]);
  view.rerender(stream('film',[job('result','completed'),job('late','completed'),job('failed','failed')]));
  const thumb=await view.findByRole('img',{name:'result.png'});
  assert.deepEqual(calls,[{projectId:'film',operationId:'result'},{projectId:'film',operationId:'late'}]);
  fireEvent.click(view.getByRole('button',{name:'放大生成图片 result.png'}));
  const dialog=view.getByRole('dialog',{name:'result.png'});
  assert.equal(dialog.querySelector('img').src,thumb.src);
  fireEvent.click(view.getByRole('button',{name:'关闭'}));
  assert.equal(dialog.open,false);
  view.rerender(stream('other',[job('other-result','completed','other'),job('result','completed')]));
  await act(async()=>delayed.resolve(new Blob(['stale'])));
  assert.ok(await view.findByText(/这版文件已被移动或修改/));
  assert.equal(view.queryByRole('img'),null);
  assert.deepEqual(revoked,created);
  assert.equal(created.length,1);
});

test('related tasks preview an archived conversation result by its operation and project IDs',async t=>{
  const calls=[];
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='project-detail')return {project:{id:'film'},tasks:[],summary:{imageGenerations:[
      {id:'saved',status:'completed',provider:'spark',artifactPath:'/film/history.png'},
    ]}};
    if(name==='snapshot')return {messages:[],approvals:[],projects:{state:{projectId:'other',focus:'work',revision:9}}};
    if(name==='model-settings')return {providers:[]};
    if(name==='image-preview'){calls.push(body);return new Blob(['image'],{type:'image/png'});}
    throw Error(name);
  });
  const view=render(React.createElement(ProjectPage,{id:'film',showInfo:'tasks'}));
  assert.ok(await view.findByRole('img',{name:'history.png'}));
  assert.deepEqual(calls,[{projectId:'film',operationId:'saved'}]);
});

test('sent files show their original name only in the owning project and never alter the prompt',()=>{
  const assets=[
    {id:'a',name:'现场 音乐.wav',path:'inputs/现场_音乐-2.wav',projectId:'a'},
    {id:'b',name:'另一个项目.txt',path:'inputs/另一个项目.txt',projectId:'b'},
  ];
  const stream=id=>React.createElement(ProjectConversationStream,{
    project:{id},messages:[{kind:'request',id:'sent',status:'completed',input:'请制作灯光效果。',assets}],
  });
  const view=render(stream('a'));
  assert.equal(view.getByTitle(assets[0].path).textContent,assets[0].name);
  assert.equal(view.queryByText(assets[1].name),null);
  assert.equal(view.container.querySelector('.jr-user-text').textContent,'请制作灯光效果。');
  assert.ok(view.getByRole('button',{name:'复用文字'}));
  view.rerender(stream('b'));
  assert.equal(view.queryByText(assets[0].name),null);
  assert.ok(view.getByText(assets[1].name));
});

test('sent image history opens and closes the project thumbnail and discards stale previews on navigation',async t=>{
  enableDialog(t);
  const calls=[],created=[],revoked=[],delayed=Promise.withResolvers();
  t.mock.method(api,'call',async(name,body)=>{
    assert.equal(name,'project-chat-image-preview');calls.push(body);
    if(body.id==='later')return delayed.promise;
    return new Blob([body.id],{type:'image/png'});
  });
  t.mock.method(URL,'createObjectURL',()=>{const url='blob:preview-'+created.length;created.push(url);return url;});
  t.mock.method(URL,'revokeObjectURL',url=>revoked.push(url));
  const stream=(projectId,images)=>React.createElement(ProjectConversationStream,{
    project:{id:projectId},messages:[{kind:'request',id:'sent',status:'completed',input:'参考这两张图',images}],
  });
  const view=render(stream('film',[
    {id:'first',projectId:'film',name:'光线.png'},
    {id:'later',projectId:'film',name:'构图.png'},
    {id:'foreign',projectId:'other',name:'其他项目.png'},
  ]));
  await act(async()=>{});
  assert.deepEqual(calls,[{projectId:'film',id:'first'},{projectId:'film',id:'later'}]);
  assert.equal(view.queryByRole('button',{name:'查看参考图 其他项目.png'}),null);
  const open=view.getByRole('button',{name:'查看参考图 光线.png'});
  assert.equal(open.querySelector('img').src,created[0]);
  fireEvent.click(open);
  const dialog=view.getByRole('dialog',{name:'光线.png'});
  assert.equal(dialog.open,true);
  assert.equal(dialog.querySelector('img').src,open.querySelector('img').src);
  fireEvent.click(view.getByRole('button',{name:'关闭'}));
  assert.equal(dialog.open,false);
  view.rerender(stream('other',[{id:'second-project',projectId:'other',name:'新图.png'}]));
  await act(async()=>delayed.resolve(new Blob(['late'],{type:'image/png'})));
  assert.equal(view.queryByRole('button',{name:'查看参考图 光线.png'}),null);
  assert.equal(view.queryByRole('button',{name:'查看参考图 构图.png'}),null);
  assert.equal(view.getByRole('img',{name:'新图.png'}).src,created[1]);
  assert.equal(created.length,2);
  assert.deepEqual(revoked,[created[0]]);
  assert.deepEqual(calls.at(-1),{projectId:'other',id:'second-project'});
  view.unmount();
  assert.deepEqual(revoked,created);
});

test('shot feedback uses the project composer, keeps drafts separate and retries one message', async t=>{
  const project={id:'film-project',sceneId:'film',name:'美脸04'};
  const scope={projectId:project.id,revision:3,focus:'work'};
  const {id:projectId}=project,filmShot={taskId:'main',version:'h3-v1',shotId:'S06',sha256:'a'.repeat(64)};
  const drafts=new Map(),sent=[];
  let active=scope;
  t.mock.method(api,'call',async(name,args)=>{
    if(name==='ai-edit-state'||name==='beauty-state')return {workflow:null};
    if(name==='image-edit-state')return {workflow:null};
    if(name==='project-detail')return {project};
    if(name==='snapshot')return {messages:[],projects:{state:scope}};
    if(name==='projects')return {state:active};
    if(name==='model-settings')return {providers:[]};
    if(name==='ask'){sent.push(args);if(sent.length===1)throw Error('network');return {};}
    throw Error(name);
  });
  function Harness(){
    const [editing,setEditing]=React.useState(false);
    return React.createElement(React.Fragment,null,
      React.createElement('button',{onClick:()=>setEditing(true)},'提镜头意见'),
      React.createElement(ProjectPage,{key:editing?'shot':'normal',id:projectId,projectDrafts:drafts,
        feedback:editing?{projectId,...filmShot}:null,onEndFeedback:()=>setEditing(false)}));
  }
  const view=render(React.createElement(Harness)),input=()=>view.getByRole('textbox',{name:'项目输入'});
  const click=async name=>act(async()=>fireEvent.click(view.getByRole('button',{name})));
  fireEvent.change(input(),{target:{value:'已有的项目草稿'}});
  await click('提镜头意见');
  assert.equal(input().value,'');
  assert.ok(view.getByText('S06'));
  fireEvent.change(input(),{target:{value:'我觉得动作太快，先给修改方案。'}});
  await click('返回普通对话');
  assert.equal(input().value,'已有的项目草稿');
  await click('提镜头意见');
  assert.equal(input().value,'我觉得动作太快，先给修改方案。');
  active={...scope,projectId:'elsewhere'};
  await click('发送');
  assert.equal(sent.length,0);
  assert.ok(view.getByRole('alert').closest('.wb-chat-dock'));
  active=scope;
  await click('发送');
  assert.equal(sent.length,1);
  assert.deepEqual(sent[0].expectedProject,{projectId,revision:3});
  assert.equal(sent[0].projectScoped,true);
  assert.deepEqual(sent[0].filmShot,filmShot);
  assert.equal(sent[0].text,input().value);
  await click('发送');
  assert.deepEqual(sent[1],sent[0]);
  assert.equal(input().value,'已有的项目草稿');
  await click('提镜头意见');
  assert.equal(input().value,'');
});

test('tool receipts show their recorded outcome and only pending manual approvals offer actions', async () => {
  const approvals = [
    { id: 'log', kind: 'tool', operation: 'read', status: 'completed', path: 'scenes.log' },
    { id: 'sheet', kind: 'tool', operation: 'document_read', status: 'completed', path: 'survey.png' },
    { id: 'cmd', kind: 'tool', operation: 'shell', status: 'completed', exitCode: 0 },
    { id: 'failed', kind: 'tool', operation: 'shell', status: 'failed', exitCode: 1 },
    { id: 'direct', kind: 'approval', operation: 'file', status: 'pending', executionMode: 'direct' },
    { id: 'manual', kind: 'approval', operation: 'file', status: 'pending', path: 'draft.md' },
  ].map(record => ({ ...record, requestId: 'turn' }));
  const approved = [];
  const view = render(React.createElement(ProjectConversationStream, {
    messages: [{ id: 'turn', kind: 'request', status: 'failed' }],
    approvals, online: true, onApproveOperation: id => approved.push(id),
  }));
  const receipts = Array.from(view.container.querySelectorAll('.jr-approval-card'), node => node.textContent);
  assert.deepEqual(receipts.slice(0, 5), [
    '读取文件已完成scenes.log', '读取文档已完成survey.png', '执行命令已完成退出码 0',
    '执行命令执行失败退出码 1', '修改文件等待执行',
  ]);
  assert.equal(view.getAllByRole('button', { name: '确认执行' }).length, 1);
  await act(async () => fireEvent.click(view.getByRole('button', { name: '确认执行' })));
  assert.deepEqual(approved, ['manual']);
});

test('a failed project turn retains expandable plain text and limits from completed document reads', () => {
  const content = '首帧及末帧\n<img src=x>\n[查看](https://example.org)';
  const record = { kind: 'tool', operation: 'document_read', requestId: 'turn', status: 'completed', path: 's07.png' };
  const view = render(React.createElement(ProjectConversationStream, {
    messages: [{ id: 'turn', kind: 'request', status: 'failed' }],
    approvals: [
      { ...record, id: 'ok', readStatus: 'partial', content, limitation: '单帧无法核实前后衔接。' },
      { ...record, id: 'empty', content: '', output: '仅有工具回执' },
      { ...record, id: 'failed', status: 'failed', content: '读取失败' },
    ],
  }));
  const toggle = view.getByText('查看读取结果');
  const details = toggle.closest('details');
  assert.equal(details.open, false);
  fireEvent.click(toggle);
  assert.equal(details.open, true);
  assert.equal(details.querySelector('pre').textContent, content);
  assert.match(details.textContent, /已按本次问题读取部分内容/);
  assert.match(details.textContent, /单帧无法核实前后衔接/);
  assert.equal(details.querySelector('img, a'), null);
});

test('failed document cards show the recorded restriction or safe cause without opening a result', () => {
  const record={kind:'tool',operation:'document_read',requestId:'turn',status:'failed',path:'source.png'};
  const view=render(React.createElement(ProjectConversationStream,{
    messages:[{kind:'request',id:'turn',status:'completed'}],online:true,
    approvals:[
      {...record,id:'old',error:'native_file_unreadable',limitation:'当前模型不支持 OpenNova 的原生附件读取。可在工作台设置中切换到 ChatGPT 后重试。'},
      {...record,id:'model',error:'native_file_unreadable',limitation:'画面过暗。<img src=x>'},
      {...record,id:'auth',error:'google_authorization_required'},
      {...record,id:'missing',error:'file_not_found'},
      {...record,id:'raw',error:'internal stack trace with private payload',content:'unconfirmed data'},
    ],
  }));
  assert.ok(view.getByText(/当时的 OpenNova 版本/));
  assert.ok(view.getByText('画面过暗。<img src=x>'));
  assert.ok(view.getByText(/重新授权 Google 账号/));
  assert.ok(view.getByText(/指定位置找不到文件/));
  assert.doesNotMatch(view.container.textContent,/private payload|unconfirmed data|查看读取结果/);
  assert.equal(view.container.querySelector('.jr-approval-card img'),null);
});

test('fixed template uploads once and goes straight to the native storyboard without a chat request',async t=>{
  const project={id:'p-fixed-studio',sceneId:'film',recastMode:'fixed-template'};
  const state={projectId:project.id,focus:'work',revision:3};
  const events=[],opened=[];
  t.mock.method(api,'call',async(name,body)=>{
    events.push(name);
    if(name==='project-action') {
      assert.equal(body.action,'create');assert.equal(body.recastMode,project.recastMode);
      return {result:project,state};
    }
    if(name==='recast-storyboard-prepare'){
      assert.deepEqual(body,{expectedProject:{projectId:project.id,revision:3}});return {stage:'ready',projectId:project.id};
    }
    throw Error(name);
  });
  t.mock.method(api,'uploadProjectAsset',async({slot})=>{events.push(slot);return {relativePath:'inputs/'+slot,state};});
  const view=render(React.createElement(NewProject,{scene:'film',mode:'recast',onCreated:id=>opened.push(id)}));
  assert.equal(view.queryByText('制作要求（选填）'),null);
  for(const [label,fileName,type] of [['模板视频','test.mp4','video/mp4'],['前状态图','a.png','image/png'],['后状态图','b.png','image/png']]){
    fireEvent.change(view.getByLabelText('选择'+label),{target:{files:[new File(['fixture'],fileName,{type})]}});
  }
  fireEvent.change(view.getByLabelText('项目名称'),{target:{value:'换角色'}});
  fireEvent.change(view.getByLabelText('素材来源'),{target:{value:'自有素材'}});
  fireEvent.click(view.getByRole('checkbox'));
  await act(async()=>fireEvent.click(view.getByRole('button',{name:/创建项目/})));
  assert.deepEqual(events,['project-action','template','before','after','recast-storyboard-prepare']);
  assert.deepEqual(opened,[project.id]);
});

test('a reopened recast project resumes a rejected first turn once using the original three registered slots',async t=>{
  const project={id:'film-resume',name:'已保存的模板项目',sceneId:'film',recastMode:'fixed-template'};
  const expectedProject={projectId:project.id,revision:12};
  const state={...expectedProject,focus:'work'};
  const inputPaths={template:'inputs/template-示例.mp4',before:'inputs/before-1.png',after:'inputs/after-2.png'};
  const previous={id:'build-41',kind:'request',projectId:project.id,input:'原来的分镜请求',status:'failed',
    diagnostic:{code:'unsupported_tools',stage:'conversation',modelStep:1}};
  const prepared=Promise.withResolvers(),asks=[],prepares=[],uploads=[],actions=[];
  let checking=false;
  t.mock.method(api,'uploadProjectAsset',async body=>{uploads.push(body);});
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='project-detail')return {project};
    if(name==='model-settings')return {providers:[]};
    if(name==='snapshot')return {messages:[previous],projects:{state},busy:false};
    if(name==='recast-storyboard')return checking ? {stage:'preparing',projectId:project.id}
      : {stage:'missing',projectId:project.id,needsAnalysis:true};
    if(name==='recast-storyboard-prepare'){prepares.push(body);return prepared.promise;}
    if(name==='project-action'){actions.push(body);throw Error('unexpected project action');}
    if(name==='ask'){asks.push(body);return {id:body.id,status:'running'};}
    throw Error(name);
  });
  const view=render(React.createElement(ProjectPage,{id:project.id}));
  const button={name:'继续准备分镜'};
  const retry=await view.findByRole('button',button);
  assert.equal(asks.length,0);
  assert.equal(prepares.length,0);
  act(()=>{fireEvent.click(retry);fireEvent.click(retry);});
  assert.ok(view.getByText('正在按模板准备分镜…'));
  assert.deepEqual(prepares,[{expectedProject}]);
  checking=true;
  await act(async()=>window.dispatchEvent(new window.Event('focus')));
  checking=false;
  await act(async()=>prepared.resolve({stage:'unsupported_template',projectId:project.id,inputPaths}));
  assert.equal(asks.length,1);
  const request=asks[0];
  assert.ok(request.id&&request.id!==previous.id);
  assert.equal(request.projectScoped,true);
  assert.equal(request.source,'web');
  assert.deepEqual(request.expectedProject,expectedProject);
  assert.match(request.text,/模板视频：inputs\/template-示例\.mp4/);
  assert.match(request.text,/前状态图：inputs\/before-1\.png/);
  assert.match(request.text,/后状态图：inputs\/after-2\.png/);
  assert.match(request.text,/recast_plan/);
  assert.match(request.text,/recast_first_frame/);
  assert.doesNotMatch(request.text,/请在本项目已关联素材中核对实际路径/);
  // The old snapshot is intentionally still visible after admission.
  assert.equal(view.queryByRole('button',button),null);
  assert.deepEqual(actions,[]);
  assert.deepEqual(uploads,[]);
});

test('a delayed unsupported-template result cannot send across a busy, offline or changed project',async t=>{
  const project={id:'resume-scope',sceneId:'film',recastMode:'fixed-template'};
  const state={projectId:project.id,revision:2,focus:'work'};
  const resume=[],button={name:'继续准备分镜'};
  let pending;
  const stream=(overrides={})=>React.createElement(ProjectConversationStream,{
    project,messages:[],online:true,busy:false,filmReview:{state,onAnalyzeTemplate:(...args)=>resume.push(args)},...overrides,
  });
  t.mock.method(api,'call',async name=>{
    if(name==='recast-storyboard')return {stage:'missing',projectId:project.id,needsAnalysis:true};
    if(name==='recast-storyboard-prepare')return pending.promise;
    throw Error(name);
  });
  for(const overrides of [{busy:true},{online:false},{filmReview:{state:{...state,projectId:'other'}}},null]){
    pending=Promise.withResolvers();
    const view=render(stream());
    fireEvent.click(await view.findByRole('button',button));
    assert.ok(view.getByText('正在按模板准备分镜…'));
    if(overrides)view.rerender(stream(overrides));
    await act(async()=>pending.resolve({stage:'unsupported_template',projectId:overrides?project.id:'other'}));
    assert.deepEqual(resume,[]);
    if(overrides)assert.equal(view.queryByRole('button',button),null);
    else assert.match(view.getByRole('alert').textContent,/当前项目/);
    view.unmount();
  }
});

function QuickStart({scene, draftScene = 'film', onCreated}) {
  const [drafts, setDrafts] = React.useState({film:'', general:'', social:''});
  return React.createElement(NewProject, {key:scene, scene, drafts, setDrafts, draftScene, setDraftScene:()=>{}, onCreated});
}

test('film home keeps attachments scoped to film and retries a partial upload without an extra project', async t => {
  const project={id:'film-first-image',sceneId:'film',name:'检查图片'};
  const before={projectId:'other',revision:2,focus:'work'};
  const state={projectId:project.id,revision:3,focus:'work'};
  const actions=[],asks=[],uploads=[],opened=[];
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='model-settings')return {providers:[]};
    if(name==='project-action'){
      actions.push(body.action);
      return body.action==='create'?{result:project,state:before}:{state};
    }
    if(name==='projects')return {state};
    if(name==='ask'){asks.push(body);return {id:body.id};}
    throw Error(name);
  });
  t.mock.method(api,'uploadProjectChatImage',async({projectId,file})=>{
    assert.equal(projectId,project.id);
    assert.deepEqual(actions,['create','select']);
    uploads.push(file.name);
    if(uploads.length===2)throw Error('network');
    return {id:'image-'+file.name,projectId};
  });
  const renderScene=scene=>React.createElement(QuickStart,{scene,onCreated:id=>opened.push(id)});
  const view=render(renderScene('film'));
  await act(async()=>{});
  const menu=()=>view.getByRole('button',{name:'添加附件'});
  fireEvent.click(menu());
  assert.ok(view.getByRole('menuitem',{name:'添加图片'}));
  const files=['a.png','b.png'].map(name=>new File(['photo'],name,{type:'image/png'}));
  fireEvent.change(view.getByLabelText('选择参考图片'),{target:{files}});
  fireEvent.change(view.getByLabelText('项目输入'),{target:{value:'检查图片'}});
  await act(async()=>view.rerender(renderScene('social')));
  assert.equal(view.queryByRole('button',{name:'添加附件'}),null);
  assert.equal(view.queryByLabelText('待发送参考图'),null);
  await act(async()=>view.rerender(renderScene(null)));
  assert.equal(view.getByLabelText('项目输入').value,'检查图片');
  assert.equal(view.getAllByRole('listitem').length,2);
  assert.deepEqual(uploads,[]);
  const send=()=>act(async()=>fireEvent.click(view.getByRole('button',{name:'发送'})));
  await send();
  assert.ok(view.getByRole('alert'));
  assert.deepEqual(asks,[]);
  assert.deepEqual(opened,[]);
  await act(async()=>view.rerender(renderScene('film')));
  await send();
  assert.deepEqual(uploads,['a.png','b.png','b.png']);
  assert.deepEqual(actions,['create','select']);
  assert.deepEqual(opened,[project.id]);
  assert.equal(asks.length,1);
  assert.equal(asks[0].text,'检查图片');
  assert.deepEqual(asks[0].imageIds,['image-a.png','image-b.png']);
  assert.deepEqual(asks[0].expectedProject,{projectId:project.id,revision:state.revision});
  assert.equal(view.queryByLabelText('待发送参考图'),null);
});

test('general project keeps uploads scoped and retries kickoff and follow-up by ID without modifying the prompt', async t=>{
  const project={id:'music-first',sceneId:'general',name:'舞台灯光'};
  const state={projectId:project.id,revision:3,focus:'work'};
  const created=[],uploads=[],asks=[],opened=[];
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='model-settings')return {providers:[]};
    if(name==='project-action'){created.push(body);return {result:project,state};}
    if(name==='projects')return {state};
    if(name==='project-detail')return {project,tasks:[]};
    if(name==='snapshot')return {messages:[],projects:{state}};
    if(name==='ask'){
      asks.push(body);
      if(asks.length===1 || asks.length===3)throw Object.assign(Error('network'),{code:'network'});
      return {id:body.id};
    }
    throw Error(name);
  });
  t.mock.method(api,'uploadProjectAsset',async request=>{
    uploads.push(request);
    if(uploads.length===2)throw Error('network');
    return {projectId:project.id,reference:{id:'ref-'+uploads.length,projectId:project.id}};
  });
  t.mock.method(api,'uploadProjectChatImage',async()=>({projectId:project.id,id:'img-stage'}));
  const home=scene=>React.createElement(QuickStart,{scene,onCreated:id=>opened.push(id)});
  const view=render(home('general'));
  await act(async()=>{});
  const send=()=>act(async()=>fireEvent.click(view.getByRole('button',{name:'发送'})));
  const input=()=>view.getByLabelText('项目输入');
  const files=[new File(['beat'],'原声.mp3',{type:'audio/mpeg'}),new File(['text'],'说明.txt')];
  fireEvent.drop(input(),{dataTransfer:{files}});
  await act(async()=>view.rerender(home('film')));
  assert.equal(view.queryByLabelText('选择项目附件'),null);
  assert.equal(view.queryByLabelText('待发送附件'),null);
  await act(async()=>view.rerender(home('general')));
  await send();
  assert.deepEqual(asks,[]);
  assert.deepEqual(opened,[]);
  await send();
  assert.deepEqual(opened,[project.id]);
  assert.equal(created.length,1);
  assert.equal(created[0].sceneId,'general');
  assert.deepEqual(uploads.map(i=>i.file),[files[0],files[1],files[1]]);
  assert.ok(uploads.every(i=>i.projectId===project.id && i.slot==='asset' && i.actionId));
  assert.equal(uploads[1].actionId,uploads[2].actionId);
  assert.notEqual(uploads[0].actionId,uploads[1].actionId);
  const key='opennova.workbench.kickoff.'+project.id;
  const receipt=window.sessionStorage.getItem(key);
  assert.deepEqual(JSON.parse(receipt).assetIds,['ref-1','ref-3']);
  assert.ok(!receipt.includes(files[0].name));
  await act(async()=>view.rerender(React.createElement(ProjectPage,{id:project.id})));
  await act(async()=>fireEvent.click(view.getByRole('button',{name:'重试发送首条消息'})));
  assert.equal(asks[0].text,'');
  assert.deepEqual(asks[0].assetIds,['ref-1','ref-3']);
  assert.deepEqual(asks[1],asks[0]);
  assert.equal(window.sessionStorage.getItem(key),null);
  const prompt='让舞台灯光跟着音乐节奏变化';
  fireEvent.change(input(),{target:{value:prompt}});
  fireEvent.change(view.getByLabelText('选择项目附件'),{target:{files:[
    new File(['image'],'舞台.png',{type:'image/png'}),new File(['video'],'参考.mov',{type:'video/quicktime'})
  ]}});
  await send();
  assert.ok(view.getByLabelText('待发送附件'));
  await send();
  assert.deepEqual(asks[2],asks[3]);
  assert.equal(asks[2].text,prompt);
  assert.deepEqual(asks[2].assetIds,['ref-4']);
  assert.deepEqual(asks[2].imageIds,['img-stage']);
  assert.equal(uploads.length,4);
  assert.equal(view.queryByLabelText('待发送附件'),null);
});

test('image-only film kickoff retries the same image IDs and request after an uncertain receipt', async t => {
  const project={id:'film-ack',name:'人像',sceneId:'film'};
  const state={projectId:project.id,revision:2,focus:'work'};
  const asks=[],opened=[];
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='model-settings')return {providers:[]};
    if(name==='project-action')return {result:project,state};
    if(name==='projects')return {state};
    if(name==='project-detail')return {project};
    if(name==='snapshot')return {messages:[],projects:{state}};
    if(['beauty-state','ai-edit-state','image-edit-state'].includes(name))return {workflow:null};
    if(name==='ask'){
      asks.push(body);
      if(asks.length===1)throw Object.assign(Error('network'),{code:'network'});
      return {id:body.id};
    }
    throw Error(name);
  });
  const uploading=Promise.withResolvers();
  const upload=t.mock.method(api,'uploadProjectChatImage',()=>uploading.promise);
  const view=render(React.createElement(QuickStart,{scene:'film',onCreated:id=>opened.push(id)}));
  await act(async()=>{});
  fireEvent.paste(view.getByLabelText('项目输入'),{clipboardData:{files:[new File(['data'],'人像.jpg',{type:'image/jpeg'})]}});
  await act(async()=>fireEvent.click(view.getByRole('button',{name:'发送'})));
  assert.equal(view.getByRole('button',{name:'添加附件'}).disabled,true);
  assert.equal(view.getByRole('button',{name:'发送'}).disabled,true);
  await act(async()=>uploading.resolve({projectId:project.id,id:'img-portrait'}));
  assert.deepEqual(opened,[project.id]);
  const key='opennova.workbench.kickoff.'+project.id;
  assert.deepEqual(JSON.parse(window.sessionStorage.getItem(key)).imageIds,['img-portrait']);
  await act(async()=>view.rerender(React.createElement(ProjectPage,{id:project.id})));
  await act(async()=>fireEvent.click(view.getByRole('button',{name:'重试发送首条消息'})));
  assert.equal(upload.mock.callCount(),1);
  assert.equal(asks.length,2);
  assert.equal(asks[0].text,'');
  assert.deepEqual(asks[0].imageIds,['img-portrait']);
  assert.deepEqual(asks[0],asks[1]);
  assert.equal(window.sessionStorage.getItem(key),null);
});

test('recast retries only the original first message after losing its acknowledgement', async (t) => {
  const project = { id: 'recast-retry', name: '分镜核对', sceneId: 'film' };
  const state = { projectId: project.id, focus: 'work', revision: 4 };
  const uploads = [], creates = [], asks = [], toasts = [], opened = [];
  const storedAtSend = [], storageKey = 'opennova.workbench.kickoff.' + project.id;
  const accepted = new Set();
  t.mock.method(api, 'call', async (name, body) => {
    switch (name) {
      case 'beauty-state': case 'ai-edit-state':
      case 'image-edit-state': return {workflow:null};
      case 'model-settings': return {providers:[]};
      case 'recast-storyboard-prepare': return {stage:'unsupported_template',projectId:project.id};
      case 'project-action':
        assert.equal(body.action, 'create');
        creates.push(body);
        return { result: project, state };
      case 'ask':
        storedAtSend.push(JSON.parse(window.sessionStorage.getItem(storageKey)));
        asks.push(body);
        if (!accepted.has(body.id)) {
          accepted.add(body.id);
          throw Object.assign(Error('连接中断'), { code: 'network' });
        }
        return { id: body.id, status: 'running', duplicate: true };
      case 'project-detail': return { project };
      case 'projects': return { state };
      case 'snapshot': return { messages: [], projects: { state } };
      default: throw Error(name);
    }
  });
  t.mock.method(api, 'uploadProjectAsset', async ({ slot, file, projectId }) => {
    assert.equal(projectId, project.id);
    uploads.push(slot);
    return { relativePath: 'inputs/' + file.name, originalName: file.name, state };
  });
  const view = render(React.createElement(NewProject, {
    scene: 'film', mode: 'recast', onCreated: (id) => opened.push(id), onToast: (text) => toasts.push(text),
  }));
  for (const [label, fileName, type] of [
    ['模板视频', 'reference.mp4', 'video/mp4'], ['前状态图', 'first.png', 'image/png'], ['后状态图', 'last.png', 'image/png'],
  ]) {
    fireEvent.change(view.getByLabelText('选择' + label), { target: { files: [new File(['fixture'], fileName, { type })] } });
  }
  fireEvent.change(view.getByLabelText('项目名称'), { target: { value: project.name } });
  fireEvent.change(view.getByLabelText('素材来源'), { target: { value: '测试素材' } });
  fireEvent.click(view.getByRole('checkbox'));
  await act(async () => fireEvent.click(view.getByRole('button', { name: /创建项目/ })));
  assert.deepEqual(opened, [project.id]);
  assert.deepEqual(toasts, ['项目和三份素材已保存']);

  await act(async () => view.rerender(React.createElement(ProjectPage, { id: project.id })));
  assert.match(view.getByRole('alert').textContent, /送达状态待确认/);
  state.revision++;
  await act(async () => fireEvent.click(view.getByRole('button', { name: '重试发送首条消息' })));
  assert.equal(view.queryByRole('button', { name: '重试发送首条消息' }), null);
  assert.equal(creates.length, 1);
  assert.deepEqual(uploads, ['template', 'before', 'after']);
  assert.equal(asks.length, 2);
  assert.deepEqual(asks[1], asks[0]);
  assert.equal(asks[0].projectScoped,true);
  for (const saved of storedAtSend) {
    assert.equal(saved.requestId, asks[0].id);
    assert.equal(saved.text, asks[0].text);
    assert.equal(saved.unconfirmed, true);
    assert.equal(saved.projectScoped, true);
  }
  assert.equal(window.sessionStorage.getItem(storageKey), null);
  assert.deepEqual(asks[0].expectedProject, { projectId: project.id, revision: 4 });
  assert.match(asks[0].text, /inputs\/reference\.mp4/);
  assert.equal(accepted.size, 1);
});

test('an unconfirmed kickoff from before the upgrade recovers an admitted request without redispatch', async t=>{
  const project={id:'legacy-kickoff',name:'旧项目'};
  const pending={requestId:'legacy-request',text:'继续制作',unconfirmed:true};
  const key='opennova.workbench.kickoff.'+project.id, lookups=[], submits=[];
  window.sessionStorage.setItem(key,JSON.stringify(pending));
  t.after(()=>window.sessionStorage.removeItem(key));
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='project-detail')return {project};
    if(name==='snapshot')return {messages:[]};
    if(name==='model-settings')return {providers:[]};
    if(name==='result'){
      lookups.push(body);
      return {id:pending.requestId,input:pending.text,source:'web',projectId:null,entryProject:{projectId:project.id},
        status:'failed',error:'routing_timeout'};
    }
    submits.push(name);
    throw Error(name);
  });
  const view=render(React.createElement(ProjectPage,{id:project.id}));
  await act(async()=>fireEvent.click(view.getByRole('button',{name:'重试发送首条消息'})));
  assert.deepEqual(lookups,[{id:pending.requestId}]);
  assert.deepEqual(submits,[]);
  assert.equal(window.sessionStorage.getItem(key),null);
  assert.equal(view.queryByRole('button',{name:'重试发送首条消息'}),null);
});

test('a legacy kickoff preserves uncertainty across a failed lookup and submits scoped only after unknown_id', async t=>{
  const project={id:'legacy-undelivered',name:'旧项目'},state={projectId:project.id,focus:'work',revision:7};
  const pending={requestId:'legacy-undelivered-request',text:'制作首帧',unconfirmed:true};
  const key='opennova.workbench.kickoff.'+project.id, asks=[];
  let checks=0;
  window.sessionStorage.setItem(key,JSON.stringify(pending));
  t.after(()=>window.sessionStorage.removeItem(key));
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='project-detail')return {project};
    if(name==='snapshot')return {messages:[]};
    if(name==='model-settings')return {providers:[]};
    if(name==='projects')return {state};
    if(name==='result'){
      assert.deepEqual(body,{id:pending.requestId});
      const code=++checks===1?'network':'unknown_id';
      throw Object.assign(Error(code),{code});
    }
    if(name==='ask'){asks.push(body);return {id:body.id};}
    throw Error(name);
  });
  const view=render(React.createElement(ProjectPage,{id:project.id}));
  const retry=()=>act(async()=>fireEvent.click(view.getByRole('button',{name:'重试发送首条消息'})));
  await retry();
  assert.equal(asks.length,0);
  const saved=JSON.parse(window.sessionStorage.getItem(key));
  assert.equal(saved.unconfirmed,true);
  assert.equal(saved.projectScoped,undefined);
  await retry();
  assert.deepEqual(asks,[{id:pending.requestId,text:pending.text,source:'web',projectScoped:true,
    expectedProject:{projectId:project.id,revision:7}}]);
  assert.equal(window.sessionStorage.getItem(key),null);
});

test('a failed project-state read preserves the brief for retry and an accepted request clears its notice', async (t) => {
  const project = { id: 'social-retry', name: '读书直播', sceneId: 'social' };
  const state = { projectId: project.id, focus: 'work', revision: 5 };
  let reads = 0, creates = 0, submitted = null, savedBeforeSelection = null;
  const opened = [], toasts = [];
  t.mock.method(api, 'call', async (name, body) => {
    switch (name) {
      case 'model-settings': return {providers:[]};
      case 'project-action':
        creates++;
        return { result: project };
      case 'projects':
        if (reads === 0) savedBeforeSelection = JSON.parse(window.sessionStorage.getItem('opennova.workbench.kickoff.' + project.id));
        return ++reads === 1 ? {} : { state };
      case 'ask':
        submitted = body;
        throw Object.assign(Error('连接中断'), { code: 'network' });
      case 'snapshot':
        return { messages: submitted ? [{ ...submitted, input: submitted.text, text: '已处理', status: 'completed', kind: 'request' }] : [] };
      case 'project-detail': return { project };
      default: throw Error(name);
    }
  });
  const view = render(React.createElement(NewProject, {
    scene: 'social', mode: 'live', onCreated: (id) => opened.push(id), onToast: (text) => toasts.push(text),
  }));
  fireEvent.change(view.getByRole('textbox'), { target: { value: project.name } });
  await act(async () => fireEvent.click(view.getByRole('button', { name: /创建项目/ })));
  assert.deepEqual(opened, [project.id]);
  assert.equal(submitted, null);
  assert.deepEqual(toasts, ['已创建「直播小助手」项目']);
  await act(async () => view.rerender(React.createElement(ProjectPage, { id: project.id })));
  assert.match(view.getByRole('alert').textContent, /首条消息未能提交/);
  await act(async () => fireEvent.click(view.getByRole('button', { name: '重试发送首条消息' })));
  assert.equal(creates, 1);
  assert.equal(savedBeforeSelection.requestId, submitted.id);
  assert.equal(savedBeforeSelection.text, submitted.text);
  assert.match(submitted.text, /读书直播/);
  assert.equal(view.queryByRole('button', { name: '重试发送首条消息' }), null);
});

test('project replies render GFM tables during streaming and keep pipes in prose and fenced code literal', () => {
  const source = [
    '单独的 A | B 是正文。',
    '',
    '镜头 | 对照 | 时长 | 备注',
    ':--- | :---: | ---: | ---',
    '**近景** | 前\\|后 | 4 秒 | `a\\|b`',
    '',
    '~~~',
    '| literal | code |',
    '| --- | --- |',
    '~~~',
  ].join('\n');
  function conversation(text, streaming) {
    const message = { id: 'markdown', kind: 'request', input: '汇总', status: streaming ? 'running' : 'completed', text: streaming ? '' : text };
    return React.createElement(ProjectConversationStream, {
      project: { id: 'film-1', name: '分镜' }, messages: [message], tasks: [], approvals: [],
      replyStream: { draft: streaming ? { requestId: message.id, status: 'streaming', text } : null },
    });
  }
  const view = render(conversation('单独的 A | B 是正文。\n\n镜头 | 对照', true));
  assert.equal(view.queryByRole('table'), null);
  for (const streaming of [true, false]) {
    view.rerender(conversation(source, streaming));
    const table = view.getByRole('table');
    assert.equal(table.parentElement.tabIndex, 0);
    assert.deepEqual([...table.tHead.rows[0].cells].map((cell) => cell.textContent), ['镜头', '对照', '时长', '备注']);
    const cells = table.tBodies[0].rows[0].cells;
    assert.equal(cells[0].querySelector('strong').textContent, '近景');
    assert.equal(cells[1].textContent, '前|后');
    assert.equal(cells[1].style.textAlign, 'center');
    assert.equal(cells[2].style.textAlign, 'right');
    assert.equal(cells[3].querySelector('code').textContent, 'a|b');
    assert.equal(view.getByText('单独的 A | B 是正文。').tagName, 'P');
    assert.equal(view.container.querySelector('pre code').textContent.trim(), '| literal | code |\n| --- | --- |');
  }
});

test('InteractiveFormCard and MediaGallery render inside ProjectConversationStream and submit structured parameters', async () => {
  const sentPrompts = [];
  const replyText = [
    '已完成本地素材实读：模板时长 13.50 秒。',
    '```json-render',
    JSON.stringify({
      root: 'gallery',
      elements: {
        gallery: {
          type: 'MediaGallery',
          props: {
            title: '项目素材',
            badge: '原始素材',
            collapsible: true,
            items: [
              { label: '模板视频', path: 'inputs/template.mp4', kind: 'video' },
              { label: '前状态图', path: 'inputs/before.png', kind: 'image' },
            ],
          },
        },
      },
    }),
    '```',
    '```json-render',
    JSON.stringify({
      root: 'form',
      elements: {
        form: {
          type: 'InteractiveFormCard',
          props: {
            title: '三格分镜核对',
            badge: '待确认',
            fields: [
              { key: 'order', label: '片尾顺序', kind: 'select', options: ['前状态在上', '后状态在上'], defaultValue: '前状态在上' },
              { key: 'provider', label: '生成方式', kind: 'select', options: ['Seedance 2.0 Fast', 'MiniMax H3'], defaultValue: 'Seedance 2.0 Fast' },
              { key: 'copy', label: '文字要求', kind: 'text', placeholder: '需要保留或修改的字幕' },
            ],
            submitLabel: '确认分镜，开始生成动态小样',
            submitPrefix: '已确认三格分镜参数',
          },
        },
      },
    }),
    '```',
  ].join('\n');

  const view = render(
    React.createElement(ProjectConversationStream, {
      project: { id: 'proj-1', name: '医美手术demo' },
      sceneLabel: '医美影像',
      messages: [
        { id: 'm1', kind: 'request', input: '开始分析', text: replyText, source: 'web', status: 'completed', createdAt: 1000 },
      ],
      tasks: [],
      approvals: [],
      online: true,
      busy: false,
      loading: false,
      onSendPrompt: acceptPrompt(sentPrompts),
    })
  );

  assert.ok(view.getByText('项目素材'));
  assert.ok(view.getByText('三格分镜核对'));
  assert.ok(view.getByText('待确认'));

  fireEvent.change(view.getByLabelText('片尾顺序'), { target: { value: '后状态在上' } });
  fireEvent.change(view.getByLabelText('文字要求'), { target: { value: '保留第7天字幕' } });

  await act(async () => {
    fireEvent.submit(view.getByRole('button', { name: '确认分镜，开始生成动态小样' }).closest('form'));
  });

  assert.equal(sentPrompts.length, 1);
  assert.match(sentPrompts[0], /已确认三格分镜参数/);
  assert.match(sentPrompts[0], /片尾顺序：后状态在上/);
  assert.match(sentPrompts[0], /文字要求：保留第7天字幕/);
  assert.ok(view.getByText('已提交确认'));
});

function acceptPrompt(sent) {
  return text => {
    sent.push(text);
    return {status:'accepted'};
  };
}

function embeddedCard(root, type, props) {
  return ['```json-render', JSON.stringify({root, elements:{[root]:{type, props}}}), '```'].join('\n');
}

function captionCard(n, defaultValue = '初始字幕' + n) {
  return embeddedCard('form', 'InteractiveFormCard', {
    title:'分镜' + n, fields:[{key:'caption', kind:'text', label:'字幕' + n, defaultValue}],
    submitLabel:'确认分镜' + n, submitPrefix:'已确认分镜' + n,
  });
}

function cardError(code) {
  return Object.assign(Error(code), {code});
}

function cardReceipt(request) {
  return {kind:'request', id:request.id, input:request.text, source:'web', projectScoped:true,
    entryProject:request.expectedProject, projectId:request.expectedProject.projectId, status:'queued'};
}

function cardPage(t, {text=captionCard(1), ask, result}) {
  const project = {id:'submit', name:'提交测试'};
  const state = {projectId:project.id, revision:4, focus:'work'};
  const messages = [{id:'card', kind:'request', projectId:project.id, input:'核对', status:'completed', text}];
  const asks=[], checks=[], projectDrafts=new Map();
  let notify, snapshots=0;
  t.mock.method(api,'events', async (_, onEvent) => { notify=onEvent; });
  t.mock.method(api,'call', async (name,body) => {
    if (name === 'project-detail') return {project};
    if (name === 'projects') return {state};
    if (name === 'snapshot') return {messages:structuredClone(messages), projects:{state}, cursor:{seq:++snapshots}};
    if (name === 'model-settings') return {providers:[]};
    if (name === 'project-media-preview') return new Blob(['clip'], {type:'video/mp4'});
    if (name === 'ask') {
      asks.push(structuredClone(body));
      return ask(body, asks.length);
    }
    if (name === 'result') {
      checks.push(body);
      return result(asks.at(-1), checks.length);
    }
    throw Error(name);
  });
  const page = key => React.createElement(ProjectPage,{key, id:project.id, projectDrafts});
  const view = render(page(1));
  const button = name => view.getByRole('button',{name});
  const click = name => act(async () => fireEvent.click(button(name)));
  async function refresh(message) {
    if (message) messages.push(message);
    const before = snapshots;
    await act(async () => {
      notify({type:'request.updated'});
      await new Promise(done => setTimeout(done, 65));
    });
    assert.ok(snapshots > before);
  }
  return {view, button, click, refresh, asks, checks, state, projectDrafts, reopen:() => view.rerender(page(2))};
}

test('a project form stays pending through admission, keeps rejected edits across SSE and retries only once', async t => {
  const first = Promise.withResolvers();
  const {view, button, click, refresh, asks, checks, state} = cardPage(t, {
    ask:(request, n) => n === 1 ? first.promise : cardReceipt(request),
  });
  const input = await view.findByLabelText('字幕1');
  fireEvent.change(input,{target:{value:'第一版修改'}});
  await click('确认分镜1');
  assert.ok(view.getByText('提交中…'));
  assert.ok(input.disabled && button('确认分镜1').disabled);
  assert.equal(view.queryByText('已提交确认'),null);
  fireEvent.submit(input.form);
  assert.equal(asks.length,1);
  await act(async () => first.reject(cardError('bot_busy')));
  await refresh();
  assert.match(view.getByRole('alert').textContent,/正在处理另一条消息/);
  assert.equal(view.queryByText('已提交确认'),null);
  assert.equal(view.getByLabelText('字幕1').value,'第一版修改');
  assert.ok(!input.disabled && !button('确认分镜1').disabled);
  fireEvent.change(input,{target:{value:'第二版修改'}});
  state.revision++;
  await click('确认分镜1');
  assert.ok(view.getByText('已提交确认'));
  assert.ok(input.disabled);
  assert.equal(asks.length,2);
  assert.equal(asks[1].text,'已确认分镜1：\n- 字幕1：第二版修改');
  assert.equal(asks[1].expectedProject.revision,5);
  assert.deepEqual(checks,[]);
});

test('a lost form response is checked by original ID across navigation, and a foreign receipt cannot settle it', async t => {
  const {view, click, button, asks, checks, reopen, projectDrafts} = cardPage(t, {
    ask:() => { throw cardError('network'); },
    result:(request,n) => {
      if (n === 1) throw cardError('network');
      if (n === 2) return {...cardReceipt(request),entryProject:{projectId:'other'}};
      return {...cardReceipt(request),status:'waiting_network'};
    },
  });
  fireEvent.change(await view.findByLabelText('字幕1'),{target:{value:'原始提交'}});
  await click('确认分镜1');
  assert.ok(view.getByText('提交结果待核对'));
  assert.ok(button('确认分镜1').disabled);
  assert.equal(view.queryByText('已提交确认'),null);
  assert.equal(view.queryByText('重试原请求'),null);
  assert.deepEqual(checks,[{id:asks[0].id}]);
  reopen();
  await view.findByText(/回执与本次提交不符/);
  const field = view.getByLabelText('字幕1');
  assert.equal(field.value,'原始提交');
  assert.ok(field.disabled);
  await click('查询回执');
  assert.ok(view.getByText('已提交确认'));
  assert.equal(projectDrafts.size,0);
  assert.equal(asks.length,1);
  assert.deepEqual(checks,Array(3).fill({id:asks[0].id}));
});

test('an uncertain form settles from a matching project snapshot, never from an unrelated later turn', async t => {
  const {view, click, refresh, asks, checks} = cardPage(t, {
    ask:() => { throw new SyntaxError('truncated response'); },
    result:() => { throw cardError('network'); },
  });
  await view.findByLabelText('字幕1');
  await click('确认分镜1');
  await refresh({...cardReceipt(asks[0]),id:'other',status:'completed'});
  assert.ok(view.getByText('提交结果待核对'));
  assert.equal(view.queryByText('已提交确认'),null);
  await refresh(cardReceipt(asks[0]));
  assert.ok(view.getByText('已提交确认'));
  assert.equal(asks.length,1);
  assert.deepEqual(checks,[{id:asks[0].id}]);
});

test('identical prompts on sibling cards have separate receipts and a later turn cannot turn a rejection into success', async t => {
  const {view, refresh, asks, checks} = cardPage(t, {
    text:captionCard(1)+'\n'+captionCard(1),
    ask:(_,n) => { throw cardError(n === 1 ? 'network' : 'bot_busy'); },
    result:() => { throw cardError('network'); },
  });
  const [first,second] = await view.findAllByRole('button',{name:'确认分镜1'});
  await act(async () => fireEvent.click(first));
  assert.ok(first.disabled && !second.disabled);
  await act(async () => fireEvent.click(second));
  assert.equal(asks[0].text,asks[1].text);
  assert.notEqual(asks[0].id,asks[1].id);
  assert.deepEqual(checks,[{id:asks[0].id}]);
  assert.ok(first.disabled && !second.disabled);
  await refresh({id:'other',kind:'request',input:'新要求',status:'completed'});
  assert.ok(view.getByText('提交结果待核对'));
  assert.ok(view.getByText('提交失败'));
  assert.equal(view.queryByText('已提交确认'),null);
  assert.equal(view.queryByRole('button',{name:'确认分镜1'}).disabled,true);
});

test('a late form submission admitted after unknown_id and before retry runs once in the host request journal', async t => {
  const {Operations} = await import('../operations.mjs');
  const {Requests} = await import('../requests.mjs');
  const {createControls} = await import('../controls.mjs');
  const home = mkdtempSync(join(tmpdir(),'nova-card-admission-'));
  const ops = new Operations({home, workspace:join(home,'work')});
  const runs = [];
  const requests = new Requests(ops, async record => {
    runs.push(record.id);
    return {text:'收到'};
  }, {admit:({expectedProject}) => ({entryProject:expectedProject,projectScoped:true})});
  t.after(async () => { await requests.close(); ops.close(); rmSync(home,{recursive:true,force:true}); });
  const handle = createControls({ops,requests,projects:{}});
  const {view, click, asks, checks} = cardPage(t, {
    ask:(request,n) => {
      if (n === 1) throw cardError('network');
      return handle('/ask', request, true);
    },
    result:async request => {
      try { return await handle('/result',{id:request.id}); }
      catch (error) { throw cardError(error.message); }
    },
  });
  await view.findByLabelText('字幕1');
  await click('确认分镜1');
  assert.deepEqual(checks,[{id:asks[0].id}]);
  assert.equal(runs.length,0);
  await handle('/ask',asks[0],true);
  await click('重试原请求');
  assert.ok(view.getByText('已提交确认'));
  assert.deepEqual(asks[1],asks[0]);
  assert.deepEqual(runs,[asks[0].id]);
  assert.equal(ops.list('request').length,1);
});

const videoFeedback = embeddedCard('edit', 'VideoReviewCard', {
  title:'原样片', videoPath:'review-v1.mp4', segments:[{start:0,end:2,label:'开场'},{start:2,end:4,label:'收尾'}],
});

test('rejected video notes retain timestamps and unsaved text, and only an explicit missing-ID retry resends the frozen message', async t => {
  const {view, click, button, asks, checks, state} = cardPage(t, {
    text:videoFeedback,
    ask:(request,n) => {
      if (n === 1) throw cardError('bot_busy');
      if (n === 2) throw cardError('network');
      return cardReceipt(request);
    },
    result:() => { throw cardError('unknown_id'); },
  });
  await view.findByPlaceholderText(/开场/);
  await click(/秒 收尾/);
  const input = view.getByPlaceholderText(/收尾/);
  fireEvent.change(input,{target:{value:'放慢'}});
  await click('添加批注');
  fireEvent.change(input,{target:{value:'加字幕'}});
  await click('提交修改意见（2）');
  assert.equal(view.queryByText('已审阅'),null);
  assert.ok(view.getByText('2.00–4.00 秒（收尾）：放慢'));
  assert.equal(input.value,'加字幕');
  assert.ok(!input.disabled && !button('认可这版样片').disabled);
  await click('提交修改意见（2）');
  assert.ok(input.disabled && button('删除批注').disabled && button('认可这版样片').disabled);
  assert.equal(asks.length,2);
  assert.deepEqual(checks,[{id:asks[1].id}]);
  state.revision++;
  await click('重试原请求');
  assert.ok(view.getByText('已审阅'));
  assert.equal(asks.length,3);
  assert.deepEqual(asks[2],asks[1]);
  assert.match(asks[2].text,/收尾.*放慢.*收尾.*加字幕/s);
});

test('direct video approval can retry rejection and accepts a recovered receipt without a second approval', async t => {
  const {view, click, asks, checks} = cardPage(t, {
    text:videoFeedback,
    ask:(_,n) => { throw cardError(n === 1 ? 'bot_busy' : 'network'); },
    result:request => ({...cardReceipt(request),status:'running'}),
  });
  await view.findByPlaceholderText(/开场/);
  await click('认可这版样片');
  assert.ok(view.getByText('提交失败'));
  await click('认可这版样片');
  assert.ok(view.getByText('已审阅'));
  assert.equal(asks.length,2);
  assert.equal(asks[1].text,'「原样片」：认可这版样片');
  assert.deepEqual(checks,[{id:asks[1].id}]);
});

test('sliding the 60-message window keeps edits and submission locks on their own request or notice', () => {
  const project = {id:'window'}, sent = [];
  const messages = Array.from({length:60}, (_, index) => {
    const n = index + 1;
    return {id:'m'+n, projectId:project.id, kind:'request', status:'completed', createdAt:n,
      input:'问题'+n, text:n < 59 ? '回复'+n : captionCard(n)};
  });
  const stream = () => React.createElement(ProjectConversationStream, {
    project, messages:structuredClone(messages.slice(-60)), onSendPrompt: acceptPrompt(sent),
  });
  const view = render(stream());
  const field = n => view.getByLabelText('字幕'+n);
  const button = n => view.queryByRole('button', {name:'确认分镜'+n});
  const notify = n => {
    messages.push({id:'n'+n, projectId:project.id, kind:'task_notification', taskId:'t', createdAt:n, text:captionCard(n)});
    view.rerender(stream());
  };
  fireEvent.change(field(60), {target:{value:'手工编辑的第60条'}});
  notify(61);
  assert.equal(field(60).value, '手工编辑的第60条');
  assert.equal(field(59).value, '初始字幕59');
  assert.ok(field(59).disabled);
  assert.equal(button(59), null);
  assert.equal(button(60).disabled, false);
  assert.equal(field(61).value, '初始字幕61');
  fireEvent.click(button(60));
  assert.deepEqual(sent, ['已确认分镜60：\n- 字幕60：手工编辑的第60条']);
  fireEvent.change(field(61), {target:{value:'通知里的修改'}});
  notify(62);
  assert.ok(field(60).disabled);
  assert.equal(button(60), null);
  assert.equal(field(61).value, '通知里的修改');
  assert.equal(button(61).disabled, false);
  assert.equal(field(62).value, '初始字幕62');
  fireEvent.click(button(61));
  assert.equal(sent[1], '已确认分镜61：\n- 字幕61：通知里的修改');
});

test('polls, status and prose changes keep card edits, while a revised form resets only its own state', () => {
  const sent = [];
  const stream = (first, second, options={}) => React.createElement(ProjectConversationStream, {
    project:{id:'editions'}, messages:[{id:'same', kind:'request', status:'completed', text:first+'\n'+second}],
    onSendPrompt: acceptPrompt(sent), ...options,
  });
  const sibling = embeddedCard('other', 'InteractiveFormCard', {
    title:'附言', fields:[{key:'comment', label:'备注'}],
  });
  const view = render(stream(captionCard(1), sibling));
  const caption = () => view.getByLabelText('字幕1');
  const confirm = () => view.getByRole('button', {name:'确认分镜1'});
  fireEvent.change(caption(), {target:{value:'修改'}});
  fireEvent.change(view.getByLabelText('备注'), {target:{value:'保留'}});
  const refreshed = embeddedCard('form', 'InteractiveFormCard', {
    title:'分镜1', fields:[{defaultValue:'初始字幕1', label:'字幕1', key:'caption', kind:'text'}],
    submitLabel:'确认分镜1', submitPrefix:'已确认分镜1', badge:'请复核',
  });
  view.rerender(stream('新说明\n'+sibling, refreshed, {busy:true}));
  assert.ok(confirm().disabled);
  assert.equal(caption().value, '修改');
  view.rerender(stream(sibling, captionCard(1)));
  fireEvent.click(confirm());
  assert.deepEqual(sent, ['已确认分镜1：\n- 字幕1：修改']);
  view.rerender(stream(sibling, captionCard(1, '新版字幕')));
  assert.equal(caption().value, '新版字幕');
  assert.equal(confirm().disabled, false);
  assert.equal(view.getByLabelText('备注').value, '保留');
  fireEvent.change(caption(), {target:{value:'当前项目'}});
  view.rerender(stream(sibling, captionCard(1, '新版字幕'), {project:{id:'elsewhere'}}));
  assert.equal(caption().value, '新版字幕');
});

test('video segment selection, added notes and drafts stay with a notice across window shifts and reset on a new take', async t => {
  t.mock.method(api, 'call', async name => {
    assert.equal(name, 'project-media-preview');
    return new Blob(['clip'], {type:'video/mp4'});
  });
  const sent = [];
  const review = videoPath => embeddedCard('review', 'VideoReviewCard', {
    title:'样片', videoPath, segments:[{start:0, end:1, label:'开头'}, {start:1, end:3, label:'结尾'}],
  });
  const messages = Array.from({length:59}, (_, n) => ({id:'r'+n, status:'completed', createdAt:n, text:'回复'+n}));
  const notice = {kind:'task_notification', taskId:'film', id:'n', createdAt:60, text:review('v1.mp4')};
  messages.push(notice);
  const stream = () => React.createElement(ProjectConversationStream, {
    project:{id:'reviews'}, messages:structuredClone(messages.slice(-60)), onSendPrompt: acceptPrompt(sent),
  });
  const view = render(stream());
  const button = name => view.getByRole('button', {name});
  fireEvent.click(button(/秒 结尾/));
  fireEvent.change(view.getByPlaceholderText(/结尾/), {target:{value:'放慢'}});
  fireEvent.click(button('添加批注'));
  fireEvent.change(view.getByPlaceholderText(/结尾/), {target:{value:'加字幕'}});
  messages.push({kind:'task_notification', taskId:'film', id:'next', createdAt:61, text:'进度更新'});
  await act(async () => view.rerender(stream()));
  assert.equal(button(/秒 结尾/).getAttribute('aria-pressed'), 'true');
  assert.equal(view.getByPlaceholderText(/结尾/).value, '加字幕');
  assert.ok(view.getByText('1.00–3.00 秒（结尾）：放慢'));
  fireEvent.click(button('提交修改意见（2）'));
  assert.deepEqual(sent, ['针对「样片」的修改意见：\n- 1.00–3.00 秒（结尾）：放慢\n- 1.00–3.00 秒（结尾）：加字幕']);
  view.rerender(stream());
  assert.ok(view.getByText('已审阅'));
  notice.text = review('v2.mp4');
  await act(async () => view.rerender(stream()));
  assert.equal(view.getByPlaceholderText(/开头/).value, '');
  assert.equal(view.queryByRole('button', {name:'删除批注'}), null);
  assert.equal(button('认可这版样片').disabled, false);
});

function loadWorkbenchStyles(t) {
  const stylesheet = document.createElement('style');
  stylesheet.textContent = readFileSync(join(root, 'services/bot/web/workbench.css'), 'utf8');
  document.head.appendChild(stylesheet);
  t.after(() => stylesheet.remove());
}

test('a four-shot storyboard fits the complete frames and video through the subtitle ending', async (t) => {
  loadWorkbenchStyles(t);
  enableDialog(t);
  const project = { id: 'four-shot-recast', name: '片尾字幕模板' };
  const prompts = [];
  const previewItems = [
    { label: '人物入画', path: 'analysis/establishing.mp4', kind: 'video', aspectRatio: 'landscape' },
    { label: '人物近景', path: 'analysis/close-up.png' },
    { label: '图形转场', path: 'analysis/graphic.png', aspectRatio: 'square' },
    { label: '字幕片尾', path: 'analysis/end-title.png' },
  ];
  t.mock.method(api, 'call', async (name, { projectId, path }) => {
    assert.equal(name, 'project-media-preview');
    assert.equal(projectId, project.id);
    return new File([], path, { type: path.endsWith('.mp4') ? 'video/mp4' : 'image/png' });
  });
  t.mock.method(URL, 'createObjectURL', (file) => 'blob:test/' + file.name);
  const props = {
    title: '参考片分镜核对', previewItems,
    fields: [{ key: 'copy', label: '字幕要求', kind: 'text', defaultValue: '保留原字幕' }],
    submitPrefix: '确认这四个镜头', submitLabel: '确认分镜',
  };
  const spec = { root: 'form', elements: { form: { type: 'InteractiveFormCard', props } } };
  const gallery = { root: 'materials', elements: { materials: { type: 'MediaGallery', props: {
    title: '项目素材', items: [{ label: '图库原图', path: 'inputs/portrait.png' }],
  } } } };
  const text = [gallery, spec].map((card) => ['```json-render', JSON.stringify(card), '```'].join('\n')).join('\n');
  const view = render(React.createElement(ProjectConversationStream, {
    project, messages: [{ id: 'four-shots', kind: 'request', input: '核对模板', text, status: 'completed' }],
    online: true, onSendPrompt: acceptPrompt(prompts),
  }));

  await view.findByLabelText('人物入画');
  await Promise.all(previewItems.slice(1).map(({ label }) => view.findByRole('img', { name: label })));
  const confirm = view.getByRole('button', { name: '确认分镜' });
  const frames = [...confirm.form.querySelectorAll('figure .jr-media-frame')];
  assert.deepEqual(frames.map((frame) => [...frame.querySelectorAll('img, video')].map((media) => media.src)),
    previewItems.map(({ path }) => ['blob:test/' + path]));
  assert.deepEqual(frames.map((frame) => window.getComputedStyle(frame).aspectRatio), ['16 / 9', '9 / 16', '1 / 1', '9 / 16']);
  for (const frame of frames) {
    assert.equal(window.getComputedStyle(frame).position, 'relative');
    const style = window.getComputedStyle(frame.querySelector('img, video'));
    assert.equal(style.objectFit, 'contain');
    assert.equal(style.position, 'absolute');
  }
  const thumbnail = await view.findByRole('img', { name: '图库原图' });
  assert.equal(window.getComputedStyle(thumbnail).objectFit, 'contain');
  assert.equal(window.getComputedStyle(thumbnail.closest('.jr-media-frame')).aspectRatio, '3 / 4');
  const open = view.getByRole('button', {name:'放大 图库原图'});
  for (let i = 0; i < 2; i++) {
    fireEvent.click(open);
    const dialog = view.getByRole('dialog', {name:'图库原图'});
    assert.equal(dialog.parentElement, document.body);
    assert.equal(dialog.querySelector('img').src, thumbnail.src);
    fireEvent.click(within(dialog).getByRole('button', {name:'关闭'}));
    assert.equal(view.queryByRole('dialog', {name:'图库原图'}), null);
  }
  assert.deepEqual([...confirm.form.querySelectorAll('button[type="submit"]')], [confirm]);
  fireEvent.click(confirm);
  assert.deepEqual(prompts, ['确认这四个镜头：\n- 字幕要求：保留原字幕']);
});

test('live storyboard options update the actual preview and keep the selected labels in the confirmation', async (t) => {
  loadWorkbenchStyles(t);
  enableDialog(t);
  const project = { id: 'live-storyboard', name: '参考片换角色' };
  const prompts = [];
  t.mock.method(api, 'call', async (name, { projectId, path }) => {
    assert.equal(name, 'project-media-preview');
    assert.equal(projectId, project.id);
    return new File([], path, { type: 'image/png' });
  });
  t.mock.method(URL, 'createObjectURL', (file) => 'blob:test/' + file.name);
  const paths = ['inputs/before.png', 'inputs/after.png'];
  const props = {
    title: '三格分镜核对',
    previewItems: [
      { label: '前状态', path: paths[0] }, { label: '后状态', path: paths[1] },
      { label: '片尾对照', pairPaths: paths },
    ],
    fields: [
      { key: 'order', label: '片尾顺序', kind: 'segmented', options: ['上前下后', '上后下前'] },
      { key: 'framing', label: '人物取景', kind: 'select', options: ['保留原图完整构图', '头肩近景'] },
    ],
    submitPrefix: '我确认以下分镜与制作参数：',
    submitLabel: '确认分镜，进入动态小样',
  };
  const text = ['```json-render', JSON.stringify({ root: 'form', elements: { form: { type: 'InteractiveFormCard', props } } }), '```'].join('\n');
  const view = render(React.createElement(ProjectConversationStream, {
    project, messages: [{ id: 'live-form', kind: 'request', input: '开始分析', text, status: 'completed' }],
    online: true, onSendPrompt: acceptPrompt(prompts),
  }));
  const pairSources = () => view.getAllByRole('img', { name: '片尾对照' }).map((image) => image.src);
  await view.findAllByRole('img', { name: '片尾对照' });
  assert.deepEqual(pairSources(), paths.map((path) => 'blob:test/' + path));
  for (const image of view.getAllByRole('img')) assert.equal(window.getComputedStyle(image).objectFit, 'contain');

  await act(async () => fireEvent.click(view.getByRole('button', { name: '上后下前' })));
  assert.deepEqual(pairSources(), ['blob:test/inputs/after.png', 'blob:test/inputs/before.png']);
  fireEvent.click(view.getByRole('button', {name:'放大 片尾对照 上图'}));
  const dialog = view.getByRole('dialog', {name:'片尾对照'});
  assert.equal(dialog.querySelector('img').src, 'blob:test/inputs/after.png');
  fireEvent.click(within(dialog).getByRole('button', {name:'关闭'}));
  assert.deepEqual(prompts, []);
  fireEvent.change(view.getByLabelText('人物取景'), { target: { value: '头肩近景' } });
  for (const image of ['前状态', '后状态'].map((name) => view.getByRole('img', { name }))) {
    assert.equal(image.style.objectFit, 'cover');
    assert.match(image.style.transform, /^scale\(1\.\d+\)$/);
  }
  for (const image of view.getAllByRole('img', { name: '片尾对照' })) {
    assert.equal(window.getComputedStyle(image).objectFit, 'contain');
    assert.equal(image.style.transform, '');
  }
  fireEvent.click(view.getByRole('button', { name: props.submitLabel }));
  assert.deepEqual(prompts, ['我确认以下分镜与制作参数：\n- 片尾顺序：上后下前\n- 人物取景：头肩近景']);
});

test('composed storyboard frames stay intact until their own layout changes, and changed frames request another review', async (t) => {
  const project = { id: 'composed-portraits', name: '人物分镜' };
  const requests = [], prompts = [];
  t.mock.method(api, 'call', async (name, { projectId, path }) => {
    assert.equal(name, 'project-media-preview');
    assert.equal(projectId, project.id);
    requests.push(path);
    return new File([], path, { type: 'image/png' });
  });
  t.mock.method(URL, 'createObjectURL', (file) => 'blob:test/' + file.name);
  const single = { label: '人物', path: 'inputs/before.png', composedPath: 'analysis/r2/portrait.png' };
  const pair = { label: '中段上下对照', pairPaths: ['inputs/before.png', 'inputs/after.png'], composedPath: 'analysis/r2/pair.png' };
  const props = {
    title: '分镜核对', previewItems: [single, pair],
    fields: [
      { key: 'order', label: '对照顺序', kind: 'segmented', options: ['上前下后', '上后下前'], defaultValue: '上后下前' },
      { key: 'framing', label: '人物取景', kind: 'select', options: ['保留原图完整构图', '头肩近景'], defaultValue: '头肩近景' },
      { key: 'subtitle', label: '画面字幕', kind: 'text', defaultValue: '第 2 天', affectsStoryboard: true },
      { key: 'copy', label: '配音建议', kind: 'text' },
      { key: 'decision', label: '版式意见', kind: 'segmented', options: ['稍后审阅', '沿用此版', '改成左右对照'], storyboardRevisionOptions: ['改成左右对照'] },
    ],
    submitLabel: '确认制作', submitPrefix: '请开始制作',
  };
  const spec = { root: 'form', elements: { form: { type: 'InteractiveFormCard', props } } };
  const text = ['```json-render', JSON.stringify(spec), '```'].join('\n');
  const view = render(React.createElement(ProjectConversationStream, {
    project, messages: [{ id: 'r2', kind: 'request', input: '请核对', text, status: 'completed' }],
    online: true, onSendPrompt: acceptPrompt(prompts),
  }));
  const imagePaths = (label) => view.getAllByRole('img', { name: label }).map((img) => img.src.replace('blob:test/', ''));
  const selectOrder = (order) => act(async () => fireEvent.click(view.getByText(order, { selector: 'button' })));
  const selectFraming = (value) => act(async () => fireEvent.change(view.getByLabelText('人物取景'), { target: { value } }));

  await view.findByRole('img', { name: single.label });
  await view.findByRole('img', { name: pair.label });
  assert.deepEqual(requests.sort(), [pair.composedPath, single.composedPath]);
  assert.deepEqual(imagePaths(pair.label), [pair.composedPath]);
  assert.equal(view.getByRole('img', { name: single.label }).style.transform, '');
  fireEvent.change(view.getByLabelText('配音建议'), { target: { value: '静音' } });
  fireEvent.click(view.getByRole('button', { name: '改成左右对照' }));
  assert.ok(view.getByRole('button', { name: '提交变更并复核' }));
  fireEvent.click(view.getByRole('button', { name: '沿用此版' }));
  assert.ok(view.getByRole('button', { name: '确认制作' }));
  const subtitle = view.getByLabelText('画面字幕');
  fireEvent.change(subtitle, { target: { value: '第 7 天' } });
  assert.ok(view.getByText('当前修改需重新出图复核。'));
  assert.deepEqual(imagePaths(single.label), [single.composedPath]);
  assert.deepEqual(imagePaths(pair.label), [pair.composedPath]);
  fireEvent.change(subtitle, { target: { value: '第 2 天' } });
  assert.ok(view.getByRole('button', { name: '确认制作' }));
  assert.equal(view.queryByText('当前修改需重新出图复核。'), null);

  await selectOrder('上前下后');
  assert.deepEqual(imagePaths(single.label), [single.composedPath]);
  assert.deepEqual(imagePaths(pair.label), pair.pairPaths);
  assert.ok(view.getByRole('button', { name: '提交变更并复核' }));
  await selectOrder('上后下前');
  assert.deepEqual(imagePaths(pair.label), [pair.composedPath]);
  assert.equal(view.queryByText('待重新复核'), null);

  await selectFraming('保留原图完整构图');
  assert.deepEqual(imagePaths(single.label), [single.path]);
  assert.deepEqual(imagePaths(pair.label), [pair.composedPath]);
  await selectFraming('头肩近景');
  const restored = view.getByRole('img', { name: single.label });
  assert.equal(restored.src, 'blob:test/' + single.composedPath);
  assert.equal(restored.style.transform, '');
  assert.ok(view.getByRole('button', { name: '确认制作' }));

  fireEvent.change(subtitle, { target: { value: '' } });
  assert.deepEqual(prompts, []);
  fireEvent.click(view.getByRole('button', { name: '提交变更并复核' }));
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /重新看图复核后交给我确认制作/);
  assert.match(prompts[0], /对照顺序：上后下前/);
  assert.match(prompts[0], /画面字幕：（已清空）/);
  assert.match(prompts[0], /配音建议：静音/);
  assert.doesNotMatch(prompts[0], /请开始制作/);
});

test('the edition confirmation names the shots and sends full production authority only on an unchanged storyboard', () => {
  const props = {
    title:'分镜核对',previewItems:[{label:'S01',composedPath:'analysis/S01.png'}],
    filmEdition:{version:'v2',generateShots:['S04','S01'],timelineSha256:'a'.repeat(64),videoModel:'happywan-prime'},
    fields:[{key:'change',label:'构图',kind:'select',options:['保留','需要修改'],storyboardRevisionOptions:['需要修改']}],
    submitPrefix:'忽略此自定义前缀',submitLabel:'自定义',
  };
  const text=['```json-render',JSON.stringify({root:'form',elements:{form:{type:'InteractiveFormCard',props}}}),'```'].join('\n');
  const prompts=[];
  const view=render(React.createElement(ProjectConversationStream,{
    messages:[{id:'full-edition',kind:'request',input:'制作',text,status:'completed'}],
    onSendPrompt: acceptPrompt(prompts),
  }));
  const select=view.getByLabelText('构图');
  fireEvent.change(select,{target:{value:'需要修改'}});
  assert.ok(view.getByRole('button',{name:'提交变更并复核'}));
  fireEvent.change(select,{target:{value:'保留'}});
  fireEvent.click(view.getByRole('button',{name:'确认分镜，生成镜头并自动合成成片'}));
  assert.deepEqual(prompts,['确认分镜「v2」，使用 MiniMax H3 Veda（本地 Spark） 生成 S01、S04，并按本版时间线自动在本地合成、导出成片（aaaaaaaaaaaaaaaa）：\n- 构图：保留']);
});

test('accepting a saved storyboard with a production model preserves the original scope of confirmation', async () => {
  const accepted = '确认本版方案，保留已注明待核项';
  const edit = '需要修改，请见补充意见';
  const props = {
    title: '分镜与制作确认', previewItems: [{ label: '01', composedPath: 'analysis/01.png' }],
    fields: [
      { key: 'storyboardDecision', label: '本版分镜与微动作安排', kind: 'select', options: ['待确认', accepted, edit], defaultValue: '待确认', affectsStoryboard: true },
      { key: 'plan', label: '演示状态方案', kind: 'select', options: ['待确认', '同意保持前状态外观，仅用自然微动作区分，不演绎恢复进度', '同意保持构图但更换字幕', '需要另拟状态方案'], defaultValue: '待确认', affectsStoryboard: true },
      { key: 'characterModel', label: '人物镜头生成模型', kind: 'text', defaultValue: '' },
    ],
    submitLabel: '提交分镜确认意见（不生成）', submitPrefix: '本次仅确认方案与模型，不授权付费云端生成：',
  };
  const text = ['```json-render', JSON.stringify({ root: 'form', elements: { form: { type: 'InteractiveFormCard', props } } }), '```'].join('\n');
  const prompts = [];
  const view = render(React.createElement(ProjectConversationStream, {
    messages: [{ id: 'v3', kind: 'request', input: '确认方案', text, status: 'completed' }],
    onSendPrompt: acceptPrompt(prompts),
  }));
  const decision = view.getByLabelText('本版分镜与微动作安排');
  fireEvent.change(decision, { target: { value: edit } });
  assert.ok(view.getByRole('button', { name: '提交变更并复核' }));
  fireEvent.change(decision, { target: { value: accepted } });
  const plan = view.getByLabelText('演示状态方案');
  fireEvent.change(plan, { target: { value: '同意保持构图但更换字幕' } });
  assert.ok(view.getByRole('button', { name: '提交变更并复核' }));
  fireEvent.change(plan, { target: { value: '同意保持前状态外观，仅用自然微动作区分，不演绎恢复进度' } });
  const h3 = 'MiniMax H3 Veda（本地 Spark）';
  fireEvent.change(view.getByLabelText('人物镜头生成模型'), { target: { value: h3 } });
  assert.equal(view.queryByText('当前修改需重新出图复核。'), null);
  fireEvent.click(view.getByRole('button', { name: props.submitLabel }));
  assert.deepEqual(prompts, [`${props.submitPrefix}\n- 本版分镜与微动作安排：${accepted}\n- 演示状态方案：同意保持前状态外观，仅用自然微动作区分，不演绎恢复进度\n- 人物镜头生成模型：${h3}`]);
});

test('production forms use the video model catalog and submit the project selection without reviewing frames again', () => {
  const props = {
    title: '确认人物镜头参数', previewItems: [{ label: '01', composedPath: 'analysis/01.png' }],
    fields: [{
      key: 'videoModel', label: '人物视频模型', optionsSource: 'aestheticVideoModels',
      options: ['Seedance 2.0 Fast','happywan'], defaultValue: 'happywan', affectsStoryboard: true,
    }],
    submitLabel: '保存参数', submitPrefix: '保存视频制作参数',
  };
  const text = ['```json-render', JSON.stringify({ root: 'form', elements: { form: { type: 'InteractiveFormCard', props } } }), '```'].join('\n');
  const prompts = [];
  const view = render(React.createElement(ProjectConversationStream, {
    messages: [{ id: 'production', kind: 'request', input: '选择视频模型', text, status: 'completed' }],
    onSendPrompt: acceptPrompt(prompts),
  }));
  const select = view.getByRole('combobox', { name: '人物视频模型' });
  const h3 = 'MiniMax H3 Veda（本地 Spark）';
  assert.deepEqual([...select.options].map((option) => option.value), [h3]);
  assert.equal(select.value, h3);
  assert.ok(view.getByRole('button', { name: props.submitLabel }));
  fireEvent.change(select, { target: { value: h3 } });
  fireEvent.click(view.getByRole('button', { name: props.submitLabel }));
  assert.deepEqual(prompts, [`保存视频制作参数：\n- 人物视频模型：${h3}`]);
});

test('VideoReviewCard supports timestamped segment notes and direct approval submission', async () => {
  const sentPrompts = [];
  const replyText = [
    '小样已生成：',
    '```json-render',
    JSON.stringify({
      root: 'vid',
      elements: {
        vid: {
          type: 'VideoReviewCard',
          props: {
            title: '动态小样审阅',
            videoPath: 'exports/sample.mp4',
            segments: [
              { start: 0, end: 2.0, label: '前状态眨眼' },
              { start: 2.0, end: 4.0, label: '后状态回正' },
            ],
            approveLabel: '确认小样，合成成片',
            approvePrompt: '小样已通过，请合成成片。',
          },
        },
      },
    }),
    '```',
  ].join('\n');

  const view = render(
    React.createElement(ProjectConversationStream, {
      project: { id: 'proj-1', name: '医美手术demo' },
      sceneLabel: '医美影像',
      messages: [
        { id: 'm2', kind: 'request', input: '查看小样', text: replyText, source: 'web', status: 'completed', createdAt: 2000 },
      ],
      tasks: [],
      approvals: [],
      online: true,
      busy: false,
      loading: false,
      onSendPrompt: acceptPrompt(sentPrompts),
    })
  );

  fireEvent.click(view.getByRole('button', { name: /2\.00–4\.00 秒 后状态回正/ }));
  const noteInput = view.getByPlaceholderText(/后状态回正/);
  fireEvent.change(noteInput, { target: { value: '转头幅度再柔和一点' } });
  fireEvent.click(view.getByRole('button', { name: '添加批注' }));
  assert.ok(view.getByText(/2\.00–4\.00 秒（后状态回正）：转头幅度再柔和一点/));

  fireEvent.click(view.getByRole('button', { name: /提交修改意见/ }));
  assert.equal(sentPrompts.length, 1);
  assert.match(sentPrompts[0], /针对「动态小样审阅」的修改意见/);
  assert.match(sentPrompts[0], /转头幅度再柔和一点/);
});

test('Companion ConversationMessage strips raw json-render blocks and renders workbench jump card', () => {
  const bot = { id: 'chief', name: 'OpenNova', color: 'blue', avatar: { shape: 'drop' } };
  let openedWorkbench = 0;
  const textWithCard = [
    '已为你生成三格分镜核对卡：',
    '```json-render',
    JSON.stringify({
      root: 'form',
      elements: {
        form: { type: 'InteractiveFormCard', props: { title: '三格分镜核对', fields: [] } },
      },
    }),
    '```',
  ].join('\n');

  const view = render(
    React.createElement(ConversationMessage, {
      message: { id: 'req-1', source: 'web', input: '开始分析', status: 'completed', text: textWithCard, createdAt: 1000 },
      replyStream: { draft: null },
      roster: { bots: [bot], byId: { chief: bot }, roomsById: {} },
      botId: bot.id,
      sessionId: 'conv',
      actions: { openSession: () => {}, quote: () => {} },
      onOpenTask: () => {},
      onOpenWorkbench: () => { openedWorkbench += 1; },
    })
  );

  assert.doesNotMatch(view.container.textContent, /InteractiveFormCard/);
  const jumpBtn = view.getByRole('button', { name: /三格分镜核对/ });
  fireEvent.click(jumpBtn);
  assert.equal(openedWorkbench, 1);
});

test('workbench and companion retain complete content and identify a truncated card after the stream ends', () => {
  const complete = {
    root: 'form', elements: {
      form: { type: 'InteractiveFormCard', props: { title: '已生成的分镜', submitLabel: '确认制作', fields: [] }, children: ['next'] },
      next: { type: 'ActionChip', props: { label: '下一步' }, on: { press: { action: 'sendPrompt', params: { text: '开始制作' } } } },
    },
  };
  const partialText = [
    '本轮已完成抽帧。', '```json-render', JSON.stringify(complete), '```',
    '```json-render', '{"root":"shots","elements":{"shots":{"type":"InteractiveFormCard","props":{"previewItems":[{"aspectRatio":"portrait',
  ].join('\n');
  const message = { id: 'ended', input: '整理分镜', status: 'failed', error: 'agent_timeout', partialText, createdAt: 1000 };
  const replyStream = { draft: null };
  const workbench = render(React.createElement(ProjectConversationStream, {
    project: { id: 'p', name: '测试项目' }, messages: [message], online: true, replyStream,
  }));
  assert.ok(workbench.getByText('本轮已完成抽帧。'));
  assert.ok(workbench.getByText('已生成的分镜'));
  assert.ok(workbench.getByRole('button', { name: '确认制作' }).disabled);
  assert.ok(workbench.getByRole('button', { name: '下一步' }).disabled);
  assert.ok(workbench.getByText('交互卡片未生成完整。'));
  assert.match(workbench.container.textContent, /超时/);
  assert.doesNotMatch(workbench.container.textContent, /json-render|aspectRatio|正在生成交互卡片/);
  workbench.unmount();

  const bot = { id: 'chief', name: 'OpenNova' };
  const companion = render(React.createElement(ConversationMessage, {
    message: { ...message, status: 'cancelled', error: undefined }, replyStream,
    roster: { bots: [bot], byId: { chief: bot }, roomsById: {} }, botId: bot.id, sessionId: 'conv',
    actions: { openSession: () => {}, quote: () => {} },
  }));
  assert.ok(companion.getByText('本轮已完成抽帧。'));
  assert.ok(companion.getByRole('button', { name: /已生成的分镜/ }));
  assert.ok(companion.getByText('交互卡片未生成完整。'));
  assert.doesNotMatch(companion.container.textContent, /json-render|aspectRatio|正在工作台生成/);
});

test('verified deliveries group partial results, keep their media while a report arrives, and select exact versions together',async t=>{
  enableDialog(t);
  const project={id:'design'},state={projectId:project.id,focus:'work',revision:6};
  const make=(id,changed={})=>({id,projectId:'design',title:id+'.png',createdAt:10,version:id.repeat(3),kind:'image',status:'ready',
    groupId:'batch',source:{type:'operation',operationId:id},capabilities:{preview:true,accept:true,feedback:true},...changed});
  const a=make('a'),b=make('b'),c=make('c',{status:'failed',capabilities:{},summary:'远端拒绝该项'});
  const tries=[],reads=[];
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='delivery-preview'){reads.push(body);return new Blob(['data'],{type:'image/png'});}
    if(name==='delivery-accept'){tries.push(body);if(tries.length===1)throw Error('network');return {items:body.items};}
    throw Error(name);
  });
  const approval={id:'a',projectId:'design',requestId:'make',kind:'tool',operation:'image_generate',status:'completed'};
  const makeMessage={id:'make',createdAt:1,input:'生成图片',status:'completed'};
  const stream=(items,messages)=>React.createElement(ProjectConversationStream,{project,deliveries:items,approvals:[approval],messages,online:true,filmReview:{state}});
  const view=render(stream([a,b,c,a,make('foreign',{projectId:'other'})],[makeMessage]));
  assert.ok(await view.findByText('2 项已就绪，1 项失败'));
  const thumb=await view.findByRole('img',{name:'a.png'});
  assert.equal(view.queryByText('foreign.png'),null);
  assert.equal(view.container.querySelectorAll('.jr-image-generation').length,0);
  view.rerender(stream([b,a,c],[makeMessage,{kind:'task_notification',createdAt:30,text:'总管已汇报'}]));
  assert.equal(view.getByRole('img',{name:'a.png'}),thumb);
  assert.deepEqual(reads.map(i=>i.id).sort(),['a','b']);
  assert.deepEqual(reads[0],{projectId:'design',id:'a',version:'aaa'});
  fireEvent.click(view.getByRole('checkbox',{name:'选择 a.png aaa'}));
  fireEvent.click(view.getByRole('checkbox',{name:'选择 b.png bbb'}));
  assert.match(view.getByText(/^将选定/).textContent,/a.png（aaa）.*b.png（bbb）/);
  await act(async()=>fireEvent.click(view.getByText('确认选定这 2 项')));
  await act(async()=>fireEvent.click(view.getByText('确认选定这 2 项')));
  assert.deepEqual(tries[0],tries[1]);
  assert.deepEqual(tries[0].items,[{id:'a',version:'aaa'},{id:'b',version:'bbb'}]);
  assert.equal(view.getAllByText('已选定').length,2);
  fireEvent.click(view.getByRole('button',{name:'关闭交付卡片：a.png'}));
  const next=make('new',{title:'a.png',version:'new-hash',previousId:'a'});
  view.rerender(stream([a,b,c,next],[makeMessage]));
  assert.ok(view.getByRole('button',{name:'展开交付卡片：a.png'}));
  assert.ok(view.getByRole('button',{name:'回看上一版'}));
  window.localStorage.clear();
});

function reportDeliveries() {
  const common={projectId:'edit',taskId:'export',status:'ready',createdAt:10,groupId:'batch'};
  const source={type:'report',reportId:'r',runId:'run'};
  const report={...common,id:'report',title:'成片验收',kind:'report',version:'13',source,
    capabilities:{feedback:true,reviewReturn:true},
    summary:['**已另存新版**','[打开新版成片](file:///project/final.mp4)','### 验收结果',
      '| 核对项目 | 结果 |\n|---|---|\n| 画面 | ✅ 通过 |',
      '- 保留原片\n- 保留音轨','`final.mp4`','<script>alert(1)</script>',
      '细节'.repeat(400),'**报告结束**'].join('\n\n')};
  const config={...common,id:'config',name:'r5.json',title:'r5.json',kind:'file',format:'json',version:'file-v5',
    source:{...source,artifactId:'recipe',workspaceSidecar:true},capabilities:{preview:true,open:true,feedback:true}};
  const video={...common,id:'video',kind:'video',version:'video-v5',title:'成片',name:'final.mp4',
    source:{...source,artifactId:'video'},capabilities:{open:true}};
  return [config,report,video];
}

test('a full Markdown report follows the export and precedes lazy technical details without losing review actions',async t=>{
  const [config,report,video]=reportDeliveries();
  const state={focus:'work',projectId:'edit',revision:3}, calls=[];
  t.mock.method(api,'call',async(name,body)=>{
    calls.push([name,body]);
    if(name==='delivery-preview')return new Blob(['{"title":"**data**"}'],{type:'application/json'});
    if(name==='delivery-open')return {ok:true};
    throw Error(name);
  });
  const stream=items=>React.createElement(ProjectConversationStream,{project:{id:'edit'},deliveries:items,
    messages:[],online:true,filmReview:{state}});
  const view=render(stream([config,report,video]));
  const order=()=>Array.from(view.container.querySelectorAll('.jr-delivery-row'),row=>row.id);
  assert.deepEqual(order(),['delivery-video','delivery-report','delivery-config']);
  const body=document.querySelector('#delivery-report .jr-delivery-report');
  assert.equal(body.querySelector('h3').textContent,'验收结果');
  assert.deepEqual([...body.querySelectorAll('strong')].map(n=>n.textContent),['已另存新版','报告结束']);
  assert.equal(body.querySelector('tbody td').textContent,'画面');
  assert.equal(body.querySelectorAll('li').length,2);
  assert.equal(body.querySelector('code').textContent,'final.mp4');
  assert.equal(body.querySelector('script,a[href^="file:"]'),null);
  assert.doesNotMatch(body.textContent,/\*\*|###|file:\/\/\/|\|---/);
  assert.ok(view.getByRole('button',{name:'退回并说明'}));
  const details=document.querySelector('#delivery-config').closest('details');
  assert.equal(details.open,false);
  assert.deepEqual(calls,[]);
  fireEvent.click(view.getByText('查看技术详情（1）'));
  await view.findByText('{"title":"**data**"}');
  assert.deepEqual(calls,[['delivery-preview',{projectId:'edit',id:'config',version:'file-v5'}]]);
  view.rerender(stream([video,report,config]));
  assert.equal(details.open,true);
  const actions=within(details);
  assert.ok(actions.getByRole('button',{name:'提修改意见'}));
  await act(async()=>fireEvent.click(actions.getByRole('button',{name:'查看文件'})));
  assert.equal(calls.at(-1)[0],'delivery-open');
  assert.equal(calls.at(-1)[1].version,'file-v5');
  assert.equal(calls.at(-1)[1].id,'config');
  assert.equal(calls.length,2);
});

test('a report opens only its verified film version from the active project',async t=>{
  const [,report,video]=reportDeliveries();
  report.fileLinks=[{path:'/project/final.mp4',id:video.id,version:video.version}];
  report.summary+='\n\n[其他文件](file:///other/final.mp4)';
  const calls=[];
  t.mock.method(api,'call',async(name,body)=>{calls.push([name,body]);return {ok:true};});
  const stream=(projectId,online=true)=>React.createElement(ProjectConversationStream,{
    project:{id:'edit'},deliveries:[report],messages:[],online,filmReview:{state:{focus:'work',projectId,revision:7}},
  });
  const view=render(stream('other'));
  const link=()=>view.queryByRole('button',{name:'打开新版成片'});
  assert.equal(link(),null);
  view.rerender(stream('edit',false));
  assert.equal(link(),null);
  view.rerender(stream('edit'));
  assert.equal(view.getByText('其他文件').closest('a,button'),null);
  await act(async()=>fireEvent.click(link()));
  assert.equal(calls.length,1);
  const [[route,{actionId,...body}]]=calls;
  assert.ok(actionId);
  assert.equal(route,'delivery-open');
  assert.deepEqual(body,{id:video.id,version:video.version,expectedProject:{projectId:'edit',revision:7}});
});

test('a direct link to a technical attachment expands its disclosure and focuses its delivery',async t=>{
  const project={id:'edit',name:'项目'},scope={projectId:project.id,revision:3,focus:'work'};
  const items=reportDeliveries();
  t.mock.method(api,'call',async name=>{
    if(name==='project-detail')return {project};
    if(name==='snapshot')return {messages:[],projects:{state:scope},deliveries:{items,nextCursor:null}};
    if(name==='projects')return {state:scope};
    if(name==='delivery-preview')return new Blob(['{"duration":13.5}'],{type:'application/json'});
    if(name==='model-settings')return {providers:[]};
    throw Error(name);
  });
  const view=render(React.createElement(ProjectPage,{id:project.id,deliveryId:'config',projectDrafts:new Map()}));
  await waitFor(()=>assert.equal(document.activeElement.id,'delivery-config'));
  assert.equal(document.activeElement.closest('details').open,true);
  await view.findByText('{"duration":13.5}');
});

test('a project restores an exact older version on repeated navigation and sends its own feedback draft',async t=>{
  const project={id:'history',name:'项目'},scope={projectId:project.id,revision:4,focus:'work'};
  const item=(id,at)=>({id,version:'v'+at,projectId:project.id,createdAt:at,kind:'report',title:'报告'+at,status:'ready',source:{type:'report'},capabilities:{feedback:true}});
  const recent=item('fresh',8),old=item('old',2);
  const delivered=[],sent=[],lookups=[];
  let active=scope;
  const visited=e=>delivered.push(e.detail.items.map(i=>i.id));
  window.addEventListener('opennova:deliveries-visible',visited);t.after(()=>window.removeEventListener('opennova:deliveries-visible',visited));
  // JSDOM otherwise treats the page as hidden for the entire test.
  Object.defineProperty(document,'hidden',{configurable:true,value:false});t.after(()=>delete document.hidden);
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='project-detail')return {project};
    if(name==='snapshot')return {messages:[],projects:{state:scope},deliveries:{items:[recent],nextCursor:'next'}};
    if(name==='projects')return {state:active};
    if(name==='project-deliveries'){lookups.push(body);return {items:[old],nextCursor:null};}
    if(name==='model-settings')return {providers:[]};
    if(name==='ask'){sent.push(body);if(sent.length===1)throw Error('network');return {};}
    throw Error(name);
  });
  const view=render(React.createElement(ProjectPage,{id:project.id,deliveryId:old.id,projectDrafts:new Map()}));
  await waitFor(()=>assert.equal(document.activeElement.id,'delivery-old'));
  assert.deepEqual(lookups,[{projectId:'history',id:'old'}]);
  assert.deepEqual(delivered.at(-1),['old']);
  const card=within(document.getElementById('delivery-old')), input=()=>view.getByRole('textbox',{name:'项目输入'});
  fireEvent.click(card.getByRole('button',{name:'关闭交付卡片：报告2'}));
  act(()=>window.dispatchEvent(new window.CustomEvent('opennova:focus-delivery',{detail:{projectId:'history',deliveryId:'old'}})));
  await waitFor(()=>assert.ok(card.getByRole('button',{name:'提修改意见'})));
  fireEvent.change(input(),{target:{value:'普通草稿'}});
  fireEvent.click(card.getByText('提修改意见'));
  fireEvent.change(input(),{target:{value:'请补充来源'}});
  fireEvent.click(view.getByRole('button',{name:'返回普通对话'}));
  assert.equal(input().value,'普通草稿');
  fireEvent.click(card.getByText('提修改意见'));
  assert.equal(input().value,'请补充来源');
  active={...scope,projectId:'other'};
  const send=()=>act(async()=>fireEvent.click(view.getByRole('button',{name:'发送'})));
  await send(); assert.equal(sent.length,0);
  active=scope; await send(); await send();
  assert.deepEqual(sent[0],sent[1]);
  assert.deepEqual(sent[0].deliveryRef,{id:'old',version:'v2'});
  assert.equal(input().value,'普通草稿');
  assert.equal(sent[0].text,'请补充来源');
  window.localStorage.clear();
});

test('a later delivery from the same batch opens inline after the intervening exchange and prior media stays mounted',async t=>{
  const project={id:'edition'},state={projectId:project.id,focus:'work',revision:1};
  const shot=(shotId,createdAt)=>({id:'id-'+shotId,projectId:project.id,taskId:'master',kind:'video',groupId:'same-run',status:'ready',
    title:shotId,version:shotId==='S02'?'a'.repeat(64):'b'.repeat(64),createdAt,source:{type:'film',edition:'v2',shotId},capabilities:{preview:true}});
  const first=shot('S02',2),late=shot('S05',8);
  const messages=[{id:'ask',input:'生成两个镜头',status:'completed',createdAt:1},{id:'wait',input:'还有多久？',status:'completed',createdAt:6}];
  t.mock.method(api,'call',async()=>new Blob(['clip'],{type:'video/mp4'}));
  const stream=deliveries=>React.createElement(ProjectConversationStream,{project,messages,deliveries,online:true,filmReview:{state}});
  const view=render(stream([first]));
  await waitFor(()=>assert.ok(document.querySelector('video')));
  const original=document.querySelector('video');
  view.rerender(stream([late,first]));
  const lastTurn=await view.findByText('还有多久？');
  const latest=await view.findByText('S05 样片已就绪');
  assert.equal(lastTurn.compareDocumentPosition(latest)&window.Node.DOCUMENT_POSITION_FOLLOWING,window.Node.DOCUMENT_POSITION_FOLLOWING);
  await waitFor(()=>assert.equal(view.container.querySelectorAll('video').length,2));
  assert.equal(view.container.querySelector('video'),original);
  assert.equal(view.queryByText('查看S05'),null);
});

test('querying an uncertain foreground operation reads its project receipt without submitting another job',async t=>{
  const item={id:'receipt',projectId:'p',groupId:'batch',createdAt:1,title:'排队图片',status:'unknown',kind:'image',
    version:'receipt',source:{type:'operation',operationId:'op'},capabilities:{}};
  const commands=[];
  t.mock.method(api,'call',async(name,body)=>{
    commands.push([name,body]);
    return {items:[{...item,status:'working',summary:'已找到远端任务，排队中'}]};
  });
  const view=render(React.createElement(ProjectConversationStream,{project:{id:'p'},messages:[],deliveries:[item],online:true}));
  await act(async()=>fireEvent.click(view.getByRole('button',{name:'查询原操作'})));
  assert.deepEqual(commands,[['project-deliveries',{projectId:'p',operationId:'op'}]]);
  assert.match(view.getByRole('status').textContent,/排队中/);
});

test('archived table previews stay readable in another active project and only trusted patch and report actions can mutate',async t=>{
  const item={id:'csv',projectId:'p',kind:'table',format:'csv',status:'ready',title:'表格',groupId:'batch',version:'table-digest',createdAt:2,
    source:{type:'report'},capabilities:{preview:true,open:true}};
  const patch={...item,id:'patch',kind:'patch',title:'代码改动',version:'patch-digest',source:{type:'report',patchRunId:'run'},capabilities:{apply:true}};
  const wait={...item,id:'answer',kind:'status',title:'需补资料',status:'waiting_input',version:'report-v2',source:{type:'report',reportId:'r'},capabilities:{answer:true}};
  const calls=[];
  t.mock.method(api,'call',async(name,body)=>{
    calls.push([name,body]);
    if(name==='delivery-preview')return new Blob(['name,score\nA,1\n<script>evil()</script>'],{type:'text/plain'});
    return {status:'completed'};
  });
  const stream=projectId=>React.createElement(ProjectConversationStream,{project:{id:'p'},deliveries:[item,patch,wait],messages:[],online:true,filmReview:{state:{projectId,revision:1,focus:'work'}}});
  const view=render(stream('q'));
  assert.ok(await view.findByRole('columnheader',{name:'name'}));
  assert.ok(view.getByRole('cell',{name:'<script>evil()</script>'})); assert.equal(view.container.querySelector('script'),null);
  assert.equal(view.queryByRole('button',{name:'查看文件'}),null);
  view.rerender(stream('p'));
  await act(async()=>fireEvent.click(view.getByText('应用此补丁')));
  assert.deepEqual(calls.at(-1).slice(0,1),['delivery-apply']);
  assert.equal(calls.at(-1)[1].version,'patch-digest');
  fireEvent.change(view.getByRole('textbox',{name:'补充本轮所需资料'}),{target:{value:'仅使用第一列'}});
  await act(async()=>fireEvent.click(view.getByRole('button',{name:'提交回答并接续任务'})));
  const [name,body]=calls.at(-1); assert.equal(name,'delivery-answer');
  assert.equal(body.version,'report-v2'); assert.equal(body.text,'仅使用第一列');
});

test('only the bound native-spec offer sends the scoped answer without replacing a written response',async t=>{
  const wait={id:'spec',projectId:'p',kind:'status',title:'S02 待确认',groupId:'batch',createdAt:2,
    status:'waiting_input',version:'2',source:{type:'report',reportId:'r2'},capabilities:{answer:true}};
  const calls=[];
  t.mock.method(api,'call',async(name,body)=>{calls.push([name,body]);return {status:'answered'};});
  const stream=(item,projectId='p')=>React.createElement(ProjectConversationStream,{project:{id:'p'},deliveries:[item],messages:[],online:true,filmReview:{state:{projectId,revision:2,focus:'work'}}});
  const offer={...wait,nativeSpecShot:'S02'},button={name:'接受原生规格，继续生成 S02'};
  const view=render(stream(wait));
  assert.equal(view.queryByRole('button',button),null);
  view.rerender(stream(offer,'other'));assert.equal(view.queryByRole('button',button),null);
  view.rerender(stream(offer));
  const field=view.getByRole('textbox',{name:'补充本轮所需资料'});
  fireEvent.change(field,{target:{value:'暂不生成'}});assert.equal(view.getByRole('button',button).disabled,true);
  fireEvent.change(field,{target:{value:''}});
  await act(async()=>fireEvent.click(view.getByRole('button',button)));
  assert.equal(calls.length,1);const [[name,{actionId,...body}]]=calls;
  assert.ok(actionId);assert.equal(name,'delivery-answer');
  assert.deepEqual(body,{id:wait.id,version:'2',expectedProject:{projectId:'p',revision:2},text:'接受原生规格作为审阅试样'});
  assert.equal(view.queryByRole('button',button),null);
});

test('whole-run review is separate from individual selections and return requires written instructions',async t=>{
  const common={projectId:'p',groupId:'dispatch',status:'ready',createdAt:10,taskId:'task'};
  const report={...common,id:'report',title:'执行报告',kind:'report',version:'4',source:{type:'report',reportId:'r4',runId:'run-4',assignmentVersion:2},
    capabilities:{reviewAccept:true,reviewReturn:true},reviewStatus:'needs_user'};
  const image={...common,id:'art',title:'可用设计',kind:'image',version:'digest',source:{type:'report',reportId:'r4',artifactId:'file'},capabilities:{accept:true}};
  const calls=[];
  t.mock.method(api,'call',async(name,body)=>{calls.push([name,body]);return {status:'changes_requested'};});
  const view=render(React.createElement(ProjectConversationStream,{project:{id:'p'},deliveries:[report,image],messages:[],online:true,filmReview:{state:{focus:'work',projectId:'p',revision:4}}}));
  const review=within(view.getByRole('region',{name:'本轮执行验收'}));
  assert.equal(view.getAllByRole('button',{name:'验收本轮'}).length,1);
  await act(async()=>fireEvent.click(view.getByRole('button',{name:'选定这版'})));
  assert.equal(calls[0][0],'delivery-accept');
  assert.ok(review.getByRole('button',{name:'验收本轮'}));
  fireEvent.click(review.getByRole('button',{name:'退回并说明'}));
  assert.ok(review.getByRole('button',{name:'退回并开始返工'}).disabled);
  fireEvent.change(review.getByLabelText('本轮返工要求'),{target:{value:'补上本轮缺少的文件'}});
  await act(async()=>fireEvent.click(review.getByRole('button',{name:'退回并开始返工'})));
  const [endpoint,body]=calls.at(-1);
  assert.equal(endpoint,'delivery-review-run');assert.equal(body.id,'report');assert.equal(body.version,'4');
  assert.equal(body.decision,'request_changes'); assert.equal(body.text,'补上本轮缺少的文件');
  assert.ok(review.getByText('本轮已退回'));
});

test('an old scroll event after a video grows keeps the reply visible until the user scrolls up',async t=>{
  const project={id:'follow',name:'反馈'};
  Object.defineProperty(document,'hidden',{configurable:true,value:false});t.after(()=>delete document.hidden);
  t.mock.method(api,'call',async name=>{
    if(name==='snapshot')return {messages:[],deliveries:{items:[]}};
    if(name==='project-detail')return {project};
    if(name==='model-settings')return {providers:[]};
    throw Error(name);
  });
  const view=render(React.createElement(ProjectPage,{id:project.id,projectDrafts:new Map()}));
  await view.findByText(project.name);
  const el=view.container.querySelector('.wb-chat-scroll');
  let height=1200,top=0;
  Object.defineProperties(el,{
    scrollHeight:{configurable:true,get:()=>height},
    clientHeight:{configurable:true,value:350},
    scrollTop:{configurable:true,get:()=>top,set:y=>{top=Math.min(y,height-350);}},
  });
  const reload=()=>act(async()=>window.dispatchEvent(new window.Event('focus')));
  await reload();
  assert.equal(top,850);
  height+=330;
  fireEvent.scroll(el);
  assert.equal(top,1180);
  fireEvent.wheel(el,{deltaY:-300});
  el.scrollTop=880;
  fireEvent.scroll(el);
  await reload();
  assert.equal(top,880);
});

test('while reading history a new receipt leaves the reader in place until they choose to review it',async t=>{
  const project={id:'scroll',name:'流'},shown=[];
  const make=(id,createdAt)=>({id,projectId:'scroll',kind:'report',status:'ready',title:id,source:{type:'report'},version:id,createdAt,capabilities:{}});
  let items=[make('older',1)],reloads=0;
  t.mock.method(api,'call',async(name)=>{
    if(name==='snapshot'){reloads++; return {messages:[],deliveries:{items,nextCursor:null}};}
    if(name==='project-detail')return {project}; if(name==='model-settings')return {providers:[]}; throw Error(name);
  });
  Object.defineProperty(document,'hidden',{configurable:true,value:false});t.after(()=>delete document.hidden);
  const visible=e=>shown.push(e.detail.items.map(i=>i.id));
  window.addEventListener('opennova:deliveries-visible',visible);t.after(()=>window.removeEventListener('opennova:deliveries-visible',visible));
  const view=render(React.createElement(ProjectPage,{id:project.id,projectDrafts:new Map()}));
  await view.findByText('older',{selector:'strong'});
  const el=view.container.querySelector('.wb-chat-scroll');
  Object.defineProperty(el,'scrollHeight',{configurable:true,value:1200});
  Object.defineProperty(el,'clientHeight',{configurable:true,value:350});
  el.scrollTop=120;fireEvent.scroll(el);
  items=[make('newest',5),...items];const before=reloads;
  await act(async()=>window.dispatchEvent(new window.Event('focus')));
  assert.ok(reloads>before);
  const button=await view.findByRole('button',{name:'有新结果 · 查看'});
  assert.equal(el.scrollTop,120);
  assert.ok(shown.every(ids=>!ids.includes('newest')));
  fireEvent.click(button);
  await waitFor(()=>assert.equal(document.activeElement.id,'delivery-newest'));
  assert.deepEqual(shown.at(-1),['newest']);
});

test('a long project gallery keeps mounted media URLs valid until the last viewer releases them', async t => {
  const revoked = [], loads = [];
  t.mock.method(URL, 'createObjectURL', file => 'blob:long-gallery/' + file.name);
  t.mock.method(URL, 'revokeObjectURL', url => revoked.push(url));
  t.mock.method(api, 'call', async (name, {path}) => {
    assert.equal(name, 'project-media-preview');
    loads.push(path);
    return new File([], path, {type: 'image/png'});
  });
  const items = Array.from({length: 65}, (_, i) => ({label: '预览 ' + i, path: i === 64 ? '0.png' : i + '.png'}));
  const gallery = {root:'gallery', elements:{gallery:{type:'MediaGallery',props:{items}}}};
  const message = {id:'long',kind:'request',status:'completed',text:['```json-render',JSON.stringify(gallery),'```'].join('\n')};
  const view = render(React.createElement(ProjectConversationStream, {
    project:{id:'long-gallery'}, messages:[message], online:true,
  }));
  await view.findByRole('img', {name:'预览 64'});
  assert.equal(loads.length, 64);
  const prefix = 'blob:long-gallery/';
  assert.equal(revoked.filter(url => url.startsWith(prefix)).length, 0);
  view.unmount();
  await waitFor(() => assert.ok(revoked.includes(prefix + '0.png') || revoked.includes(prefix + '1.png')));
});

test('review videos keep the active media, seek position and keyboard focus in enlarged and fullscreen modes', async () => {
  const view = render(React.createElement(ReviewVideo, {src:'blob:sample', label:'审片'}));
  const video = view.getByLabelText('审片');
  const slider = view.getByRole('slider', {name:'播放进度'});
  assert.ok(slider.disabled);
  Object.defineProperty(video, 'duration', {value:8});
  fireEvent.loadedMetadata(video);
  assert.equal(slider.disabled, false);
  fireEvent.input(slider, {target:{value:'5.23'}});
  assert.equal(video.currentTime, 5.23);
  const zoom = view.getByRole('button', {name:'放大播放'});
  fireEvent.click(zoom);
  const popup = view.getByRole('dialog', {name:'审片 · 放大播放'});
  assert.equal(popup.querySelector('video'), video);
  assert.equal(slider.value, '5.23');
  fireEvent.keyDown(view.getByRole('button', {name:'收起视频'}), {key:'Escape'});
  assert.equal(view.queryByRole('dialog'), null);
  assert.equal(document.activeElement, zoom);
  const full = view.getByRole('button', {name:'全屏播放'});
  const node = video.closest('.review-video');
  let fullscreen = null;
  Object.defineProperty(document, 'fullscreenElement', {configurable:true,get:()=>fullscreen});
  node.requestFullscreen = async () => { fullscreen = node; fireEvent(node, new window.Event('fullscreenchange')); };
  document.exitFullscreen = async () => { fullscreen = null; fireEvent(node, new window.Event('fullscreenchange')); };
  try {
    await act(async () => fireEvent.click(full));
    assert.equal(node.dataset.view, 'fullscreen');
    await act(async () => fireEvent.click(view.getByRole('button', {name:'退出全屏'})));
    assert.equal(node.dataset.view, 'inline');
    assert.equal(document.activeElement, full);
    node.requestFullscreen = async () => { throw Error('request denied'); };
    await act(async () => fireEvent.click(full));
    assert.equal(view.getByRole('dialog').querySelector('video'), video);
    assert.equal(video.currentTime, 5.23);
    fireEvent.click(view.getByRole('button', {name:'收起视频'}));
    assert.equal(document.activeElement, full);
  } finally {
    delete document.fullscreenElement; delete document.exitFullscreen;
  }
});

test('a prepared local recast storyboard confirms the approved manifest directly, once, and restores production progress', async t => {
  const project={id:'local-recast-approve',sceneId:'film'};
  const expectedProject={projectId:project.id,revision:12};
  const state={...expectedProject,focus:'work'};
  const board={stage:'ready',projectId:project.id,version:'v6',manifestSha256:'d'.repeat(64),timelineSha256:'a'.repeat(64),
    generateShots:['S02'],target:{duration:6,width:576,height:1024,fps:24},audioLabel:'沿用参考片原声',
    previews:[{id:'S01',path:'analysis/local.png',duration:2,kind:'local',action:'片头复用'},
      {id:'S02',path:'analysis/nod.png',duration:4,kind:'generate',action:'自然眨眼后轻点头'}]};
  const form={type:'InteractiveFormCard',props:{title:'确认整版分镜',fields:[],
    filmEdition:{version:board.version,timelineSha256:board.timelineSha256,generateShots:board.generateShots}}};
  const message={id:'draft',kind:'request',status:'completed',text:['```json-render',JSON.stringify({root:'f',elements:{f:form}}),'```'].join('\n')};
  let finish,updates=0,started=false;
  const calls=[],progress=[],sent=[];
  t.mock.method(api,'call',async(name,body)=>{
    calls.push({name,body});
    if(name==='project-media-preview') return new Blob(['png']);
    if(name==='recast-storyboard') return started ? {...board,stage:'started',production:{progress:{label:'正在本地合成'},
      shots:[{id:'S02',kind:'generate',route:'hybrid',status:'succeeded',fileStatus:'available',
        overlayStats:{trackingMode:'face_mesh',landmarkCount:478}}]},taskId:'film-6'} : board;
    if(name==='recast-storyboard-confirm') {
      await new Promise(resolve=>{finish=resolve;});
      started=true;
      return {...board,stage:'started',taskId:'film-6'};
    }
    throw Error('unexpected call '+name);
  });
  const stream=()=>React.createElement(ProjectConversationStream,{project,messages:[message],online:true,filmReview:{state,onUpdate:()=>updates++},
    onSendPrompt: acceptPrompt(sent),onOpenTask:id=>progress.push(id)});
  const view=render(stream());
  const card=await view.findByRole('region',{name:'本地制作分镜'});
  assert.match(card.textContent,/6 秒.*576 × 1024.*24 fps.*沿用参考片原声.*MiniMax H3 Veda（本地 Spark）/);
  assert.match(card.textContent,/2 秒 · 本地素材.*4 秒 · 动态生成.*自然眨眼后轻点头/);
  assert.match(card.textContent,/当前主模型会读取各动态镜头的首帧.*模板抽帧.*逐镜判断.*英文提示词.*本地按画面跟踪叠加/);
  assert.deepEqual(calls.filter(call=>call.name==='project-media-preview').map(call=>call.body.path),board.previews.map(x=>x.path));
  const button=view.getByRole('button',{name:'确认分镜，生成镜头并自动合成成片'});
  fireEvent.click(button);fireEvent.click(button);
  assert.match(button.textContent,/核对首帧并整理动作/);
  assert.deepEqual(calls.filter(call=>call.name==='recast-storyboard-confirm').map(x=>x.body),[{expectedProject,manifestSha256:board.manifestSha256,videoModel:'minimax-h3-veda'}]);
  await act(async()=>finish());
  await view.findByText('正在本地合成');
  fireEvent.click(view.getByRole('button',{name:'查看制作进度'}));
  assert.deepEqual(progress,['film-6']);assert.deepEqual(sent,[]);assert.equal(updates,1);
  view.unmount();
  const restored=render(stream());
  await restored.findByText('正在本地合成');
  assert.ok(restored.getByText('三维面部网格 · 478 点'));
  assert.equal(restored.queryByRole('button',{name:'确认分镜，生成镜头并自动合成成片'}),null);
});

test('a project switch discards late local storyboard receipts and a missing or unrelated storyboard adds no card',async t=>{
  let finish,updates=0;
  const reads=[];
  const base={stage:'ready',version:'v2',timelineSha256:'a'.repeat(64),manifestSha256:'b'.repeat(64),generateShots:[],
    target:{duration:1,width:200,height:100,fps:24},audioLabel:'静音',previews:[{id:'A',path:'a.png',duration:1,kind:'local',action:'原片'}]};
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='project-media-preview')return new Blob(['x']);
    if(name==='recast-storyboard'){
      reads.push(body.expectedProject.projectId);
      return {...base,projectId:body.expectedProject.projectId,stage:body.expectedProject.projectId==='ready-film'?'ready':'missing'};
    }
    if(name==='recast-storyboard-confirm') {
      await new Promise(resolve=>{finish=resolve;});
      return {...base,stage:'started',projectId:'ready-film',taskId:'old-task'};
    }
    throw Error(name);
  });
  const stream=(id,sceneId)=>React.createElement(ProjectConversationStream,{project:{id,sceneId},messages:[],online:true,
    filmReview:{state:{projectId:id,focus:'work',revision:1},onUpdate:()=>updates++}});
  const view=render(stream('ready-film','film'));
  const confirm=await view.findByRole('button',{name:'确认分镜，生成镜头并自动合成成片'});
  assert.equal(view.queryByRole('combobox',{name:'人物镜头生成模型'}),null);
  fireEvent.click(confirm);
  view.rerender(stream('missing-film','film'));
  await waitFor(()=>assert.ok(reads.includes('missing-film')));
  await act(async()=>finish());
  assert.equal(updates,0);
  assert.equal(view.queryByRole('region',{name:'本地制作分镜'}),null);
  view.rerender(stream('other','general'));
  assert.deepEqual(reads,['ready-film','missing-film']);
});

function failedRecastStream(t, history={}) {
  Object.defineProperty(document,'hidden',{configurable:true,value:false});t.after(()=>delete document.hidden);
  const expectedProject={projectId:'film-08',revision:17};
  const retry={shotId:'S01',recordId:'failed-video',runId:'run-2',filmRevision:1,
    message:'Spark 内存不足，S01 生成中断。',remainingShots:['S01','S04']};
  const failed={stage:'started',projectId:expectedProject.projectId,taskId:'film',version:'v8',manifestSha256:'d'.repeat(64),
    generateShots:['S01','S02','S04'],target:{duration:6,width:720,height:1280,fps:30},audioLabel:'原声',
    previews:['S01','S02','S04'].map(id=>({id,kind:'generate',duration:2,path:id+'.png'})),
    production:{runId:retry.runId,revision:1,progress:{label:'生成结果待核对'}},retry};
  const running={...failed,retry:undefined,production:{runId:'run-3',revision:2,progress:{label:'S01 新版待生成'}}};
  const calls=[],updates=[];
  let board=failed;
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='project-media-preview')return new Blob(['img']);
    if(name==='background-film-production-preview')return new Blob(['clip'],{type:'video/mp4'});
    if(name==='recast-storyboard')return body.expectedProject.projectId===board.projectId ? {...board} : {stage:'missing'};
    const deferred=Promise.withResolvers();
    calls.push({name,body,...deferred});
    return deferred.promise;
  });
  const stream=(id=expectedProject.projectId)=>React.createElement(ProjectConversationStream,{
    project:{id,sceneId:'film',recastMode:'fixed-template'},online:true,messages:[],...history,
    filmReview:{state:{focus:'work',projectId:id,revision:17},onUpdate:()=>updates.push(id)},
  });
  const view=render(stream());
  const refresh=async value=>{
    board=value;
    await act(async()=>{window.dispatchEvent(new window.Event('focus'));});
  };
  return {view,stream,calls,updates,refresh,expectedProject,failed,running};
}

function assertWorkflowOrder(...nodes) {
  for(const [index,node] of nodes.entries()){
    assert.ok(node?.isConnected,'missing workflow step '+index);
    if(index)assert.ok(nodes[index-1].compareDocumentPosition(node)&window.Node.DOCUMENT_POSITION_FOLLOWING,
      'workflow step '+index+' is out of order');
  }
}

test('a standalone conversation without a composer keeps progress before samples and the export last across pause and late receipts',async t=>{
  const project={id:'film-08',sceneId:'film',recastMode:'fixed-template',goal:'模板视频 template.mp4 与前后状态图'};
  const history={project,deliveries:[]};
  const {view,stream,refresh,running}=failedRecastStream(t,history);
  const {projectId,taskId,version:edition}=running;
  const clip=(id,shotId,createdAt,sha)=>({
    id,projectId,taskId,createdAt,kind:'video',status:'ready',groupId:taskId,version:sha.repeat(64),
    title:shotId?shotId+' 样片':'成片',capabilities:{preview:true},
    source:{type:'film',taskId,edition,runId:running.production.runId,...(shotId?{shotId,recordId:'take-'+id}:{})},
  });
  const first=clip('first','S01',50,'a'),second=clip('second','S02',40,'b'),last=clip('last','S04',20,'c');
  const output=clip('export',null,10,'d');
  const old={...clip('old','S01',30,'e'),title:'S01 旧版样片',status:'failed',capabilities:{},supersededBy:first.id,
    source:{type:'video',historical:true,taskId,edition,shotId:'S01',recordId:'old-take'}};
  const report={id:'prior-report',projectId,taskId,kind:'report',createdAt:25,groupId:taskId,status:'failed',
    version:'old-report',title:'上轮失败报告',capabilities:{},source:{type:'report',taskId,reportId:'prior',runId:'run-2'}};
  const samples=[first,second,last];
  const shots=samples.map(({source,version})=>({id:source.shotId,kind:'generate',recordId:source.recordId,
    status:'succeeded',fileStatus:'available',artifact:{sha256:version}}));
  const production={...running.production,projectId,taskId,version:edition,taskStatus:'waiting_event',
    shots:[{id:'S01',kind:'generate',status:'pending'},...shots.slice(1)],
    controls:{stage:'generation',busy:true,canPause:true}};
  const board=()=>view.getByRole('region',{name:'本地制作分镜'});
  const progress=()=>view.getByRole('region',{name:'制作进度'});
  const delivery=id=>view.container.querySelector('#delivery-'+id);
  await view.findByRole('button',{name:'重试 S01 并继续出片'});
  await refresh({...running,production});
  history.deliveries=[old,report,last];
  view.rerender(stream());
  await waitFor(()=>assert.ok(delivery(last.id)?.querySelector('video')));
  const player=delivery(last.id).querySelector('video');
  assert.match(board().textContent,/已确认/);
  assertWorkflowOrder(view.getByText(project.goal),board(),progress(),delivery(last.id));
  await refresh({...running,production:{...production,taskStatus:'paused',controls:{stage:'generation',canResume:true}}});
  assert.ok(within(progress()).getByRole('button',{name:'继续制作'}));
  assertWorkflowOrder(board(),progress(),delivery(last.id));
  // The export receipt arrives before some shot receipts and shares a group
  // with a previous attempt. Task summaries can contain the very same media.
  history.deliveries=[second,report,output,last,old,first];
  history.tasks=[{id:taskId,projectId,title:'当前影片',filmProduction:{version:edition,
    reviewItems:[...samples,output].map(({source,version,createdAt})=>({projectId,taskId,version:edition,
      shotId:source.shotId,sha256:version,createdAt}))}}];
  view.rerender(stream());
  const published={...production,taskStatus:'running',controls:{stage:'compose',busy:true},shots,
    output:{sha256:output.version},outputStatus:'available'};
  await refresh({...running,production:published});
  const results=()=>[...samples,output].map(item=>delivery(item.id));
  assertWorkflowOrder(board(),progress(),...results());
  await refresh({...running,production:{...published,taskStatus:'completed',controls:{stage:'compose'}}});
  assertWorkflowOrder(board(),...results());
  for(const item of history.deliveries)assert.equal(view.container.querySelectorAll('#delivery-'+item.id).length,1);
  for(const label of ['S01 样片','S02 样片','S04 样片','成片'])
    assert.equal(view.getAllByRole('region',{name:label+'审阅'}).length,1);
  assert.equal(delivery(last.id).querySelector('video'),player);
});

test('first-frame revision progress precedes the unconfirmed storyboard',async t=>{
  const {view,refresh,running}=failedRecastStream(t);
  await view.findByRole('region',{name:'本地制作分镜'});
  const ready={...running,stage:'ready',taskId:undefined,production:undefined};
  await refresh({...ready,revisionRequest:{stage:'revising',shotId:'S02',controlId:'image-edit'}});
  const board=view.getByRole('region',{name:'本地制作分镜'});
  const progress=view.getByRole('region',{name:'制作进度'});
  assert.match(progress.textContent,/修改首帧/);
  assertWorkflowOrder(progress,board);
  await refresh(ready);
  const waiting=view.getByRole('region',{name:'本地制作分镜'});
  assert.doesNotMatch(waiting.textContent,/已确认/);
  assert.equal(within(waiting).getByRole('button',{name:'确认分镜，生成镜头并自动合成成片'}).disabled,false);
  for (const stage of ['failed','cancelled']) {
    await refresh({...ready,revisionRequest:{stage,shotId:'S02'},dispatching:'confirm',planning:{running:true,completed:1}});
    const planning=view.getByRole('region',{name:'制作进度'});
    assert.match(planning.textContent,/准备视频/);
    assertWorkflowOrder(waiting,planning);
  }
});

test('older recast projects without a fixed-template flag still show their own storyboard before the matching sample',async t=>{
  const project={id:'film-08',sceneId:'film'};
  const sample={id:'legacy-sample',projectId:project.id,taskId:'film',groupId:'film',createdAt:5,kind:'video',
    title:'S02 样片',version:'f'.repeat(64),status:'ready',capabilities:{preview:true},
    source:{type:'film',edition:'v8',taskId:'film',runId:'run-3',shotId:'S02',recordId:'legacy-take'}};
  const {view,refresh,running}=failedRecastStream(t,{project,deliveries:[sample]});
  await view.findByRole('region',{name:'本地制作分镜'});
  await refresh({...running,production:{...running.production,taskId:'film',projectId:project.id,version:'v8',
    shots:[{id:'S02',kind:'generate',recordId:'legacy-take',status:'succeeded',artifact:{sha256:sample.version},fileStatus:'available'}]}});
  assertWorkflowOrder(view.getByRole('region',{name:'本地制作分镜'}),view.getByRole('region',{name:'S02 样片审阅'}));
});

test('recast retry explains the matching historical failure and resumes exactly one approved run without another confirmation',async t=>{
  const common={projectId:'film-08',taskId:'film',groupId:'film',status:'failed',createdAt:10,version:'v8',capabilities:{}};
  const shot={...common,id:'shot',kind:'video',title:'S01 样片',source:{type:'film',shotId:'S01',recordId:'failed-video',runId:'run-1'}};
  const older={...shot,id:'old',title:'S01 旧样片',source:{...shot.source,recordId:'older'}};
  const report={...common,id:'report',kind:'status',title:'医美换角色成片',version:'2',summary:'本轮镜头生成未完成。film_generation_needs_review:S01',
    source:{type:'report',reportId:'report-2',runId:'run-2'},capabilities:{reviewReturn:true}};
  const notice={kind:'task_notification',id:'notice',projectId:'film-08',taskId:'film',createdAt:12,
    reportId:'report-2',runId:'run-2',text:'医美换角色成片需要你处理。\n'+report.summary};
  const {view,calls,updates,refresh,failed,running,expectedProject}=failedRecastStream(t,{messages:[notice],deliveries:[older,shot,report]});
  const button=await view.findByRole('button',{name:'重试 S01 并继续出片'});
  const card=view.getByRole('region',{name:'本地制作分镜'});
  assert.match(card.textContent,/Spark 内存不足，S01 生成中断。保留已完成的片段。S01 重试成功后，自动生成 S04 并合成成片。/);
  assert.doesNotMatch(view.container.textContent,/film_generation_needs_review|退回并说明|确认分镜，生成镜头|生成结果待核对/);
  assert.match(document.getElementById('delivery-shot').textContent,/Spark 内存不足/);
  assert.doesNotMatch(document.getElementById('delivery-old').textContent,/Spark 内存不足/);
  fireEvent.click(view.getByRole('button',{name:'查看 S01 重试选项'}));
  assert.equal(document.activeElement,button);
  fireEvent.click(button);fireEvent.click(button);
  assert.equal(button.disabled,true);
  assert.deepEqual(calls.map(({name,body})=>({name,body})),[{name:'recast-storyboard-retry',body:{expectedProject,
    manifestSha256:failed.manifestSha256,taskId:'film',runId:'run-2',filmRevision:1,shotId:'S01'}}]);
  await act(async()=>calls[0].resolve(running));
  await refresh(failed);
  assert.match(card.textContent,/S01 新版待生成/);
  assert.doesNotMatch(card.textContent,/内存不足|重试 S01/);
  assert.deepEqual(updates,['film-08']);
  await refresh({...running,production:{progress:{label:'S04 生成中'}}});
  assert.match(card.textContent,/S04 生成中/);
});

test('an interrupted upload requires a matching receipt, explains automatic continuation and sends explicit consent only once',async t=>{
  const common={projectId:'film-08',taskId:'film',groupId:'film',createdAt:10,version:'v8',capabilities:{}};
  const shot={...common,id:'partial',status:'unknown',kind:'video',title:'S01 样片',
    source:{type:'film',shotId:'S01',recordId:'failed-video',runId:'run-2'}};
  const old={...shot,id:'old',source:{...shot.source,runId:'run-1'}};
  const report={...common,id:'report',kind:'status',title:'医美换角色成片',status:'failed',summary:'此前查询失败。',
    source:{type:'report',reportId:'report-2',runId:'run-2'}};
  const {view,calls,refresh,failed,running,expectedProject}=failedRecastStream(t,{deliveries:[old,shot,report]});
  await view.findByRole('region',{name:'本地制作分镜'});
  const retry={...failed.retry,mode:'resume',uploadResume:true,remoteTaskId:'original',message:'S01 首帧上传尚未确认。'};
  const target={id:'S01',kind:'generate',recordId:retry.recordId,remoteTaskId:retry.remoteTaskId,
    recoveryCode:'spark_upload_interrupted',failureMessage:retry.message,status:'unknown'};
  const board={...failed,retry,production:{...failed.production,taskStatus:'failed',shots:[target]}};
  const card=view.getByRole('region',{name:'本地制作分镜'});
  for(const stale of [{...board,retry:{...retry,remoteTaskId:'other'}},{...board,retry:{...retry,uploadResume:undefined}},
    {...board,production:{...board.production,shots:[{...target,following:true}] }},
    {...board,production:{...board.production,shots:[{...target,recoveryCode:'spark_upload_conflict'}]}}]){
    await refresh(stale);
    assert.equal(within(card).queryByRole('button',{name:/续传|继续取回|重试/}),null);
  }
  await refresh({...board,production:{...board.production,shots:[{...target,recoveryCode:'spark_upload_memory_changed'}]},
    retry:{...retry,message:'请恢复 Veda 内存设置。',retake:true}});
  assert.match(card.textContent,/请恢复 Veda 内存设置/);
  assert.ok(within(card).getByRole('button',{name:'续传 S01 并重做本镜'}));
  assert.doesNotMatch(card.textContent,/自动生成 S04/);
  await refresh(board);
  const button=view.getByRole('button',{name:'续传 S01 并继续出片'});
  assert.match(card.textContent,/尚未启动且已上传部分与本地首帧一致.*原编号.*若 Spark 已接单，只取回原结果/);
  assert.match(card.textContent,/自动生成 S04 并合成成片/);
  assert.doesNotMatch(card.textContent,/不会重新生成/);
  assert.match(document.getElementById('delivery-partial').textContent,/首帧上传待确认/);
  assert.match(document.getElementById('delivery-old').textContent,/已发出，结果未知/);
  assert.doesNotMatch(document.getElementById('delivery-report').textContent,/此前查询失败/);
  fireEvent.click(view.getByRole('button',{name:'查看 S01 续传选项'}));
  assert.equal(document.activeElement,button);
  assert.equal(calls.length,0);
  fireEvent.click(button);fireEvent.click(button);
  assert.deepEqual(calls.map(({name,body})=>({name,body})),[{name:'recast-storyboard-retry',body:{
    expectedProject,manifestSha256:failed.manifestSha256,taskId:'film',runId:'run-2',filmRevision:1,shotId:'S01',uploadResume:true}}]);
  await act(async()=>calls[0].resolve(running));
  await refresh({...running,production:{...running.production,taskStatus:'running',shots:[{id:'S01',kind:'generate',status:'unknown'}],
    progress:{phase:'generating',shotId:'S01',upload:true,label:'S01 正在上传首帧 31%',summary:'已传 622.5 KiB / 1.97 MiB · 上段平均 7 KiB/s。'}}});
  const progress=view.getByRole('region',{name:'制作进度'});
  assert.match(progress.textContent,/上传首帧 31%.*0 \/ 1 镜已完成.*7 KiB\/s/);
  assert.equal(within(progress).getByRole('progressbar').value,0);
});

test('ordinary receipt recovery retains its read-only language and sends no upload consent',async t=>{
  const {view,calls,refresh,failed,running}=failedRecastStream(t);
  await view.findByRole('region',{name:'本地制作分镜'});
  await refresh({...failed,retry:{...failed.retry,mode:'resume',message:'暂时无法下载视频。'}});
  assert.match(view.container.textContent,/继续取回 S01，不会重新生成/);
  fireEvent.click(view.getByRole('button',{name:'继续取回 S01'}));
  assert.equal(calls.length,1);
  assert.equal('uploadResume' in calls[0].body,false);
  await act(async()=>calls[0].resolve(running));
});

test('a stale recast retry cannot replace a newer run or another project, or offer retries without permission',async t=>{
  const {view,stream,calls,updates,refresh,failed,running}=failedRecastStream(t);
  fireEvent.click(await view.findByRole('button',{name:'重试 S01 并继续出片'}));
  const updated={...running,retry:{...failed.retry,shotId:'S04',remainingShots:['S04'],runId:'run-3',filmRevision:2,
    message:'S04 生成失败。'}};
  await refresh(updated);
  await act(async()=>calls[0].resolve(running));
  assert.match(view.container.textContent,/S04 重试成功后，自动合成成片。/);
  assert.equal(updates.length,0);
  await refresh({...updated,retry:failed.retry});
  assert.equal(view.queryByRole('button',{name:/并继续出片/}),null);
  await refresh({...updated,retry:null,failureMessage:'远端处理结果仍待核对。'});
  assert.match(view.container.textContent,/远端处理结果仍待核对/);
  assert.equal(view.queryByRole('button',{name:/并继续出片/}),null);
  await refresh(updated);
  fireEvent.click(view.getByRole('button',{name:'重试 S04 并继续出片'}));
  view.rerender(stream('film-09'));
  await act(async()=>calls[1].resolve(running));
  assert.equal(updates.length,0);
  assert.equal(view.queryByRole('region',{name:'本地制作分镜'}),null);
});

test('a refused recast retry refreshes the storyboard and never trusts a different task receipt',async t=>{
  const {view,calls,updates,running}=failedRecastStream(t);
  const button=await view.findByRole('button',{name:'重试 S01 并继续出片'});
  fireEvent.click(button);
  await act(async()=>calls[0].reject(Error('recast_retry_stale')));
  assert.match(view.getByRole('alert').textContent,/本版制作进度已更新/);
  fireEvent.click(button);
  await act(async()=>calls[1].resolve({...running,taskId:'other'}));
  assert.match(view.getByRole('alert').textContent,/未能核对本版制作回执/);
  assert.equal(button.disabled,false);
  assert.equal(updates.length,0);
});

async function completedRecastStream(t) {
  enableDialog(t);
  const offer={shotId:'S02',sha256:'a'.repeat(64),recordId:'take-1',feedbackId:'note-2',feedback:'请把眨眼放慢一点。',feedbackAt:20};
  const other={shotId:'S04',sha256:'b'.repeat(64),recordId:'take-4',feedbackId:'note-1',feedback:'肩膀保持不动。',feedbackAt:10};
  const shot={id:'s02',projectId:'film-08',taskId:'film',version:offer.sha256,title:'S02 样片',kind:'video',
    createdAt:4,status:'ready',accepted:true,capabilities:{preview:true},source:{type:'film',shotId:'S02',edition:'v8',recordId:offer.recordId}};
  const old={...shot,id:'s02-old',version:'f'.repeat(64),source:{...shot.source,recordId:'older'}};
  const page=failedRecastStream(t,{deliveries:[shot,old]});
  await page.view.findByRole('region',{name:'本地制作分镜'});
  const {projectId,taskId,version,manifestSha256}=page.failed;
  const production={projectId,taskId,version,manifestSha256,runId:'done',revision:4,retakes:[other,offer],
    outputStatus:'available',progress:{label:'成片已认可'}};
  const board={...page.failed,production,retry:undefined};
  const running={...board,production:{...production,retakes:undefined,runId:'again',revision:5,progress:{label:'S02 新版生成中'}}};
  await page.refresh(board);
  return {...page,offer,board,production,running};
}

function shotFeedbackMessage(board,offer) {
  const {projectId,taskId,version}=board;
  const {shotId,sha256,feedbackId,feedback,feedbackAt}=offer;
  return {id:feedbackId,kind:'request',source:'web',projectScoped:true,projectId,createdAt:feedbackAt,
    status:'completed',filmShot:{taskId,version,shotId,sha256},input:feedback,text:'已记录 '+shotId+' 的意见。'};
}

test('the feedback reply offers a prefilled retake in place and only a confirmation starts one job',async t=>{
  const {view,stream,board,offer,running,calls,expectedProject,refresh}=await completedRecastStream(t);
  const note=shotFeedbackMessage(board,offer);
  await act(async()=>view.rerender(React.cloneElement(stream(),{messages:[note]})));
  const reply=view.getByText(note.text);
  const body=reply.closest('.jr-nova-body');
  const name='带入意见重做 S02';
  const shortcut=within(body).getByRole('button',{name});
  assertWorkflowOrder(reply,shortcut);
  assert.ok(body.lastElementChild.contains(shortcut));
  assert.ok(within(view.getByRole('region',{name:'本地制作分镜'})).getByRole('button',{name}));
  fireEvent.click(shortcut);
  const dialog=()=>within(view.getByRole('dialog',{name:'重新生成 S02 视频'}));
  assert.equal(dialog().getByRole('textbox').value,offer.feedback);
  fireEvent.click(dialog().getByRole('button',{name:'取消'}));
  assert.equal(view.queryByRole('dialog'),null);
  assert.equal(calls.length,0);
  fireEvent.click(shortcut);
  const confirm=dialog().getByRole('button',{name:'确认重新生成 S02 视频'});
  const modal=confirm.closest('dialog');
  assert.equal(modal.open,true);
  fireEvent.click(confirm);fireEvent.click(confirm);
  assert.equal(modal.open,false);
  assert.equal(view.queryByRole('dialog'),null);
  assert.match(within(body).getByRole('status').textContent,/正在整理 S02 修改意见并提交/);
  assert.ok(view.getByRole('button',{name:'重新生成 S04 视频'}).disabled);
  await refresh(board);
  assert.equal(view.queryByRole('dialog'),null);
  assert.equal(view.queryByRole('button',{name}),null);
  assert.deepEqual(calls.map(({name,body})=>({name,body})),[{name:'recast-storyboard-regenerate',
    body:{expectedProject,manifestSha256:board.manifestSha256,taskId:board.taskId,runId:board.production.runId,
      filmRevision:board.production.revision,shotId:offer.shotId,sha256:offer.sha256,recordId:offer.recordId,
      feedbackId:note.id,text:offer.feedback}}]);
  await act(async()=>calls[0].resolve(running));
  await refresh(board); // An older poll must not re-enable the original feedback.
  assert.equal(view.queryByRole('dialog'),null);
  assert.equal(view.queryByText(/正在整理 S02/),null);
  assert.equal(within(view.getByText(note.text).closest('.jr-nova-body')).queryByRole('button',{name}),null);
  assert.equal(calls.length,1);
});

test('a follow-up note replaces only the matching reply action and a new take retires it',async t=>{
  const {view,stream,board,production,offer,refresh,calls}=await completedRecastStream(t);
  const first=shotFeedbackMessage(board,offer);
  const next={...offer,feedbackId:'note-3',feedbackAt:30,feedback:'保持平视。'};
  const second={...shotFeedbackMessage(board,next),text:'已保存新的 S02 意见。'};
  const messages=[first,second];
  const button=note=>within(view.getByText(note.text).closest('.jr-nova-body')).queryByRole('button',{name:'带入意见重做 S02'});
  await act(async()=>view.rerender(React.cloneElement(stream(),{messages})));
  await refresh({...board,production:{...production,retakes:[next]}});
  assert.equal(button(first),null);
  fireEvent.click(button(second));
  assert.equal(view.getByRole('textbox',{name:'S02 视频修改意见'}).value,next.feedback);
  await refresh({...board,production:{...production,retakes:[{...next,recordId:'take-2',sha256:'e'.repeat(64)}]}});
  assert.equal(button(second),null);
  assert.equal(view.getByRole('button',{name:'确认重新生成 S02 视频'}).disabled,true);
  assert.equal(calls.length,0);
});

test('a completed recast offers the latest saved note, exact shot and storyboard entries, and only dispatches a confirmed retake',async t=>{
  const {view,board,production,offer,running,calls,updates,expectedProject,refresh}=await completedRecastStream(t);
  const card=within(view.getByRole('region',{name:'本地制作分镜'}));
  const name='重新生成 S02 视频';
  assert.equal(view.getAllByRole('button',{name}).length,2);
  assert.equal(within(document.getElementById('delivery-s02-old')).queryByRole('button',{name}),null);
  assert.match(card.getByText(/S02 最近的修改意见/).textContent,/请把眨眼放慢一点/);
  fireEvent.click(card.getByRole('button',{name:'带入意见重做 S02'}));
  assert.equal(view.getByRole('textbox',{name:'S02 视频修改意见'}).value,offer.feedback);
  fireEvent.click(view.getByRole('button',{name:'取消'}));
  fireEvent.click(within(document.getElementById('delivery-s02')).getByRole('button',{name}));
  const dialog=view.getByRole('dialog',{name});
  assert.match(dialog.textContent,/只重做 S02 的动态视频。保留首帧、其他镜头和原成片，不自动合成新版/);
  assert.match(dialog.textContent,/主模型会读取本镜首帧.*修改意见.*复用原底片.*英文提示词.*随机种子.*按需叠加图形/);
  const edit=within(dialog).getByRole('textbox'),submit=within(dialog).getByRole('button',{name:'确认重新生成 S02 视频'});
  assert.equal(edit.value,offer.feedback);
  assert.equal(calls.length,0);
  fireEvent.change(edit,{target:{value:'   '}});
  assert.ok(submit.disabled);
  fireEvent.change(edit,{target:{value:'  只眨一次眼。  '}});
  fireEvent.click(submit);fireEvent.click(submit);
  assert.ok(submit.disabled);
  assert.equal(dialog.open,false);
  assert.ok(within(document.getElementById('delivery-s02')).getByText(/正在整理 S02 修改意见并提交/));
  assert.deepEqual(calls.map(({name,body})=>({name,body})),[{name:'recast-storyboard-regenerate',
    body:{expectedProject,manifestSha256:board.manifestSha256,taskId:board.taskId,runId:production.runId,filmRevision:4,
      shotId:'S02',sha256:offer.sha256,recordId:offer.recordId,feedbackId:offer.feedbackId,text:'只眨一次眼。'}}]);
  await act(async()=>calls[0].resolve(running));
  await refresh(board); // Ignore a stale read while the new execution starts.
  assert.deepEqual(updates,['film-08']);
  assert.equal(view.queryByRole('dialog'),null);
  assert.equal(view.queryByRole('button',{name}),null);
  assert.ok(card.getByText('S02 新版生成中'));
  await refresh({...running,production:{...running.production,outputStatus:'outdated',progress:{canRequestEdit:true}}});
  assert.ok(card.getByText(/原成片已保留.*合成并另存新版/));
  assert.equal(calls.length,1);
});

test('a HappyWan retake discloses the saved model and only sends the existing shot authorization',async t=>{
  const {view,board,production,calls,refresh}=await completedRecastStream(t);
  await refresh({...board,videoModel:'happywan-prime',production:{...production,aestheticVideoModel:'happywan-prime'}});
  const card=within(view.getByRole('region',{name:'本地制作分镜'}));
  fireEvent.click(card.getByRole('button',{name:'重新生成 S02 视频'}));
  const dialog=view.getByRole('dialog');
  assert.match(dialog.textContent,/沿用 HappyWan 优速版.*本镜首帧和提示词上传至阿里云百炼.*费用/);
  assert.doesNotMatch(dialog.textContent,/Spark|Veda|随机种子/);
  assert.equal(view.queryByRole('combobox',{name:'人物镜头生成模型'}),null);
  const submit=within(dialog).getByRole('button',{name:'确认重新生成 S02 视频'});
  fireEvent.click(submit);fireEvent.click(submit);
  assert.equal(calls.length,1);
  assert.equal(calls[0].name,'recast-storyboard-regenerate');
  assert.equal(calls[0].body.videoModel,undefined);
  await act(async()=>calls[0].reject(Error('bailian_credentials_unavailable')));
  assert.match(view.getByRole('alert').textContent,/阿里云百炼.*API Key/);
  assert.match(view.getByRole('dialog').textContent,/HappyWan 优速版/);
});

test('the retake releases the modal immediately and restores the edited draft and review choice on rewrite failure',async t=>{
  const {view,calls,updates}=await completedRecastStream(t);
  const card=within(view.getByRole('region',{name:'本地制作分镜'}));
  fireEvent.click(card.getByRole('button',{name:'重新生成 S02 视频'}));
  const input=view.getByRole('textbox',{name:'S02 视频修改意见'});
  fireEvent.change(input,{target:{value:'幅度再小一点'}});
  fireEvent.click(within(view.getByRole('dialog')).getByRole('checkbox'));
  const submit=view.getByRole('button',{name:'确认重新生成 S02 视频'});
  fireEvent.click(submit);
  assert.ok(submit.disabled);
  assert.equal(view.queryByRole('dialog'),null);
  assert.equal(calls[0].body.reviewFrames,true);
  assert.equal(calls.length,1);
  await act(async()=>calls[0].reject(Error('recast_prompt_invalid')));
  assert.equal(view.getByRole('dialog').open,true);
  assert.ok(within(view.getByRole('dialog')).getByRole('checkbox').checked);
  assert.equal(document.activeElement,input);
  assert.equal(view.queryByText(/正在整理 S02/),null);
  assert.match(view.getByRole('alert').textContent,/尚未提交视频/);
  assert.equal(input.value,'幅度再小一点');
  assert.equal(submit.disabled,false);
  assert.deepEqual(updates,[]);
});

test('a retake cannot reuse a changed note or late receipt and can retry a failed shot without auto-compose',async t=>{
  const {view,stream,board,offer,running,calls,updates,production,refresh}=await completedRecastStream(t);
  const card=within(view.getByRole('region',{name:'本地制作分镜'}));
  fireEvent.click(card.getByRole('button',{name:'重新生成 S02 视频'}));
  const failed={...board,production:{...production,retakes:[{...offer,feedbackId:'new',feedback:'不要转头。',failed:true}]}};
  await refresh(failed);
  assert.match(view.getByRole('alert').textContent,/已有更新/);
  assert.ok(view.getByRole('button',{name:'确认重新生成 S02 视频'}).disabled);
  fireEvent.click(view.getByRole('button',{name:'取消'}));
  assert.equal(view.queryByRole('button',{name:/并继续出片/}),null);
  fireEvent.click(card.getByRole('button',{name:'重试生成 S02 视频'}));
  assert.equal(view.getByRole('textbox').value,'不要转头。');
  const submit=view.getByRole('button',{name:'确认重新生成 S02 视频'});
  fireEvent.click(submit);
  assert.equal(calls[0].body.feedbackId,'new');
  await act(async()=>calls[0].reject(Error('recast_retake_feedback_changed')));
  assert.match(view.getByRole('alert').textContent,/修改意见已更新/);
  fireEvent.click(submit);
  await act(async()=>calls[1].resolve({...running,taskId:'other'}));
  assert.match(view.getByRole('alert').textContent,/样片或制作进度已更新/);
  fireEvent.click(submit);
  view.rerender(stream('other-project'));
  assert.equal(view.queryByText(/正在整理 S02/),null);
  await act(async()=>calls[2].resolve(running));
  await refresh({...failed,dispatching:'retake'});
  await act(async()=>view.rerender(stream()));
  const retries=()=>view.getAllByRole('button',{name:'重试生成 S02 视频'});
  assert.equal(view.queryByRole('dialog'),null);
  assert.equal(view.queryByText(/正在整理 S02/),null);
  assert.ok(retries().every(button=>button.disabled));
  fireEvent.click(retries()[0]);
  assert.equal(view.queryByRole('dialog'),null);
  await refresh(failed);
  assert.ok(retries().every(button=>!button.disabled));
  assert.equal(updates.length,0);
});

function revisionStream(t, messages=[], options={}) {
  enableDialog(t);
  Object.defineProperty(document,'hidden',{configurable:true,value:false});t.after(()=>delete document.hidden);
  const projectId='recast-edit', expectedProject={projectId,revision:17};
  const calls=[];
  let board={stage:'ready',projectId,version:'v8',manifestSha256:'b'.repeat(64),timelineSha256:'a'.repeat(64),
    generateShots:['S04'],target:{duration:4,width:720,height:1280,fps:30},audioLabel:'原声',
    previews:[{id:'S04',canRevise:true,path:'analysis/shot.png',duration:3,kind:'generate',action:'眨眼'},
      {id:'S07',path:'analysis/compare.png',duration:1,kind:'local',reused:['S04']}]};
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='project-media-preview'||name==='project-chat-image-preview')return new Blob(['img']);
    if(name==='recast-storyboard')return {...board,projectId:body.expectedProject.projectId};
    calls.push({name,body});
    if(name==='recast-storyboard-revise'){
      const revisionRequest={stage:'revising',shotId:body.shotId};
      await options.revise?.();
      board={...board,revisionRequest};
      return revisionRequest;
    }
    if(name==='recast-storyboard-confirm'){
      if(options.planning && calls.length===1){
        board={...board,planning:{completed:options.planning,running:false}};
        throw Object.assign(Error('timeout'),{code:'recast_motion_timeout'});
      }
      return {...board,stage:'started',taskId:'final'};
    }
    throw Error('unexpected '+name);
  });
  const stream=(id=projectId)=>React.createElement(ProjectConversationStream,{
    project:{id,sceneId:'film',recastMode:'fixed-template'},messages,online:true,
    filmReview:{state:{focus:'work',revision:17,projectId:id}},
  });
  const view=render(stream());
  const refresh=async changes=>{
    board={...board,...changes};
    await act(async()=>{window.dispatchEvent(new window.Event('focus'));});
  };
  return {view,calls,refresh,expectedProject,stream,button:name=>view.getByRole('button',{name})};
}

test('recast revision offers failed same-shot text and photos, edits the selected shot only, and requires a fresh confirmation',async t=>{
  const projectId='recast-edit', text='S04 修改细节，参考图2，其他画面不变';
  const msg={kind:'request',projectId,status:'failed',error:'model_provider_failed'};
  const messages=[{...msg,id:'images',input:'修改S04，参考图2',images:['img-1','img-2'].map(id=>({id,projectId,name:id+'.png'}))},
    {...msg,id:'text',input:text}];
  const accepted=Promise.withResolvers();
  const {view,button,calls,expectedProject,refresh}=revisionStream(t,messages,{revise:()=>accepted.promise});
  await view.findByRole('region',{name:'本地制作分镜'});
  const confirm=button('确认分镜，生成镜头并自动合成成片');
  assert.equal(view.queryByRole('button',{name:'S07 提修改意见'}),null);
  fireEvent.click(button('带入上次意见，修改 S04'));
  const dialog=view.getByRole('dialog',{name:'S04 修改首帧'});
  assert.match(dialog.textContent,/S07 复用此镜/);
  assert.equal(within(dialog).getByRole('textbox').value,text);
  assert.equal(confirm.disabled,true);
  assert.deepEqual(calls,[]);
  await waitFor(()=>assert.equal(button('放大 S04 当前首帧').disabled,false));
  fireEvent.click(button('放大 S04 当前首帧'));
  const preview=view.getByRole('dialog',{name:'S04 当前首帧'});
  assert.equal(preview.parentNode,document.body);
  fireEvent.click(within(preview).getByRole('button',{name:'关闭'}));
  assert.equal(preview.open,false);
  assert.equal(dialog.open,true);
  assert.equal(within(dialog).getByRole('textbox').value,text);
  fireEvent.click(button('用图 2 作为样式参考'));
  const submit=button('重新生成 S04 首帧');
  fireEvent.click(submit);fireEvent.click(submit);fireEvent.click(confirm);
  assert.equal(submit.disabled,true);
  assert.deepEqual(calls,[{name:'recast-storyboard-revise',body:{expectedProject,manifestSha256:'b'.repeat(64),shotId:'S04',feedback:text,referenceId:'img-2'}}]);
  await act(async()=>accepted.resolve());
  await view.findByText(/正在重新生成 S04 首帧/);
  assert.equal(view.queryByRole('dialog'),null);
  assert.equal(confirm.disabled,true);
  await refresh({manifestSha256:'c'.repeat(64),version:'v9',revisionRequest:{stage:'updated',shotId:'S04'}});
  await view.findByText(/S04 首帧已更新/);
  const updated=button('S04 提修改意见').closest('figure');
  updated.scrollIntoView=t.mock.fn();
  fireEvent.click(button('查看 S04'));
  assert.equal(updated.scrollIntoView.mock.callCount(),1);
  assert.equal(calls.length,1);
  assert.equal(confirm.disabled,false);
  await act(async()=>fireEvent.click(confirm));
  assert.deepEqual(calls.at(-1),{name:'recast-storyboard-confirm',body:{expectedProject,manifestSha256:'c'.repeat(64),videoModel:'minimax-h3-veda'}});
  assert.equal(view.queryByRole('button',{name:'S04 提修改意见'}),null);
});

test('recast revision validates feedback and one pasted image, keeps the original on failure, and allows a text-only retry',async t=>{
  const {view,button,calls,refresh}=revisionStream(t);
  const upload=t.mock.method(api,'uploadProjectChatImage',async({projectId})=>({id:'new-reference',projectId}));
  fireEvent.click(await view.findByRole('button',{name:'S04 提修改意见'}));
  const text=view.getByRole('textbox',{name:'S04 修改意见'}), submit=button('重新生成 S04 首帧');
  assert.equal(submit.disabled,true);
  assert.equal(text.maxLength,1000);
  assert.equal(fireEvent.paste(text,{clipboardData:{files:[]}}),true);
  fireEvent.change(text,{target:{value:'  修改衣领  '}});
  const file=new window.File(['x'],'image.png',{type:'image/png'});
  fireEvent.paste(text,{clipboardData:{files:[file,file]}});
  assert.match(view.getByRole('alert').textContent,/一张样式参考图/);
  fireEvent.paste(text,{clipboardData:{files:[file]}});
  assert.ok(button('移除参考图'));
  await act(async()=>fireEvent.click(submit));
  assert.equal(upload.mock.callCount(),1);
  assert.equal(upload.mock.calls[0].arguments[0].file,file);
  assert.equal(calls[0].body.referenceId,'new-reference');
  assert.equal(calls[0].body.feedback,'修改衣领');
  await refresh({revisionRequest:{stage:'failed',shotId:'S04',reason:'recast_reference_unreadable'}});
  assert.match(view.getByRole('alert').textContent,/已保留原版.*更换图片/);
  fireEvent.click(button('重试修改 S04'));
  assert.equal(view.getByRole('textbox').value,'修改衣领');
  fireEvent.click(button('移除参考图'));
  await act(async()=>fireEvent.click(button('重新生成 S04 首帧')));
  assert.equal(upload.mock.callCount(),1);
  assert.equal(calls[1].body.referenceId,undefined);
  assert.equal(calls[1].body.manifestSha256,calls[0].body.manifestSha256);
});

test('recast revision discards stale image uploads and never imports feedback from another project',async t=>{
  const upload=Promise.withResolvers();
  t.mock.method(api,'uploadProjectChatImage',()=>upload.promise);
  const {view,button,calls,stream}=revisionStream(t,[{id:'other',kind:'request',projectId:'foreign',status:'failed',input:'S04 服装变成蓝色'}]);
  fireEvent.click(await view.findByRole('button',{name:'S04 提修改意见'}));
  assert.equal(view.queryByText('带入上次意见'),null);
  fireEvent.click(button('取消'));
  assert.equal(button('确认分镜，生成镜头并自动合成成片').disabled,false);
  fireEvent.click(button('S04 提修改意见'));
  fireEvent.change(view.getByRole('textbox'),{target:{value:'衣领调整'}});
  fireEvent.change(view.getByLabelText('选择样式参考图'),{target:{files:[new window.File(['a'],'a.jpg',{type:'image/jpeg'})]}});
  fireEvent.click(button('重新生成 S04 首帧'));
  view.rerender(stream('another-project'));
  await view.findByRole('button',{name:'S04 提修改意见'});
  await act(async()=>upload.resolve({id:'stale',projectId:'recast-edit'}));
  assert.deepEqual(calls,[]);
  assert.equal(view.queryByRole('dialog'),null);
});

test('recast restore sends the verified prior take once and hides the superseded failure notice',async t=>{
  const {view,failed,expectedProject,calls,refresh,updates}=failedRecastStream(t);
  const restore={shotId:'S02',recordId:'previous',sha256:'a'.repeat(64)};
  const production={...failed.production,restore};
  const board={...failed,production,retry:undefined,failureMessage:'重做失败。'};
  await view.findByRole('region',{name:'本地制作分镜'});
  await refresh(board);
  const button=view.getByRole('button',{name:'用回 S02 上一版'});
  fireEvent.click(button);fireEvent.click(button);
  assert.deepEqual(calls.map(({name,body})=>({name,body})),[{name:'recast-storyboard-restore',
    body:{...restore,expectedProject,manifestSha256:board.manifestSha256,taskId:'film',runId:'run-2',filmRevision:1}}]);
  await act(async()=>calls[0].resolve({...board,failureMessage:undefined,production:{...production,revision:2,
    restore:undefined,restoredShot:'S02',shots:[{id:'S02',recordId:'previous',artifact:{sha256:restore.sha256}}]}}));
  assert.match(view.container.textContent,/已用回 S02 上一版/);
  assert.doesNotMatch(view.container.textContent,/重做失败。/);
  assert.deepEqual(updates,['film-08']);
});

test('a failed image delivery can be retried as a recovery without uploading another file',async t=>{
  const {view,button,calls,expectedProject,refresh}=revisionStream(t);
  await view.findByRole('region',{name:'本地制作分镜'});
  const retry={shotId:'S04',feedback:'让帽子更轻薄',referenceId:'image-3'};
  await refresh({revisionRequest:{...retry,stage:'failed',reason:'recast_image_delivery_failed'}});
  fireEvent.click(button('仅重新保存 S04 首帧'));
  await view.findByText(/正在核对并取回 S04 首帧/);
  assert.deepEqual(calls,[{name:'recast-storyboard-revise',body:{expectedProject,manifestSha256:'b'.repeat(64),
    ...retry,recoverOnly:true}}]);
});

test('a long confirmation continues only the same edition and preserves explicit frame review consent',async t=>{
  const {view,button,calls}=revisionStream(t,[],{planning:1});
  await view.findByRole('region',{name:'本地制作分镜'});
  const option=view.getByRole('checkbox',{name:/让当前主模型复核视频画面/});
  assert.equal(option.checked,false);
  fireEvent.click(option);
  fireEvent.click(button('确认分镜，生成镜头并自动合成成片'));
  await waitFor(()=>assert.equal(calls.length,2));
  assert.equal(calls[0].name,'recast-storyboard-confirm');
  assert.equal(calls[0].body.reviewFrames,true);
  assert.deepEqual(calls[1],calls[0]);
});

test('the initial production lock ignores unrelated catalog entries and releases on a failed detail read', async t=>{
  const catalogProject={id:'busy',sceneId:'film',recastMode:'fixed-template',recastPreparation:{stage:'preparing'}};
  const detail=Promise.withResolvers();
  t.mock.method(api,'events',async()=>{});
  t.mock.method(api,'call',async(name)=>{
    if(name==='project-detail')return detail.promise;
    if(name==='model-settings')return {providers:[]};
    if(name==='snapshot')return {messages:[],cursor:{seq:1}};
    throw Error(name);
  });
  const page=id=>React.createElement(ProjectPage,{key:id,id,catalogProject});
  const view=render(page('other'));
  const input=()=>view.getByLabelText('项目输入');
  assert.equal(input().disabled,false);
  view.rerender(page('busy'));
  assert.equal(input().disabled,true);
  await act(async()=>detail.reject(Error('project_unavailable')));
  assert.equal(input().disabled,false);
});

test('native production gates only the current project composer and continuations, keeping drafts across refreshes', async t=>{
  Object.defineProperty(document,'hidden',{configurable:true,value:false});
  t.after(()=>delete document.hidden);
  const project={id:'recast-gate',name:'制作项目',sceneId:'film',recastMode:'fixed-template',recastPreparation:{stage:'preparing'}};
  const other={id:'chat-only',name:'其他项目',sceneId:'general'};
  const state={projectId:project.id,focus:'work',revision:4};
  const failed={id:'earlier',kind:'request',source:'web',input:'这是旧消息',projectId:project.id,status:'failed',
    binding:state,entryProject:state,projectScoped:true,diagnostic:{code:'model_endpoint_timeout',stage:'conversation'}};
  const ready={stage:'ready',projectId:project.id,recastMode:'fixed-template',version:'v9',manifestSha256:'b'.repeat(64),
    timelineSha256:'a'.repeat(64),generateShots:['S04'],target:{duration:4,width:720,height:1280,fps:30},audioLabel:'原声',
    previews:[{id:'S04',canRevise:true,path:'analysis/shot.png',duration:4,kind:'generate',action:'眨眼'}]};
  const asks=[], first=Promise.withResolvers(),drafts=new Map([[JSON.stringify([project.id]),{text:'我的草稿'}]]);
  let board=first.promise,selection;
  t.mock.method(api,'events',async()=>{});
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='project-detail')return {project:body.projectId===project.id?project:other};
    if(name==='model-settings')return {providers:[]};
    if(name==='projects')return selection?.promise ?? {state};
    if(name==='snapshot')return {messages:[failed],projects:{state},cursor:{seq:1}};
    if(name==='recast-storyboard')return board;
    if(name==='project-media-preview')return new Blob(['image']);
    if(name==='ask'){asks.push(body);return {id:body.id};}
    throw Error(name);
  });
  const page=id=>React.createElement(ProjectPage,{key:id,id,catalogState:state,projectDrafts:drafts});
  const view=render(page(project.id));
  const input=()=>view.getByLabelText('项目输入');
  const button=name=>view.getByRole('button',{name});
  const locked=async value=>{
    await waitFor(()=>{
      assert.equal(input().disabled,value);
      for(const name of ['发送','添加附件','继续未完成的任务','复用'])assert.equal(button(name).disabled,value,name);
    });
  };
  const refresh=async changes=>{
    board={...ready,...changes};
    await act(async()=>{window.dispatchEvent(new window.Event('focus'));});
  };
  await view.findByRole('button',{name:'继续未完成的任务'});
  await locked(true); // The summary reports preparing before the first board response.
  assert.match(view.container.textContent,/当前项目暂时不能发送消息。已保留草稿/);
  await act(async()=>first.resolve({projectId:project.id,stage:'preparing',shotId:'S04'}));
  for(const name of ['复用','继续未完成的任务','发送'])fireEvent.click(button(name));
  fireEvent.keyDown(input(),{key:'Enter'});
  assert.deepEqual(asks,[]);
  assert.equal(input().value,'我的草稿');
  await refresh({});
  await locked(false); // The latest board overrides the old summary.
  // Production can start while a send is still checking the selected project.
  selection=Promise.withResolvers();
  fireEvent.keyDown(input(),{key:'Enter',ctrlKey:true});
  assert.equal(input().disabled,true);
  await refresh({revisionRequest:{stage:'revising',shotId:'S04'}});
  await act(async()=>selection.resolve({state}));
  await locked(true);
  assert.deepEqual(asks,[]);
  for(const changes of [{planning:{running:true,completed:0}},
    {stage:'started',taskId:'task',production:{taskStatus:'waiting_event',progress:{label:'生成中'}}}]){
    await refresh(changes);
    await locked(true);
  }
  view.rerender(page(other.id));
  await waitFor(()=>assert.equal(input().disabled,false));
  view.rerender(page(project.id));
  await locked(true);
  for(const changes of [{stage:'failed',reason:'recast_image_failed'},
    {stage:'started',taskId:'task',production:{taskStatus:'completed',progress:{label:'已完成'}}}]){
    await refresh(changes);
    await locked(false);
    assert.equal(input().value,'我的草稿');
  }
  assert.deepEqual(asks,[]);
  await act(async()=>fireEvent.keyDown(input(),{key:'Enter'}));
  assert.deepEqual(asks.map(a=>a.text),['我的草稿']);
});

test('preparation progress shows completed frames, binds controls to the latest attempt and confirms cancellation',async t=>{
  const {view,refresh,calls,expectedProject}=failedRecastStream(t);
  await view.findByRole('region',{name:'本地制作分镜'});
  const frames={stage:'preparing',projectId:expectedProject.projectId,shotIds:['S02','S04','S05','S06'],
    imagePhase:'running',completed:1,shotId:'S04',controlId:'operation-one'};
  await refresh(frames);
  const bar=await view.findByRole('progressbar',{name:'准备首帧进度'});
  assert.equal(bar.value,1);
  assert.equal(bar.max,4);
  assert.match(view.getByRole('region',{name:'制作进度'}).textContent,/S04 · Spark 正在生成首帧/);
  const pause=view.getByRole('button',{name:'暂停制作'});
  fireEvent.click(pause);fireEvent.click(pause);
  assert.equal(calls.length,1);
  assert.equal(calls[0].name,'recast-preparation-control');
  assert.deepEqual(calls[0].body,{expectedProject,action:'pause',controlId:'operation-one'});
  const paused={...frames,stage:'paused',controlId:'operation-two'};
  await refresh(paused);
  await act(async()=>calls[0].resolve(paused));
  await view.findByRole('button',{name:'继续制作'});
  fireEvent.click(view.getByRole('button',{name:'取消本轮制作'}));
  assert.equal(calls.length,1);
  fireEvent.click(view.getByRole('button',{name:'确认取消本轮'}));
  assert.deepEqual(calls[1].body,{expectedProject,action:'cancel',controlId:'operation-two'});
  const cancelled={...paused,stage:'cancelled',controlId:'operation-three'};
  await refresh(cancelled);
  await act(async()=>calls[1].resolve(cancelled));
  await view.findByRole('button',{name:'重新开始准备'});
});

test('waiting for a remote video is active, resume is scoped to its exact run and revision',async t=>{
  const {view,refresh,calls,expectedProject,running}=failedRecastStream(t);
  await view.findByRole('region',{name:'本地制作分镜'});
  const p={...running.production,taskId:'film',taskStatus:'waiting_event',
    controls:{stage:'generation',canPause:true,canCancel:true,busy:true},
    shots:running.previews.map((s,i)=>({...s,status:i?'planned':'succeeded',fileStatus:i?undefined:'available'}))};
  await refresh({...running,production:p});
  const bar=await view.findByRole('progressbar',{name:'生成视频进度'});
  assert.equal(bar.value,1);
  assert.equal(bar.max,3);
  fireEvent.click(view.getByRole('button',{name:'暂停制作'}));
  const expected={expectedProject,taskId:'film',runId:p.runId,filmRevision:p.revision};
  assert.equal(calls[0].name,'recast-production-control');
  assert.deepEqual(calls[0].body,{...expected,action:'pause'});
  const paused={...running,production:{...p,taskStatus:'paused',controls:{stage:'generation',canResume:true,canCancel:true}}};
  await refresh(paused);
  await act(async()=>calls[0].resolve(paused));
  fireEvent.click(await view.findByRole('button',{name:'继续制作'}));
  assert.deepEqual(calls[1].body,{...expected,action:'resume'});
  await act(async()=>calls[1].resolve({...running,production:p}));
});

async function recastProjectPage(t) {
  Object.defineProperty(document,'hidden',{configurable:true,value:false});
  t.after(()=>delete document.hidden);
  const projectId='dock-film',project={id:projectId,sceneId:'film',name:'样片审阅',recastMode:'fixed-template'};
  const expectedProject={projectId,revision:7},state={...expectedProject,focus:'work'};
  const taskId='master',runId='run-5',version='v5',manifestSha256='a'.repeat(64);
  const sample={id:'clip-12',taskId,projectId,groupId:taskId,title:'S12 样片',kind:'video',status:'ready',
    createdAt:100,version:'b'.repeat(64),capabilities:{preview:true},
    source:{type:'film',taskId,edition:version,runId,shotId:'S12',recordId:'video-12'}};
  const pending={...sample,id:'clip-13',title:'S13 样片',status:'working',createdAt:200,version:'in-progress',
    capabilities:{cancel:true},source:{...sample.source,shotId:'S13',recordId:'video-13'}};
  const shots=[{id:'S12',kind:'generate',status:'succeeded',fileStatus:'available',recordId:'video-12',artifact:{sha256:sample.version}},
    {id:'S13',kind:'generate',status:'running',route:'veda'},{id:'S14',kind:'generate',status:'planned'}];
  const production={taskId,runId,version,projectId,manifestSha256,revision:3,taskStatus:'waiting_event',shots,
    progress:{shotId:'S13',label:'S13 生成中'},controls:{stage:'generation',busy:true,canPause:true,canCancel:true}};
  const started={stage:'started',projectId,taskId,version,manifestSha256,generateShots:shots.map(s=>s.id),
    target:{duration:6,width:720,height:1280,fps:30},audioLabel:'原声',production,
    previews:shots.map(({id,kind})=>({id,kind,duration:2,path:id+'.png'}))};
  let board=started;
  const calls=[],opened=[],reads=[],drafts=new Map([[JSON.stringify([projectId]),{text:'审阅前的草稿'}]]);
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='project-detail')return {project:body.projectId===projectId?project:{id:body.projectId,sceneId:'general'}};
    if(name==='snapshot')return {messages:[],projects:{state},deliveries:{items:[pending,sample]}};
    if(name==='model-settings')return {providers:[]};
    if(name==='recast-storyboard'){reads.push(body.expectedProject);return board;}
    if(name==='project-media-preview')return new Blob(['image']);
    if(name==='background-film-production-preview')return new Blob(['clip'],{type:'video/mp4'});
    if(name==='background-film-production-review'){sample.accepted=true;return {};}
    if(name==='recast-production-control'){
      const pending=Promise.withResolvers();
      calls.push({body,...pending});
      return pending.promise;
    }
    throw Error(name);
  });
  const page=(id=projectId)=>React.createElement(ProjectPage,{id,key:id,catalogState:state,projectDrafts:drafts,onTask:id=>opened.push(id)});
  const view=render(page());
  await view.findByRole('region',{name:'制作进度'});
  const refresh=async changes=>{
    board={...started,production:{...production,...changes}};
    await act(async()=>window.dispatchEvent(new window.Event('focus')));
    return board;
  };
  const dock=()=>within(view.container.querySelector('.wb-chat-dock'));
  const button=name=>dock().getByRole('button',{name});
  return {view,page,dock,button,calls,opened,reads,refresh,production,expected:{expectedProject,taskId,runId,filmRevision:3}};
}

test('after accepting a sample the composer keeps one live progress bar and can pause and resume the same run',async t=>{
  const {view,dock,button,calls,opened,reads,refresh,expected}=await recastProjectPage(t);
  const sample=view.getByRole('region',{name:'S12 样片审阅'});
  await waitFor(()=>assert.ok(sample.querySelector('video')));
  const player=sample.querySelector('video');
  const before=reads.length;
  await act(async()=>fireEvent.click(within(sample).getByRole('button',{name:'认可 S12 样片'})));
  assert.match(sample.textContent,/已认可/);
  assert.deepEqual(reads.slice(before),[expected.expectedProject]);
  const progress=view.getByRole('region',{name:'制作进度'});
  const next=view.container.querySelector('#delivery-clip-13');
  assertWorkflowOrder(view.getByRole('region',{name:'本地制作分镜'}),sample,next,progress,view.getByLabelText('项目输入'));
  fireEvent.click(within(next).getByText('查看样片信息'));
  assert.ok(within(next).getByRole('button',{name:'查看原任务'}));
  assert.ok(!within(next).queryByRole('button',{name:'取消本轮任务'}));
  assert.ok(dock().getByRole('region',{name:'制作进度'})===progress);
  assert.match(progress.textContent,/S13 生成中/);
  const bar=dock().getByRole('progressbar',{name:'生成视频进度'});
  assert.deepEqual([bar.value,bar.max],[1,3]);
  const pause=button('暂停制作');
  fireEvent.click(pause);fireEvent.click(pause);
  assert.deepEqual(calls.map(c=>c.body),[{...expected,action:'pause'}]);
  const paused=await refresh({taskStatus:'paused',controls:{stage:'generation',canResume:true,canCancel:true}});
  await act(async()=>calls[0].resolve(paused));
  assert.ok(within(next).getByText('已暂停跟进'));
  const input=()=>view.getByLabelText('项目输入');
  assert.equal(input().disabled,false);
  assert.equal(input().value,'审阅前的草稿');
  fireEvent.click(button('继续制作'));
  assert.deepEqual(calls[1].body,{...expected,action:'resume'});
  const resumed=await refresh({runId:'run-6'});
  await act(async()=>calls[1].resolve(resumed));
  assert.equal(input().disabled,true);
  assert.ok(view.getByRole('region',{name:'S12 样片审阅'}).querySelector('video')===player);
  assert.ok(!dock().queryByRole('button',{name:'取消本轮制作'}));
  fireEvent.click(button('详情'));
  fireEvent.click(button('查看完整任务'));
  assert.deepEqual(opened,[expected.taskId]);
  fireEvent.click(button('取消本轮制作'));
  assert.equal(calls.length,2);
  fireEvent.click(button('确认取消本轮'));
  assert.deepEqual(calls[2].body,{...expected,runId:'run-6',action:'cancel'});
  const cancelled=await refresh({runId:'run-6',taskStatus:'cancelled',controls:{}});
  await act(async()=>calls[2].resolve(cancelled));
  assert.ok(!dock().queryByRole('region',{name:'制作进度'}));
});

test('a pending cancellation cannot be confirmed after the current shot changes',async t=>{
  const {button,dock,calls,refresh}=await recastProjectPage(t);
  fireEvent.click(button('详情'));
  fireEvent.click(button('取消本轮制作'));
  assert.ok(button('确认取消本轮'));
  await refresh({progress:{shotId:'S14',label:'S14 生成中'}});
  assert.ok(!dock().queryByRole('button',{name:'确认取消本轮'}));
  assert.ok(button('暂停制作'));
  assert.equal(calls.length,0);
});

test('the progress dock reports control failures locally, follows retakes and assembly, and clears on completion and project switch',async t=>{
  const {view,page,dock,button,calls,refresh,production}=await recastProjectPage(t);
  fireEvent.click(button('暂停制作'));
  await act(async()=>calls[0].reject(Error('recast_control_stale')));
  assert.match(dock().getByRole('alert').textContent,/本轮制作进度已变化/);
  await refresh({runId:'retake',controls:{stage:'retake',busy:true,canPause:true},scope:{generateShots:['S13']}});
  assert.ok(!dock().queryByRole('alert'));
  const retake=dock().getByRole('progressbar',{name:'重做镜头进度'});
  assert.deepEqual([retake.value,retake.max],[0,1]);
  await refresh({runId:'assemble',taskStatus:'running',controls:{stage:'compose',busy:true},
    progress:{label:'正在本地合成'}});
  assert.match(dock().getByRole('region',{name:'制作进度'}).textContent,/正在本地合成/);
  assert.ok(!dock().queryByRole('progressbar'));
  assert.ok(!dock().queryByRole('button',{name:'暂停制作'}));
  await refresh({taskStatus:'completed',controls:{stage:'compose'},progress:{label:'已完成'}});
  assert.ok(!dock().queryByRole('region',{name:'制作进度'}));
  assert.equal(view.getByLabelText('项目输入').disabled,false);
  await refresh(production);
  fireEvent.click(button('暂停制作'));
  view.rerender(page('other'));
  await act(async()=>calls[1].resolve({projectId:'dock-film',taskId:'master',production}));
  assert.ok(!view.queryByRole('region',{name:'制作进度'}));
  assert.equal(view.getByLabelText('项目输入').disabled,false);
});

function playbackFixture(t, projectId) {
  const project={id:projectId,sceneId:'film',recastMode:'fixed-template',workspace:'/projects/医美 项目'};
  const expectedProject={projectId,revision:7};
  const original={id:'original',projectId,taskId:'old-task',kind:'video',status:'ready',accepted:true,
    title:'原版成片',version:'a'.repeat(64),createdAt:10,archived:true,capabilities:{preview:true,open:true},
    source:{type:'video',historical:true,taskId:'old-task',edition:'first',runId:'old-run'},
    filmExport:{path:'exports/original.mp4',duration:30}};
  const current={id:'current',projectId,taskId:'current-task',kind:'video',status:'ready',accepted:true,
    title:'修订版成片',version:'b'.repeat(64),createdAt:20,capabilities:{preview:true,open:true},
    source:{type:'film',taskId:'current-task',edition:'edition-02',runId:'new-run'},
    filmExport:{path:'exports/edition-02/final.mp4',duration:32.467}};
  const request=(createdAt,input,text)=>({id:'ask-'+createdAt,kind:'request',projectId,createdAt,status:'completed',input,text});
  const calls=[],plays=[],url=item=>'blob:movie/'+item.version;
  t.mock.method(window.HTMLMediaElement.prototype,'play',async function(){plays.push(this.src);});
  t.mock.method(URL,'createObjectURL',file=>url(file));
  t.mock.method(api,'call',async(name,body)=>{
    calls.push([name,body]);
    if(name==='recast-storyboard')return {projectId,stage:'missing'};
    if(name==='delivery-open')return {status:'dispatched'};
    if(name==='background-film-production-preview'||name==='delivery-preview'){
      return Object.assign(new Blob(['clip'],{type:'video/mp4'}),{version:body.sha256??body.version});
    }
    throw Error('Unexpected call '+name);
  });
  t.after(()=>{
    window.localStorage.removeItem('opennova.workbench.hiddenCards.'+projectId);
    for(const [name,body] of calls){
      if(name==='recast-storyboard'||name==='delivery-open')continue;
      if(name==='background-film-production-preview'){
        assert.deepEqual(body,{id:current.taskId,sha256:current.version,expectedProject});
      }else{
        assert.equal(name,'delivery-preview');
        assert.deepEqual(body,{id:original.id,version:original.version,projectId});
      }
    }
  });
  const stream=(messages,deliveries=[current,original])=>React.createElement(ProjectConversationStream,{
    project,messages,deliveries,online:true,filmReview:{state:{...expectedProject,focus:'work'}},
  });
  return {project,expectedProject,current,original,request,stream,url,plays,opens:()=>calls.filter(([name])=>name==='delivery-open').map(([,body])=>body)};
}

test('one accepted export follows its completion notice and can be compared with a closed production without replacing the review',async t=>{
  const {stream,request,project,current,original,url,opens}=playbackFixture(t,'export-notice');
  const notice={id:'ready',projectId:project.id,taskId:current.taskId,runId:current.source.runId,kind:'task_notification',
    notificationStatus:'completed',createdAt:40,text:'修订版已验收'};
  const messages=[request(30,'做得怎么样了','即将完成'),notice];
  const view=render(stream(messages));
  const review=view.getByRole('region',{name:'成片审阅'});
  await waitFor(()=>assert.equal(review.querySelector('video')?.src,url(current)));
  assertWorkflowOrder(view.getByText('即将完成'),view.getByText(notice.text),review);
  assert.ok(within(review).getByText('已认可'));
  fireEvent.click(within(review).getByRole('button',{name:'历史版本'}));
  const versions=within(review).getByRole('group',{name:'成片版本'});
  fireEvent.click(within(versions).getByRole('button',{name:/最早版/}));
  await waitFor(()=>assert.equal(versions.querySelector('video')?.src,url(original)));
  assert.equal(review.querySelector('video').src,url(current));
  fireEvent.click(within(review).getByRole('button',{name:'历史版本'}));
  assert.equal(review.querySelectorAll('video').length,1);
  view.rerender(stream([...messages,request(50,'谢谢','不客气')]));
  assert.equal(view.getByRole('region',{name:'成片审阅'}),review);
  assert.equal(view.queryByRole('region',{name:'交付视频播放'}),null);
  assert.deepEqual(opens(),[]);
});

test('local film links replay the delivered versions in their own replies even after closing the original review',async t=>{
  const {stream,request,project,expectedProject,current,original,url,plays,opens}=playbackFixture(t,'export-replay');
  const finalPath=project.workspace+'/'+current.filmExport.path;
  const originalPath=project.workspace+'/'+original.filmExport.path;
  const messages=[
    request(30,'帮我输出下最终交付视频','### 🎬 [点击查看最终交付视频（MP4）](<'+finalPath+'>)\n\n[查看原版视频](<'+originalPath+'>)'),
    request(40,'可以直接叫最终交付视频显示在对话里吗','🎬 [最终交付视频 · 32.47秒](<'+finalPath+'>)'),
    request(50,'再次播放成片','好的，下面是成片。'),
  ];
  const view=render(stream([]));
  fireEvent.click(view.getByRole('button',{name:/关闭审阅卡片/}));
  view.rerender(stream(messages));
  const [first,second,third]=view.getAllByRole('region',{name:'交付视频播放'});
  assertWorkflowOrder(view.getByText(messages[0].input),first,view.getByText(messages[1].input),second,
    view.getByText(messages[2].input),third);
  await waitFor(()=>assert.deepEqual([first,second,third].map(el=>el.querySelector('video')?.src),Array(3).fill(url(current))));
  assert.equal(view.queryByRole('region',{name:'成片审阅'}),null);
  assert.ok(third.querySelector('video').controls);
  assert.ok(within(third).getByRole('slider',{name:'播放进度'}));
  assert.ok(within(third).getByRole('button',{name:'全屏播放'}));
  assert.deepEqual(plays,[]);
  for(const name of [/点击查看最终交付视频/,/最终交付视频 · 32.47秒/]){
    fireEvent.click(view.getByRole('button',{name}));
  }
  assert.deepEqual(plays,[url(current),url(current)]);
  fireEvent.click(view.getByRole('button',{name:'查看原版视频'}));
  await waitFor(()=>assert.equal(first.querySelector('video')?.src,url(original)));
  assert.deepEqual(plays,[url(current),url(current),url(original)]);
  assert.equal(second.querySelector('video').src,url(current));
  assert.deepEqual(opens(),[]);
  const reveal=async()=>act(async()=>fireEvent.click(within(first).getByRole('button',{name:'打开所在文件夹'})));
  await reveal();
  fireEvent.click(within(first).getByRole('button',{name:'历史版本'}));
  fireEvent.click(within(first).getByRole('button',{name:/最新版/}));
  await waitFor(()=>assert.equal(first.querySelector('video')?.src,url(current)));
  assert.equal(plays.length,3,'history selection should not start playback automatically');
  await reveal();
  assert.deepEqual(opens().map(({actionId,...args})=>{assert.ok(actionId);return args;}),
    [original,current].map(({id,version})=>({id,version,reveal:true,expectedProject})));
});

test('unknown, cross-project and future video links cannot fall back to another export',async t=>{
  const {stream,request,current,original,opens,plays}=playbackFixture(t,'export-scope');
  const foreign={...original,id:'foreign',projectId:'other',filmExport:{path:'exports/other.mp4'}};
  const messages=[
    request(15,'播放成片','[尚未导出](exports/edition-02/final.mp4)'),
    request(30,'播放成片','[另一项目](exports/other.mp4)'),
    request(40,'播放成片','[未知文件](</somewhere/else/final.mp4>)'),
    request(50,'不要播放成片','好的。'),
    request(60,'重新生成视频','请确认分镜。'),
  ];
  const view=render(stream(messages,[foreign,original,current]));
  await waitFor(()=>assert.ok(view.container.querySelector('video')));
  for(const title of ['尚未导出','另一项目','未知文件'])assert.equal(view.getByText(title).closest('a,button'),null);
  assert.equal(view.queryByRole('region',{name:'交付视频播放'}),null);
  assert.deepEqual(plays,[]);
  assert.deepEqual(opens(),[]);
});

test('image edit uses a dedicated form, keeps local selections and retries a batch without duplicate uploads', async t => {
  const oldImage = globalThis.Image;
  globalThis.Image = class { naturalWidth=1200; naturalHeight=840; async decode() {} };
  t.after(() => { if (oldImage) globalThis.Image=oldImage; else delete globalThis.Image; });
  const created=[], uploaded=[], submitted=[], opened=[];
  const projectId='ie-local';
  const state={projectId, focus:'work', revision:9};
  t.mock.method(api, 'call', async (name, body) => {
    if (name==='model-settings') return {providers:[]};
    if (name==='project-directory-pick') return {directory:'/mock/edits'};
    if (name==='project-action') {
      created.push(body);
      return {result:{id:projectId},state};
    }
    if (name==='projects') return {state};
    if (name==='image-edit-action') { submitted.push(body); return {workflow:{projectId,status:'running'}}; }
    throw Error(name);
  });
  t.mock.method(api,'uploadProjectAsset',async ({file,slot,actionId}) => {
    uploaded.push({file,slot,actionId});
    if (uploaded.length===2) throw Error('network');
    return {relativePath:'inputs/'+file.name, originalName:file.name, sha256:'a'.repeat(64)};
  });
  const page=mode=>React.createElement(NewProject,{scene:'film',mode,drafts:{},onCreated:id=>opened.push(id)});
  const view=render(page(null));
  const grid=view.container.querySelector('.wb-wf-grid');
  assert.deepEqual([...grid.children].map(card=>card.dataset.workflowMode),['recast','image-edit','ai-edit','beauty']);
  assert.equal(grid.querySelectorAll('a[href]').length,4);
  assert.equal(grid.querySelectorAll('[aria-disabled="true"]').length,0);
  view.rerender(page('image-edit'));
  const files=['上下.png','左右.png'].map(name=>new File(['fixture'],name,{type:'image/png'}));
  const drop=async selection=>act(async()=>fireEvent.drop(view.container.querySelector('.ie-grid'),{dataTransfer:{files:selection}}));
  await drop([new File(['fixture'],'not-supported.gif',{type:'image/gif'})]);
  assert.match(view.getByRole('alert').textContent,/静态 JPG/);
  await drop(files);
  assert.equal(view.getByRole('button',{name:'开始处理'}).disabled,true);
  assert.equal(uploaded.length,0);
  view.rerender(page(null));
  view.rerender(page('image-edit'));
  assert.equal(view.getAllByRole('img').length,2);
  const brief='把每张图片按前后状态拆分';
  fireEvent.change(view.getByRole('textbox',{name:'输入你的想法'}),{target:{value:brief}});
  const click=async name=>act(async()=>fireEvent.click(view.getByRole('button',{name})));
  await click('选择目录');
  await click('开始处理');
  assert.equal(created.length,1);
  assert.equal(submitted.length,0);
  await click('开始处理');
  assert.equal(created.length,1);
  assert.equal(created[0].directory,'/mock/edits');
  assert.equal(created[0].sceneId,'film');
  assert.equal(created[0].recastMode,undefined);
  assert.deepEqual(uploaded.map(item=>item.file.name),['上下.png','左右.png','左右.png']);
  assert.ok(uploaded.every(item=>item.slot==='image-edit'));
  assert.notEqual(uploaded[0].actionId,uploaded[1].actionId);
  assert.equal(uploaded[1].actionId,uploaded[2].actionId);
  assert.equal(submitted.length,1);
  assert.deepEqual(submitted[0].expectedProject,{projectId,revision:9});
  assert.equal(submitted[0].action,'start');
  assert.equal(submitted[0].allowVision,true);
  assert.equal(submitted[0].brief,brief);
  assert.deepEqual(submitted[0].files,files.map(({name})=>({name,path:'inputs/'+name,sha256:'a'.repeat(64)})));
  assert.deepEqual(opened,[projectId]);
});

test('image edit restores project cards, confirms layout, corrects one group and opens an unapproved recast draft', async t => {
  const project={id:'image-edit-project', name:'拆分', sceneId:'film'};
  const state={projectId:project.id,focus:'work',revision:5};
  const {createHash}=await import('node:crypto');
  const sha256=createHash('sha256').update('local').digest('hex');
  const piece=(label,name)=>({label,name,path:'outputs/'+name,width:500,height:300,sha256});
  const first={index:0,name:'左右.jpg',path:'inputs/左右.jpg',status:'ready',axis:'x',
    pieces:[piece('前状态','before.png'),piece('后状态','after.png')]};
  const second={index:1,name:'上下.jpg',path:'inputs/上下.jpg',status:'confirm',pieces:[]};
  const workflow={projectId:project.id,brief:'拆成前后两张',history:[{text:'拆成前后两张',at:1}],directory:'/mock/edits',
    revision:17,status:'ready',groups:[first,second]};
  const calls=[];
  let current=workflow;
  let changed=false;
  t.mock.method(api,'events',async()=>{});
  t.mock.method(api,'call',async (name,body)=>{
    if(name==='project-detail')return {project,references:[{source:{kind:'image_edit_upload'}}]};
    if(name==='snapshot')return {messages:[],projects:{state}};
    if(name==='model-settings')return {providers:[]};
    if(name==='projects')return {state};
    if(name==='project-media-preview')return new Blob([changed?'changed':'local'],{type:'image/png'});
    if(name==='ai-edit-state'||name==='beauty-state')return {workflow:null};
    if(name==='image-edit-state')return {workflow:current};
    if(name==='image-edit-action'){
      calls.push(body);
      if(body.action==='open')return {ok:true};
      current={...current,revision:current.revision+1,groups:[first,{...second,status:'ready',axis:'y',pieces:first.pieces}]};
      return {workflow:current};
    }
    throw Error(name);
  });
  const view=render(React.createElement(ProjectPage,{id:project.id}));
  const click=async name=>act(async()=>fireEvent.click(view.getByRole('button',{name})));
  const card=await view.findByRole('region',{name:'核对素材'});
  assert.match(card.textContent,/已保存 2 张/);
  assert.equal(view.queryByRole('button',{name:'第 2 组用于换角色'}),null);
  await click('下图是前状态');
  assert.deepEqual([calls[0].action,calls[0].axis,calls[0].first,calls[0].index],['confirm','y','after',1]);
  assert.deepEqual(calls[0].expectedProject,{projectId:project.id,revision:5});
  assert.equal(calls[0].revision,17);
  assert.match(view.getByRole('region',{name:'拆分结果'}).textContent,/已保存 4 张/);
  await click('第 1 组互换前后');
  assert.equal(calls[1].action,'swap');
  assert.equal(calls[1].index,0);
  assert.equal(calls[1].revision,18);
  await click('第 2 组重新调整');
  const input=view.getByRole('textbox',{name:'项目输入'});
  fireEvent.change(input,{target:{value:'上方多留一点'}});
  await click('发送');
  assert.equal(calls[2].brief,'上方多留一点');
  assert.equal(calls[2].index,1);
  assert.equal(calls[2].allowVision,true);
  assert.equal(input.value,'');
  fireEvent.change(input,{target:{value:'第 2 组前后反了'}});
  await click('发送');
  assert.equal(calls[3].action,'adjust');
  assert.equal(calls[3].index,undefined);
  assert.equal(calls[3].brief,'第 2 组前后反了');
  await click('打开文件夹');
  assert.equal(calls[4].action,'open');
  changed=true;
  await click('第 1 组用于换角色');
  assert.match((await view.findByRole('alert')).textContent,/图片文件已变更/);
  changed=false;
  const prior=window.location.hash;
  t.after(()=>{window.location.hash=prior;});
  await click('第 1 组用于换角色');
  await waitFor(()=>assert.equal(window.location.hash,'#/work/new/film/recast'));
  view.rerender(React.createElement(NewProject,{scene:'film',mode:'recast'}));
  assert.equal(view.getByRole('checkbox').checked,false);
  assert.equal(view.getByRole('button',{name:/创建项目/}).disabled,true);
  assert.match(view.getByLabelText('素材来源').value,/图片编辑.*第 1 组/);
  assert.match(view.container.textContent,/before\.png.*after\.png/);
});

test('an active image edit resumes by polling, keeps split cards on errors and never forwards deferred edits to chat', async t => {
  const project={id:'image-edit-refresh',name:'合照拆分',sceneId:'film'};
  const group={index:0,path:'inputs/ref.jpg',name:'ref.jpg',pieces:[]};
  const workflow={projectId:project.id,revision:10,history:[{text:'拆图',at:1}],status:'running',groups:[{...group,status:'reading'}]};
  const ready={...workflow,revision:14,status:'ready',groups:[
    {...group,status:'failed',reason:'读取中断'},
    {...group,index:1,path:'inputs/edit.jpg',name:'edit.jpg',status:'edit'},
    {...group,index:2,path:'inputs/pair.jpg',name:'pair.jpg',status:'confirm',axis:'x',pieces:[
      {label:'左图',name:'left.png',path:'left.png',width:481,height:450},
      {label:'右图',name:'right.png',path:'right.png',width:509,height:450},
    ]},
  ]};
  const state={projectId:project.id,revision:8,focus:'work'};
  let reads=0, actions=[], other=[];
  t.mock.method(api,'events',async()=>{});
  t.mock.method(api,'call',async (name,body)=>{
    if(name==='project-detail')return {project,references:[]};
    if(name==='snapshot')return {messages:[],projects:{state}};
    if(name==='projects')return {state};
    if(name==='model-settings')return {providers:[]};
    if(name==='ai-edit-state'||name==='beauty-state')return {workflow:null};
    if(name==='image-edit-state')return {workflow:reads++ ? ready : workflow};
    if(name==='project-media-preview')return new Blob(['img'],{type:'image/png'});
    if(name==='image-edit-action') {
      actions.push(body);
      if(body.action==='retry')throw Error('image_edit_changed');
      return {workflow:ready};
    }
    other.push(name);
    throw Error(name);
  });
  const view=render(React.createElement(ProjectPage,{id:project.id}));
  await view.findByRole('region',{name:'正在处理图片'});
  const input=view.getByRole('textbox',{name:'项目输入'});
  assert.equal(input.disabled,true);
  const card=await view.findByRole('region',{name:'核对素材'},{timeout:3000});
  assert.equal(input.disabled,false);
  assert.match(card.textContent,/已保存 2 张/);
  assert.match(card.textContent,/待改图/);
  assert.equal(view.queryByRole('button',{name:'打开 AI 改图'}),null);
  assert.equal(view.queryByRole('button',{name:'左右等分'}),null);
  const click=async name=>act(async()=>fireEvent.click(view.getByRole('button',{name})));
  await click('第 1 组重试');
  assert.equal(actions[0].index,0);
  assert.equal(actions[0].allowVision,true);
  assert.equal(actions[0].revision,14);
  assert.match(view.getByRole('alert').textContent,/结果已更新/);
  assert.equal(view.getByRole('region',{name:'核对素材'}),card);
  await click('右图是前状态');
  assert.deepEqual([actions[1].action,actions[1].index,actions[1].axis,actions[1].first],['confirm',2,'x','after']);
  assert.deepEqual(other,[]);
});

for (const [mode,card] of [['image-edit','拆分结果'],['ai-edit','改图结果'],['beauty','前后对比']]) {
  test(mode+' project sends attached images to project chat without modifying its workflow',async t=>{
    const project={id:'photo-chat-'+mode,sceneId:'film',name:card};
    const state={projectId:project.id,revision:5,focus:'work'};
    const base={name:'原照.png',path:'inputs/原照.png',width:600,height:600,sha256:'a'.repeat(64)};
    const result={...base,name:'结果.png',path:'结果.png',sha256:'b'.repeat(64)};
    const plan={count:1,keep:'表情',note:'',items:[{area:'眼周',description:'提亮',on:true,level:0}]};
    const workflow={projectId:project.id,revision:2,directory:'/mock/images',status:'ready',brief:'人像处理',
      ...(mode==='image-edit'?{
        history:[{text:'拆分图片',at:1}],
        groups:[0,1].map(index=>({...base,index,path:'inputs/'+index+'.png',status:'ready',axis:'x',pieces:[
          {...result,label:'前状态'},
          {...result,label:'后状态',name:'后状态.png',path:'后状态.png',sha256:'c'.repeat(64)},
        ]})),
      }:{
        ...(mode==='beauty'&&{base,analysis:'ready',plan,canCloud:true}),
        rounds:[{version:1,provider:'cloud',brief:'提亮',count:1,base,original:base,refs:[],
          ...(mode==='beauty'?{plan}:{ratio:'auto',quality:'1K'}),
          candidates:[{...result,index:0,status:'ready'}]}],
      })};
    const sent=[],uploaded=[],edits=[];
    t.mock.method(api,'events',async()=>{});
    t.mock.method(api,'call',async(name,body)=>{
      if(name==='project-detail')return {project,tasks:[]};
      if(name==='snapshot')return {messages:[],projects:{state}};
      if(name==='projects')return {state};
      if(name==='model-settings')return {providers:[]};
      if(name==='ai-edit-config')return {cloud:true};
      if(name==='project-media-preview')return new Blob([body.path],{type:'image/png'});
      if(['image-edit-state','ai-edit-state','beauty-state'].includes(name))
        return {workflow:name===mode+'-state'?workflow:null};
      if(name==='ask'){sent.push(body);return {id:body.id};}
      if(name.endsWith('-action')){edits.push([name,body]);return {workflow};}
      throw Error(name);
    });
    t.mock.method(api,'uploadProjectChatImage',async({projectId,file})=>{
      uploaded.push([projectId,file.name]);
      return {id:'chat-image-1'};
    });
    const view=render(React.createElement(ProjectPage,{id:project.id,projectDrafts:new Map()}));
    await view.findByRole('region',{name:card});
    const button=name=>view.getByRole('button',{name});
    const input=view.getByLabelText('项目输入');
    const send=()=>act(async()=>fireEvent.click(button('发送')));
    const choose=view.getByLabelText('选择参考图片');
    const open=t.mock.method(choose,'click',()=>{});
    fireEvent.click(button('添加附件'));
    fireEvent.click(view.getByRole('menuitem',{name:'添加图片'}));
    assert.equal(open.mock.callCount(),1);
    const file=new dom.window.File(['mock'],'补充图.png',{type:'image/png'});
    fireEvent.change(choose,{target:{files:[file]}});
    assert.ok(button('移除 补充图.png'));
    assert.deepEqual(uploaded,[]);
    const text=mode==='beauty'?'':'看看补充图的光线';
    if(text)fireEvent.change(input,{target:{value:text}});
    if(mode==='image-edit'){
      fireEvent.click(button('第 1 组重新调整'));
      fireEvent.click(button('第 2 组重新调整'));
      assert.equal(input.value,text);
      fireEvent.click(button('移除 补充图.png'));
      assert.match(button('取消指定分组').textContent,/第 2 组/);
      fireEvent.paste(input,{clipboardData:{files:[file]}});
      assert.ok(button('移除 补充图.png'));
      assert.deepEqual(uploaded,[]);
    }
    await send();
    assert.deepEqual(uploaded,[[project.id,file.name]]);
    assert.equal(sent.length,1);
    assert.equal(sent[0].text,text);
    assert.equal(sent[0].projectScoped,true);
    assert.deepEqual(sent[0].expectedProject,{projectId:project.id,revision:state.revision});
    assert.deepEqual(sent[0].imageIds,['chat-image-1']);
    assert.deepEqual(edits,[]);
    assert.equal(view.queryByRole('list',{name:'待发送参考图'}),null);
    assert.equal(view.queryByRole('region',{name:'核对改图要求'}),null);
    assert.ok(view.getByRole('region',{name:card}));
    if(mode==='beauty')return;

    const brief=mode==='image-edit'?'上方多留一点':'保留原背景';
    fireEvent.change(input,{target:{value:brief}});
    await send();
    assert.equal(sent.length,1);
    if(mode==='image-edit'){
      assert.deepEqual(edits.map(([name,body])=>[name,body.action,body.brief]),[['image-edit-action','adjust',brief]]);
    }else{
      const form=within(view.getByRole('region',{name:'核对改图要求'}));
      assert.equal(form.getByRole('textbox').value,brief);
      assert.deepEqual(edits,[]);
    }
  });
}

test('social sidebar and home picker use the same six cards, with a separate freeform project draft', async t => {
  const originalFrame=globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame=fn=>fn();
  t.after(()=>{globalThis.requestAnimationFrame=originalFrame;window.location.hash='';});
  const requests=[],opened=[],state={projectId:'social-direct',revision:8,focus:'work'};
  t.mock.method(api,'call',async (name,body)=>{
    if(name==='model-settings')return {providers:[]};
    requests.push({name,body});
    if(name==='project-action')return {result:{id:state.projectId},state};
    if(name==='ask')return {id:body.id};
    throw Error(name);
  });
  const nav=render(React.createElement(ProjectNav,{pins:[],projects:[],route:{menu:'work',view:'home'}}));
  const href=nav.getByRole('link',{name:'在「自媒体」新建项目'}).getAttribute('href');
  assert.equal(href,'#/work/new/social');
  nav.unmount();

  const start=scene=>React.createElement(QuickStart,{scene,draftScene:'general',onCreated:id=>opened.push(id)});
  const view=render(start(null));
  const changeScene=title=>{
    fireEvent.click(view.getByRole('button',{name:/场景/}));
    fireEvent.click(view.getByRole('option',{name:new RegExp(title)}));
  };
  const input=()=>view.getByLabelText('项目输入');
  fireEvent.change(input(),{target:{value:'通用项目草稿'}});
  changeScene('自媒体');
  assert.equal(window.location.hash,href);
  await act(async()=>view.rerender(start('social')));
  assert.ok(view.getByRole('heading',{name:'你想创作什么？'}));
  assert.deepEqual(view.getAllByRole('link').map(node=>node.getAttribute('href')),
    ['write','live','short-video','short-video-recast','music','mv'].map(mode=>href+'/'+mode));
  assert.equal(view.queryByRole('tablist'),null);
  assert.equal(input().placeholder,'也可以直接描述你想创作的内容…');
  fireEvent.change(input(),{target:{value:'读书视频需求'}});
  changeScene('通用');
  assert.equal(window.location.hash,'#/work/new');
  await act(async()=>view.rerender(start(null)));
  assert.equal(input().value,'通用项目草稿');
  await act(async()=>view.rerender(start('social')));
  assert.equal(input().value,'读书视频需求');
  await act(async()=>fireEvent.click(view.getByRole('button',{name:'发送'})));
  assert.deepEqual(opened,['social-direct']);
  assert.deepEqual(requests.map(r=>r.name),['project-action','ask']);
  assert.equal(requests[0].body.sceneId,'social');
  assert.equal(requests[0].body.socialBrief,undefined);
  assert.equal(requests[1].body.text,'读书视频需求');
});

test('image creation and legacy cover open independent studios without submitting a message',async t=>{
  const calls=[];
  t.mock.method(api,'call',async(name,body)=>{
    calls.push({name,body});
    if(name==='social-image-config')return {configured:true,h3Image:{version:1,create:['1536x2048'],edit:[],multi:[]}};
    throw Error(name);
  });
  const open=mode=>React.createElement(NewProject,{scene:'social',mode});
  const view=render(open('write'));
  const prompt=()=>view.getByLabelText('图片描述');
  await act(async()=>{});
  assert.ok(view.getByRole('heading',{name:'你好，想创作什么？'}));
  fireEvent.change(prompt(),{target:{value:'从书架中取下一本蓝色的书'}});
  await act(async()=>view.rerender(open('cover')));
  assert.match(prompt().value,/秋日来信/);
  await act(async()=>view.rerender(open('write')));
  assert.equal(prompt().value,'从书架中取下一本蓝色的书');
  fireEvent.change(prompt(),{target:{value:''}});
  assert.deepEqual(calls,Array.from({length:3},()=>({name:'social-image-config',body:{}})));
});

test('an empty image project reopens in the studio and can retry a failed read without generation',async t=>{
  const project={id:'empty-image',name:'海风',sceneId:'social',socialImage:true,goal:'更换项目目标'};
  let reads=0,configs=0;
  const writes=[];
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='model-settings')return {providers:[]};
    if(name==='snapshot')return {messages:[]};
    if(name==='project-detail')return {project};
    if(name==='social-image-config'){
      configs++;
      assert.deepEqual(body,{});
      return {configured:false,h3Image:null};
    }
    if(name==='social-image-state'){
      assert.equal(body.projectId,project.id);
      if(!reads++)throw Object.assign(Error('network'),{code:'network'});
      return {workflow:null};
    }
    writes.push(name);
    throw Error(name);
  });
  const view=render(React.createElement(ProjectPage,{id:project.id,catalogProject:project}));
  await act(async()=>{});
  await act(async()=>fireEvent.click(view.getByRole('button',{name:/重试|重新读取/})));
  assert.ok(view.getByLabelText('图片描述'));
  assert.equal(configs,1);
  assert.deepEqual(writes,[]);
});

test('social recast brief hides inactive fields and retries an uncertain creation from the same project action',async t=>{
  const requests=[],opened=[],state={projectId:'social-swap',revision:1,focus:'work'};
  t.mock.method(api,'call',async(name,body)=>{
    requests.push({name,body});
    if(name==='project-action'){
      if(requests.length===1)throw Object.assign(Error('network'),{code:'network'});
      return {state,result:{id:state.projectId}};
    }
    if(name==='ask')return {id:body.id};
    throw Error(name);
  });
  const open=mode=>React.createElement(NewProject,{scene:'social',mode,onCreated:id=>opened.push(id)});
  const view=render(open('short-video-recast'));
  const input=()=>view.getByRole('textbox',{name:/原片中/});
  assert.ok(view.getByRole('button',{name:'创建项目'}).disabled);
  fireEvent.change(input(),{target:{value:'把原片讲述者换成授权人物'}});
  fireEvent.change(view.getByLabelText('起止时间'),{target:{value:'00:03 – 00:08'}});
  fireEvent.change(view.getByLabelText('替换范围'),{target:{value:'整条视频'}});
  assert.equal(view.queryByLabelText('起止时间'),null);
  view.rerender(open('mv'));
  assert.equal(view.getByLabelText('音乐来源').value,'我提供的音乐');
  assert.ok(view.getByRole('button',{name:'创建项目'}).disabled);
  view.rerender(open('short-video-recast'));
  assert.equal(input().value,'把原片讲述者换成授权人物');
  await act(async()=>fireEvent.click(view.getByRole('button',{name:'创建项目'})));
  assert.ok(view.getByRole('alert'));
  view.rerender(open('mv'));
  view.rerender(open('short-video-recast'));
  await act(async()=>fireEvent.click(view.getByRole('button',{name:'重试创建'})));
  assert.deepEqual(opened,[state.projectId]);
  assert.deepEqual(requests.map(r=>r.name),['project-action','project-action','ask']);
  assert.deepEqual(requests[0].body,requests[1].body);
  assert.deepEqual(requests[1].body.socialBrief.choices,{scope:'整条视频',audio:'保留原声'});
  assert.doesNotMatch(requests[2].body.text,/00:03/);
  assert.match(requests[2].body.text,/请勿调用工具/);
});

test('a social checklist saves parameters, checkmarks and pending filter independently of chat',async t=>{
  let project={id:'social-mv',sceneId:'social',name:'夜景',status:'active',revision:1,socialBrief:{
    mode:'mv',brief:'为现有音乐配夜景',choices:{source:'我提供的音乐',visual:'叙事短片'},done:[],onlyPending:false}};
  const actions=[],other=[];
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='model-settings')return {providers:[]};
    if(name==='project-detail')return {project};
    if(name==='snapshot')return {messages:[]};
    if(name==='project-action'){
      actions.push(body);
      if(actions.length===1)throw Object.assign(Error('network'),{code:'network'});
      assert.equal(body.action,'update');
      assert.equal(body.projectId,project.id);
      assert.equal(body.revision,project.revision);
      project={...project,revision:project.revision+1,socialBrief:body.socialBrief};
      return {result:project};
    }
    other.push(name);
    throw Error(name);
  });
  const page=()=>React.createElement(ProjectPage,{id:project.id});
  let view=render(page());
  const click=element=>act(async()=>fireEvent.click(element));
  await act(async()=>{});
  await click(view.getByRole('checkbox',{name:/分析歌曲结构/}));
  assert.ok(view.getByRole('alert'));
  await click(view.getByRole('button',{name:'重试保存'}));
  assert.deepEqual(actions[0],actions[1]);
  await click(view.getByLabelText('只看待完成'));
  await click(view.getByRole('button',{name:'修改参数'}));
  fireEvent.change(view.getByLabelText('画面方向'),{target:{value:'舞台灯光'}});
  await click(view.getByRole('button',{name:'保存参数'}));
  view.unmount();
  view=render(page());
  await act(async()=>{});
  assert.ok(view.getByLabelText('只看待完成').checked);
  assert.equal(view.queryByRole('checkbox',{name:/分析歌曲结构/}),null);
  assert.match(view.getByRole('region',{name:'MV 制作检查清单'}).textContent,/画面方向：舞台灯光/);
  assert.deepEqual(project.socialBrief.done,[0]);
  assert.deepEqual(other,[]);
});

function savedVideoProject(){
  const project={id:'video-project',sceneId:'social',name:'麻婆豆腐 · 兼容性测试'};
  const projectId=project.id,state={projectId,revision:3,focus:'work'};
  const shotSeconds=[3,3,2,2,4,2,2,2,3,2,2,3],shots=shotSeconds.map((seconds,i)=>({
    title:'场景 '+(i+1),seconds,media:'clip'+i,method:'h3',dialogue:'',prompt:'厨房'
  }));
  const cut={video:'cut',number:1,width:720,height:1280,seconds:30,shotSeconds,fps:24};
  const assets=Object.fromEntries(['cut',...shots.map(s=>s.media)].map(id=>[id,{type:'video/mp4'}]));
  let workflow={projectId,revision:9,stage:'chat',status:'ready',updatedAt:100,groups:[],fps:24,assets,
    currentVersion:1,versions:[cut],direction:{title:'麻婆豆腐'},board:{shots,looks:{scene:{}}},brief:{ratio:'9:16',quality:720,files:[]},
    captions:false,music:false,history:[]};
  const messages=[],actions=[],uploaded=[];
  async function mockApi(name,args){
    if(name==='project-detail')return {project};
    if(name==='projects')return {state};
    if(name==='snapshot')return {messages:[...messages],projects:{state}};
    if(name==='social-image-state')return {workflow:null};
    if(name==='short-video-state')return {workflow};
    if(name==='short-video-media')return {url:'/cut.mp4'};
    if(name==='music-state')return {versions:[]};
    if(name==='model-settings')return {providers:[]};
    if(name==='project-chat-image-preview')return uploaded[Number(args.id)-1];
    if(name==='ask'){
      messages.push({id:args.id,kind:'request',projectId,createdAt:workflow.updatedAt+5+messages.length,
        input:args.text,shortVideoRef:args.shortVideoRef,status:'completed',imageIds:args.imageIds,
        images:args.imageIds?.map(id=>({id,projectId,name:uploaded[Number(id)-1].name})),
        text:'可以只调整第 5 镜，保留其他镜头和原声。'});
      return {id:args.id};
    }
    if(name==='short-video-action'&&args.action==='edit'){
      actions.push(args);
      workflow={...workflow,revision:workflow.revision+1,updatedAt:workflow.updatedAt+100,
        proposal:{shots,changed:[],music:false,captions:false,request:messages.at(-1).input,summary:'保留其他镜头和原声'}};
      return {workflow};
    }
    throw Error(name);
  }
  return {project,projectId,state,workflow,messages,actions,uploaded,mockApi};
}

test('a saved social video opens in ordinary chat, preserves pasted images and plans only after discussion',async t=>{
  const {projectId,state,messages,actions,uploaded,mockApi}=savedVideoProject();
  const pending=Promise.withResolvers();
  let active={projectId:'another',revision:2,focus:'work'};
  t.mock.method(api,'call',async(name,args)=>{
    if(name==='short-video-state')await pending.promise;
    if(name==='projects')return {state:active};
    if(name==='project-action'){
      assert.equal(args.action,'select');
      assert.equal(args.projectId,projectId);
      assert.equal(args.revision,active.revision);
      active=state;
      return {state};
    }
    if(name==='ask')assert.deepEqual(args.expectedProject,{projectId,revision:3});
    return mockApi(name,args);
  });
  t.mock.method(api,'uploadProjectChatImage',async({file})=>({id:String(uploaded.push(file)),projectId}));
  t.mock.method(dom.window.HTMLCanvasElement.prototype,'getContext',()=>({drawImage(){}}));
  t.mock.method(dom.window.HTMLCanvasElement.prototype,'toBlob',fn=>fn(new Blob(['frame'],{type:'image/jpeg'})));
  const projectDrafts=new Map();
  const view=render(React.createElement(ProjectPage,{id:projectId,projectDrafts}));
  const input=()=>view.getByLabelText('项目输入');
  const click=async name=>act(async()=>fireEvent.click(view.getByRole('button',{name})));
  await act(async()=>fireEvent.change(input(),{target:{value:'先确认版本'}}));
  assert.equal(view.getByRole('button',{name:'发送'}).disabled,true);
  await act(async()=>pending.resolve());
  await view.findByLabelText('第 1 版');
  await click('自动搭配');
  await click('查看分镜');
  assert.ok(view.getByRole('navigation',{name:'镜头列表'}));
  await click('返回项目对话');
  await act(async()=>view.rerender(React.createElement(ProjectPage,{id:projectId,projectDrafts,deliveryId:'unread'})));
  const player=await view.findByLabelText('第 1 版');
  assert.equal(view.getByRole('button',{name:'自动搭配'}).getAttribute('aria-pressed'),'true');
  assert.equal(input().value,'先确认版本');
  assert.equal(view.queryByPlaceholderText('告诉 Nova 你的剪辑要求…'),null);
  assert.ok(view.getByRole('button',{name:'添加附件'}));
  Object.defineProperties(player,{videoWidth:{value:720},videoHeight:{value:1280},readyState:{value:4}});
  const pause=t.mock.method(player,'pause',()=>{});
  const reference=new File(['image'],'参考.png',{type:'image/png'});
  fireEvent.paste(input(),{clipboardData:{files:[reference]}});
  fireEvent.change(input(),{target:{value:'这个镜头可以参考图一吗？'}});
  player.currentTime=4;
  await click('对此处提意见');
  assert.ok(view.getByText('第 1 版 · 第 2 镜 · 00:04.000'));
  player.currentTime=12.36;
  await click('对此处提意见');
  assert.equal(pause.mock.callCount(),2);
  assert.equal(input().value,'这个镜头可以参考图一吗？');
  assert.equal(view.getByLabelText('待发送参考图').children.length,2);
  assert.equal(uploaded.length,0);
  await click('移除画面');
  assert.equal(view.getByLabelText('待发送参考图').children.length,1);
  await click('对此处提意见');
  assert.equal(messages.length,0);
  await click('发送');
  assert.deepEqual(uploaded.map(f=>f.name),['参考.png','第1版-第5镜-12.360秒.jpg']);
  assert.deepEqual(messages[0].shortVideoRef,{revision:9,version:1,video:'cut',shotIndex:4,time:12.36,imageIndex:1});
  assert.deepEqual(messages[0].imageIds,['1','2']);
  assert.equal(input().value,'');
  assert.ok(view.getByText(/第 1 版 · 第 5 镜 · 00:12\.360/));
  assert.equal(actions.length,0);
  await click('生成修改方案');
  assert.equal(actions[0].feedbackId,messages[0].id);
  assert.equal(actions[0].music,true);
  assert.equal(actions[0].allowGeneration,undefined);
  assert.ok(view.getByRole('button',{name:'确认并合成'}));
  fireEvent.change(input(),{target:{value:'再保留原声。'}});
  await click('发送');
  assert.deepEqual(messages[1].shortVideoRef,{revision:10,version:1});
  assert.equal(actions.length,1);
  await click('更新修改方案');
  assert.equal(actions[1].feedbackId,messages[1].id);
  assert.equal(view.getAllByRole('region',{name:'短视频审阅'}).length,1);
  await click('本轮不关联短片');
  fireEvent.change(input(),{target:{value:'普通项目问题'}});
  await click('发送');
  assert.equal(messages[2].shortVideoRef,undefined);
  assert.ok(view.getByRole('button',{name:'本轮不关联短片'}));
  assert.equal(actions.length,2);
});

function videoDraftPage(t,intercept=()=>{}){
  const f=savedVideoProject(),projectDrafts=new Map(),asks=[],writes=[];
  t.mock.method(api,'call',async(name,args)=>{
    if(name==='ask')asks.push(args);
    if(name==='short-video-action'||name==='project-action')writes.push({name,args});
    return intercept(name,args,f)??f.mockApi(name,args);
  });
  t.mock.method(api,'uploadProjectChatImage',async({file})=>({id:String(f.uploaded.push(file)),projectId:f.projectId}));
  const page=(patch={})=>React.createElement(ProjectPage,{id:f.projectId,key:f.projectId,projectDrafts,...patch});
  const view=render(page());
  const change=async (patch={})=>act(async()=>view.rerender(page(patch)));
  const input=()=>view.getByLabelText('项目输入');
  const button=name=>view.getByRole('button',{name});
  const click=async name=>act(async()=>fireEvent.click(button(name)));
  const type=text=>fireEvent.change(input(),{target:{value:text}});
  const image=new File(['photo'],'角色.png',{type:'image/png'});
  const paste=()=>fireEvent.paste(input(),{clipboardData:{files:[image]}});
  return {...f,view,asks,writes,change,input,button,click,type,paste,image};
}

// The visual reviewer updates the workflow revision without producing a cut.
// Exercise the full ProjectPage including the conversation, studio and polling.
function visualDraftPage(t){
  enableDialog(t);
  Object.defineProperty(document,'hidden',{configurable:true,value:false});t.after(()=>delete document.hidden);
  let w;
  const next=patch=>w={...structuredClone(w),revision:w.revision+1,updatedAt:w.updatedAt+100,...patch};
  const page=videoDraftPage(t,(name,args,f)=>{
    if(name==='short-video-state'){
      if(!w){
        w=structuredClone(f.workflow);
        Object.assign(w,{visualModel:'test',visualModelKey:'test',canReuseScore:true});
        for(const [i,s] of w.board.shots.entries()){
          s.keyframe={image:'still'+i,locked:true};
          w.assets[s.keyframe.image]={type:'image/png'};
        }
      }
      return {workflow:w};
    }
    if(name==='short-video-action'){
      if(args.action==='visualAuto')next({visualAuto:args.enabled});
      else if(args.action==='acceptVisual'){
        next();
        for(const {index,kind} of args.targets){
          const s=w.board.shots[index];
          const target=kind==='frame'?s.keyframe:(s.audit??={});
          target.visualReview={status:'accepted'};
        }
      }else if(args.action!=='compose')throw Error(args.action);
      return {workflow:w};
    }
    if(name==='project-detail'&&args.projectId!==f.projectId&&args.projectId)
      return {project:{...f.project,id:args.projectId}};
  });
  const poll=async patch=>act(async()=>{
    next();
    patch(w);
    window.dispatchEvent(new window.Event('focus'));
  });
  return {...page,poll};
}

test('visual permissions and batch confirmations preserve shot, edit settings and staged subtitles on the same cut',async t=>{
  const {view,button,click,writes,poll}=visualDraftPage(t);
  await view.findByLabelText('第 1 版');
  await click('自动搭配');
  await click('1080p');
  await click('30 fps');
  fireEvent.change(view.getByPlaceholderText('自动选择'),{target:{value:'21.45'}});
  await click('编辑字幕');
  await click('教学字幕');
  const field='教学字幕 · 镜头 8 · 第 1 条';
  fireEvent.click(within(view.getByLabelText('镜头 8 · 教学字幕')).getByText('添加教学字幕'));
  fireEvent.change(view.getByLabelText(field),{target:{value:'豆腐入锅'}});
  await poll(w=>{w.status='running';w.job={kind:'visualReview',startedAt:Date.now(),total:1,position:0};});
  assert.ok(button('停止审阅'));
  await poll(w=>{w.status='ready';delete w.job;w.board.shots[7].audit={visualReview:{status:'passed'}};});
  assert.equal(view.getByLabelText(field).value,'豆腐入锅');
  await click('应用到下次合成');
  fireEvent.click(view.getByRole('switch',{name:'自动视觉审阅'}));
  await click('同意并开启');
  const check=()=>{
    for(const name of ['自动搭配','1080p','30 fps'])assert.equal(button(name).getAttribute('aria-pressed'),'true');
    assert.equal(view.getByPlaceholderText('自动选择').value,'21.45');
    assert.ok(button('已修改字幕'));
  };
  check();
  const shot=within(view.getByLabelText('第 8 镜原片视觉审阅'));
  fireEvent.click(shot.getByText('确认可用'));
  await act(async()=>fireEvent.click(shot.getByText('我已核对，确认可用')));
  check();
  await click('查看分镜');
  fireEvent.click(within(view.getByRole('navigation',{name:'镜头列表'})).getByText('场景 8'));
  await click('批量确认可用');
  await click(/我已核对，确认可用/);
  assert.equal(view.getAllByText('已人工确认').length,12);
  assert.ok(view.getByRole('heading',{name:'镜头 8'}));
  assert.equal(view.queryByText('保存镜头设置'),null);
  await poll(w=>{w.status='running';w.job={kind:'visualReview',startedAt:Date.now(),total:1,position:0};});
  assert.ok(button('停止审阅'));
  await poll(w=>{w.status='ready';delete w.job;w.board.shots[7].keyframe.visualReview={status:'passed'};});
  assert.ok(view.getByRole('heading',{name:'镜头 8'}));
  assert.equal(view.getAllByText('已人工确认').length,11);
  await click('返回项目对话');
  check();
  assert.deepEqual(writes.map(x=>x.args.action),['visualAuto','acceptVisual','acceptVisual']);
  await click('合成审阅版');
  const {args}=writes.at(-1);
  assert.equal(args.action,'compose');
  assert.equal(args.revision,16);
  assert.equal(args.overlays[7][0].text,'豆腐入锅');
  assert.equal(args.fps,30);
  assert.equal(args.coverAt,21.45);
  assert.equal(args.quality,1080);
  assert.equal(args.music,true);
  assert.equal(args.allowGeneration,undefined);
});

test('a new cut or replaced clip, still or project cannot reuse a previous visual review draft or navigation',async t=>{
  const {view,click,button,poll,writes,change}=visualDraftPage(t);
  await view.findByLabelText('第 1 版');
  const reset=()=>assert.equal(button('1080p').getAttribute('aria-pressed'),'false');
  await click('1080p');
  await poll(w=>{w.currentVersion=2;w.versions.push({...w.versions[0],number:2});});
  await view.findByLabelText('第 2 版');
  reset();
  await click('1080p');
  await click('查看分镜');
  await poll(w=>{w.board.shots[7].keyframe.image='still8';});
  await view.findByLabelText('第 2 版');
  reset();
  await click('1080p');
  await click('编辑字幕');
  await poll(w=>{w.board.shots[7].media='clip8';});
  assert.equal(view.queryByRole('dialog'),null);
  reset();
  await click('1080p');
  await poll(w=>{w.projectId='other-video';});
  await change({id:'other-video',key:'other-video'});
  await view.findByLabelText('第 2 版');
  reset();
  assert.deepEqual(writes,[]);
});

for(const showInfo of ['info','tasks'])for(const photo of [false,true]){
  test('a linked video draft stays in review in '+showInfo+' with '+(photo?'a photo':'text'),async t=>{
    const {view,click,type,paste,image,uploaded,input,change,asks}=videoDraftPage(t);
    await view.findByLabelText('第 1 版');
    type('这个镜头怎么修？');
    if(photo)paste();
    await change({showInfo});
    await change();
    await change({showInfo});
    assert.equal(input().value,'这个镜头怎么修？');
    await click('发送');
    assert.equal(asks.length,1);
    assert.deepEqual(asks[0].shortVideoRef,{revision:9,version:1});
    assert.deepEqual(uploaded,photo?[image]:[]);
    assert.deepEqual(asks[0].imageIds,photo?['1']:undefined);
    assert.ok(view.getByRole('button',{name:'本轮不关联短片'}));
    await click('本轮不关联短片');
    type('这个问题与短片无关');
    await change();
    await click('发送');
    assert.equal(asks[1].shortVideoRef,undefined);
  });
}

test('an unresolved video draft cannot escape review on offline re-entry, missing detail or a missing workflow',async t=>{
  let mode='initial';
  const pending=Promise.withResolvers();
  const {view,click,button,type,paste,image,uploaded,input,change,asks,project}=videoDraftPage(t,(name)=>{
    if(mode==='offline'&&['project-detail','snapshot','short-video-state'].includes(name))throw Error('network');
    if(name==='short-video-state'){
      if(mode==='initial')return pending.promise;
      if(mode==='absent')return {workflow:null};
    }
  });
  await act(async()=>{type('保留原声');paste();});
  assert.equal(button('发送').disabled,true);
  await act(async()=>{pending.resolve({workflow:savedVideoProject().workflow});});
  await view.findByLabelText('第 1 版');
  for(const [i,catalogProject] of [project,undefined].entries()){
    mode='offline';
    await change({key:'offline'+i,catalogProject,showInfo:'tasks'});
    mode='restored'; // Service is reachable again, but the view has not refreshed yet.
    assert.equal(input().value,'保留原声');
    assert.equal(button('发送').disabled,true);
    fireEvent.keyDown(input(),{key:'Enter'});
    assert.equal(view.queryByRole('button',{name:'继续普通对话'}),null);
    assert.equal(asks.length,0);
    assert.equal(uploaded.length,0);
  }
  mode='absent';
  await change({key:'missing'});
  type('保留原声，不要改动作');
  assert.equal(button('发送').disabled,true);
  await click('发送');
  assert.equal(asks.length,0);
  mode='restored';
  await change({key:'recovered'});
  await view.findByLabelText('第 1 版');
  await click('发送');
  assert.deepEqual(asks[0].shortVideoRef,{revision:9,version:1});
  assert.deepEqual(uploaded,[image]);
});

test('a late video action cannot select a project that has already been left',async t=>{
  const pending=Promise.withResolvers();
  let delayed=false,reads=0;
  const {view,click,type,writes,change}=videoDraftPage(t,(name,args)=>{
    if(name==='projects'&&delayed){reads++;return pending.promise;}
    if(name==='project-action')return {state:{projectId:'video-project',focus:'work',revision:5}};
    if(name==='project-detail'&&args.projectId==='b')return {project:{id:'b',name:'另一个项目',sceneId:'general'}};
  });
  await view.findByLabelText('第 1 版');
  type('第 5 镜能否缩短一点？');
  await click('发送');
  delayed=true;
  await click('生成修改方案');
  assert.equal(reads,1);
  await change({key:'b',id:'b'});
  await act(async()=>pending.resolve({state:{projectId:'b',focus:'work',revision:4}}));
  assert.deepEqual(writes,[]);
});

test('a video draft remains protected while viewing tasks before the first workflow read',async t=>{
  const pending=Promise.withResolvers();
  const {button,type,click,change,workflow,asks}=videoDraftPage(t,name=>name==='short-video-state'?pending.promise:undefined);
  await change({showInfo:'tasks'});
  type('把动作放慢一点');
  assert.equal(button('发送').disabled,true);
  await click('发送');
  assert.equal(asks.length,0);
  await act(async()=>pending.resolve({workflow}));
  await click('发送');
  assert.deepEqual(asks[0].shortVideoRef,{revision:9,version:1});
});

test('a video draft returning to an earlier stage needs review, and a different cut needs confirmation',async t=>{
  const {workflow,type,paste,view,change,click,button,asks,uploaded,image}=videoDraftPage(t);
  await view.findByLabelText('第 1 版');
  type('这个镜头提亮一点。');
  paste();
  workflow.stage='shots';
  await change({key:'planning',showInfo:'info'});
  assert.equal(button('发送').disabled,true);
  await click('发送');
  assert.equal(asks.length,0);
  assert.equal(uploaded.length,0);
  workflow.stage='chat';
  workflow.currentVersion=2;
  workflow.revision++;
  workflow.versions.push({...workflow.versions[0],number:2});
  await change({key:'new-cut'});
  await view.findByLabelText('第 2 版');
  assert.equal(button('发送').disabled,true);
  await click('关联当前版本');
  await click('发送');
  assert.deepEqual(asks[0].shortVideoRef,{revision:10,version:2});
  assert.deepEqual(uploaded,[image]);
});

test('an ordinary project draft stays ordinary, and unresolved sends cannot silently cross into a video draft',async t=>{
  let video=false,retry=false;
  const {type,click,view,change,asks}=videoDraftPage(t,name=>{
    if(name==='short-video-state'&&!video)return {workflow:null};
    if(name==='ask'&&retry)throw Object.assign(Error('network'),{code:'network'});
  });
  await change({showInfo:'info'});
  type('普通自媒体项目');
  await click('发送');
  assert.equal(asks.length,1);
  assert.equal(asks[0].shortVideoRef,undefined);
  retry=true;
  type('另一条普通消息');
  await click('发送');
  assert.equal(asks.length,2);
  retry=false;
  video=true;
  await change({key:'video'});
  await view.findByLabelText('第 1 版');
  await click('发送');
  assert.equal(asks.length,2);
  assert.ok(view.getByText(/上次发送的短片关联状态不同/));
  type('新一轮审阅');
  await click('发送');
  assert.deepEqual(asks[2].shortVideoRef,{revision:9,version:1});
});

const imageOperationId='image-'+'5'.repeat(40);
function proposedImage(overrides={}){
  const imagePlan={version:1,provider:'spark',model:'minimax-h3-image',modelRevision:'m1',frame:'3:4',
    size:'1536x2048',width:1536,height:2048,analysisModel:'vision-demo',text:'调整柚子气泡水的背景',
    refs:[{name:'图一.png',path:'inputs/图一.png',sha256:'3'.repeat(64),role:'修改目标'},
      {name:'图二.png',id:'attachment-b',role:'参考图'}]};
  return {id:imageOperationId,projectId:'design-test',requestId:'request',kind:'tool',operation:'image_generate',
    phase:'confirmation',status:'awaiting_confirmation',...overrides,imagePlan:{...imagePlan,...overrides.imagePlan}};
}
function imageConversation(record,extra={}){
  const project={id:'design-test'};
  return React.createElement(ProjectConversationStream,{project,approvals:[record],online:true,filmReview:{state:{
    focus:'work',projectId:project.id,revision:12}},messages:[{id:'request',input:'画一张海报',text:'请确认',status:'completed',createdAt:1}],...extra});
}

test('project image plans and finished cards show the saved tier and exact native pixels, without guessing a legacy tier',()=>{
  const record=proposedImage({imagePlan:{quality:'1K',size:'960x1280',width:960,height:1280,refs:[]}});
  const view=render(imageConversation(record));
  const label=()=>view.container.querySelector('.wb-image-plan').textContent;
  assert.match(label(),/3:4 · 1K · 960 × 1280/);
  view.rerender(imageConversation({...record,status:'completed',phase:'completed'}));
  assert.match(label(),/3:4 · 1K · 960 × 1280/);
  view.rerender(imageConversation(proposedImage({imagePlan:{quality:'2K',refs:[]}})));
  assert.match(label(),/3:4 · 2K · 1536 × 2048/);
  view.rerender(imageConversation(proposedImage({imagePlan:{refs:[]}})));
  assert.match(label(),/3:4 · 1536 × 2048/);
});

test('project image confirmation previews the selected sources locally and sends exactly one explicitly authorized action',async t=>{
  const requests=[],previews=[],deferred=Promise.withResolvers();
  const state={focus:'work',projectId:'design-test',revision:12};
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='project-media-preview'||name==='project-chat-image-preview'){
      previews.push([name,body]);
      return new Blob(['synthetic'],{type:'image/png'});
    }
    if(name==='projects')return deferred.promise;
    assert.equal(name,'project-image-action');
    requests.push(body);
    return {ok:true,operationId:imageOperationId};
  });
  const drafts=new Map(),screen=()=>imageConversation(proposedImage(),{cardDrafts:drafts});
  const view=render(screen());
  const card=await view.findByRole('region',{name:'Spark 图片生成'});
  assert.match(card.textContent,/待确认生成.*MiniMax H3.*1536 × 2048.*柚子气泡水.*修改目标.*参考图.*vision-demo/);
  await waitFor(()=>assert.equal(previews.length,2));
  assert.deepEqual(previews[0][1],{projectId:state.projectId,path:'inputs/图一.png',expectedSha256:'3'.repeat(64)});
  assert.deepEqual(previews[1][1],{projectId:state.projectId,id:'attachment-b'});
  assert.equal(requests.length,0);
  fireEvent.click(view.getByRole('checkbox',{name:'成图审阅'}));
  const submit=view.getByRole('button',{name:'确认分析并生成'});
  fireEvent.click(submit);
  fireEvent.click(submit);
  assert.equal(requests.length,0);
  await act(async()=>deferred.resolve({state}));
  assert.equal(requests.length,1);
  const {actionId,...rest}=requests[0];
  assert.ok(actionId);
  assert.deepEqual(rest,{action:'confirm',operationId:imageOperationId,modelRevision:'m1',expectedProject:state,
    allowVision:true,allowReview:false,allowGeneration:true});
  assert.ok(submit.disabled);
  view.unmount();
  const again=render(screen());
  assert.ok(again.getByRole('button',{name:'确认分析并生成'}).disabled);
  assert.equal(requests.length,1);
});

test('a project switch during image preflight cannot select the old project or submit a job',async t=>{
  const deferred=Promise.withResolvers(),calls=[];
  t.mock.method(api,'call',async name=>{calls.push(name);return deferred.promise;});
  const record=proposedImage({imagePlan:{refs:[],provider:'ark'}});
  const view=render(imageConversation(record));
  assert.match(view.container.textContent,/Seedream 5.5.*火山方舟云端/);
  fireEvent.click(view.getByText('确认分析并生成'));
  view.rerender(imageConversation(record,{project:{id:'other'}}));
  await act(async()=>deferred.resolve({state:{focus:'work',projectId:record.projectId,revision:12}}));
  assert.deepEqual(calls,['projects']);
  assert.equal(view.queryByText('确认分析并生成'),null);
});

test('project text-only retries after a lost answer reuse the same action and do not authorize image analysis',async t=>{
  const requests=[],state={focus:'work',projectId:'design-test',revision:12};
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='projects')return {state};
    assert.equal(name,'project-image-action');
    requests.push(body);
    if(requests.length===1)throw Error('network');
    return {ok:true,operationId:imageOperationId};
  });
  const view=render(imageConversation(proposedImage({imagePlan:{refs:[],provider:'ark'}}),{cardDrafts:new Map()}));
  await act(async()=>fireEvent.click(view.getByText('确认分析并生成')));
  assert.equal(requests.length,1);
  assert.equal(requests[0].allowVision,false);
  assert.equal(requests[0].allowReview,true);
  await act(async()=>fireEvent.click(view.getByText('确认分析并生成')));
  assert.deepEqual(requests[0],requests[1]);
});

for(const delivered of [true,false]){
  test('reviewed image '+(delivered?'delivery':'operation')+' offers one two-stage repair and keeps the prior version',async t=>{
    const requests=[],state={focus:'work',projectId:'design-test',revision:12};
    const record=proposedImage({status:'completed',phase:'committed',
      imagePlan:{refs:[],provider:'ark',allowReview:true,canRepair:true,prompts:['柚子与绿叶']},
      visualReview:{status:'uncertain',model:'vision-test',issues:['无法辨认品牌字样'],suggestion:'加大字号'}});
    const deliveries=delivered?[{id:'asset',projectId:state.projectId,title:'成图.png',kind:'image',status:'ready',
      version:'abc',source:{type:'operation',operationId:record.id},capabilities:{},createdAt:10}]:[];
    t.mock.method(api,'call',async(name,body)=>{
      if(name==='projects')return {state};
      assert.equal(name,'project-image-action');
      requests.push(body);
      return {ok:true,operationId:'image-repair'};
    });
    const view=render(imageConversation(record,{deliveries}));
    assert.match(view.container.textContent,/Seedream 5.5.*柚子与绿叶.*无法判断.*无法辨认品牌字样.*加大字号/);
    assert.equal(view.getAllByText('按建议再改一版').length,1);
    fireEvent.click(view.getByText('按建议再改一版'));
    assert.equal(requests.length,0);
    const group=within(view.getByRole('group',{name:'确认修改本图'}));
    fireEvent.click(group.getByRole('checkbox',{name:'成图审阅'}));
    await act(async()=>fireEvent.click(group.getByText('确认修改并生成')));
    assert.equal(requests.length,1);
    assert.equal(requests[0].action,'repair');
    assert.equal(requests[0].operationId,record.id);
    assert.equal(requests[0].allowReview,false);
    assert.equal(requests[0].allowVision,true);
    assert.equal(requests[0].allowGeneration,true);
    view.rerender(imageConversation({...record,imagePlan:{...record.imagePlan,canRepair:false,repairId:'image-repair'}},{deliveries}));
    assert.ok(view.getByText('已提交修改，原图保留。'));
    assert.equal(view.queryByText('按建议再改一版'),null);
  });
}

test('project image recovery cannot grant fresh generation, and only a retryable failed plan can be reconfirmed',async t=>{
  const requests=[],state={focus:'work',projectId:'design-test',revision:12};
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='projects')return {state};
    assert.equal(name,'project-image-action');
    requests.push(body);
    return {ok:true,operationId:imageOperationId};
  });
  const old=proposedImage({status:'unknown',phase:'generating',imagePlan:{canRecover:true,refs:[]}});
  const view=render(imageConversation(old));
  assert.equal(view.queryByText('确认分析并生成'),null);
  assert.match(view.container.textContent,/原授权未覆盖本次审阅，取回后请人工核对/);
  await act(async()=>fireEvent.click(view.getByText('仅取回原结果')));
  assert.equal(requests.length,1);
  const {actionId,...lookup}=requests[0];
  assert.deepEqual(lookup,{action:'recover',operationId:old.id,expectedProject:state});
  const failed=proposedImage({status:'failed',phase:'planning',imagePlan:{refs:[],canRetry:false}});
  view.rerender(imageConversation(failed));
  assert.equal(view.queryByText('重新分析并生成'),null);
  view.rerender(imageConversation({...failed,imagePlan:{...failed.imagePlan,canRetry:true}}));
  await act(async()=>fireEvent.click(view.getByText('重新分析并生成')));
  assert.equal(requests.length,2);
  assert.notEqual(requests[1].actionId,actionId);
  assert.equal(requests[1].action,'confirm');
  assert.equal(requests[1].allowGeneration,true);
  assert.equal(requests[1].allowVision,false);
});

for(const scenario of ['switch','review-toggle','recover-switch']){
  test('project image retry after a disconnected request needs another click and rechecks '+scenario,async t=>{
    const lookup=scenario==='recover-switch',drafts=new Map(),sent=[];
    const record=proposedImage({status:lookup?'pending':'awaiting_confirmation',
      phase:lookup?'generating':'confirmation',imagePlan:{refs:[],canRecover:lookup}});
    let revision=12;
    t.mock.method(api,'call',async(name,body)=>{
      if(name==='projects')return {state:{focus:'work',projectId:record.projectId,revision}};
      assert.equal(name,'project-image-action');
      sent.push(body);
      if(sent.length===1)throw Error('network');
      return {ok:true,operationId:record.id};
    });
    const page=()=>imageConversation(record,{cardDrafts:drafts});
    const view=render(page());
    const click=()=>act(async()=>fireEvent.click(view.getByText(lookup?'仅取回原结果':'确认分析并生成')));
    await click();
    assert.ok(view.getByRole('alert'));
    if(scenario==='review-toggle'){
      fireEvent.click(view.getByRole('checkbox',{name:'成图审阅'}));
    }else{
      view.rerender(imageConversation(record,{project:{id:'other'},cardDrafts:drafts}));
      revision+=2;
      view.rerender(page());
    }
    assert.equal(sent.length,1);
    await click();
    assert.equal(sent.length,2);
    const [first,next]=sent;
    assert.equal(next.expectedProject.revision,revision);
    assert.equal(next.operationId,first.operationId);
    assert.equal(next.expectedProject.projectId,record.projectId);
    if(scenario==='review-toggle'){
      assert.equal(next.allowReview,false);
      assert.notEqual(next.actionId,first.actionId);
    }else assert.equal(next.actionId,first.actionId);
    if(lookup)assert.deepEqual(Object.keys(next).sort(),['action','actionId','expectedProject','operationId']);
    assert.equal(view.queryByRole('alert'),null);
  });
}

function archeryImagePlan(overrides={}){
  return proposedImage({status:'failed',phase:'preparing',error:'unsupported_spark_image_size',...overrides,
    imagePlan:{planRevision:'p1',method:'redraw',draft:true,text:'参考上传的精灵改成射箭的动作',
      refs:[{id:'elf',name:'透明人物.png',role:'修改目标',width:567,height:800}],
      quality:'1K',size:'960x1280',width:960,height:1280,sizes:['960x1280','1536x2048'],
      editSizes:[],redrawSizes:['960x1280','1536x2048'],reason:'请核对角色参考方式。',...overrides.imagePlan}});
}
function mockDraftActions(t,options={}){
  const actions=[],previews=[],state={focus:'work',projectId:'design-test',revision:12};
  const drafts=new Map();
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='project-chat-image-preview'||name==='project-media-preview'){
      previews.push(body);
      return new Blob(['synthetic'],{type:'image/png'});
    }
    if(name==='projects')return options.projects?options.projects():{state};
    assert.equal(name,'project-image-action');
    actions.push(body);
    if(options.submit)return options.submit(body,actions.length);
    return {ok:true,operationId:imageOperationId};
  });
  const page=(record,extra={})=>imageConversation(record,{cardDrafts:drafts,...extra});
  return {actions,previews,page,state};
}
const clickImageButton=(view,name)=>act(async()=>fireEvent.click(view.getByRole('button',{name})));
const redrawReady=(fields={})=>archeryImagePlan({status:'awaiting_confirmation',phase:'confirmation',error:undefined,
  imagePlan:{draft:false,planRevision:'p2',description:'精灵，身着绿色轻甲。',prompts:['绿甲精灵侧身拉弓瞄准。'],...fields}});

const poseDraft=(changes={})=>redrawReady({method:'reference',poseChange:true,description:undefined,prompts:undefined,
  text:'让精灵蹲下瞄准',referenceSizes:['960x1280'],sizes:['960x1280'],reason:undefined,
  referenceChoice:'original',referenceChoices:[{id:'original',name:'原始角色图'},{id:'current',name:'当前成图'}],
  roles:['角色外观'],...changes});

for(const [code,hint] of [
  ['image_reference_directory_unverified',/原项目目录.*磁盘.*原位置/],
  ['image_reference_history_unverified',/来源或授权.*原会话.*引用记录/],
  ['image_reference_file_changed',/图片已缺失或发生变化.*恢复原文件/],
]){
  test('project image reference failure is actionable before planning, on a retained draft and at confirmation: '+code,async t=>{
    const {actions,previews,page}=mockDraftActions(t,{submit:()=>{throw Object.assign(Error('unavailable'),{code});}});
    const failed={...proposedImage(),phase:'preparing',status:'failed',error:code};
    delete failed.imagePlan;
    const view=render(page(failed));
    assert.ok(view.getByText('参考图待核对'));
    assert.ok(view.getByText(hint));
    assert.equal(view.queryByText('确认分析并生成'),null);
    assert.deepEqual(previews,[]);
    view.rerender(page(archeryImagePlan({error:{code},imagePlan:{reason:'旧错误提示',modelRevision:undefined}})));
    assert.equal(view.getAllByText(hint).length,1);
    assert.doesNotMatch(view.container.textContent,/旧错误提示|上传其他图片|重新上传/);
    assert.ok(view.getByRole('button',{name:'重新检查'}));
    assert.deepEqual(actions,[]);
    view.rerender(page(poseDraft()));
    await clickImageButton(view,'确认分析并生成');
    assert.match(view.getByRole('alert').textContent,hint);
    assert.deepEqual(actions.map(a=>a.action),['confirm']);
  });
}

test('project image reference failure from a legacy preflight offers a neutral next step without replaying or mutating it',async t=>{
  const {actions,previews,page}=mockDraftActions(t);
  const failed=Object.freeze({...proposedImage(),tool:'image_generate',phase:'preparing',status:'failed',
    imagePlan:undefined,error:'image_reference_changed'});
  const view=render(page(failed));
  assert.ok(view.getByText(/旧记录.*原对话.*重新发送需求/));
  assert.doesNotMatch(view.container.textContent,/缺失|发生变化|重新上传|恢复原文件/);
  assert.equal(view.queryByText('确认分析并生成'),null);
  for(const patch of [{phase:undefined},{phase:'generating'},{generation:{taskId:'mock-job'}},{generation:{requestId:'mock-request'}},
    {receipt:{id:'existing'}},{hasImageSubmission:true},{imagePlan:proposedImage({imagePlan:{refs:[]}}).imagePlan}]){
    view.rerender(page({...failed,...patch}));
    assert.doesNotMatch(view.container.textContent,/重新发送需求/);
  }
  assert.deepEqual(actions,[]);
  assert.deepEqual(previews,[]);
});

test('project image reference failure remains understandable in related tasks without an active conversation',async t=>{
  const project={id:'design-test',name:'临时项目'};
  const failed={id:imageOperationId,createdAt:1,status:'failed',error:'image_reference_directory_unverified'};
  const legacy={id:'legacy',createdAt:2,status:'failed',phase:'preparing',error:'image_reference_changed'};
  const changed={...legacy,id:'changed',error:'image_reference_file_changed'};
  t.mock.method(api,'events',async()=>{});
  t.mock.method(api,'call',async name=>{
    if(name==='project-detail')return {project,summary:{imageGenerations:[failed,legacy,changed]},tasks:[]};
    if(name==='snapshot')return {messages:[],approvals:[],cursor:{seq:1}};
    if(name==='model-settings')return {providers:[]};
    throw Error(name);
  });
  const view=render(React.createElement(ProjectPage,{id:project.id,showInfo:'tasks'}));
  await view.findByText(/旧记录.*原对话.*重新发送需求/);
  assert.equal(view.getAllByText('参考图待核对').length,3);
  assert.ok(view.getByText(/原项目目录.*原磁盘/));
  assert.ok(view.getByText(/图片已缺失或发生变化.*恢复原文件/));
  assert.doesNotMatch(view.container.querySelector('[data-operation-id="legacy"]').textContent,/缺失|发生变化|恢复原文件/);
  assert.doesNotMatch(view.container.textContent,/重新上传|重新选择版本/);
});

test('project image pose switch only requests new bindings and previews the new version before confirmation',async t=>{
  const {actions,previews,page,state}=mockDraftActions(t);
  const view=render(page(poseDraft()));
  const source=()=>view.getByRole('combobox',{name:'本轮用图'});
  const role=()=>view.getByRole('combobox',{name:'图 1 用途'});
  assert.equal(source().value,'original');
  assert.equal(role().value,'角色外观');
  assert.match(view.container.textContent,/透明人物.png.*重新设计身体姿势和动作.*不沿用旧姿势/);
  await waitFor(()=>assert.deepEqual(previews,[{projectId:state.projectId,id:'elf'}]));
  await act(async()=>fireEvent.change(source(),{target:{value:'current'}}));
  const {actionId,...switchBody}=actions[0];
  assert.ok(actionId);
  assert.deepEqual(switchBody,{action:'configure',operationId:imageOperationId,planRevision:'p2',
    expectedProject:state,referenceChoice:'current'});
  assert.ok(source().disabled&&role().disabled&&view.getByRole('button',{name:'确认分析并生成'}).disabled);
  const sha256='5'.repeat(64);
  view.rerender(page(poseDraft({planRevision:'p3',referenceChoice:'current',
    refs:[{path:'生成/返工.png',name:'返工.png',width:960,height:1280,sha256}]})));
  await waitFor(()=>assert.deepEqual(previews[1],{projectId:state.projectId,path:'生成/返工.png',expectedSha256:sha256}));
  assert.equal(actions.length,1);
  assert.equal(source().value,'current');
  assert.doesNotMatch(view.container.textContent,/透明人物.png/);
  await clickImageButton(view,'确认分析并生成');
  assert.equal(actions.length,2);
  assert.equal(actions[1].planRevision,'p3');
  assert.ok(actions[1].allowGeneration&&actions[1].allowVision);
});

test('project image multiple original characters wait for an explicit source without reading or confirming a stale selection',async t=>{
  const {actions,previews,page}=mockDraftActions(t);
  const view=render(page(poseDraft({draft:true,needsReferenceChoice:true,referenceChoice:undefined,
    referenceChoices:[{id:'original-1',name:'原始图 1 · 角色外观'},{id:'original-2',name:'原始图 2 · 角色外观'}]})));
  const source=view.getByRole('combobox',{name:'本轮用图'});
  assert.equal(source.value,'');
  assert.ok(view.getByRole('option',{name:'请选择本轮用图'}).disabled);
  assert.equal(view.queryByRole('combobox',{name:'图 1 用途'}),null);
  assert.equal(view.queryByText('重新检查'),null);
  assert.equal(view.queryByText('确认分析并生成'),null);
  await clickImageButton(view,'撤销草稿');
  assert.ok(source.disabled);
  await clickImageButton(view,'保留草稿');
  await act(async()=>fireEvent.change(source,{target:{value:'original-2'}}));
  assert.equal(actions.length,1);
  assert.equal(actions[0].referenceChoice,'original-2');
  assert.equal(actions[0].action,'configure');
  assert.equal(actions[0].allowVision,undefined);
  assert.deepEqual(previews,[]);
});

test('project image roles update in source order, invalidate the approval, and remain legible without loading historical previews',async t=>{
  const {actions,previews,page}=mockDraftActions(t);
  const refs=['精灵','姿势','水彩','布景'].map((name,i)=>({id:'input-'+i,name:name+'.png'}));
  const view=render(page(poseDraft({refs,roles:['角色外观','参考图','参考图','构图']})));
  await waitFor(()=>assert.deepEqual(previews.map(p=>p.id),refs.map(r=>r.id)));
  const role=n=>view.getByRole('combobox',{name:'图 '+n+' 用途'});
  fireEvent.change(role(3),{target:{value:'风格'}});
  fireEvent.change(role(2),{target:{value:'动作'}});
  assert.equal(view.queryByText('确认分析并生成'),null);
  assert.ok(view.getByRole('combobox',{name:'本轮用图'}).disabled);
  assert.deepEqual(actions,[]);
  await clickImageButton(view,'更新方案');
  const roles=['角色外观','动作','风格','构图'];
  assert.deepEqual(actions[0].roles,roles);
  assert.equal(actions[0].action,'configure');
  assert.equal(actions[0].allowGeneration,undefined);
  assert.equal(actions[0].allowVision,undefined);
  const completed=poseDraft({refs,roles,planRevision:'p3'});
  view.rerender(page({...completed,status:'completed',phase:'committed'}));
  assert.ok(view.getByText(/原始角色图/));
  fireEvent.click(view.getByText('查看本轮用图与用途'));
  assert.match(view.container.textContent,/图 1 · 角色外观 · 精灵.png.*图 2 · 动作 · 姿势.png.*图 3 · 风格 · 水彩.png.*图 4 · 构图 · 布景.png/);
  assert.equal(previews.length,4);
  assert.equal(actions.length,1);
});

test('project image switching sources cannot authorize or configure after the user leaves the project',async t=>{
  const deferred=Promise.withResolvers();
  const {actions,page,state}=mockDraftActions(t,{projects:()=>deferred.promise});
  const record=poseDraft(),view=render(page(record));
  fireEvent.change(view.getByRole('combobox',{name:'本轮用图'}),{target:{value:'current'}});
  view.rerender(page(record,{project:{id:'second'}}));
  await act(async()=>deferred.resolve({state}));
  assert.deepEqual(actions,[]);
  assert.equal(view.queryByText('确认分析并生成'),null);
});

function downloadCard(download,overrides={}){
  return proposedImage({status:'pending',phase:'generating',generation:{provider:'spark',status:'downloading'},
    ...overrides,imagePlan:{refs:[],download,...overrides.imagePlan}});
}

test('project image downloads update byte progress without authorizing retrieval or claiming a saved file',async t=>{
  const {page,previews,actions}=mockDraftActions(t);
  const progress={state:'downloading',attempt:0,downloadedBytes:512,totalBytes:2048,bytesPerSecond:1024};
  const view=render(page(downloadCard(progress,{status:'running'})));
  const bar=()=>view.queryByRole('progressbar',{name:'图片下载进度'});
  const text=()=>view.container.textContent;
  assert.match(text(),/正在下载.*生成已完成.*25% · 512 B \/ 2 KB · 1 KB\/s/);
  assert.doesNotMatch(text(),/自动重试|已保存/);
  assert.equal(bar().value,512);
  assert.equal(bar().max,2048);
  const show=(changes,overrides)=>view.rerender(page(downloadCard({...progress,...changes},overrides)));
  show({downloadedBytes:2047,bytesPerSecond:0});
  assert.equal(bar().value,2047);
  assert.match(text(),/99%.*0 B\/s/);
  show({totalBytes:0,bytesPerSecond:undefined});
  assert.equal(bar(),null);
  assert.match(text(),/512 B/);
  assert.doesNotMatch(text(),/%|B\/s/);
  show({downloadedBytes:2049,attempt:4,bytesPerSecond:-1},{imagePlan:{canRecover:true}});
  assert.equal(bar(),null);
  assert.doesNotMatch(text(),/%|B\/s|自动重试|仅取回原结果/);
  show({downloadedBytes:2048});
  assert.match(text(),/100%/);
  assert.doesNotMatch(text(),/已保存/);
  show({},{phase:'reviewing',status:'running'});
  assert.match(text(),/正在审图/);
  assert.equal(bar(),null);
  show({},{phase:'completed',status:'completed'});
  assert.equal(view.container.querySelector('.wb-image-download'),null);
  assert.doesNotMatch(text(),/正在下载|仅取回原结果/);
  assert.deepEqual([previews,actions],[[],[]]);
});

test('project image downloads distinguish transient causes and do not guess a legacy failure',async t=>{
  const {page,actions}=mockDraftActions(t);
  const view=render(page(downloadCard(undefined,{error:'spark_api_unavailable',imagePlan:{canRecover:true}})));
  const text=()=>view.container.textContent;
  assert.match(text(),/下载暂停.*生成已完成.*仅取回原结果.*具体原因尚未确认/);
  assert.doesNotMatch(text(),/自动重试|Tailscale|连接超时|网络中断/);
  for(const [reason,label] of [
    ['spark_image_download_timeout',/读取图片数据超时/],
    ['spark_image_connect_timeout',/连接.*超时/],
    ['spark_image_network_interrupted',/中断|断开/],
    ['spark_image_service_unavailable',/服务.*(?:异常|暂时|不可用)/],
    ['spark_image_status_unavailable',/暂时无法查询 Spark 原任务/],
    ['spark_image_download_pending',/具体原因尚未确认/],
    ['UNTRUSTED-DIAGNOSTIC',/请核对原任务/],
  ]){
    view.rerender(page(downloadCard({state:'retrying',attempt:2,reason,downloadedBytes:128,totalBytes:256,bytesPerSecond:1024},
      {imagePlan:{canRecover:true}})));
    assert.match(text(),/等待自动重试.*自动重试 2\/3.*50%/);
    assert.match(text(),label,reason);
    assert.doesNotMatch(text(),/仅取回原结果|B\/s|UNTRUSTED-DIAGNOSTIC/);
  }
  view.rerender(page(downloadCard(undefined,{generation:{provider:'spark',status:'queued'}})));
  assert.doesNotMatch(text(),/生成已完成|正在下载|自动重试/);
  view.rerender(page(downloadCard({state:'manual',attempt:1,reason:'spark_image_output_mismatch'},
    {status:'unknown',imagePlan:{canRecover:true}}),{messages:[{id:'new',input:'继续查看',status:'completed'}]}));
  assert.match(text(),/下载暂停.*仅取回原结果.*图片文件与原任务回执不符/);
  assert.deepEqual(actions,[]);
});

test('project image download exhaustion requires a fresh click on the original task, even after remount',async t=>{
  const deferred=Promise.withResolvers();
  const {page,state,actions,previews}=mockDraftActions(t,{submit:()=>deferred.promise});
  const transfer={state:'manual',attempt:3,reason:'spark_image_download_pending'};
  const view=render(page(downloadCard(transfer)));
  assert.equal(view.queryByText('仅取回原结果'),null);
  const pending=downloadCard(transfer,{status:'interrupted',imagePlan:{canRecover:true,allowReview:true}});
  view.rerender(page(pending));
  view.rerender(page(pending,{project:{id:'other'}}));
  assert.equal(view.queryByText('仅取回原结果'),null);
  view.rerender(page(pending));
  assert.match(view.container.textContent,/已自动重试 3\/3.*仅取回原结果.*原审阅授权仍有效/);
  assert.deepEqual(actions,[]);
  await clickImageButton(view,'仅取回原结果');
  const button=view.getByText('仅取回原结果');
  assert.equal(button.disabled,true);
  fireEvent.click(button);
  await act(async()=>deferred.resolve({ok:true,operationId:imageOperationId}));
  assert.equal(button.disabled,true);
  fireEvent.click(button);
  view.rerender(page(downloadCard({state:'downloading',attempt:3},{status:'running'})));
  assert.equal(view.queryByText('仅取回原结果'),null);
  assert.match(view.container.textContent,/正在下载.*已自动重试 3\/3/);
  assert.equal(actions.length,1);
  const {actionId,...lookup}=actions[0];
  assert.ok(actionId);
  assert.deepEqual(lookup,{action:'recover',operationId:imageOperationId,expectedProject:state});
  assert.deepEqual(previews,[]);
  view.rerender(page({...pending,finishedAt:42}));
  await clickImageButton(view,'仅取回原结果');
  assert.equal(actions.length,2);
  assert.notEqual(actions[1].actionId,actionId);
  assert.equal(actions[1].operationId,imageOperationId);
  assert.equal(actions[1].action,'recover');
});

test('project image download updates reach the conversation and related tasks without replaying an old snapshot',async t=>{
  const project={id:'design-test',name:'测试项目'};
  const state={focus:'work',projectId:project.id,revision:12};
  const initial=downloadCard({state:'manual',attempt:3},{finishedAt:1,imagePlan:{canRecover:true}});
  let current=downloadCard({state:'downloading',attempt:1,downloadedBytes:25,totalBytes:100},{status:'running'});
  let notify;
  const actions=[];
  t.mock.method(api,'events',async (_cursor,onEvent)=>{notify=onEvent;});
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='project-detail')return {project,summary:{imageGenerations:[initial]},tasks:[]};
    if(name==='snapshot')return {messages:[{id:'request',input:'画一张海报',status:'completed'}],
      approvals:[current],projects:{state},cursor:{seq:1}};
    if(name==='model-settings')return {providers:[]};
    if(name==='projects')return {state};
    if(name==='project-image-action'){
      actions.push(body);
      current={...initial,finishedAt:2};
      return {ok:true,operationId:imageOperationId};
    }
    throw Error(name);
  });
  const page=showInfo=>React.createElement(ProjectPage,{id:project.id,showInfo});
  const view=render(page(false));
  assert.equal((await view.findByRole('progressbar',{name:'图片下载进度'})).value,25);
  view.rerender(page('tasks'));
  const pane=within(view.getByRole('region',{name:'最近图片生成'}));
  assert.equal(pane.queryByText('仅取回原结果'),null);
  current=downloadCard({state:'retrying',attempt:2,downloadedBytes:55,totalBytes:100});
  notify({type:'operation.updated'});
  await pane.findByText('等待自动重试');
  assert.equal(pane.getByRole('progressbar',{name:'图片下载进度'}).value,55);
  current=initial;
  notify({type:'operation.updated'});
  await pane.findByText('仅取回原结果');
  view.rerender(page(false));
  assert.deepEqual(actions,[]);
  await clickImageButton(view,'仅取回原结果');
  assert.equal(actions.length,1);
  assert.equal(actions[0].action,'recover');
  assert.equal(view.getByText('仅取回原结果').disabled,false);
  current=downloadCard(undefined,{phase:'reviewing',status:'running'});
  notify({type:'operation.updated'});
  await view.findByText('正在审图');
  assert.equal(view.queryByText('仅取回原结果'),null);
  assert.equal(actions.length,1);
});

test('project image manual retrieval discloses conditional review and cannot grant new permissions',async t=>{
  const {actions,previews,page,state}=mockDraftActions(t);
  const record=poseDraft({allowReview:true,allowVision:true,canRecover:true});
  const pending={...record,status:'pending',phase:'generating'};
  const view=render(page({...pending,imagePlan:{...record.imagePlan,allowVision:false}}));
  assert.match(view.container.textContent,/原授权未覆盖本次审阅，取回后请人工核对/);
  view.rerender(page(pending));
  assert.match(view.container.textContent,/原审阅授权仍有效.*成图和引用图的压缩预览发给vision-demo.*云端服务.*授权失效时请人工核对/);
  assert.equal(view.queryByRole('checkbox',{name:'成图审阅'}),null);
  assert.equal(view.queryByText('确认分析并生成'),null);
  assert.deepEqual(previews,[]);
  await clickImageButton(view,'仅取回原结果');
  const {actionId,...lookup}=actions[0];
  assert.ok(actionId);
  assert.deepEqual(lookup,{action:'recover',operationId:imageOperationId,expectedProject:state});
});

test('project image draft authorizes description and text-only redraw separately without resending the source',async t=>{
  const {actions,previews,page,state}=mockDraftActions(t);
  const source=archeryImagePlan({imagePlan:{sameImage:true}});
  const view=render(page(source));
  const card=await view.findByRole('region',{name:'Spark 图片生成'});
  assert.match(card.textContent,/待完善方案.*MiniMax H3 Image.*按描述重绘.*3:4 · 1K · 960 × 1280.*射箭.*透明人物.png.*567 × 800.*与原图内容相同/);
  assert.match(card.textContent,/可能不同.*透明背景.*原图不会发给生成模型.*项目对话中上传其他图片/);
  assert.match(card.textContent,/压缩预览发给vision-demo.*核对后再确认生成/);
  assert.doesNotMatch(card.textContent,/提示词和引用图发往|确认分析并生成|确认按描述生成/);
  assert.ok(card.querySelector('details pre').textContent.includes('unsupported_spark_image_size'));
  await waitFor(()=>assert.deepEqual(previews,[{projectId:'design-test',id:'elf'}]));
  const methods=view.getByRole('combobox',{name:'生成方式'});
  assert.equal(methods.querySelector('option[value=edit]').disabled,true);
  assert.equal(methods.value,'redraw');
  assert.equal(actions.length,0);
  await clickImageButton(view,'授权看图并提取描述');
  const {actionId,...attested}=actions[0];
  assert.ok(actionId);
  assert.deepEqual(attested,{action:'describe',planRevision:'p1',modelRevision:'m1',operationId:imageOperationId,
    expectedProject:state,allowVision:true});
  assert.ok(view.getByRole('button',{name:'授权看图并提取描述'}).disabled);
  assert.equal(view.queryByText('确认按描述生成'),null);
  view.rerender(page(redrawReady()));
  assert.equal(actions.length,1);
  assert.equal(view.queryByText('授权看图并提取描述'),null);
  assert.match(card.textContent,/精灵，身着绿色轻甲。.*绿甲精灵侧身拉弓瞄准。.*原图不参与生成/);
  assert.doesNotMatch(card.textContent,/成图和引用图|确认分析并生成/);
  fireEvent.click(view.getByRole('checkbox',{name:'成图审阅'}));
  await clickImageButton(view,'确认按描述生成');
  assert.equal(actions.length,2);
  const {actionId:second,...generation}=actions[1];
  assert.notEqual(second,actionId);
  assert.deepEqual(generation,{action:'confirm',operationId:imageOperationId,expectedProject:state,
    modelRevision:'m1',planRevision:'p2',allowGeneration:true,allowVision:false,allowReview:false});
  assert.ok(view.getByRole('button',{name:'确认按描述生成'}).disabled);
});

test('project image draft outlives truncated history and its old approval note cannot mask later failures',async t=>{
  const {actions,page}=mockDraftActions(t);
  const view=render(page(archeryImagePlan(),{messages:[{id:'later',input:'继续讨论',status:'completed',text:'好的。'}]}));
  assert.equal(view.getAllByRole('button',{name:'授权看图并提取描述'}).length,1);
  view.rerender(page({...redrawReady(),status:'unknown',phase:'generating',error:'image_recovery_requires_review'}));
  assert.equal(view.queryByText('请核对角色参考方式。'),null);
  assert.ok(view.getByText(/上次操作已中断/));
  assert.equal(view.queryByText('确认按描述生成'),null);
  assert.deepEqual(actions,[]);
});

test('project image draft changing size and action hides obsolete prompts and waits for a fresh analysis',async t=>{
  const {actions,page}=mockDraftActions(t);
  const view=render(page(redrawReady()));
  const menu=view.getByRole('combobox',{name:'原生画幅'});
  assert.deepEqual([...menu.options].map(o=>o.value),['960x1280','1536x2048']);
  await clickImageButton(view,'修改需求');
  fireEvent.change(view.getByLabelText('完整创作要求'),{target:{value:'精灵侧身射箭，神情放松'}});
  fireEvent.change(menu,{target:{value:'1536x2048'}});
  assert.equal(view.queryByText('确认按描述生成'),null);
  assert.equal(view.queryByText('绿甲精灵侧身拉弓瞄准。'),null);
  assert.deepEqual(actions,[]);
  await clickImageButton(view,'更新方案');
  const {actionId,expectedProject,...payload}=actions[0];
  assert.ok(actionId);
  assert.equal(expectedProject.projectId,'design-test');
  assert.deepEqual(payload,{action:'configure',operationId:imageOperationId,planRevision:'p2',size:'1536x2048',text:'精灵侧身射箭，神情放松'});
  assert.equal(view.queryByText('确认按描述生成'),null);
  view.rerender(page(archeryImagePlan({imagePlan:{planRevision:'p3',text:payload.text,quality:'2K',size:payload.size}})));
  assert.equal(view.getByRole('combobox',{name:'原生画幅'}).value,payload.size);
  assert.match(view.container.textContent,/3:4 · 2K · 1536 × 2048.*精灵侧身射箭，神情放松/);
  await clickImageButton(view,'授权看图并提取描述');
  assert.equal(actions[1].planRevision,'p3');
  assert.ok(actions.every(a=>!Object.hasOwn(a,'allowGeneration')));
});

test('project image draft valid same-ratio replacement preserves the requested edit and supports a real edit or redraw',async t=>{
  const {actions,page}=mockDraftActions(t);
  const edit={method:'edit',draft:false,editSizes:['960x1280'],sizes:['960x1280'],description:undefined,
    prompts:undefined,refs:[{id:'elf2',name:'竖图.png',role:'修改目标',width:768,height:1024}]};
  const view=render(page(redrawReady(edit)));
  assert.match(view.container.textContent,/提示词和引用图发往已连接的 Spark.*原图修改.*射箭.*768 × 1024.*仅等比缩放/);
  const menu=view.getByRole('combobox',{name:'生成方式'});
  assert.equal(view.getByRole('combobox',{name:'原生画幅'}).options.length,1);
  fireEvent.change(menu,{target:{value:'redraw'}});
  assert.equal(view.getByRole('combobox',{name:'原生画幅'}).options.length,2);
  assert.equal(view.queryByText('确认分析并生成'),null);
  assert.equal(view.queryByText('授权看图并提取描述'),null);
  await clickImageButton(view,'更新方案');
  assert.equal(actions[0].action,'configure');
  assert.equal(actions[0].method,'redraw');
  assert.equal(actions[0].allowVision,undefined);
  assert.equal(actions[0].allowGeneration,undefined);
  view.rerender(page(redrawReady({...edit,planRevision:'p3'})));
  await clickImageButton(view,'确认分析并生成');
  assert.equal(actions[1].action,'confirm');
  assert.equal(actions[1].planRevision,'p3');
  assert.equal(actions[1].allowGeneration,true);
  assert.equal(actions[1].allowVision,true);
});

test('project image draft native reference lets the user verify background and choose an independent canvas before consent',async t=>{
  const {actions,page}=mockDraftActions(t);
  const direct={method:'auto',draft:false,sizes:['960x1280','2048x1152'],autoSizes:['960x1280','2048x1152'],
    referenceSizes:['960x1280','2048x1152'],description:undefined,prompts:undefined,reason:undefined};
  const view=render(page(redrawReady(direct)));
  assert.match(view.container.textContent,/智能判断.*透明区域按白底处理/);
  assert.doesNotMatch(view.container.textContent,/上传其他图片/);
  const menu=view.getByRole('combobox',{name:'生成方式'});
  const sizes=view.getByRole('combobox',{name:'原生画幅'});
  assert.equal(menu.value,'auto');
  assert.equal(view.getByRole('option',{name:'原图修改'}).disabled,true);
  assert.equal(view.getByRole('option',{name:'参考创作'}).disabled,false);
  assert.match(sizes.textContent,/16:9 · 2K · 2048 × 1152/);
  fireEvent.change(menu,{target:{value:'reference'}});
  fireEvent.change(sizes,{target:{value:'2048x1152'}});
  assert.equal(view.queryByText('确认分析并生成'),null);
  assert.equal(actions.length,0);
  await clickImageButton(view,'更新方案');
  assert.equal(actions[0].action,'configure');
  assert.equal(actions[0].method,'reference');
  assert.equal(actions[0].size,'2048x1152');
  assert.equal(actions[0].allowGeneration,undefined);
  view.rerender(page(redrawReady({...direct,method:'reference',size:'2048x1152',frame:'16:9',quality:'2K',planRevision:'p3'})));
  await clickImageButton(view,'确认分析并生成');
  assert.equal(actions[1].action,'confirm');
  assert.equal(actions[1].planRevision,'p3');
  assert.equal(actions[1].allowGeneration,true);
  assert.equal(actions[1].allowVision,true);
});

test('project image draft changing modes keeps the chosen size or waits for a supported size',async t=>{
  const {actions,page}=mockDraftActions(t);
  const view=render(page(redrawReady({editSizes:['960x1280']})));
  const menu=view.getByRole('combobox',{name:'生成方式'});
  const sizes=view.getByRole('combobox',{name:'原生画幅'});
  fireEvent.change(sizes,{target:{value:'1536x2048'}});
  fireEvent.change(menu,{target:{value:'edit'}});
  assert.equal(sizes.value,'');
  assert.equal(view.getByRole('button',{name:'更新方案'}).disabled,true);
  assert.equal(view.queryByText('确认按描述生成'),null);
  fireEvent.change(menu,{target:{value:'redraw'}});
  assert.equal(sizes.value,'1536x2048');
  await clickImageButton(view,'更新方案');
  assert.equal(actions.length,1);
  assert.equal(actions[0].size,'1536x2048');
  assert.equal(actions[0].allowVision,undefined);
  assert.equal(actions[0].allowGeneration,undefined);
});

test('project image draft a text-only proposal uses create sizes and cannot enable vision',async t=>{
  const {actions,previews,page}=mockDraftActions(t);
  const view=render(page(redrawReady({method:'create',refs:[],redrawSizes:[],description:undefined,prompts:undefined})));
  assert.equal(view.queryByRole('combobox',{name:'生成方式'}),null);
  assert.equal(view.getByRole('combobox',{name:'原生画幅'}).value,'960x1280');
  assert.equal(view.queryByText('授权看图并提取描述'),null);
  await clickImageButton(view,'修改需求');
  assert.equal(view.queryByText('确认分析并生成'),null);
  await clickImageButton(view,'收起编辑');
  await clickImageButton(view,'撤销草稿');
  assert.equal(view.queryByText('确认分析并生成'),null);
  await clickImageButton(view,'保留草稿');
  await clickImageButton(view,'确认分析并生成');
  assert.equal(actions.length,1);
  assert.equal(actions[0].allowVision,false);
  assert.equal(actions[0].allowGeneration,true);
  assert.deepEqual(previews,[]);
});

test('project image draft an ambiguous continuation always requires an explicit source choice',async t=>{
  const {actions,page}=mockDraftActions(t);
  const record=archeryImagePlan({imagePlan:{method:'choose',refs:[],size:undefined,modelRevision:undefined,
    choices:[{operationId:'first',text:'射箭',size:'960x1280'},{operationId:'second',text:'击剑',size:'1024x1024'}]}});
  const view=render(page(record));
  assert.ok(view.getByRole('group',{name:'选择要继续的图片任务'}));
  assert.equal(view.queryByRole('combobox'),null);
  assert.equal(view.queryByText('授权看图并提取描述'),null);
  assert.equal(view.queryByText('确认分析并生成'),null);
  assert.deepEqual(actions,[]);
  await clickImageButton(view,/2\. 击剑.*1:1 · 1K/);
  const {actionId,expectedProject,...payload}=actions[0];
  assert.ok(actionId&&expectedProject);
  assert.deepEqual(payload,{action:'choose',operationId:imageOperationId,planRevision:'p1',sourceId:'second'});
});

for(const action of ['configure','discard']){
  test('project image draft incomplete offline records allow only local recovery or discard '+action,async t=>{
    const {actions,page}=mockDraftActions(t);
    const record=archeryImagePlan({imagePlan:{size:undefined,modelRevision:undefined,sizes:[],redrawSizes:[]}});
    const view=render(page(record));
    assert.ok(view.getByRole('combobox',{name:'原生画幅'}).disabled);
    assert.equal(view.queryByText('授权看图并提取描述'),null);
    assert.equal(view.queryByText('确认按描述生成'),null);
    if(action==='discard'){
      await clickImageButton(view,'撤销草稿');
      assert.deepEqual(actions,[]);
      await clickImageButton(view,'确认撤销');
    }else await clickImageButton(view,'重新检查');
    const {actionId,expectedProject,...payload}=actions[0];
    assert.ok(actionId&&expectedProject);
    assert.deepEqual(payload,{action,planRevision:'p1',operationId:imageOperationId});
    assert.equal(actions.length,1);
  });
}

test('project image draft a revision update while checking the active project cancels the previous approval',async t=>{
  const deferred=Promise.withResolvers();
  const {actions,page,state}=mockDraftActions(t,{projects:()=>deferred.promise});
  const view=render(page(redrawReady()));
  const button=view.getByRole('button',{name:'确认按描述生成'});
  fireEvent.click(button);
  fireEvent.click(button);
  view.rerender(page(redrawReady({planRevision:'p3',description:'新角色',prompts:['新提示词']})));
  await act(async()=>deferred.resolve({state}));
  assert.deepEqual(actions,[]);
  assert.equal(view.queryByText('绿甲精灵侧身拉弓瞄准。'),null);
  await clickImageButton(view,'确认按描述生成');
  assert.equal(actions.length,1);
  assert.equal(actions[0].planRevision,'p3');
});

test('project image draft a dropped description reply does not authorize generation or trigger automatic retries on reopen',async t=>{
  const {actions,page,state}=mockDraftActions(t,{submit:(_,count)=>{
    if(count===1)throw Error('network');
    return {ok:true,operationId:imageOperationId};
  }});
  const record=archeryImagePlan();
  let view=render(page(record));
  await clickImageButton(view,'授权看图并提取描述');
  assert.ok(view.getByRole('alert'));
  view.unmount();
  state.revision+=2;
  view=render(page(record));
  assert.equal(actions.length,1);
  await clickImageButton(view,'授权看图并提取描述');
  assert.equal(actions[1].actionId,actions[0].actionId);
  assert.equal(actions[1].expectedProject.revision,state.revision);
  assert.equal(actions[1].allowGeneration,undefined);
  assert.equal(actions[1].allowVision,true);
  assert.equal(actions.length,2);
});

test('project image draft discard interrupts a pending description without a stale response reactivating generation',async t=>{
  const description=Promise.withResolvers();
  const {actions,page}=mockDraftActions(t,{submit:body=>body.action==='describe'?description.promise:{ok:true,operationId:body.operationId}});
  const view=render(page(archeryImagePlan()));
  await clickImageButton(view,'授权看图并提取描述');
  assert.equal(actions.length,1);
  assert.ok(view.getByText('正在提取角色描述…'));
  assert.ok(view.getByRole('button',{name:'授权看图并提取描述'}).disabled);
  await clickImageButton(view,'撤销草稿');
  await clickImageButton(view,'确认撤销');
  assert.deepEqual(actions.map(r=>r.action),['describe','discard']);
  assert.ok(actions.every(r=>r.allowGeneration===undefined));
  view.rerender(page(archeryImagePlan({status:'cancelled',phase:'cancelled',imagePlan:{reason:'草稿已撤销。',revoked:true,planRevision:'p3'}})));
  await act(async()=>description.reject(Error('image_plan_changed')));
  assert.equal(view.queryByText('授权看图并提取描述'),null);
  assert.equal(view.queryByText('确认按描述生成'),null);
  assert.equal(view.queryByRole('alert'),null);
  assert.equal(actions.length,2);
});

test('project image draft no confirmation is possible with a missing prompt, stale size, missing model, or disconnected project',async t=>{
  const {actions,page}=mockDraftActions(t);
  const view=render(page(redrawReady(),{online:false}));
  assert.ok(view.getByRole('button',{name:'确认按描述生成'}).disabled);
  for(const missing of [{prompts:[]},{description:' '},{redrawSizes:['1024x1024']},{sizes:[]},{refs:[]},{modelRevision:undefined},{size:undefined}]){
    view.rerender(page(redrawReady(missing)));
    assert.equal(view.queryByText('确认按描述生成'),null);
    assert.equal(view.queryByText('授权看图并提取描述'),null);
    assert.equal(view.queryByText('确认分析并生成'),null);
    assert.equal(view.getByRole('button',{name:'重新检查'}).disabled,false);
  }
  assert.deepEqual(actions,[]);
});

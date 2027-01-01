import test,{after,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {build} from 'esbuild';

const root=resolve(import.meta.dirname,'../../..');
const require=createRequire(join(root,'engine/harness/packages/client/ui-primitives/package.json'));
const {JSDOM}=require('jsdom');
const dom=new JSDOM('<!doctype html><html><body></body></html>',{url:'http://localhost/',pretendToBeVisual:true});
dom.window.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
dom.window.HTMLDialogElement.prototype.close=function(){this.open=false;};
Object.assign(globalThis,{window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,
  requestAnimationFrame:dom.window.requestAnimationFrame.bind(dom.window),IS_REACT_ACT_ENVIRONMENT:true});
const React=require('react');
const {render,fireEvent,act,cleanup,within}=require('@testing-library/react');
const directory=mkdtempSync(join(tmpdir(),'nova-short-video-root-'));
afterEach(cleanup);
after(()=>{dom.window.close();rmSync(directory,{recursive:true,force:true});});
const bundle=await build({
  stdin:{contents:`export {ShortVideoProject} from './services/bot/web/short-video-studio.jsx';
    export {api} from './services/bot/web/workbench-data.mjs';`,resolveDir:root},
  bundle:true,write:false,platform:'node',format:'cjs',jsx:'automatic',
  alias:{
    '@opennova/ds-bot':join(root,'engine/bot/ds-bot/src/client'),
    '@deepseek-ai/dsh-client-ui-primitives':join(root,'services/bot/web/harness-ui.jsx'),
  },
  loader:{'.css':'empty','.module.css':'empty','.wasm':'binary'},
  plugins:[{name:'shared-react',setup(builder){
    builder.onResolve({filter:/^react(?:-dom)?(?:\/.*)?$/},args=>({path:require.resolve(args.path),external:true}));
  }}],
});
writeFileSync(join(directory,'root.cjs'),bundle.outputFiles[0].text);
const {ShortVideoProject,api}=require(join(directory,'root.cjs'));

const projectId='short-social-7',selected={projectId,revision:86};
const previous={projectId:'another-project',revision:85,focus:'work'};
const research={title:'雨滴的旅行',summary:'微距镜头观察雨滴',sources:[],hasCharacters:false,seconds:8};
const options=['时间倒流','窗边视角','雨滴日记'].map(title=>({title,format:'动画',synopsis:'记录雨滴',hook:'下雨了',reason:'直接'}));
const shot={title:'开场',prompt:'窗上雨滴',dialogue:'',seconds:8,method:'h3',offset:0,locked:false};
const board={shots:[shot],looks:{frame0:{name:'开场',index:0,description:shot.prompt,history:[],image:'poster'}}};
const initial={
  projectId,revision:10,status:'ready',stage:'shots',brief:{topic:'雨滴',ratio:'9:16',quality:720,files:[]},
  research,originalResearch:research,groups:[{research,recommended:1,options}],choice:1,group:0,direction:options[1],board,
  assets:{poster:{id:'poster',name:'poster.png',type:'image/png'}},history:[],versions:[],captions:true,music:false,
};
const job={kind:'shots',label:'第 2 个镜头',total:3,position:1,startedAt:Date.now()-5400};
const ready=(patch={})=>({...initial,...patch});
const busy=(status,jobPatch={},patch={})=>ready({status,job:{...job,...jobPatch},updatedAt:Date.now(),...patch});

async function mount(t,workflow,{respond,select}={}){
  const requests=[],selections=[],reloads=[],chats=[],uploads=[],calls=[];
  const onChange=()=>{},onChat=()=>chats.push(true);
  const selectProject=async(id,current,callback)=>{
    selections.push({id,current,callback});
    return select?select():selected;
  };
  t.mock.method(api,'call',async(name,body)=>{
    calls.push(name);
    if(name==='projects')return {state:previous};
    if(name==='short-video-media')return {url:'/fixture/'+body.id};
    if(name==='short-video-action'){
      requests.push(body);
      return {workflow:await respond?.(body)??{...workflow,revision:body.revision+1}};
    }
    throw Error(name);
  });
  t.mock.method(api,'uploadProjectAsset',async data=>{uploads.push(data);return {reference:{id:'replacement'}};});
  const app=(w,error)=>React.createElement(ShortVideoProject,{
    read:{value:{workflow:w},error,reload:()=>reloads.push(true)},selectProject,onChange,onChat,
  });
  const view=render(app(workflow));
  await act(async()=>{});
  const poll=(w,error)=>act(async()=>view.rerender(app(w,error)));
  const button=(name,scope=view)=>scope.getByRole('button',{name});
  const click=(name,scope)=>act(async()=>{fireEvent.click(button(name,scope));});
  const step=async name=>{
    await click('全部步骤');
    await click(name,within(view.getByRole('dialog')));
  };
  const check=(index,action,revision=workflow.revision)=>{
    assert.deepEqual(selections[index],{id:projectId,current:previous,callback:onChange});
    assert.deepEqual(requests[index].expectedProject,selected);
    assert.equal(requests[index].revision,revision);
    assert.equal(requests[index].action,action);
    assert.ok(requests[index].actionId);
  };
  return {view,click,button,step,poll,check,requests,selections,reloads,chats,uploads,calls};
}

test('project menu, top navigation and ordinary chat never submit work on their own',async t=>{
  const {view,button,click,step,chats,requests,selections,calls,poll}=await mount(t,ready());
  const heading=name=>view.getByRole('heading',{name,level:1});
  assert.ok(heading('生成镜头'));
  await click('全部步骤');
  const menu=within(view.getByRole('dialog'));
  assert.ok(button('项目对话',menu).disabled);
  await click('关键帧确认',menu);
  assert.ok(heading('关键帧确认'));
  assert.ok(view.getByRole('img',{name:'开场'}));
  await click(/选题调研/);
  assert.ok(heading('选题调研'));
  await click('查看已有方向');
  assert.ok(heading('创意方向'));
  await step('剧本与分镜');
  assert.ok(heading('剧本与分镜'));
  await poll(ready({stage:'chat',revision:11}));
  assert.equal(view.container.firstChild,null);
  assert.equal(view.queryByRole('navigation',{name:'短视频制作阶段'}),null);
  assert.deepEqual(chats,[true]);
  assert.deepEqual(selections,[]);
  assert.deepEqual(requests,[]);
  assert.ok(calls.every(call=>call==='short-video-media'));
});

test('early planning allows only available stages and editing the brief returns to the existing project',async t=>{
  const w=ready({stage:'research',groups:[],board:null});
  const {button,view,click,requests}=await mount(t,w);
  await click('全部步骤');
  const menu=within(view.getByRole('dialog'));
  for(const name of ['创意方向','剧本与分镜','关键帧确认','生成镜头','项目对话'])assert.ok(button(name,menu).disabled);
  await click('选题调研',menu);
  await click('修改选题');
  assert.equal(view.getByLabelText('输入想法').value,'雨滴');
  assert.equal(view.container.querySelector('a[href="#/work/new/social"]'),null);
  await click('返回项目');
  assert.ok(view.getByRole('heading',{name:'选题调研'}));
  assert.equal(requests.length,0);
});

test('pause waits for the current item and preserves the newest acknowledged project revision across stale polls',async t=>{
  const running=busy('running');
  const updated=busy('running',{stop:true},{revision:11});
  const {view,button,click,poll,check,requests,reloads}=await mount(t,running,{
    respond:body=>body.action==='pause'?updated:busy('running',{position:2},{revision:13}),
  });
  assert.ok(button('全部步骤').disabled);
  const progress=view.getByRole('progressbar');
  assert.equal(progress.value,1);assert.equal(progress.max,3);
  await click('完成当前项后暂停');
  check(0,'pause');
  assert.ok(button('等待当前项完成').disabled);
  await poll(running);
  assert.ok(button('等待当前项完成').disabled);
  await poll(busy('paused',{position:2,canDismiss:true},{revision:12}));
  assert.ok(view.getByText('已暂停'));
  assert.ok(button('返回修改'));
  await click('确认继续');
  check(1,'resume',12);
  assert.equal(requests[1].allowGeneration,true);
  assert.notEqual(requests[1].actionId,requests[0].actionId);
  assert.equal(reloads.length,2);
  assert.ok(view.getByText('进行中'));
});

test('unknown dispatch blocks further work until a receipt arrives; resuming cannot submit a new render',async t=>{
  const uncertain=busy('unconfirmed',{hasReceipt:false},{error:'short_video_media_unconfirmed'});
  const {view,button,click,poll,check,requests,calls}=await mount(t,uncertain);
  assert.ok(view.getByText('待核对'));
  assert.ok(view.getByText(/系统已阻止重复提交/));
  assert.ok(button('全部步骤').disabled);
  assert.equal(view.queryByRole('button',{name:/续取|重试|继续|尝试|返回修改/}),null);
  await poll({...uncertain,revision:11});
  assert.deepEqual(calls,[]);
  await poll(busy('unconfirmed',{hasReceipt:true},{revision:12}));
  assert.ok(view.getByText(/已记录生成回执/));
  assert.equal(view.queryByRole('button',{name:'返回修改'}),null);
  await click('续取原任务');
  check(0,'resume',12);
  assert.equal(requests[0].allowGeneration,true);
  assert.equal(requests.length,1);
  assert.deepEqual(calls,['projects','short-video-action']);
});

test('Seedance errors name the right provider and unconfirmed submission never offers a duplicate retry',async t=>{
  const failed=(reason,revision)=>busy('failed',{seedance:true,reason},{revision,error:'short_video_media_failed'});
  const {view,poll,requests}=await mount(t,failed('video_credentials_unavailable',10));
  assert.ok(view.getByText(/请先配置火山方舟.*密钥/));
  await poll(failed('seedance_credentials',11));
  assert.ok(view.getByText(/核对火山方舟账户/));
  await poll(failed('seedance_first_frame',12));
  assert.ok(view.getByText(/首帧方向或画幅.*不一致/));
  await poll(failed('seedance_reference_rejected',13));
  assert.ok(view.getByText(/火山方舟未接受.*替换/));
  await poll(failed('seedance_submit_unconfirmed',14));
  assert.ok(view.getByText(/无法确认 Seedance.*重复计费/));
  assert.equal(view.queryByRole('button',{name:/续取|重试|继续|尝试|返回修改/}),null);
  assert.equal(requests.length,0);
});

for(const cloud of [false,true]){
  test('resuming a Seedance job keeps its receipt and requests other cloud approval only if needed: '+cloud,async t=>{
    const workflow=busy('paused',{seedance:true,cloud,hasReceipt:true},{timings:[{method:'h3',inference:52}]});
    const {view,click,requests,check}=await mount(t,workflow);
    assert.ok(view.getByText(/Seedance 2.5.*火山方舟.*计费/));
    assert.equal(!!view.queryByText(/HappyWan.*阿里云百炼/),cloud);
    assert.equal(view.queryByText(/预计推理/),null);
    assert.equal(requests.length,0);
    await click('续取原任务');
    check(0,'resume');
    assert.equal(requests[0].allowSeedance,true);
    assert.equal(requests[0].allowCloud,cloud||undefined);
    assert.equal(requests.length,1);
  });
}

test('failed planning can retry with the existing project and the latest workflow revision, or return to edit',async t=>{
  const failure=revision=>busy('failed',{kind:'directions',position:0,total:undefined},{
    stage:'research',revision,error:'short_video_plan_response',
  });
  const {view,click,check,poll,requests}=await mount(t,failure(10),{
    respond:body=>body.action==='resume'?busy('running',{kind:'directions'},{revision:11}):ready({stage:'research',revision:13}),
  });
  assert.ok(view.getByText(/模型返回的方案不完整/));
  await click('重新尝试');
  check(0,'resume');
  assert.equal(view.queryByRole('button',{name:'完成当前项后暂停'}),null);
  await poll(failure(12));
  await click('返回修改');
  check(1,'dismiss',12);
  assert.equal(requests[1].allowGeneration,undefined);
  assert.equal(view.getByLabelText('调研结论与创作要求').value,research.summary);
  assert.equal(requests.length,2);
});

test('a missing Seedance confirmation reports the destination and leaves the storyboard intact',async t=>{
  const rows=[{...shot,method:'seedance'}];
  const {view,click,requests}=await mount(t,ready({board:{...board,shots:rows}}),{
    respond:()=>{throw Error('short_video_seedance_confirmation');},
  });
  await click('生成 1 个镜头');
  assert.equal(requests.length,0);
  await click('确认并生成');
  assert.equal(requests.length,1);
  assert.equal(requests[0].allowSeedance,true);
  assert.equal(requests[0].allowCloud,undefined);
  assert.equal(requests[0].shots[0].method,'seedance');
  assert.equal(view.queryByRole('dialog'),null);
  assert.match(view.getByRole('alert').textContent,/确认将 Seedance.*火山方舟/);
  assert.equal(view.getByLabelText('制作方式').value,'seedance');
});

test('a paused job with a receipt has no dismissal path; switching to ordinary chat makes no request',async t=>{
  const {view,button,click,chats,requests}=await mount(t,busy('paused',{kind:'candidate',hasReceipt:true,canDismiss:false},
    {error:'short_video_media_pending',stage:'looks'}));
  assert.ok(view.getByText(/先续取原任务/));
  assert.ok(button('续取原任务'));
  assert.equal(view.queryByRole('button',{name:'返回修改'}),null);
  await click('普通对话');
  assert.equal(chats.length,1);
  assert.equal(requests.length,0);
});

test('a failed project selection blocks the action, refresh clears the notice, and a later retry reselects',async t=>{
  let attempts=0;
  const {view,click,requests,reloads,selections}=await mount(t,busy('failed'),{
    select:()=>{if(!attempts++)throw Error('short_video_changed');return selected;},
    respond:()=>busy('running',{}, {revision:11}),
  });
  await click('确认继续');
  assert.equal(requests.length,0);
  assert.equal(reloads.length,1);
  assert.match(view.getByRole('alert').textContent,/项目已更新/);
  await click('刷新状态');
  assert.equal(view.queryByRole('alert'),null);
  assert.equal(reloads.length,2);
  assert.equal(requests.length,0);
  await click('确认继续');
  assert.equal(selections.length,2);
  assert.equal(requests.length,1);
  assert.deepEqual(requests[0].expectedProject,selected);
});

test('changing projects mid-selection cancels the pending action and rapid duplicate clicks are ignored',async t=>{
  let release;
  const pending=new Promise(resolve=>{release=resolve;});
  const {view,button,calls,requests,selections,reloads}=await mount(t,busy('failed'),{select:()=>pending});
  const retry=button('确认继续');
  await act(async()=>{fireEvent.click(retry);fireEvent.click(retry);});
  assert.ok(retry.matches(':disabled'));
  assert.equal(selections.length,1);
  view.unmount();
  await act(async()=>release(selected));
  assert.deepEqual(calls,['projects']);
  assert.equal(requests.length,0);
  assert.equal(reloads.length,0);
});

test('replacing art binds the upload and action to the same project without sending raw bytes in the action',async t=>{
  const {view,check,requests,uploads}=await mount(t,ready({stage:'looks'}));
  const file=new File(['fixture'],'rain.png',{type:'image/png'});
  const field=view.getByRole('article').querySelector('input[type="file"]');
  await act(async()=>fireEvent.change(field,{target:{files:[file]}}));
  assert.equal(uploads.length,1);
  assert.equal(uploads[0].file,file);
  assert.equal(uploads[0].projectId,projectId);
  assert.equal(uploads[0].slot,'short-video');
  check(0,'replace');
  assert.equal(requests[0].key,'frame0');
  assert.equal(requests[0].asset,'replacement');
  assert.equal(requests[0].file,undefined);
  assert.equal(requests[0].allowGeneration,undefined);
});

test('pending proposals return to the project conversation without submitting, failed reads permit refresh',async t=>{
  const w=ready({stage:'chat',proposal:{changed:[],captions:true,music:false,shots:[shot]}});
  const {view,click,poll,requests,reloads,chats}=await mount(t,w);
  assert.deepEqual(chats,[true]);
  assert.equal(view.container.firstChild,null);
  await poll(ready(),'读取失败，请刷新');
  assert.match(view.getByRole('alert').textContent,/读取失败/);
  await click('刷新状态');
  assert.equal(reloads.length,1);
  assert.equal(requests.length,0);
  await poll(ready());
  assert.equal(view.queryByRole('alert'),null);
});

test('linked research progress offers a skip only during observation and retries an earlier failure',async t=>{
  const link={...initial.brief,url:'https://example.test/post'};
  const patch={stage:'brief',brief:link,groups:[],research:null,originalResearch:null,board:null};
  const observe={kind:'research',label:'等待在 Chrome 标签页登录',canSkipVideo:true};
  const {click,check,poll,view,requests}=await mount(t,busy('running',observe,patch));
  assert.ok(view.getByText(observe.label));
  assert.ok(view.getByText(/保持 Chrome 的视频标签页可见.*登录或验证/));
  assert.doesNotMatch(view.container.textContent,/独立的 Chrome 窗口/);
  await click('跳过视频观察');
  check(0,'skipVideo');
  await poll(busy('running',{kind:'research',canSkipVideo:false},{...patch,revision:12}));
  assert.equal(view.queryByRole('button',{name:'跳过视频观察'}),null);
  await poll(busy('failed',{kind:'research'},{...patch,revision:13,error:'short_video_plan_url'}));
  await click('重新尝试');
  check(1,'resume',13);
  assert.equal(requests.length,2);
});

test('live research updates task counts when the planner adds a follow-up, including reused and limited results',async t=>{
  const tasks=[
    {id:'m',kind:'material',title:'核对素材',status:'done'},
    {id:'v',kind:'video',title:'理解视频',status:'reused',detail:'已保存参考画面'},
    {id:'a',kind:'article',title:'阅读原文',status:'skipped',detail:'文章需要登录'},
    {id:'q',kind:'search',title:'查询水循环',status:'running'},
    {id:'s',kind:'synthesis',title:'整理结论',status:'pending'},
  ];
  const patch={stage:'research',groups:[],board:null};
  const started={kind:'research',refreshResearch:true,label:'按模型计划调研',researchPlan:{tasks}};
  const {view,poll,requests}=await mount(t,busy('running',started,patch));
  const progress=()=>view.getByRole('progressbar',{name:'调研任务进度'});
  assert.equal(view.getAllByRole('progressbar').length,1);
  assert.equal(progress().value,3);
  assert.equal(progress().max,5);
  assert.ok(view.getByText(/已处理 3 \/ 5 项.*复用 1 项/));
  const list=()=>within(view.getByRole('list',{name:'调研任务'}));
  for(const line of ['已完成','已复用','已跳过','文章需要登录','进行中','待开始'])assert.ok(list().getByText(line));
  const updated=structuredClone(tasks);
  updated[3].status='failed';
  updated.splice(4,0,{id:'extra',kind:'search',title:'补查降雨资料',status:'running'});
  const extra={...started,researchPlan:{tasks:updated,gaps:['原始数据不足']}};
  await poll(busy('running',extra,{...patch,revision:12}));
  assert.equal(progress().max,6);
  assert.equal(progress().value,4);
  assert.ok(list().getByText('失败'));
  assert.match(list().getByText('补查降雨资料').closest('li').textContent,/进行中/);
  assert.ok(view.getByText(/原始数据不足/));
  await poll(busy('failed',extra,{...patch,revision:13,error:'short_video_plan_web_empty'}));
  assert.equal(list().queryByText('进行中'),null);
  assert.ok(list().getByText('未开始'));
  assert.ok(view.getByRole('button',{name:'返回原调研结果'}));
  assert.equal(requests.length,0);
});

test('refresh suppresses duplicate clicks, reports its own progress and restores previous research after failure',async t=>{
  const patch={stage:'research',groups:[],board:null};
  const started={kind:'research',label:'正在检索食材',refreshResearch:{seconds:8},canSkipVideo:true,total:undefined};
  const pending=Promise.withResolvers();
  const {view,click,button,poll,check,requests}=await mount(t,ready(patch),{
    respond:body=>body.action==='refreshResearch'?pending.promise:ready({...patch,revision:13}),
  });
  const trigger=button('重新调研');
  await act(async()=>{fireEvent.click(trigger);fireEvent.click(trigger);});
  assert.ok(trigger.matches(':disabled'));
  assert.equal(requests.length,1);
  check(0,'refreshResearch');
  assert.equal(requests[0].summary,research.summary);assert.equal(requests[0].seconds,research.seconds);
  await act(async()=>{pending.resolve(busy('running',started,{...patch,revision:11}));});
  assert.ok(view.getByRole('heading',{name:'重新调研'}));
  assert.ok(view.getByText('正在检索食材'));
  assert.ok(view.getByText(/无需重新取帧/));
  assert.equal(view.queryByRole('button',{name:'跳过视频观察'}),null);
  await poll(busy('failed',{...started,refreshResearch:true},{...patch,revision:12,error:'short_video_plan_web_search'}));
  assert.ok(view.getByText(/原调研结果已保留/));
  assert.ok(button('重新尝试'));
  await click('返回原调研结果');
  check(1,'dismiss',12);
  assert.equal(view.getByLabelText('调研结论与创作要求').value,research.summary);
  assert.ok(button('重新调研'));
  assert.equal(requests.length,2);
});

test('failed refresh retries the existing job without starting a new search action',async t=>{
  const patch={stage:'research',groups:[],board:null,error:'short_video_plan_web_empty'};
  const {check,click,requests}=await mount(t,busy('failed',{kind:'research',refreshResearch:true,total:undefined},patch));
  await click('重新尝试');
  check(0,'resume');
  assert.equal(requests.length,1);
});

test('a legacy receipt blocked by preflight still permits polling, a rejected new frame only permits editing',async t=>{
  const paused=busy('paused',{kind:'shots',hasReceipt:true,canDismiss:false},{error:'short_video_frame_text'});
  const {view,click,check,requests,poll}=await mount(t,paused);
  assert.equal(view.queryByRole('button',{name:'返回修改'}),null);
  await click('续取原任务');
  check(0,'resume',paused.revision);
  assert.equal(requests[0].allowGeneration,true);
  await poll(busy('failed',{kind:'shots',hasReceipt:false,canDismiss:true},{revision:paused.revision+2,error:'short_video_frame_unknown'}));
  assert.ok(view.getByRole('button',{name:'返回复核首帧'}));
  assert.equal(view.queryByRole('button',{name:/续取|重试|继续|尝试/}),null);
});

test('visual auto requires project opt-in and only explicit approval enables it',async t=>{
  const {view,click,requests,check}=await mount(t,ready(),{respond:body=>ready({visualAuto:body.enabled,revision:body.revision+1})});
  const toggle=()=>fireEvent.click(view.getByRole('switch',{name:'自动视觉审阅'}));
  toggle();
  assert.ok(view.getByText(/本项目生效.*云端/));
  await click('取消');
  assert.deepEqual(requests,[]);
  toggle();
  await click('同意并开启');
  check(0,'visualAuto');
  assert.equal(requests[0].allowAnalysis,true);
  assert.equal(requests[0].enabled,true);
  assert.equal(requests[0].allowGeneration,undefined);
  assert.equal(view.getByRole('switch').getAttribute('aria-checked'),'true');
  await act(async()=>{toggle();});
  check(1,'visualAuto',11);
  assert.equal(requests[1].enabled,false);
  assert.equal(requests[1].allowAnalysis,undefined);
});

test('stopping a running visual review does not resume, generate or navigate on its own',async t=>{
  const {view,click,check,requests}=await mount(t,busy('running',{kind:'visualReview'}),{respond:()=>ready({revision:11})});
  assert.ok(view.getByText(/审阅中.*不生成/));
  await click('停止审阅');
  check(0,'pause');
  assert.equal(requests.length,1);
  assert.ok(view.getByRole('heading',{name:'生成镜头'}));
});

test('saved implicit frame failure returns to locked frame review without resubmitting a generation',async t=>{
  const storyboard={...board,shots:[{...shot,keyframe:{image:'poster',locked:true,visualReview:{
    status:'uncertain',checked:false,reason:'未授权审阅。'}}}]};
  const {view,click,requests,check}=await mount(t,busy('failed',{kind:'shots',hasReceipt:false},
    {board:storyboard,error:'short_video_frame_unknown'}),{respond:()=>ready({board:storyboard,revision:11})});
  assert.ok(!view.queryByRole('button',{name:'确认继续'}));
  await click('返回复核首帧');
  check(0,'dismiss');
  await click(/1 · 开场/);
  assert.ok(view.getByText('未授权审阅。'));
  assert.equal(requests.length,1);
  assert.ok(!requests[0].allowGeneration);
});

test('visual permission uses the displayed provider identity and a switch invalidates pending consent',async t=>{
  const w=ready({visualModel:'mock',visualModelKey:'provider1'});
  const {view,click,poll,check,requests}=await mount(t,w);
  fireEvent.click(view.getByRole('switch'));
  assert.ok(view.getByText('同意并开启'));
  await poll({...w,visualModelKey:'provider2'});
  assert.ok(!view.queryByText('同意并开启'));
  assert.deepEqual(requests,[]);
  fireEvent.click(view.getByRole('switch'));
  await click('同意并开启');
  check(0,'visualAuto');
  assert.equal(requests[0].expectedVisualModel,'provider2');
});

for(const kind of ['pickups','shots'])test('held '+kind+' reference requires loading and manual approval before a separate generation step',async t=>{
  const frameHold={image:'poster',index:0,visualReview:{status:'uncertain',reason:'未授权审阅参考画面。'}};
  const progress={kind,hasReceipt:false,cloud:kind==='shots',canDismiss:true};
  const failed=busy('failed',{...progress,frameHold},{error:'short_video_frame_unknown'});
  const {view,click,button,requests,check}=await mount(t,failed,{respond:body=>busy(body.action==='releaseFrame'?'paused':'running',
    progress,{revision:body.revision+1})});
  assert.ok(view.getByText(/核对参考画面，确认后仍需单独点击继续制作/));
  assert.ok(view.getByText('未授权审阅参考画面。'));
  assert.ok(button('放弃本次处理'));
  assert.ok(!view.queryByRole('button',{name:/返回复核首帧|确认继续/}));
  assert.ok(button('我已核对，确认可用').disabled);
  fireEvent.load(view.getByRole('img',{name:'第 1 镜参考画面'}));
  await click('我已核对，确认可用');
  check(0,'releaseFrame');
  assert.equal(requests[0].image,'poster');
  assert.equal(requests[0].confirmed,true);
  assert.equal(requests[0].allowGeneration,undefined);
  assert.equal(requests[0].allowCloud,undefined);
  assert.equal(requests.length,1);
  assert.ok(view.getByText('已暂停'));
  await click('确认继续');
  check(1,'resume',11);
  assert.equal(requests[1].allowGeneration,true);
  assert.equal(!!requests[1].allowCloud,kind==='shots');
});

test('resuming a visual research task authorizes the displayed model without any generation grant',async t=>{
  const model={visualModel:'deepseek-flash',visualModelKey:'new-binding'};
  const {click,requests,check,view}=await mount(t,busy('failed',{kind:'research',researchImages:true},model));
  assert.ok(view.getByText(/拼图发送给 deepseek-flash.*计费/));
  assert.deepEqual(requests,[]);
  await click('重新尝试');
  check(0,'resume');
  assert.equal(requests[0].expectedVisualModel,model.visualModelKey);
  assert.equal(requests[0].allowAnalysis,true);
  assert.equal(requests[0].allowGeneration,undefined);
});

test('paused visual inspection shows the current model and cost, blocks a text-only switch and binds the updated confirmation',async t=>{
  const inspection={kind:'inspect',visual:true,asr:true,canDismiss:true};
  const {view,click,button,poll,requests,check}=await mount(t,busy('paused',inspection,
    {visualModel:'deepseek-flash',visualModelKey:'before'}));
  assert.ok(view.getByText(/抽帧拼图.*deepseek-flash.*计费/));
  assert.ok(view.getByText(/音频.*豆包.*计费/));
  await poll(busy('failed',inspection,{visualModel:null,visualModelKey:'pro',revision:11}));
  assert.equal(view.queryByText(/deepseek-flash/),null);
  assert.ok(view.getByText(/不支持视觉审阅.*切换/));
  assert.ok(button('重新尝试').disabled);
  assert.ok(!button('返回修改').disabled);
  await click('重新尝试');
  assert.equal(requests.length,0);
  await poll(busy('paused',inspection,{visualModel:'deepseek-v4-flash',visualModelKey:'after',revision:12}));
  assert.ok(view.getByText(/抽帧拼图.*deepseek-v4-flash.*计费/));
  assert.equal(requests.length,0);
  await click('重新尝试');
  check(0,'resume',12);
  assert.equal(requests[0].expectedVisualModel,'after');
  assert.equal(requests[0].allowAnalysis,true);
  assert.equal(requests[0].allowGeneration,undefined);
});

test('a failed ASR-only inspection can resume without a visual grant on a text-only model',async t=>{
  const {view,click,requests,check}=await mount(t,busy('failed',{kind:'inspect',visual:false,asr:true},
    {visualModel:null,visualModelKey:'pro'}));
  assert.equal(view.queryByText(/视觉审阅|抽帧拼图/),null);
  assert.ok(view.getByText(/音频.*豆包.*计费/));
  await click('重新尝试');
  check(0,'resume');
  assert.equal(requests[0].visual,false);
  assert.equal(requests[0].allowAnalysis,true);
  assert.equal(requests[0].expectedVisualModel,undefined);
  assert.equal(requests[0].allowGeneration,undefined);
});

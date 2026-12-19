import test,{after,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {build} from 'esbuild';
import {skillSelection,runSkills,reportCandidates,candidateSourceCurrent} from '../web/skill-view.mjs';

const root=resolve(import.meta.dirname,'../../..'),require=createRequire(join(root,'engine/harness/packages/client/ui-primitives/package.json'));
const {JSDOM}=require('jsdom'),dom=new JSDOM('<!doctype html><html><body></body></html>',{url:'http://localhost/'});
globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.HTMLElement=dom.window.HTMLElement;globalThis.IS_REACT_ACT_ENVIRONMENT=true;
const React=require('react'),{render,fireEvent,act,cleanup,waitFor,within}=require('@testing-library/react');
const directory=mkdtempSync(join(tmpdir(),'nova-skills-view-'));
const bundle=await build({stdin:{contents:"export * from './services/bot/web/skills.jsx';export {FilmProduction} from './services/bot/web/film-production.jsx';export {AgentTaskForm} from './services/bot/web/agent-tasks.jsx';",resolveDir:root},bundle:true,write:false,platform:'node',format:'cjs',jsx:'automatic',plugins:[{name:'shared-react',setup(builder){builder.onResolve({filter:/^react(?:\/.*)?$/},args=>({path:require.resolve(args.path),external:true}));}}]});
writeFileSync(join(directory,'views.cjs'),bundle.outputFiles[0].text);
const {EmployeeSkills,SkillLibrary,ResultSkills,SkillCandidate,TaskSkillUsage,TaskVideoProgress,AgentTaskForm,SkillCatalogProblems,FilmProduction}=require(join(directory,'views.cjs'));
afterEach(()=>cleanup());after(()=>{dom.window.close();rmSync(directory,{recursive:true,force:true});});
const skill={name:'video-production',description:'按分镜生成并剪辑视频',version:'v1-original',revision:3,enabled:true,source:'bundled',assignedBotIds:['employee']};
const catalog={skills:[skill],candidates:[],bindings:[{botId:'employee',names:['video-production'],revision:4}],policy:{revision:2,autoCandidate:true,autoEnable:false}};
const member={id:'employee',name:'资料员'},change=(view,label,value)=>fireEvent.change(view.getByLabelText(label),{target:{value}});
const acceptedSource=source=>({task:{id:source.taskId,kind:'agent',runId:source.runId,status:'completed',assignmentVersion:1},teamReview:{current:{id:source.reportId,runId:source.runId,status:'completed',assignmentVersion:1,artifacts:[],evidence:{execution:{cleanupConfirmed:true,exitCode:0}}},currentReview:{id:source.reviewId,reportId:source.reportId,status:'accepted'}}});
async function open(view,selector='details'){
  await act(async()=>{const details=view.container.querySelector(selector);details.open=true;fireEvent(details,new dom.window.Event('toggle'));});
}

test('auto, explicit and none remain distinct and historical runs never borrow current skills',()=>{
  assert.deepEqual(skillSelection('auto',['video-production']),{});
  assert.deepEqual(skillSelection('none',['video-production']),{skillNames:[]});
  assert.deepEqual(skillSelection('explicit',['video-production','video-production']),{skillNames:['video-production']});
  const detail={task:{id:'task',runId:'new'},skills:[skill]};
  assert.deepEqual(runSkills(detail,{id:'old'}),[]);assert.deepEqual(runSkills(detail,{id:'new',skills:[]}),[]);
  const view=render(React.createElement(TaskSkillUsage,{detail,currentRun:{id:'old',skills:[{...skill,version:'old-version'}]}}));
  assert.match(view.container.textContent,/old-versio/);assert.doesNotMatch(view.container.textContent,/v1-origina/);
});

test('employee skill assignment is one versioned action and empty selection explicitly removes skills',async()=>{
  const sent=[],api={call:async(name,body)=>{sent.push({name,body});return catalog;}};
  const view=render(React.createElement(EmployeeSkills,{api,member}));assert.equal(sent.length,0);
  await open(view);await waitFor(()=>assert.ok(view.getByLabelText(/video-production/).checked));
  fireEvent.click(view.getByLabelText(/video-production/));
  await act(async()=>fireEvent.click(view.getByText('保存技能配置')));
  const action=sent.find(call=>call.name==='skill-action');assert.equal(action.body.action,'assign');assert.equal(action.body.botId,'employee');assert.equal(action.body.revision,4);assert.deepEqual(action.body.names,[]);assert.ok(action.body.actionId);
});

test('task form serializes explicit skills without leaking UI mode and blocks an empty explicit selection',async()=>{
  const sent=[],api={call:async()=>catalog};
  const view=render(React.createElement(AgentTaskForm,{api,team:{chiefBotId:'chief',enabled:true,members:[]},action:async(name,body)=>{sent.push(body);return {task:{id:'new'}};},onSelect:()=>{}}));
  change(view,'任务名称','视频演示');change(view,'任务目标','按分镜制作视频');
  await open(view,'.task-skills-select');change(view,'技能选择','explicit');
  assert.equal(view.getByText('提交 Agent 任务').disabled,true);
  await act(async()=>fireEvent.submit(view.container.querySelector('form')));assert.equal(sent.length,0);
  await waitFor(()=>assert.ok(view.getByLabelText(/video-production/)));fireEvent.click(view.getByLabelText(/video-production/));
  await act(async()=>fireEvent.submit(view.container.querySelector('form')));
  assert.deepEqual(sent[0].skillNames,['video-production']);assert.equal(Object.hasOwn(sent[0],'skillMode'),false);
});

test('skill library changes bind head revision and ambiguous network retries keep the exact action id',async()=>{
  const sent=[];let writes=0;
  const api={call:async(name,body)=>{sent.push({name,body});if(name==='skill-action'&&++writes===1)throw Object.assign(Error('network'),{code:'network'});return name==='skill-action'?{...catalog,skills:[{...skill,enabled:false,revision:4}]}:catalog;}};
  const view=render(React.createElement(SkillLibrary,{api}));await open(view);
  await waitFor(()=>assert.ok(view.getByText('停用')));await act(async()=>fireEvent.click(view.getByText('停用')));
  assert.ok(view.getByText('重试上次操作'));await act(async()=>fireEvent.click(view.getByText('重试上次操作')));
  const requests=sent.filter(call=>call.name==='skill-action');assert.equal(requests.length,2);assert.deepEqual(requests[0].body,requests[1].body);assert.equal(requests[0].body.revision,3);assert.equal(requests[0].body.action,'disable');assert.ok(view.getByText('启用'));
});

test('rollback uses selected immutable version with current head revision',async()=>{
  const sent=[],api={call:async(name,body)=>{sent.push({name,body});return name==='skill-history'?{name:skill.name,revision:3,versions:[{version:skill.version,content:'current',createdAt:2},{version:'older-version',content:'old',createdAt:1}]}:catalog;}};
  const view=render(React.createElement(SkillLibrary,{api}));await open(view);await waitFor(()=>assert.ok(view.getByText('版本记录')));
  await act(async()=>fireEvent.click(view.getByText('版本记录')));await act(async()=>fireEvent.click(view.getByText('使用此版本')));
  const action=sent.find(call=>call.name==='skill-action');assert.equal(action.body.action,'rollback');assert.equal(action.body.revision,3);assert.equal(action.body.version,'older-version');
});

test('result candidates bind the exact accepted report and saving does not accept another report or run a task',async()=>{
  const candidate={id:'candidate-current',name:'summarize-data',description:'整理表格',content:'读取输入，计算总数并核对输出。',status:'ready',source:{taskId:'task',runId:'run',reportId:'report',reviewId:'review'}};
  const detail={task:{id:'task',runId:'run'},skillCandidates:[candidate,{...candidate,id:'candidate-other',source:{...candidate.source,reportId:'other'}}]},report={id:'report',runId:'run'},sent=[];
  assert.equal(reportCandidates(detail,report).length,1);
  const api={call:async(name,body)=>{if(name==='background-task')return acceptedSource(candidate.source);if(name==='skill-action')sent.push({name,body});return {...catalog,candidates:[{...candidate,status:'promoted'}]};}};
  const view=render(React.createElement(ResultSkills,{api,detail,report,review:{status:'accepted'},latest:true}));
  await act(async()=>fireEvent.click(view.getByText('保存为技能')));change(view,'技能名称','summarize-data');
  await act(async()=>fireEvent.submit(view.container.querySelector('form')));
  assert.equal(sent[0].name,'skill-action');assert.equal(sent[0].body.action,'promote');assert.equal(sent[0].body.candidateId,'candidate-current');assert.ok(view.getByText('已保存为技能'));
  view.rerender(React.createElement(ResultSkills,{api,detail,report,review:{status:'accepted'},latest:false}));assert.equal(view.container.textContent,'');
  view.rerender(React.createElement(ResultSkills,{api,detail,report,review:{status:'needs_user'},latest:true}));assert.equal(view.container.textContent,'');
});

test('only refined candidates can be saved and explicit extraction binds the accepted source without rerunning work',async()=>{
  const sent=[],source={taskId:'task',runId:'run',reportId:'report',reviewId:'review'},candidate={id:'candidate',name:'learned-task',status:'candidate',source};
  const api={call:async(name,body)=>{sent.push({name,body});return {candidate};}},detail={task:{id:'task',runId:'run'},skillCandidates:[]},report={id:'report',runId:'run'},review={id:'review',status:'accepted'};
  const view=render(React.createElement(ResultSkills,{api,detail,report,review,latest:true}));
  await act(async()=>fireEvent.click(view.getByText('整理为技能')));
  assert.equal(sent.length,1);assert.equal(sent[0].name,'skill-candidate');assert.deepEqual({...sent[0].body,actionId:undefined},{...source,actionId:undefined});assert.ok(sent[0].body.actionId);
  assert.match(view.container.textContent,/正在整理工作方法/);assert.equal(view.queryByText('保存为技能'),null);
  view.rerender(React.createElement(ResultSkills,{api,detail:{...detail,skillCandidates:[{...candidate,status:'failed',error:'skill_extraction_failed'}]},report,review,latest:true}));
  await act(async()=>fireEvent.click(view.getByText('重新整理')));
  assert.equal(sent[1].name,'skill-candidate');assert.notEqual(sent[0].body.actionId,sent[1].body.actionId);assert.equal(sent[1].body.reportId,'report');
});

test('automatic skill activation stays off until explicitly saved with the policy revision',async()=>{
  const sent=[],api={call:async(name,body)=>{sent.push({name,body});return catalog;}};
  const view=render(React.createElement(SkillLibrary,{api}));await open(view);
  await waitFor(()=>assert.ok(view.getByLabelText('允许自动启用符合条件的新技能')));
  assert.equal(view.getByLabelText('允许自动启用符合条件的新技能').checked,false);
  fireEvent.click(view.getByLabelText('允许自动启用符合条件的新技能'));
  await act(async()=>fireEvent.submit(view.container.querySelector('.skill-policy form')));
  const action=sent.find(call=>call.name==='skill-action');assert.equal(action.body.action,'policy');assert.equal(action.body.revision,2);assert.equal(action.body.autoEnable,true);assert.equal(action.body.autoCandidate,true);
});

test('video status distinguishes stopping local following from remote cancellation and isolates historical runs',()=>{
  const detail={task:{id:'task',runId:'new'},video:{records:[{id:'remote',runId:'old',remoteTaskId:'provider-123',remoteStatus:'running',localStatus:'stopped'}]}};
  const view=render(React.createElement(TaskVideoProgress,{detail,currentRun:{id:'new'}}));
  assert.match(view.container.textContent,/生成中.*provider-123.*已停止本地跟进/s);assert.doesNotMatch(view.container.textContent,/已取消/);
  view.rerender(React.createElement(TaskVideoProgress,{detail,currentRun:{id:'another-old'}}));assert.equal(view.container.textContent,'');
});

test('film progress describes the verified tracking method without inferring it from the route',()=>{
  const task={id:'film',projectId:'p'};
  const shot={id:'S01',kind:'generate',route:'hybrid',status:'succeeded',fileStatus:'available',artifact:{sha256:'a'.repeat(64)}};
  const scene=(overlayStats,patch={})=>React.createElement(FilmProduction,{task,
    production:{taskId:task.id,version:'v1',shots:[{...shot,overlayStats,...patch}]}});
  const mesh={trackingMode:'face_mesh',landmarkCount:478};
  const view=render(scene(mesh));
  assert.ok(view.getByText('三维面部网格 · 478 点'));
  view.rerender(scene({trackingMode:'optical_flow',meshFallback:true}));
  assert.ok(view.getByText('网格跟踪不可用，已改用特征点跟踪'));
  view.rerender(scene({trackingMode:'optical_flow'}));
  assert.ok(view.getByText('特征点跟踪'));
  for(const candidate of [scene({tracked:true}),scene(mesh,{fileStatus:'changed'}),scene(mesh,{status:'running'}),
    scene({trackingMode:'debug private'})]){
    view.rerender(candidate);
    assert.doesNotMatch(view.container.textContent,/网格|特征点|debug|private/);
  }
});

test('film progress preserves downloaded shots after a failed run and binds review and local assembly to the displayed project',async()=>{
  const task={id:'main',projectId:'p',canContinue:true,status:'failed',failurePhase:'model'};
  const production={taskId:'main',runId:'last-run',revision:2,timelineSha256:'b'.repeat(64),taskStatus:'failed',version:'v1',target:{duration:10,width:720,height:1280,fps:30},
    progress:{phase:'review_shots',label:'S02 待审阅',summary:'S02 的文件已就绪。',shotId:'S02',reviewShotIds:['S02'],canRequestEdit:true},
    timelinePath:'timeline.json',exportPath:'cut.mp4',scope:{generateShots:['S02'],allowEdit:false},shots:[
    {id:'S01',kind:'local',label:'片头'},
    {id:'S02',kind:'generate',status:'succeeded',sourceTaskId:'original-task',recordId:'record',fileStatus:'available',artifact:{sha256:'a'.repeat(64)}}
  ]};
  const calls=[],updates=[];
  const api={call:async(name,body)=>{
    calls.push({name,body});
    if(name==='background-video-preview')return new Blob(['test'],{type:'video/mp4'});
    if(name==='background-film-production-compose')return {production:{...production,runId:'queued-run',progress:{phase:'edit_queued',label:'本地合成已排队'}},receipt:{runId:'queued-run'}};
    return production;
  }};
  const props={api,task,production,projects:{state:{focus:'work',projectId:'p',revision:3}},onUpdate:v=>updates.push(v)};
  const view=render(React.createElement(FilmProduction,props));
  assert.match(view.container.textContent,/2 个分镜 · 1 个生成镜头 · 已下载 1 \/ 1/);
  assert.match(view.container.textContent,/后续模型执行未完成/);
  assert.ok(view.getByText('成片尚未导出'));
  const stage=within(view.getByRole('region',{name:'当前制作阶段'}));
  assert.ok(stage.getByRole('heading',{name:'S02 待审阅'}));
  assert.equal(stage.queryByRole('button',{name:'仅用现有素材合成成片'}),null);
  await act(async()=>fireEvent.click(stage.getByText('预览 S02')));
  assert.deepEqual(calls[0],{name:'background-video-preview',body:{id:'original-task',recordId:'record'}});
  await act(async()=>fireEvent.click(stage.getByText('认可 S02 样片')));
  assert.deepEqual(calls[1],{name:'background-film-production-review',body:{id:'main',shotId:'S02',sha256:'a'.repeat(64),expectedProject:{projectId:'p',revision:3}}});
  assert.equal(updates[0],production);
  view.rerender(React.createElement(FilmProduction,{...props,production:{...production,shots:[production.shots[0],{...production.shots[1],review:{status:'accepted',sha256:'a'.repeat(64)}}],progress:{phase:'awaiting_edit',label:'样片已认可，待合成',summary:'1 个动态镜头已认可，2 镜成片待合成。',canRequestEdit:true}}}));
  assert.ok(stage.getByText('1 个动态镜头已认可，2 镜成片待合成。'));
  assert.equal(view.getAllByText('仅用现有素材合成成片').length,1);
  await act(async()=>fireEvent.click(stage.getByText('仅用现有素材合成成片')));
  await waitFor(()=>assert.equal(updates.length,2));
  const {actionId,...body}=calls[2].body;
  assert.match(actionId,/^compose-[0-9a-f]{64}$/);
  assert.equal(calls[2].name,'background-film-production-compose');
  assert.deepEqual(body,{id:'main',expectedProject:{projectId:'p',revision:3},runId:'last-run',filmRevision:2,version:'v1',timelineSha256:production.timelineSha256});
  assert.equal(updates[1].runId,'queued-run');
});

test('an old authorization can resume with a busy conversation; remount and network retry bind the same dispatch',async()=>{
  const initial={taskId:'film',version:'five',runId:'r1',revision:4,timelineSha256:'c'.repeat(64),shots:[],
    progress:{phase:'edit_pending_dispatch',label:'已记录合成授权，尚未启动',canRequestEdit:true}};
  const calls=[];
  function App(){
    const [production,onUpdate]=React.useState(initial);
    return React.createElement(FilmProduction,{production,onUpdate,task:{id:'film',projectId:'p'},busy:true,projects:{state:{focus:'work',projectId:'p',revision:6}},
      api:{call:async(name,body)=>{
        assert.equal(name,'background-film-production-compose');calls.push(body);
        if(calls.length===1)throw Object.assign(Error('disconnected'),{code:'network'});
        return {receipt:{runId:'r2'},production:{...initial,runId:'r2',composeReceipt:{runId:'r2'},progress:{phase:'edit_queued',label:'本地合成已排队',canRequestEdit:false}}};
      }}});
  }
  let view=render(React.createElement(App));
  await act(async()=>fireEvent.click(view.getByText('继续本地合成')));
  assert.ok(await view.findByRole('alert'));assert.equal(view.queryByText('本地合成已排队'),null);
  view.unmount();view=render(React.createElement(App));
  const button=view.getByRole('button',{name:'继续本地合成'});
  await act(async()=>{fireEvent.click(button);fireEvent.click(button);});
  assert.ok(await view.findByRole('heading',{name:'本地合成已排队'}));
  assert.equal(calls.length,2);assert.deepEqual(calls[0],calls[1]);
  assert.ok(view.getByText('执行编号 r2'));assert.equal(view.queryByRole('button',{name:'继续本地合成'}),null);
});

test('a film shot failure is visible once when the same cause is already in the production progress',()=>{
  const failureMessage='Spark Veda 内存不足，S01 生成中断。';
  const production={taskId:'film',version:'v8',shots:[{id:'S01',status:'failed',kind:'generate',failureMessage}],
    progress:{phase:'generation_attention',label:'生成结果待核对',summary:failureMessage}};
  const props={production,task:{id:'film',projectId:'p'}};
  const view=render(React.createElement(FilmProduction,props));
  assert.equal(view.getAllByText(failureMessage).length,1);
  view.rerender(React.createElement(FilmProduction,{...props,production:{...production,progress:undefined}}));
  assert.equal(view.getAllByText(failureMessage).length,1);
});

test('task detail opens a scoped video retake and treats exporting an updated film as a separate decision',async t=>{
  const proto=window.HTMLDialogElement.prototype;
  if(!proto.showModal){
    proto.showModal=function(){this.open=true;};
    proto.close=function(){this.open=false;};
    t.after(()=>{delete proto.showModal;delete proto.close;});
  }
  const sha256='a'.repeat(64),manifestSha256='b'.repeat(64),expectedProject={projectId:'p',revision:3};
  const production={projectId:'p',taskId:'film',runId:'original',revision:2,version:'v2',manifestSha256,
    timelineSha256:'c'.repeat(64),outputStatus:'available',retakes:[{shotId:'S02',sha256,recordId:'r1'}],
    shots:[{id:'S02',kind:'generate',recordId:'r1',status:'succeeded',fileStatus:'available',artifact:{sha256}}]};
  const submitted=Promise.withResolvers();
  const calls=[],updates=[],running={...production,runId:'take',revision:3,retakes:undefined};
  const props={production,task:{id:'film',projectId:'p'},projects:{state:{focus:'work',...expectedProject}},
    onUpdate:value=>updates.push(value),api:{call:async(name,body)=>{
      calls.push({name,body});
      await submitted.promise;
      return {stage:'started',version:'v2',taskId:'film',projectId:'p',manifestSha256,production:running};
    }}};
  const view=render(React.createElement(FilmProduction,props));
  fireEvent.click(view.getByRole('button',{name:'重新生成 S02 视频'}));
  const submit=view.getByRole('button',{name:'确认重新生成 S02 视频'});
  assert.equal(submit.disabled,true);
  change(view,'S02 视频修改意见','动作放慢');
  await act(async()=>fireEvent.click(submit));
  assert.equal(view.queryByRole('dialog'),null);
  assert.ok(view.getByText(/正在整理 S02 修改意见并提交/));
  assert.ok(view.getByRole('button',{name:'认可 S02 样片'}).disabled);
  assert.deepEqual(updates,[]);
  await act(async()=>submitted.resolve());
  assert.equal(view.queryByText(/正在整理 S02/),null);
  assert.deepEqual(calls,[{name:'recast-storyboard-regenerate',body:{expectedProject,manifestSha256,taskId:'film',
    runId:'original',filmRevision:2,shotId:'S02',sha256,recordId:'r1',text:'动作放慢'}}]);
  assert.deepEqual(updates,[running]);
  view.rerender(React.createElement(FilmProduction,{...props,production:{...running,outputStatus:'outdated',
    progress:{phase:'review_shots',reviewShotIds:['S02'],canRequestEdit:true}}}));
  assert.ok(view.getByRole('button',{name:'合成并另存新版'}));
  assert.equal(calls.length,1);
});

test('an invalid input identifies the shot without claiming the edit was queued',async()=>{
  const production={taskId:'film',version:'v1',runId:'r1',revision:2,timelineSha256:'a'.repeat(64),shots:[],
    progress:{phase:'awaiting_edit',label:'待合成',canRequestEdit:true}};
  const view=render(React.createElement(FilmProduction,{production,task:{id:'film',projectId:'p'},projects:{state:{focus:'work',projectId:'p',revision:6}},
    onUpdate:()=>assert.fail('a rejected dispatch cannot advance the stage'),api:{call:async()=>{throw Error('film_edit_input_missing:S03');}}}));
  await act(async()=>fireEvent.click(view.getByRole('button',{name:'仅用现有素材合成成片'})));
  assert.match((await view.findByRole('alert')).textContent,/S03 .*缺少本地素材/);
  assert.ok(view.getByRole('heading',{name:'待合成'}));assert.equal(view.queryByText('本地合成执行记录'),null);
});

test('multiple pending shots can be selected at the top and accepting one advances to the next pending shot',async()=>{
  const shots=['S04','S05','S06'].map((id,index)=>({id,kind:'generate',status:'succeeded',fileStatus:'available',
    recordId:'record-'+id,artifact:{sha256:String(index+1).repeat(64)}}));
  const reviewedId='S05',reviewedSha=shots[1].artifact.sha256;
  const initial={taskId:'master',projectId:'film',version:'v1',shots,
    progress:{phase:'review_shots',label:'样片待审阅',reviewShotIds:['S06','S05','S04'],canRequestEdit:true}};
  const afterReview={...initial,shots:shots.map(s=>s.id===reviewedId?{...s,review:{status:'accepted',sha256:reviewedSha}}:s),
    progress:{...initial.progress,reviewShotIds:['S06','S04']}};
  const calls=[],api={call:async(name,body)=>{calls.push({name,body});return afterReview;}};
  function Master(){
    const [production,onUpdate]=React.useState(initial);
    return React.createElement(FilmProduction,{api,task:{id:'master',projectId:'film'},projects:{state:{focus:'work',projectId:'film',revision:6}},production,onUpdate});
  }
  const view=render(React.createElement(Master));
  const stage=within(view.getByRole('region',{name:'当前制作阶段'}));
  assert.equal(stage.getByLabelText('选择待审镜头').value,'S06');assert.ok(stage.getByText('预览 S06'));
  assert.equal(stage.queryByText('仅用现有素材合成成片'),null);
  fireEvent.change(stage.getByLabelText('选择待审镜头'),{target:{value:reviewedId}});
  assert.ok(stage.getByText('预览 S05'));
  await act(async()=>fireEvent.click(stage.getByText('认可 S05 样片')));
  assert.deepEqual(calls,[{name:'background-film-production-review',body:{id:'master',shotId:reviewedId,sha256:reviewedSha,expectedProject:{projectId:'film',revision:6}}}]);
  assert.equal(stage.getByLabelText('选择待审镜头').value,'S06');
  assert.equal(stage.queryByRole('option',{name:'S05'}),null);assert.ok(stage.getByRole('option',{name:'S04'}));
  assert.ok(stage.getByText('认可 S06 样片'));assert.ok(view.getByText('已认可'));
});

test('final film preview and acceptance use a verified output digest; changed files and other projects cannot be accepted',async()=>{
  const task={id:'main',projectId:'project',canContinue:true,status:'failed'};
  const production={taskId:'main',version:'v1',taskStatus:'failed',shots:[{id:'S01',kind:'local'}],
    output:{path:'/project/cut.mp4',sha256:'c'.repeat(64),metadata:{duration:9,width:720,height:1280,fps:30}},outputStatus:'available'};
  const calls=[];
  const props={task,production,projects:{state:{focus:'work',projectId:'project',revision:5}},onUpdate:()=>{},api:{call:async(name,body)=>{
    calls.push({name,body});return name.endsWith('preview')?new Blob(['test'],{type:'video/mp4'}):production;
  }}};
  const view=render(React.createElement(FilmProduction,props));
  assert.ok(view.getByText('成片已导出，规格已核对'));
  assert.equal(view.queryByText('仅用现有素材合成成片'),null);
  const stage=within(view.getByRole('region',{name:'当前制作阶段'}));
  for(const label of ['预览成片','认可此版成片'])await act(async()=>fireEvent.click(stage.getByText(label)));
  assert.deepEqual(calls.map(c=>c.name),['background-film-production-preview','background-film-production-review']);
  for(const {body} of calls)assert.deepEqual(body,{id:'main',sha256:'c'.repeat(64),expectedProject:{projectId:'project',revision:5}});
  view.rerender(React.createElement(FilmProduction,{...props,projects:{state:{focus:'work',projectId:'other',revision:6}}}));
  assert.equal(view.getByText('认可此版成片').disabled,true);
  view.rerender(React.createElement(FilmProduction,{...props,production:{...production,outputStatus:'changed'}}));
  assert.ok(view.getByText('文件已变化，待重新核对'));assert.equal(view.queryByText('认可此版成片'),null);
  view.rerender(React.createElement(FilmProduction,{...props,production:{...production,outputStatus:'outdated',progress:{phase:'edit_attention',label:'成片需更新',summary:'现有导出使用了旧素材。',canRequestEdit:false}}}));
  assert.ok(stage.getByText('成片需更新'));assert.ok(view.getByText(/这份成片使用了早先的剪辑方案或镜头/));
  for(const label of ['预览成片','认可此版成片','仅用现有素材合成成片','成片尚未导出'])assert.equal(view.queryByText(label),null);
});

test('available shots, including an accepted shot, open a bound revision draft through a read-only status check',async()=>{
  const task={id:'master',projectId:'film',status:'failed'};
  const makeShot=(id,digest)=>({id,kind:'generate',fileStatus:'available',status:'succeeded',artifact:{sha256:digest.repeat(64)}});
  const s05=makeShot('S05','a'),s06=makeShot('S06','b');
  s06.review={status:'accepted',sha256:s06.artifact.sha256};
  const production={taskId:task.id,projectId:task.projectId,version:'v1',shots:[s05,s06,{id:'S07',kind:'local'}]};
  const calls=[],opened=[];
  const props={api:{call:async(name,body)=>{calls.push({name,body});return production;}},
    task,production,projects:{state:{focus:'work',projectId:'film',revision:7}},busy:true,onRequestShotChange:ctx=>opened.push(ctx)};
  const view=render(React.createElement(FilmProduction,props));
  assert.equal(view.queryByRole('button',{name:'S07 提修改意见'}),null);
  for(const shot of [s05,s06]){
    await act(async()=>fireEvent.click(view.getByRole('button',{name:shot.id+' 提修改意见'})));
  }
  assert.deepEqual(opened,[s05,s06].map(shot=>({projectId:'film',taskId:'master',version:'v1',shotId:shot.id,sha256:shot.artifact.sha256})));
  assert.deepEqual(calls,[s05,s06].map(()=>({name:'background-film-production-status',body:{id:'master',expectedProject:{projectId:'film',revision:7}}})));
  assert.ok(view.getByText('已认可'));
  view.rerender(React.createElement(FilmProduction,{...props,onRequestShotChange:undefined}));
  assert.equal(view.getByText('到工作台选择镜头，填写修改意见').getAttribute('href'),'/workbench#/tasks/all/master');
});

test('a changed file or project switch during validation leaves a shot revision draft unopened',async()=>{
  const task={id:'master',projectId:'film'},shot={id:'S06',kind:'generate',status:'succeeded',fileStatus:'available',artifact:{sha256:'a'.repeat(64)}};
  const production={taskId:'master',projectId:'film',version:'edition',shots:[shot]};
  let complete;const opened=[],updated=[];
  const props={api:{call:()=>new Promise(resolve=>{complete=resolve;})},task,production,projects:{state:{focus:'work',projectId:'film',revision:7}},
    onRequestShotChange:ctx=>opened.push(ctx),onUpdate:status=>updated.push(status)};
  const view=render(React.createElement(FilmProduction,props));
  const draft=()=>view.getByRole('button',{name:'S06 提修改意见'});
  fireEvent.click(draft());
  const changed={...production,shots:[{...shot,artifact:{sha256:'b'.repeat(64)}}]};
  await act(async()=>complete(changed));
  assert.deepEqual(updated,[changed]);assert.equal(opened.length,0);assert.match(view.getByRole('alert').textContent,/文件或制作回执已有变化/);
  fireEvent.click(draft());
  view.rerender(React.createElement(FilmProduction,{...props,projects:{state:{focus:'work',projectId:'other',revision:8}}}));
  await act(async()=>complete(production));
  assert.equal(draft().disabled,true);assert.equal(opened.length,0);
  view.rerender(React.createElement(FilmProduction,{...props,production:{...production,shots:[{...shot,fileStatus:'changed'}]}}));
  assert.equal(view.queryByRole('button',{name:'S06 提修改意见'}),null);
});

test('catalog synchronization distinguishes saved pending work, blocked bindings and unreadable bundles',()=>{
  const view=render(React.createElement(SkillCatalogProblems,{catalog:{sync:{pending:1,blocked:1},problems:[{name:'技能同步',status:'pending',error:'offline'},{name:'技能同步',status:'pending',error:'skill_sync_pending'},{name:'video-production',error:'resource_missing'}]}}));
  assert.equal(view.getAllByText(/设置已保存，正在同步到员工/).length,1);
  assert.match(view.container.textContent,/后台会自动重试/);assert.match(view.container.textContent,/重新选择员工技能并保存/);assert.match(view.container.textContent,/video-production：暂时无法载入/);
  assert.doesNotMatch(view.container.textContent,/保存失败|重跑|offline|resource_missing/);
  view.rerender(React.createElement(SkillCatalogProblems,{catalog:{sync:{pending:0,blocked:0},problems:[]}}));assert.equal(view.container.textContent,'');
});

test('renamed and edited candidates keep their source id and use the destination head revision',async()=>{
  const candidate={id:'candidate-current',name:'original-method',description:'原说明',content:'原工作方法',status:'ready',source:{taskId:'task',runId:'run',reportId:'report',reviewId:'review'}},sent=[];
  const api={call:async(name,body)=>{if(name==='background-task')return acceptedSource(candidate.source);if(name==='skill-action')sent.push(body);return catalog;}};
  const view=render(React.createElement(SkillCandidate,{api,candidate}));
  await act(async()=>fireEvent.click(view.getByText('保存为技能')));
  await waitFor(()=>assert.equal(view.getByText('保存技能').disabled,false));
  change(view,'技能名称','video-production');change(view,'适用场景','用户修改的场景');change(view,'工作方法','读取新的输入，执行新的检查。');
  assert.ok(view.getByText(/同名技能已存在/));await act(async()=>fireEvent.submit(view.container.querySelector('form')));
  assert.equal(sent[0].candidateId,candidate.id);assert.equal(sent[0].name,'video-production');assert.equal(sent[0].content,'读取新的输入，执行新的检查。');assert.equal(sent[0].revision,3);
  assert.equal(Object.hasOwn(sent[0],'source'),false);assert.equal(Object.hasOwn(sent[0],'botId'),false);
});

test('closed, changed and newly reviewed sources cannot open an old candidate editor',async()=>{
  const candidate={id:'candidate',name:'old-method',status:'ready',source:{taskId:'task',runId:'run',reportId:'report',reviewId:'review'}},valid=acceptedSource(candidate.source),sent=[];
  assert.equal(candidateSourceCurrent(valid,candidate),true);
  const variants=[{...valid,task:{...valid.task,closure:{status:'closed'}}},{...valid,teamReview:{...valid.teamReview,current:{...valid.teamReview.current,artifacts:[{status:'available',sourceStatus:'changed'}]}}},{...valid,teamReview:{...valid.teamReview,currentReview:{...valid.teamReview.currentReview,id:'new-review'}}}];
  for(const detail of variants){
    const view=render(React.createElement(SkillCandidate,{api:{call:async(name)=>{sent.push(name);return detail;}},candidate}));
    await act(async()=>fireEvent.click(view.getByText('保存为技能')));assert.equal(view.queryByText('保存技能'),null);assert.ok(view.getByRole('alert'));cleanup();
  }
  assert.deepEqual(sent,['background-task','background-task','background-task']);
  assert.deepEqual(reportCandidates({task:valid.task,skillCandidates:[candidate]},valid.teamReview.current,{id:'new-review'}),[]);
});

test('editing a disabled skill preserves disabled state and rollback uses the new head revision',async()=>{
  const sent=[];let current={...skill,enabled:false},versions=[{...skill,enabled:true,content:'original method'}];
  const api={call:async(name,body)=>{if(name==='skill-history')return {revision:current.revision,versions};if(name==='skill-action'){sent.push(body);if(body.action==='save'){current={...current,version:'updated-version',revision:4,description:body.description,enabled:body.enabled};versions=[{...current,content:body.content},...versions];}}return {...catalog,skills:[current]};}};
  const view=render(React.createElement(SkillLibrary,{api}));await open(view);await waitFor(()=>assert.ok(view.getByText('更新内容')));
  await act(async()=>fireEvent.click(view.getByText('更新内容')));assert.equal(view.getByLabelText('保存后启用').checked,false);
  change(view,'工作方法','updated method');await act(async()=>fireEvent.submit(view.container.querySelector('.skill-edit')));
  assert.equal(sent[0].enabled,false);assert.equal(sent[0].revision,3);await act(async()=>fireEvent.click(view.getByText('版本记录')));await act(async()=>fireEvent.click(view.getByText('使用此版本')));
  assert.equal(sent[1].revision,4);assert.equal(sent[1].version,skill.version);assert.equal(sent[1].action,'rollback');
});

test('a lost policy response retries the original request after catalog revision advances',async()=>{
  const sent=[];let current=catalog;
  const api={call:async(name,body)=>{if(name==='skill-action'){sent.push(body);if(sent.length===1){current={...catalog,policy:{...catalog.policy,revision:3,autoEnable:true}};throw Object.assign(Error('network'),{code:'network'});}}return current;}};
  const view=render(React.createElement(SkillLibrary,{api}));await open(view);await waitFor(()=>assert.ok(view.getByLabelText('允许自动启用符合条件的新技能')));
  fireEvent.click(view.getByLabelText('允许自动启用符合条件的新技能'));await act(async()=>fireEvent.submit(view.container.querySelector('.skill-policy form')));
  await act(async()=>fireEvent.click(view.getByText('刷新技能')));await waitFor(()=>assert.equal(view.getByLabelText('允许自动启用符合条件的新技能').checked,true));
  await act(async()=>fireEvent.click(view.getByText('重试保存设置')));assert.equal(sent.length,2);assert.deepEqual(sent[1],sent[0]);assert.equal(sent[1].revision,2);
});

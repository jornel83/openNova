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
const dom=new JSDOM('<!doctype html><html><body></body></html>',{url:'http://localhost/'});
globalThis.window=dom.window;
globalThis.document=dom.window.document;
globalThis.HTMLElement=dom.window.HTMLElement;
globalThis.IS_REACT_ACT_ENVIRONMENT=true;
const React=require('react'),{render:renderUI,fireEvent,act,cleanup}=require('@testing-library/react');
const directory=mkdtempSync(join(tmpdir(),'nova-feature-form-'));
afterEach(cleanup);
after(()=>{dom.window.close();rmSync(directory,{recursive:true,force:true});});
const bundle=await build({
  stdin:{contents:"export {DeveloperModeContext} from './developer-mode.jsx';export {TaskPanel} from './tasks.jsx';export {DevelopmentExperience} from './development-experience.jsx';export {AgentTaskForm,AgentTaskDetail} from './agent-tasks.jsx';export {errorText} from './api.mjs';export {TeamResults,TaskCoordination} from './team-results.jsx';",resolveDir:join(root,'services/bot/web')},
  bundle:true,write:false,platform:'node',format:'cjs',jsx:'automatic',
  plugins:[{name:'shared-react',setup(builder){
    builder.onResolve({filter:/^react(?:\/.*)?$/},args=>({path:require.resolve(args.path),external:true}));
  }}],
});
writeFileSync(join(directory,'views.cjs'),bundle.outputFiles[0].text);
const {DeveloperModeContext,TaskPanel,DevelopmentExperience,AgentTaskForm,AgentTaskDetail,errorText,TeamResults,TaskCoordination}=require(join(directory,'views.cjs'));
const mode=(enabled,children)=>React.createElement(DeveloperModeContext.Provider,{value:{enabled}},children);
const render=node=>renderUI(node,{wrapper:({children})=>mode(true,children)});
const change=(ui,label,value)=>fireEvent.change(ui.getByLabelText(label),{target:{value}});
const project={id:'local',status:'active',name:'测试工程',sceneId:'general',directory};
const projects=(overrides={},revision=1)=>({
  state:{focus:'work',projectId:project.id,revision},projects:[{...project,...overrides}],
});
function form(overrides={}){
  const calls=[];
  const props={
    api:{call:async()=>({skills:[]})},onSelect:()=>{},tasks:[{id:'dep',title:'旧依赖'}],
    action:async(name,body)=>{calls.push({name,body});return {task:{id:'created'}};},
  };
  const element=data=>React.createElement(AgentTaskForm,{...props,projects:data});
  const ui=render(element(projects(overrides)));
  change(ui,'任务名称','改进工作台');
  change(ui,'任务目标','增加一个视图');
  const submit=()=>act(async()=>{fireEvent.submit(ui.container.querySelector('form'));});
  return {ui,calls,submit,rerender:data=>ui.rerender(element(data))};
}

test('the self-development template binds the project and discards old file, permission, event, skill and planning inputs',async()=>{
  const {ui,calls,submit}=form();
  change(ui,'技能选择','explicit');
  fireEvent.click(ui.getByLabelText('自动检查成果并跟进'));
  fireEvent.click(ui.getByLabelText('测试完成后自动接续'));
  fireEvent.click(ui.getByLabelText('旧依赖'));
  change(ui,'任务模板','research');
  change(ui,/输入文件/,'old.docx');
  change(ui,/Word 或 PDF/,'other.docx');
  fireEvent.click(ui.getByLabelText('引用提交时的当前文件'));
  change(ui,'执行权限','read-only');
  change(ui,'任务模板','self-development');
  assert.equal(ui.getByLabelText('任务模板').selectedOptions[0].textContent,'OpenNova 自主开发');
  assert.match(ui.container.textContent,/自动匹配.*已验收任务经验.*已启用技能.*供本轮开发参考/);
  assert.match(ui.container.textContent,/独立工作树.*验证器.*验收.*不会安装/);
  assert.doesNotMatch(ui.container.textContent,/任意目录|Full Access/);
  for(const label of [/输入文件/,'技能选择','执行权限','测试完成后自动接续','旧依赖']){
    assert.equal(ui.queryByLabelText(label),null);
  }
  const supervision=ui.getByLabelText('自动检查成果并跟进');
  assert.ok(supervision.disabled&&supervision.checked);
  change(ui,'验收标准（选填）','可切换');
  change(ui,'最多自动返工次数','1');
  change(ui,'最多模型步骤','45');
  await submit();
  assert.equal(calls.length,1);
  const {name,body}=calls[0];
  assert.equal(name,'background-task-start');
  assert.ok(body.id);
  assert.deepEqual(body,{
    id:body.id,kind:'agent',title:'改进工作台',goal:'增加一个视图',constraints:'',acceptanceCriteria:'可切换',
    workspaceMode:'code',selfDevelopment:true,skillNames:[],inputFiles:[],permission:'full',autoContinue:0,
    managementEnabled:true,maxReworks:1,maxSteps:45,tokenBudget:0,timeoutMs:0,assignedBotId:undefined,
    expectedProject:{projectId:'local',revision:1},
  });
  assert.equal(ui.getByLabelText('任务模板').value,'general');
  assert.doesNotMatch(ui.container.textContent,/供本轮开发参考/);
});

test('software development projects can submit the self-development template without changing ordinary task defaults',async()=>{
  const {ui,calls,submit}=form({sceneId:'development',selfDevelopment:true});
  assert.equal(ui.getByLabelText('任务模板').value,'general');
  change(ui,'任务模板','self-development');
  assert.match(ui.container.textContent,/软件开发.*OpenNova 自主开发/);
  assert.ok(!ui.getByText('提交 Agent 任务').disabled);
  await submit();
  assert.equal(calls[0].body.selfDevelopment,true);
  assert.equal(calls[0].body.workspaceMode,'code');
  assert.deepEqual(calls[0].body.expectedProject,{projectId:'local',revision:1});
});

test('requires an external source project and reconfirmation on a project change, while ordinary code tasks stay separate',async()=>{
  const {ui,calls,submit,rerender}=form({directory:null});
  change(ui,'任务模板','self-development');
  for(const data of [projects({directory:null}),projects({directory:null,sceneId:'development'}),projects({sceneId:'film'}),projects({sceneId:'social'})]){
    rerender(data);
    assert.match(ui.getByRole('alert',{hidden:true}).textContent,/软件开发.*OpenNova/);
    assert.ok(ui.getByText('提交 Agent 任务').disabled);
    await submit();
  }
  rerender(projects({sceneId:undefined},2));
  await submit();
  assert.equal(calls.length,0);
  fireEvent.click(ui.getByText('确认使用当前项目'));
  await submit();
  assert.equal(calls[0].body.expectedProject.revision,2);
  change(ui,'任务模板','self-development');
  change(ui,'任务模板','code');
  change(ui,'任务名称','普通代码工程');
  change(ui,'任务目标','分析代码');
  change(ui,'执行权限','read-only');
  await submit();
  assert.equal(calls[1].body.workspaceMode,'code');
  assert.equal(calls[1].body.permission,'read-only');
  assert.ok(!Object.hasOwn(calls[1].body,'selfDevelopment'));
});

test('self-development shows matches directly below duties and preserves evidence per selected run',async()=>{
  const css={kind:'accepted',id:'candidate-a',name:'extract-feature-css',description:'核对样式隔离。',sourceTaskId:'task-a',sourceTitle:'调整对话摘要卡'};
  const skill={kind:'skill',id:'candidate-b',name:'layout-check',version:2,description:'核对卡片边距。',sourceTaskId:'task-b'};
  const task={id:'task',runId:'current',title:'看板卡片',kind:'agent',selfDevelopment:true,workspaceMode:'code',permission:'full',status:'completed',goal:'拆分组件样式'};
  const run=(id,number,developmentExperience)=>({id,number,taskId:task.id,status:'completed',employee:{name:'Nova',role:'开发'},developmentExperience,job:{logPath:'/log'},jobs:[]});
  const current=run('current',3,[css,skill]),previous=run('previous',2,[css]),empty=run('empty',1,[]);
  const report={id:'report',taskId:task.id,runId:current.id,status:'completed',version:2,summary:'沿用 `extract-feature-css` 经验，将功能样式独立维护。',artifacts:[],evidence:{steps:[]}};
  const detail={task,runs:[empty,previous,current],teamReview:{current:report,history:[{...report,id:'old',runId:previous.id,version:1,summary:'未采用 extract-feature-css。'}],reviews:[]},applications:[],checks:[],messages:[]};
  const api={call:async(name,body)=>{
    if(name==='background-task')return detail;
    if(name==='background-tasks')return {tasks:[],hasMore:false};
    if(name==='background-task-log')return {runId:body.runId,offset:0,nextOffset:0,text:''};
    throw Error('unexpected '+name);
  }};
  const ui=render(React.createElement(TaskPanel,{api,summary:{tasks:[]},selectedId:task.id,onSelect:()=>{},online:true,workbenchSection:'all'}));
  const section=await ui.findByRole('region',{name:'本轮参考经验'});
  assert.equal(ui.getByText('本轮职责快照').closest('details').nextElementSibling,section);
  assert.equal(section.closest('details'),null);
  assert.equal(section.querySelector('details,button,input,a'),null);
  assert.equal(ui.getAllByText('本轮参考经验').length,1);
  assert.match(section.textContent,/已匹配经验 2 条.*第 3 次执行/);
  const rows=section.querySelectorAll('li');
  assert.equal(rows.length,2);
  assert.match(rows[0].textContent,/extract-feature-css.*员工报告已采用.*来源任务.*调整对话摘要卡.*核对样式隔离。/);
  assert.match(rows[0].querySelector('blockquote').textContent,/独立维护/);
  assert.match(rows[1].textContent,/layout-check.*未确认采用.*task-b.*已启用技能.*第 2 版.*核对卡片边距/);
  assert.equal(rows[1].querySelector('blockquote'),null);
  const attempts=ui.container.querySelector('.task-attempt select');
  const selectRun=value=>act(async()=>{fireEvent.change(attempts,{target:{value}});});
  await selectRun('previous');
  assert.match(section.textContent,/已匹配经验 1 条.*第 2 次执行.*未确认采用/);
  assert.doesNotMatch(section.textContent,/已采用|layout-check|独立维护/);
  await selectRun('empty');
  assert.match(section.textContent,/暂无相关历史经验/);
  assert.doesNotMatch(section.textContent,/已采用|已匹配|extract-feature-css/);
  await selectRun('current');
  assert.match(section.textContent,/员工报告已采用/);
});

test('references distinguish missing records, non-development and non-model runs',()=>{
  const element=(run,patch={})=>React.createElement(DevelopmentExperience,{run,detail:{task:{selfDevelopment:true,...patch}}});
  const ui=render(element({id:'old'}));
  assert.match(ui.container.textContent,/没有保留匹配记录/);
  for(const [key,label] of [['featureVerification','仅重新验证'],['summaryRecovery','仅补充汇总']]){
    ui.rerender(element({id:'verify',developmentExperience:[],[key]:{}}));
    assert.ok(ui.container.textContent.includes(label));
  }
  const run={id:'run',developmentExperience:[null,{kind:'candidate',name:'未验收'}]};
  ui.rerender(element(run));assert.equal(ui.getByText('暂无相关历史经验').textContent,'暂无相关历史经验');
  for(const hidden of [element(undefined),element(run,{selfDevelopment:false}),element(run,{managementReview:{}})]){
    ui.rerender(hidden);assert.equal(ui.container.textContent,'');
  }
});

test('a self-development patch can be previewed but only an accepted version is applicable',async()=>{
  const calls=[];
  const action=async(name,body)=>{
    calls.push({name,body});
    if(name==='background-task-diff')return {files:['app.jsx'],patch:'+a change',revision:'patch-1'};
    return {application:{status:'applied'}};
  };
  const task={id:'local-task',runId:'run',kind:'agent',workspaceMode:'code',permission:'full',
    selfDevelopment:true,policyVersion:2,status:'completed',canContinue:true};
  const element=reviewStatus=>React.createElement(AgentTaskDetail,{action,detail:{task:{...task,reviewStatus},runs:[]}});
  const ui=render(element('pending'));
  assert.match(ui.container.textContent,/OpenNova 自主开发/);
  assert.doesNotMatch(ui.container.textContent,/Full Access|任意目录/);
  await act(async()=>{fireEvent.click(ui.getByText('查看文件差异'));});
  assert.equal(ui.getByLabelText('文件差异').textContent,'+a change');
  for(const status of ['pending','stale','needs_user',undefined]){
    ui.rerender(element(status));
    assert.equal(ui.getByText('应用到原工程').disabled,true);
    fireEvent.click(ui.getByText('应用到原工程'));
  }
  ui.rerender(element('accepted'));
  assert.equal(calls.length,1);
  assert.equal(ui.getByText('应用到原工程').disabled,false);
  await act(async()=>{fireEvent.click(ui.getByText('应用到原工程'));});
  assert.deepEqual(calls.map(c=>c.name),['background-task-diff','background-task-apply']);
  assert.equal(calls[1].body.revision,'patch-1');
  assert.ok(ui.getByText('已应用到原工程。'));
  assert.ok(ui.getByText(/下一次迭代请新建自主开发任务/));
  assert.equal(ui.queryByText('接续任务'),null);
  assert.equal(ui.queryByText('查看文件差异'),null);
  assert.match(errorText({code:'self_development_acceptance_required'}),/通过验收/);
  assert.match(errorText({code:'invalid_self_development'}),/自主开发/);
});

test('workbench review identifies the three checks and cannot accept missing, mismatched or stale evidence',()=>{
  const task={id:'local-task',runId:'run',kind:'agent',assignmentVersion:1,status:'completed',selfDevelopment:true};
  const report={id:'report',runId:'run',version:1,assignmentVersion:1,status:'completed',artifacts:[]};
  const candidate={kind:'workbench-feature',status:'passed',checks:['webBuild','featureTest','workbenchRegression'].map(check=>({check,status:'passed'}))};
  function element(candidateReview,status='pending'){
    const current={...report,evidence:{candidateReview,execution:{status:'completed',cleanupConfirmed:true}}};
    const detail={task,teamReview:{current,currentReview:{reportId:report.id,status}}};
    return React.createElement(TeamResults,{detail,action:async()=>{}});
  }
  const ui=render(element(undefined));
  const accept=()=>ui.getByRole('button',{name:'验收通过'});
  const message=()=>ui.getByRole('region',{name:'候选版技术验收'}).textContent;
  assert.ok(accept().disabled);
  assert.match(message(),/工作台前端构建 · 缺少通过证据/);
  for(const evidence of [{...candidate,kind:'text-only-start'},{...candidate,checks:candidate.checks.slice(1)}]){
    ui.rerender(element(evidence));
    assert.ok(accept().disabled);
    assert.match(message(),/证据不完整/);
  }
  ui.rerender(element(candidate));
  assert.equal(accept().disabled,false);
  assert.match(message(),/工作台前端构建 · 通过.*新增功能测试 · 通过.*工作台回归测试 · 通过/);
  ui.rerender(element(candidate,'accepted'));
  assert.match(message(),/技术验收通过.*确认.*本机源码.*不会自动安装/);
  ui.rerender(element({...candidate,patchCurrent:false},'stale'));
  assert.ok(accept().disabled);
  assert.match(message(),/需重新验收/);
});

test('an unstarted development task has no dependency editor and can still pause its supervisor',()=>{
  const task={id:'local-task',runId:'run',kind:'agent',status:'queued',management:{enabled:true},selfDevelopment:true};
  const ui=render(React.createElement(TaskCoordination,{detail:{task,runs:[]},action:async()=>{}}));
  assert.equal(ui.queryByText('保存任务安排'),null);
  assert.ok(ui.getByText('暂停总管跟进'));
});

test('only an incomplete current feature suggests a verification-only continuation',async()=>{
  const task={id:'local-task',runId:'run',kind:'agent',workspaceMode:'code',permission:'full',
    selfDevelopment:true,policyVersion:2,status:'failed',canContinue:true,reviewStatus:'needs_user'};
  const calls=[],action=async(name,body)=>{calls.push({name,body});};
  const element=patchCurrent=>React.createElement(AgentTaskDetail,{action,detail:{task,runs:[],
    teamReview:{current:{id:'report',runId:'run',evidence:{candidateReview:{kind:'workbench-feature',
      patchSha256:'a'.repeat(64),patchCurrent,status:'incomplete'}}}}}});
  const ui=render(element(false));
  assert.equal(ui.queryByText('仅重新验证'),null);
  ui.rerender(element(true));
  await act(async()=>fireEvent.click(ui.getByText('仅重新验证')));
  assert.equal(calls[0].body.verifyOnly,true);
  assert.equal(calls[0].body.reportId,'report');
  assert.equal(calls[0].name,'background-task-continue');
});

test('upgrade error directs the user to select the main space and fully relaunch',()=>{
  assert.match(errorText({code:'feature_upgrade_main_required'}),/Mac.*OpenNova → 数据空间 → 主空间.*完全退出.*重新打开.*重试/);
});

test('the task header offers one verified upgrade without expanding the diff, only for the latest run',async()=>{
  const task={id:'dev',title:'优化卡片',kind:'agent',runId:'run',reportId:'report',status:'completed',workspaceMode:'code',
    permission:'full',selfDevelopment:true,canContinue:true,reviewStatus:'accepted'};
  const report={id:'report',runId:'run',taskId:'dev',version:1,status:'completed',summary:'已调整',artifacts:[],
    evidence:{steps:[],candidateReview:{status:'passed',kind:'workbench-feature',patchCurrent:true,patchSha256:'sha'}}};
  const runs=['previous','run'].map((id,i)=>({id,number:i+1,taskId:'dev',status:'completed',job:{logPath:'/log'},jobs:[]}));
  const detail={task,runs,teamReview:{current:report,history:[],reviews:[]},applications:[],checks:[],messages:[]};
  const calls=[];
  const api={call:async(name,body)=>{
    if(name==='background-tasks')return {tasks:[]};
    if(name==='background-task')return detail;
    if(name==='background-task-log')return {runId:body.runId,nextOffset:0,text:''};
    calls.push({name,body});
    if(name==='background-task-diff')return {revision:'rev',patchSha256:'sha',patch:'+example',files:['app.jsx']};
    if(name==='background-task-feature-upgrade')return {cancelled:true};
    throw Error(name);
  }};
  const ui=render(React.createElement(TaskPanel,{api,summary:{tasks:[]},selectedId:'dev',online:true,onSelect:()=>{},workbenchSection:'all'}));
  const region=await ui.findByRole('region',{name:'自主开发更新'});
  assert.equal(ui.getByText('优化卡片').nextElementSibling.firstElementChild,region);
  assert.equal(calls.length,0);
  await act(async()=>fireEvent.click(ui.getByText('应用并升级正式版…')));
  assert.deepEqual(calls.map(x=>x.name),['background-task-diff','background-task-feature-upgrade']);
  assert.equal(calls[1].body.revision,'rev');
  assert.equal(ui.queryByLabelText('文件差异'),null);
  await act(async()=>fireEvent.click(ui.getByText('查看文件差异')));
  assert.ok(ui.getByLabelText('文件差异'));
  assert.ok(region.contains(ui.getByText('应用到原工程')));
  await act(async()=>fireEvent.change(ui.getByLabelText('执行记录'),{target:{value:'previous'}}));
  assert.equal(ui.queryByText('应用并升级正式版…'),null);
  assert.equal(ui.queryByLabelText('文件差异'),null);
});

test('upgrade uses the reviewed diff or applied receipt, with a new confirmation per attempt',async()=>{
  const task={id:'dev',runId:'run',status:'completed',kind:'agent',canContinue:true,selfDevelopment:true,workspaceMode:'code'};
  const patch={patchSha256:'sha',revision:'rev'};
  const current={id:'report',runId:'run',evidence:{candidateReview:{status:'passed',patchSha256:'sha'}}};
  const calls=[];
  const action=async(name,body)=>{
    if(name==='background-task-diff')return {...patch,files:['board.css'],patch:'+a change'};
    assert.equal(name,'background-task-feature-upgrade');
    calls.push(body);return {cancelled:true};
  };
  const view=(reviewStatus,phase)=>React.createElement(AgentTaskDetail,{action,detail:{
    task:{...task,reviewStatus,featureRelease:phase&&{phase}},teamReview:{current},runs:[],
    applications:phase?[{...patch,actionId:'confirmed',createdAt:1,status:'applied'}]:[],
  }});
  const ui=render(view('pending'));
  await act(async()=>{fireEvent.click(ui.getByText('查看文件差异'));});
  assert.equal(ui.queryByText('应用并升级正式版…'),null);
  ui.rerender(view('accepted'));
  for(let i=0;i<2;i++)await act(async()=>{fireEvent.click(ui.getByText('应用并升级正式版…'));});
  assert.notEqual(calls[0].actionId,calls[1].actionId);
  assert.equal(calls[0].revision,patch.revision);
  assert.equal(calls[0].reportId,current.id);
  ui.rerender(view('accepted','applied'));
  assert.ok(ui.getByText('构建并安装正式版…'));
  assert.equal(ui.queryByText('应用到原工程'),null);
  ui.rerender(view('accepted','installed'));
  assert.equal(ui.queryByText('构建并安装正式版…'),null);
});

test('a failed update offers a confirmed retry with the receipt, without fresh employee work or a success message',async()=>{
  const task={id:'dev',runId:'run',status:'completed',kind:'agent',canContinue:false,selfDevelopment:true,
    reviewStatus:'accepted',workspaceMode:'code'};
  const receipt={status:'applied',actionId:'original',patchSha256:'sha',revision:'revision',createdAt:1};
  const failed={phase:'failed',message:'当前 Build 67 · 目标 Build 68 · 备份失败。空间不足。',logPath:'/fixture/upgrade.log'};
  const calls=[];
  const action=async(name,body)=>{calls.push({name,body});return {task:{...task,featureRelease:failed}};};
  const view=(featureRelease,patchCurrent=true)=>React.createElement(AgentTaskDetail,{action,detail:{
    task:{...task,featureRelease},runs:[],applications:[receipt],
    teamReview:{current:{id:'report',runId:'run',evidence:{candidateReview:{status:'passed',patchSha256:'sha',patchCurrent}}}},
  }});
  const ui=render(view(failed));
  assert.equal(ui.getByRole('alert').textContent,failed.message);
  assert.ok(ui.getByText(failed.logPath));
  assert.equal(ui.queryByText('接续任务'),null);
  await act(async()=>fireEvent.click(ui.getByText('重新安装…')));
  assert.equal(calls.length,1);
  assert.equal(calls[0].name,'background-task-feature-upgrade');
  assert.notEqual(calls[0].body.actionId,receipt.actionId);
  assert.equal(calls[0].body.revision,receipt.revision);
  assert.equal(calls[0].body.patchSha256,receipt.patchSha256);
  assert.equal(ui.queryByText('已应用到原工程。'),null);
  ui.rerender(view(failed,false));
  assert.equal(ui.queryByText('重新安装…'),null);
  ui.rerender(view({phase:'installing',message:'正在校验服务。'}));
  assert.equal(ui.queryByText('重新安装…'),null);
  assert.equal(ui.queryByRole('alert'),null);
  assert.ok(ui.getByRole('status'));
  const history={...failed,phase:'superseded',message:'当前 Build 77 已高于原目标 Build 68，无需重新安装。'};
  ui.rerender(view(history));
  assert.ok(ui.getByText('已有更新版本').closest('[data-phase="superseded"]'));
  assert.ok(ui.getByText(history.message));
  assert.equal(ui.queryByRole('alert'),null);
  assert.equal(ui.queryByRole('button',{name:/安装|升级|应用到原工程/}),null);
  assert.doesNotMatch(ui.container.textContent,/暂不能升级|备份失败|升级未完成/);
  const logs=ui.getByText('历史升级日志位置');
  fireEvent.click(logs);
  assert.ok(logs.parentElement.open);
  assert.ok(ui.getByText(failed.logPath));
  assert.equal(calls.length,1);
});


test('standard mode retains ordinary code tasks without exposing the development template',async()=>{
  const calls=[];
  const props={projects:projects({sceneId:'development'}),action:async(_,body)=>{calls.push(body);return {task:{id:'ordinary'}};},onSelect:()=>{}};
  const ui=renderUI(React.createElement(AgentTaskForm,props));
  assert.equal(ui.container.querySelector('option[value="self-development"]'),null);
  change(ui,'任务模板','code');
  change(ui,'任务名称','整理普通代码');
  change(ui,'任务目标','检查项目');
  await act(async()=>fireEvent.submit(ui.container.querySelector('form')));
  assert.equal(calls.length,1);
  assert.equal(calls[0].workspaceMode,'code');
  assert.ok(!Object.hasOwn(calls[0],'selfDevelopment'));
  const task={id:'code',kind:'agent',runId:'run',workspaceMode:'code',canContinue:true,permission:'full',status:'completed'};
  ui.rerender(React.createElement(AgentTaskDetail,{detail:{task},action:async name=>{
    assert.equal(name,'background-task-diff');
    return {files:['ordinary.txt'],patch:'+example',revision:'v1'};
  }}));
  await act(async()=>fireEvent.click(ui.getByText('查看文件差异')));
  assert.equal(ui.getByText('应用到原工程').disabled,false);
});

test('turning off development cannot convert a draft or replay a lost submission after changing templates',async()=>{
  const calls=[];
  const props={projects:projects(),action:async(_,body)=>{calls.push(body);throw Object.assign(Error(),{code:'network'});},onSelect:()=>{}};
  const form=enabled=>mode(enabled,React.createElement(AgentTaskForm,props));
  const ui=renderUI(form(true));
  change(ui,'任务模板','self-development');
  change(ui,'任务名称','未完成的草稿');
  change(ui,'任务目标','改工作台');
  ui.rerender(form(false));
  assert.equal(ui.container.querySelector('form'),null);
  assert.equal(calls.length,0);
  ui.rerender(form(true));
  await act(async()=>fireEvent.submit(ui.container.querySelector('form')));
  assert.equal(calls.length,1);
  change(ui,'任务模板','general');
  ui.rerender(form(false));
  assert.equal(ui.container.querySelector('form'),null);
  assert.ok(ui.getByText(/上次提交结果待核对/));
  fireEvent.click(ui.getByText('放弃草稿并新建'));
  assert.equal(ui.getByLabelText('任务名称').value,'');
  assert.equal(ui.queryByText('重试原任务提交'),null);
  assert.equal(calls.length,1);
});

test('old development projects block both task forms, including retrying their commands from a different project',async()=>{
  const calls=[],old=projects({selfDevelopment:true,sceneId:'development'});
  const api={call:async(name,body)=>{
    if(name==='background-tasks')return {tasks:[{id:'previous',title:'已保存的任务',selfDevelopment:true,status:'completed',reviewStatus:'accepted'}]};
    if(name==='background-task-start'){calls.push(body);throw Object.assign(Error(),{code:'network'});}
    return {skills:[]};
  }};
  const summary={tasks:[]};
  const panel=(enabled,data)=>mode(enabled,React.createElement(TaskPanel,{api,projects:data,summary,online:true,onSelect:()=>{},workbenchSection:'all'}));
  const ui=renderUI(panel(false,old));
  await ui.findByText('已保存的任务');
  assert.doesNotMatch(ui.container.textContent,/直接运行命令|提交 Agent 任务|升级正式版|应用到原工程|待应用/);
  assert.equal(ui.container.querySelector('form'),null);
  await act(async()=>ui.rerender(panel(true,old)));
  const command=ui.getByText('直接运行命令').closest('details').querySelector('form');
  fireEvent.change(command.querySelector('textarea'),{target:{value:'printf mock'}});
  await act(async()=>fireEvent.submit(command));
  assert.equal(calls.length,1);
  const next={state:{focus:'work',projectId:'different',revision:2},projects:[{...project,id:'different'}]};
  await act(async()=>ui.rerender(panel(false,next)));
  assert.equal(ui.queryByText('重试提交'),null);
  assert.ok(ui.getByText(/上次提交结果待核对/));
  assert.equal(calls.length,1);
});

test('standard mode keeps prior results, logs and stop controls but no review, retry or install actions',async()=>{
  const task={id:'old',runId:'run',title:'旧任务',kind:'agent',status:'running',selfDevelopment:true,workspaceMode:'code',
    permission:'full',canContinue:true,canRetry:true,management:{enabled:true},assignmentVersion:1};
  const detail={task,runs:[{id:'run',number:1,status:'running',job:{logPath:'/log'},jobs:[]}],teamReview:{
    current:{id:'report',runId:'run',status:'completed',version:1,summary:'旧的报告',evidence:{steps:[]},artifacts:[]},
    reviews:[],history:[]}};
  const calls=[];
  const api={call:async(name,body)=>{
    if(name==='background-tasks')return {tasks:[]};
    if(name==='background-task')return detail;
    if(name==='background-task-log')return {runId:body.runId,offset:body.offset,nextOffset:1,text:body.offset?'':'历史日志'};
    calls.push({name,body});return {};
  }};
  const panel=React.createElement(TaskPanel,{api,summary:{tasks:[]},online:true,onSelect:()=>{},selectedId:'old',workbenchSection:'all'});
  const ui=renderUI(panel);
  await ui.findByText('旧的报告');
  await ui.findByText('历史日志');
  assert.ok(ui.getByText('取消执行'));
  assert.ok(ui.getByText('暂停总管跟进'));
  assert.doesNotMatch(ui.container.textContent,/自主开发|重新执行|接续任务|恢复总管跟进|验收通过|要求返工|查看文件差异|应用到原工程|升级正式版/);
  await act(async()=>fireEvent.click(ui.getByText('暂停任务')));
  assert.deepEqual(calls.map(c=>c.name),['background-task-pause']);
  for(const marker of [{selfDevelopment:true},{candidateReview:true},{projectContext:{project:{selfDevelopment:true}}}]){
    const closed={...detail,task:{...task,selfDevelopment:false,...marker,status:'completed',reviewStatus:'accepted'}};
    ui.rerender(React.createElement(AgentTaskDetail,{detail:closed,action:async()=>assert.fail('read only')}));
    assert.doesNotMatch(ui.container.textContent,/接续任务|查看文件差异|应用到原工程|升级正式版/);
  }
});

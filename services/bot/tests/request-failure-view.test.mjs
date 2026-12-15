import test,{after,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {build} from 'esbuild';
import {diagnosticHint} from '../../agent/errors.mjs';
import {errorText,labels} from '../web/api.mjs';

const root=resolve(import.meta.dirname,'../../..'),require=createRequire(join(root,'engine/harness/packages/client/ui-primitives/package.json'));
const {JSDOM}=require('jsdom'),dom=new JSDOM('<!doctype html><html><body></body></html>',{url:'http://localhost/'});
globalThis.window=dom.window;globalThis.document=dom.window.document;globalThis.HTMLElement=dom.window.HTMLElement;globalThis.IS_REACT_ACT_ENVIRONMENT=true;
const React=require('react'),{render,cleanup,act,fireEvent}=require('@testing-library/react');
const directory=mkdtempSync(join(tmpdir(),'nova-request-failure-view-'));
const bundle=await build({stdin:{contents:"export {ConversationMessage} from './services/bot/web/conversation-message.jsx';",resolveDir:root},bundle:true,write:false,platform:'node',format:'cjs',jsx:'automatic',
  alias:{'@opennova/ds-bot':join(root,'engine/bot/ds-bot/src/client'),'@deepseek-ai/dsh-client-ui-primitives':join(root,'services/bot/web/harness-ui.jsx')},
  loader:{'.css':'empty','.module.css':'empty','.wasm':'binary'},
  plugins:[{name:'shared-react',setup(builder){builder.onResolve({filter:/^react(?:-dom)?(?:\/.*)?$/},args=>({path:require.resolve(args.path),external:true}));}}]});
writeFileSync(join(directory,'views.cjs'),bundle.outputFiles[0].text);
const {ConversationMessage}=require(join(directory,'views.cjs'));
afterEach(()=>cleanup());after(()=>{dom.window.close();rmSync(directory,{recursive:true,force:true});});
const bot={id:'chief',name:'OpenNova',color:'blue',avatar:{shape:'drop'}},props={roster:{bots:[bot],byId:{chief:bot},roomsById:{}},botId:bot.id,sessionId:'conversation',replyStream:{draft:null},actions:{openSession:()=>{},quote:()=>{}},onOpenTask:()=>{}};
const request={id:'request',source:'web',input:'测试输入',status:'completed',text:'旧版泛化提示',createdAt:1000};
const diagnostic=(code,extra={})=>({type:'error',code,stage:'routing',...extra});
const unavailable={focus:'clarify',projectId:null,reason:'route_unavailable',question:'话题识别服务暂时不可用，当前项目保持不变，请稍后重试。'};
const attempt=(number,d)=>({attempt:number,reason:'route_unavailable',finishKind:'error',diagnostic:d});
const viewOf=message=>render(React.createElement(ConversationMessage,{...props,message}));

test('companion shows the waiting project and cancels only the parked request even when another request is busy',async()=>{
  const row={...request,id:'parked',status:'waiting_network',binding:{projectContext:{project:{name:'医美05'}}},networkWait:{step:2,reason:'model_changed'}};
  const pending=Promise.withResolvers(),actions=[];
  const onAction=(name,id)=>{actions.push([name,id]);return pending.promise;};
  const renderMessage=message=>React.createElement(ConversationMessage,{...props,message,busy:true,online:true,onAction});
  const view=render(renderMessage(row));
  assert.ok(view.getByText('医美05'));
  assert.match(view.getByRole('status').textContent,/第 2 个模型步骤.*选回原模型/);
  const cancel=view.getByRole('button',{name:'取消等待'});
  await act(async()=>{fireEvent.click(cancel);fireEvent.click(cancel);});
  assert.equal(cancel.disabled,true);
  assert.deepEqual(actions,[['cancel','parked']]);
  await act(async()=>pending.resolve());
  view.rerender(renderMessage({...row,status:'running',networkResumeCount:1,networkWait:undefined}));
  assert.ok(view.getByText('医美05'));
  assert.ok(view.getByText('正在接续原任务…'));
  assert.equal(view.queryByRole('button',{name:'取消等待'}),null);
});

test('timeout details distinguish a delayed first output from a stalled stream and tolerate legacy timings',()=>{
  const status=(code,attempt)=>({...request,status:'failed',diagnostic:diagnostic(code,{stage:'conversation',modelStep:2}),replyTimings:{lastModelAttempt:attempt}});
  const view=viewOf(status('model_first_response_timeout',{phase:'first_response',startedAt:1000,endedAt:301000}));
  assert.match(view.container.querySelector('details').textContent,/等待首次输出 300 秒/);
  view.rerender(React.createElement(ConversationMessage,{...props,message:status('model_stream_idle_timeout',{phase:'stream',startedAt:1000,lastProgressAt:12000,endedAt:192000})}));
  assert.match(view.container.querySelector('details').textContent,/距上次输出 180 秒/);
  view.rerender(React.createElement(ConversationMessage,{...props,message:status('model_endpoint_timeout',{})}));
  assert.doesNotMatch(view.container.querySelector('details').textContent,/秒/);
});

test('the failed step shows only retries that actually started for this step',()=>{
  const failure={...request,status:'failed',diagnostic:diagnostic('model_empty_response',{stage:'conversation',modelStep:8})};
  const modelRetry={status:'failed',step:8,retry:2,startedRetries:1};
  const view=viewOf({...failure,modelRetry});
  assert.match(view.getByLabelText('本轮失败').textContent,/没有返回回答或工具调用/);
  assert.match(view.container.querySelector('details').textContent,/第 8 个模型步骤.*本步骤已自动重试 1 次/);
  for(const old of [{...modelRetry,step:7},{...modelRetry,startedRetries:undefined}]) {
    view.rerender(React.createElement(ConversationMessage,{...props,message:{...failure,modelRetry:old}}));
    assert.doesNotMatch(view.container.querySelector('details').textContent,/已自动重试/);
  }
});

test('a model failure has one readable hint and inspectable HTTP/trace facts, never a success bubble',()=>{
  const d=diagnostic('api_error',{stage:'conversation',status:403,requestId:'req_access_123',modelStep:17});
  const view=viewOf({...request,status:'failed',error:'api_error',diagnostic:d});
  assert.equal(view.getByLabelText('本轮失败').textContent,diagnosticHint(d));
  assert.equal(view.container.querySelectorAll('.bt-bubble').length,0);
  const details=view.container.querySelector('details');assert.equal(details.open,false);
  assert.match(details.textContent,/HTTP 403/);assert.match(details.textContent,/req_access_123/);
  assert.match(details.textContent,/第 17 个模型步骤/);
  assert.doesNotMatch(view.getByLabelText('本轮失败').textContent,/api_error|req_access_123/);
  assert.equal(view.container.querySelector('.bt-ubody').textContent,request.input);
});

test('08:21-style completed history displays its final network failure without changing the saved record',()=>{
  const row={...request,routing:{...unavailable,diagnostics:{attempts:2,recovered:false,failures:[attempt(1,diagnostic('network_error')),attempt(2,diagnostic('network_error'))]}}};
  const before=structuredClone(row),view=viewOf(row);
  assert.equal(view.getByLabelText('本轮失败').textContent,diagnosticHint(diagnostic('network_error')));
  assert.equal(view.container.querySelectorAll('.bt-bubble').length,0);
  assert.doesNotMatch(view.container.querySelector('.assistant-message').textContent,/旧版泛化提示|本轮已完成/);
  view.rerender(React.createElement(ConversationMessage,{...props,message:structuredClone(row)}));
  assert.equal(view.getAllByLabelText('本轮失败').length,1);assert.deepEqual(row,before);
});

test('the final failure replaces an earlier network error and recovered clarifications remain successful',()=>{
  const final=diagnostic('api_error',{status:403,requestId:'req_final_403'});
  const row={...request,routing:{...unavailable,diagnostics:{attempts:2,recovered:false,failures:[attempt(1,diagnostic('network_error')),attempt(2,final)]}}};
  const view=viewOf(row);assert.equal(view.getByLabelText('本轮失败').textContent,diagnosticHint(final));
  assert.doesNotMatch(view.getByLabelText('本轮失败').textContent,/网络/);
  const recovered={...row,text:'你希望继续哪个项目？',routing:{...row.routing,failure:null,diagnostics:{...row.routing.diagnostics,recovered:true}}};
  view.rerender(React.createElement(ConversationMessage,{...props,message:recovered}));
  assert.equal(view.queryByLabelText('本轮失败'),null);assert.equal(view.container.querySelector('.bt-bubble').textContent,recovered.text);
});

test('a genuine clarification cannot become a failure merely from a model-supplied reason',()=>{
  const row={...request,text:'请说明你希望继续哪个项目。',routing:{focus:'clarify',projectId:null,reason:'route_unavailable',question:'请说明你希望继续哪个项目。'}};
  const view=viewOf(row);assert.equal(view.queryByLabelText('本轮失败'),null);assert.equal(view.container.querySelector('.bt-bubble').textContent,row.text);
});

test('older unstructured host failures use a generic explanation rather than inventing a network cause',()=>{
  const view=viewOf({...request,routing:unavailable});
  const message=view.getByLabelText('本轮失败').textContent;
  assert.equal(message,diagnosticHint(diagnostic('agent_runtime_failed')));assert.doesNotMatch(message,/网络|代理|route_unavailable/);
  view.rerender(React.createElement(ConversationMessage,{...props,message:{...request,status:'failed',error:'private_unknown_backend_text'}}));
  assert.doesNotMatch(view.container.textContent,/private_unknown_backend_text/);
});

test('new routing failures expose their precise hint and failed streaming keeps its partial answer separate',()=>{
  const route={...unavailable,failure:diagnostic('invalid_grant')};
  const view=viewOf({...request,status:'failed',routing:route});
  assert.equal(view.getByLabelText('本轮失败').textContent,diagnosticHint(route.failure));
  const failed={...request,status:'failed',partialText:'已经显示的部分回答。',diagnostic:diagnostic('stream_interrupted',{stage:'conversation'})};
  view.rerender(React.createElement(ConversationMessage,{...props,message:failed}));
  assert.match(view.getByLabelText('未完成的回答').textContent,/已经显示的部分回答/);
  assert.equal(view.getAllByLabelText('本轮失败').length,1);
  assert.equal(view.getByLabelText('本轮失败').textContent,diagnosticHint(failed.diagnostic));
});

test('plain model errors reuse the shared hint while structured API errors retain diagnostic details',()=>{
  assert.equal(errorText({message:'incomplete_model_response'}),diagnosticHint({code:'incomplete_model_response'}));
  assert.doesNotMatch(errorText({message:'incomplete_model_response'}),/incomplete_model_response/);
  assert.match(errorText({diagnostic:diagnostic('api_error',{status:403,requestId:'req_view_1'})}),/HTTP 403.*req_view_1/);
  assert.equal(errorText({message:'invalid_project_directory'}),labels.invalid_project_directory);
});

test('an ordinary input-validation code keeps its business explanation while confirmed model errors keep diagnostics',()=>{
  for(const error of [{message:'invalid_request'},{code:'invalid_request'}])assert.equal(errorText(error),labels.invalid_request);
  assert.match(errorText({message:'invalid_request'}),/消息不能为空.*8000/);
  const model={code:'invalid_request',stage:'conversation',status:400,requestId:'req_invalid_model'};
  for(const error of [model,{diagnostic:model}]){
    const text=errorText(error);assert.match(text,/ChatGPT.*请求格式/);assert.match(text,/HTTP 400.*req_invalid_model/);
    assert.doesNotMatch(text,/消息不能为空/);
  }
});

test('a sent message keeps file and session labels readable without offering unverified actions',()=>{
  const view=viewOf({...request,input:'see @"folder/two words.txt" and @[review](dsh-session:one) /not-a-skill'});
  const file=view.container.querySelector('[data-ref-chip="file"]');
  assert.equal(file?.textContent,'two words.txt');
  assert.equal(file.closest('a,button'),null);
  assert.equal(view.container.querySelector('[data-ref-chip="session"]')?.textContent,'review');
  assert.equal(view.container.querySelector('[data-ref-chip="skill"]'),null);
  assert.ok(view.container.textContent.includes('/not-a-skill'));
});

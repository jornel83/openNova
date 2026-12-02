import test from 'node:test';
import assert from 'node:assert/strict';
import {createToolResultMessage} from '../../../engine/harness/packages/llm/llm/lib/index.js';
import {createResponsePreview} from '../../agent/response-preview.mjs';
import {createReplyStream} from '../reply-stream.mjs';
import {settleBot,watchTurnDeadline,TURN_TIMEOUT_MS,FILM_TURN_MAX_MS} from '../project.mjs';

function fixture(t,focus='work'){
  t.mock.timers.enable({apis:['Date','setTimeout']});
  const controller=new AbortController(),failures=[];
  const active={id:'request',sessionId:'session',started:true,binding:{focus,projectContext:{project:{sceneId:'film'}}},signal:controller.signal};
  active.deadline=watchTurnDeadline(active,reason=>{failures.push(reason);controller.abort();},Date.now);
  t.after(()=>active.deadline.close());
  function tool(type,callId,session=active.sessionId){
    const data=type==='tool/result'?{message:createToolResultMessage({callId,content:[],isError:false})}:{callId};
    active.deadline.observeTool(session,{type,data});
  }
  return {active,controller,failures,tool,tick:ms=>t.mock.timers.tick(ms)};
}

test('film work can finish after the original limit while its tools are making progress',async t=>{
  const f=fixture(t),pending=Promise.withResolvers(),entered=Promise.withResolvers();
  // Make any independent settleBot deadline follow the same virtual clock.
  t.mock.method(AbortSignal,'timeout',ms=>{
    const controller=new AbortController();setTimeout(()=>controller.abort(),ms);return controller.signal;
  });
  const agent={whenIdle(){entered.resolve();return pending.promise;}};
  const rt={chatOf:()=>f.active.sessionId,switchJobs:()=>[],resolveAgent:async()=>agent};
  const work=settleBot(rt,{id:'main'},f.active.signal);
  await entered.promise;
  f.tick(TURN_TIMEOUT_MS-2000);f.tool('tool/call','read-image');
  f.tick(1000);f.tool('tool/result','read-image');
  f.tick(3000);pending.resolve();
  assert.equal(await work,agent);assert.deepEqual(f.failures,[]);
  f.active.deadline.close();f.tick(FILM_TURN_MAX_MS);assert.deepEqual(f.failures,[]);
});

test('only a fresh tool call or its own result renews the film idle deadline',t=>{
  const f=fixture(t);
  f.tick(1000);f.tool('tool/call','read-image');
  f.tick(1000);f.tool('tool/result','read-image');
  f.tick(1000);
  f.tool('tool/result','read-image');f.tool('tool/call','read-image');
  f.tool('tool/result','unknown-call');f.tool('tool/call','background-call','background');
  f.tool('llm/retry','retry');
  f.tick(TURN_TIMEOUT_MS-1001);assert.deepEqual(f.failures,[]);
  f.tick(1);assert.deepEqual(f.failures,['idle']);
});

for(const enabled of [true,false])test(`answer growth renews a film request in ${enabled?'streaming':'settled'} mode`,t=>{
  const f=fixture(t),stream=createReplyStream({enabled});
  t.after(()=>stream.close());
  stream.begin(f.active.id);
  const observe=(frame,overrides={})=>stream.observe({sessionId:'session',attemptId:'answer',...frame,...overrides},f.active);
  const preview=createResponsePreview(observe,{enabled});
  const delta=text=>preview.event({type:'response.output_text.delta',delta:text,output_index:0,content_index:0,item_id:'answer'});
  preview.event({type:'response.output_item.added',output_index:0,item:{type:'message',id:'answer',role:'assistant',phase:'final_answer'}});
  f.tick(1000);delta('一');
  f.tick(TURN_TIMEOUT_MS-1000);delta('二');
  assert.deepEqual(f.failures,[]);
  f.tick(2000);
  for(const overrides of [{},{attemptId:'old'},{sessionId:'background'},{purpose:'compaction'}]){
    observe({type:'model-text',outputChars:Object.keys(overrides).length?50:2},overrides);
  }
  delta('');
  f.tick(TURN_TIMEOUT_MS-2001);assert.deepEqual(f.failures,[]);
  f.tick(1);assert.deepEqual(f.failures,['idle']);
  if(!enabled)assert.equal(stream.snapshot(),null);
});

test('continuous film work still reaches the absolute limit',t=>{
  const f=fixture(t);
  const interval=TURN_TIMEOUT_MS/2;
  for(let elapsed=interval;elapsed<FILM_TURN_MAX_MS;elapsed+=interval){
    f.tick(interval);f.tool('tool/call','call-'+elapsed);
  }
  f.tick(interval-1);assert.deepEqual(f.failures,[]);
  f.tick(1);assert.deepEqual(f.failures,['total']);
});

for(const sceneId of ['general','social',undefined])test(`work with scene ${sceneId} keeps its original turn limit`,t=>{
  const f=fixture(t);
  if(sceneId)f.active.binding.projectContext.project.sceneId=sceneId;
  else delete f.active.binding.projectContext.project.sceneId;
  f.tick(TURN_TIMEOUT_MS-2);f.tool('tool/call','read');
  f.tick(1);f.tool('tool/result','read');f.active.deadline.progress();
  f.tick(1);assert.deepEqual(f.failures,['total']);
});

for(const focus of ['routing','daily','manage'])test(`${focus} keeps its original turn limit`,t=>{
  const f=fixture(t,focus);if(focus==='routing')delete f.active.binding;
  f.tick(TURN_TIMEOUT_MS-1);f.tool('tool/call','anything');f.active.deadline.progress();
  f.tick(1);assert.deepEqual(f.failures,['total']);
});

test('an already cancelled request cannot turn into a timeout during cleanup',t=>{
  const f=fixture(t);
  f.tick(TURN_TIMEOUT_MS-1);f.active.cancelled=true;f.controller.abort();
  f.tick(FILM_TURN_MAX_MS);assert.deepEqual(f.failures,[]);
});

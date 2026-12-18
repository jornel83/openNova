import test from 'node:test';import assert from 'node:assert/strict';
import {createReplyStream} from '../reply-stream.mjs';
import {createEvents} from '../desktop/events.mjs';

function fixture(t,{enabled=true}={}){
 const events=createEvents(),seen=[],cursor=events.snapshot(()=>null).cursor;events.subscribe(cursor,e=>seen.push(e));
 const stream=createReplyStream({events,enabled,delayMs:5});const active={id:'r',started:true,sessionId:'s',signal:new AbortController().signal};
 stream.begin('r');const frame=(type,extra={})=>stream.observe({type,attemptId:'a',sessionId:'s',at:Date.now(),...extra},active);
 t.after(()=>{stream.close();events.close();});return {stream,active,frame,seen,events};
}
test('a failed attempt records header, first useful output and stall times without carrying a prior step into the next',t=>{
 const {stream,frame}=fixture(t,{enabled:false});
 frame('start');frame('request-dispatched',{at:10});frame('response-headers',{at:14});
 frame('model-progress',{progressChars:2,at:30});frame('model-text',{outputChars:5,at:40});
 frame('request-ended',{at:90});
 assert.deepEqual(stream.finish('r').replyTimings.lastModelAttempt,{startedAt:10,headersAt:14,firstProgressAt:30,lastProgressAt:40,endedAt:90,phase:'stream'});
 stream.begin('r');
 frame('start');frame('request-dispatched',{at:110});frame('model-text',{outputChars:1,at:120});
 frame('start',{attemptId:'b'});frame('request-dispatched',{attemptId:'b',at:130});
 frame('model-text',{attemptId:'a',outputChars:9,at:133});frame('request-ended',{attemptId:'b',at:140});
 assert.deepEqual(stream.finish('r').replyTimings.lastModelAttempt,{startedAt:130,endedAt:140,phase:'first_response'});
});
test('drafts are bounded full snapshots, throttled, and settled only against final result',t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const {stream,frame,seen}=fixture(t);frame('start');frame('model-text');frame('answer-start');
 for(const text of ['第','第一','第一句。'])frame('text',{text});
 t.mock.timers.tick(4);assert.equal(seen.length,1);t.mock.timers.tick(1);assert.equal(seen.length,2);
 assert.equal(seen.at(-1).payload.speechText,'第一句。');assert.equal(seen.at(-1).payload.revision,2);
 frame('settled');const result=stream.finish('r',{text:'第一句。',speechText:'第一句。'});
 assert.equal(result.replyStream.status,'settled');assert.ok(result.replyTimings.firstModelTextAt);assert.ok(result.replyTimings.firstSpeechDraftAt);
 frame('text',{text:'late'});assert.equal(stream.snapshot().text,'第一句。');
});
test('only the latest text in a burst is projected, including when settled before the timer',t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const {stream,frame,seen}=fixture(t);frame('start');frame('answer-start');
 // The second fence changes the normalization of the first, unpublished frame.
 const first='[```]x。',text=first+'[```]y。';
 frame('text',{text:first});frame('text',{text});
 assert.equal(seen.length,1);
 frame('settled');t.mock.timers.tick(10);
 assert.equal(seen.length,2);
 assert.equal(seen.at(-1).payload.status,'settled');
 assert.equal(stream.snapshot().speechText,'[]y。');
});
test('a changed projection abandons a previously exposed prefix without retracting it',t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const {stream,frame,seen}=fixture(t);frame('start');frame('answer-start');
 frame('text',{text:'[```]x。'});
 assert.equal(stream.snapshot().speechText,'[]x。');
 frame('text',{text:'[```]x。[```]y。'});t.mock.timers.tick(5);
 const last=seen.at(-1).payload;
 assert.equal(last.status,'abandoned');assert.equal(last.reason,'speech_projection_changed');
 assert.equal(last.speechText,'[]x。');
});
test('coalescing never skips raw prefix or length validation',t=>{
 const {stream,frame,seen}=fixture(t);
 for(const text of ['改。','第','第。'+'甲'.repeat(15999)]){
   stream.begin('r');frame('start');frame('answer-start');frame('text',{text:'第。'});frame('text',{text});
   assert.equal(seen.at(-1).payload.reason,'stream_changed');
 }
});
test('finish checks pending speech against the result even without a settled frame',t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const {stream,frame,seen}=fixture(t),text='第一句。';frame('start');frame('answer-start');frame('text',{text,at:42});
 const failed=stream.finish('r',{text,speechText:'不同。'});
 assert.equal(failed.replyStream.reason,'final_result_changed');
 assert.equal(failed.replyTimings.firstSpeechDraftAt,42);
 t.mock.timers.tick(10);assert.equal(seen.length,2);
});
test('a full-length answer stops extending speech but keeps publishing and validating text',t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const {stream,frame,seen}=fixture(t),text='测试句。'.repeat(4000);
 frame('start');frame('answer-start');
 for(let i=4;i<=text.length;i+=4){
   frame('text',{text:text.slice(0,i)});
   if(i%400===0)t.mock.timers.tick(5);
 }
 assert.equal(seen.length,41);
 for(const {payload} of seen)assert.equal(payload.speechText,payload.text.slice(0,560));
 const result=stream.finish('r',{text,speechText:text.slice(0,560)+'。完整结果已保留在文字界面。'});
 assert.equal(result.replyStream.text,text);
 assert.equal(result.replyStream.status,'settled');
});
test('beginning the same request again drops the pending answer timer',t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const {stream,frame,seen}=fixture(t);frame('start');frame('answer-start');frame('text',{text:'旧答案。'});
 stream.begin('r');frame('start',{attemptId:'b'});frame('answer-start',{attemptId:'b'});
 t.mock.timers.tick(5);assert.equal(seen.length,2);assert.equal(seen.at(-1).payload.attemptId,'b');
});
test('other sessions, compaction and cancelled request callbacks are ignored',t=>{
 const {stream,frame,active}=fixture(t);
 frame('start',{sessionId:'other'});frame('answer-start',{sessionId:'other'});assert.equal(stream.snapshot(),null);
 frame('start',{purpose:'compaction'});frame('answer-start',{purpose:'compaction'});assert.equal(stream.snapshot(),null);
 active.cancelled=true;frame('start');frame('answer-start');assert.equal(stream.snapshot(),null);
});
test('replacement and cancellation invalidate previews; partial text is not a completed answer',t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const {stream,frame,seen}=fixture(t);frame('start');frame('answer-start');frame('text',{text:'第一句。'});
 t.mock.timers.tick(5);frame('text',{text:'第一句。不要播报。'});
 frame('start',{attemptId:'b'});assert.equal(seen.at(-1).payload.status,'abandoned');
 assert.equal(seen.at(-1).payload.speechText,'第一句。');
 frame('answer-start',{attemptId:'b'});frame('text',{attemptId:'b',text:'重新回答。'});
 t.mock.timers.tick(5);assert.equal(seen.at(-1).payload.speechText,'重新回答。');
 frame('text',{attemptId:'b',text:'重新回答。取消。'});
 stream.cancel('r');assert.equal(stream.snapshot().status,'abandoned');
 const count=seen.length;t.mock.timers.tick(10);assert.equal(seen.length,count);
 const failed=stream.finish('r',undefined,{cancelled:true});assert.equal(failed.partialText,'重新回答。取消。');assert.equal(failed.text,undefined);
 assert.equal(failed.replyStream.speechText,'重新回答。');
});
test('final answer disagreement invalidates early speech while preserving authoritative result',t=>{
 const {stream,frame}=fixture(t);frame('start');frame('answer-start');frame('text',{text:'第一句。'});
 const result=stream.finish('r',{text:'第二句。',speechText:'第二句。'});
 assert.equal(result.replyStream.status,'abandoned');assert.equal(result.replyStream.reason,'final_result_changed');
});
test('settled fallback publishes no drafts',t=>{
 const {stream,frame,seen}=fixture(t,{enabled:false});frame('start');frame('answer-start');frame('text',{text:'答案。'});
 stream.finish('r',{text:'答案。',speechText:'答案。'});assert.equal(stream.snapshot(),null);assert.equal(seen.length,0);
});

test('a new stream for a resumed request advances beyond the abandoned preview revision',t=>{
  const {stream,frame}=fixture(t);
  stream.begin('r',23);frame('start');frame('answer-start');frame('text',{text:'部分结果。'});
  const saved=stream.finish('r',undefined,{error:Error('offline')});
  stream.begin('r');frame('start',{attemptId:'b'});frame('answer-start',{attemptId:'b'});
  assert.ok(saved.replyStream.revision>23);
  assert.ok(stream.snapshot('r').revision>saved.replyStream.revision);
});

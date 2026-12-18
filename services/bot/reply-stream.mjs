/** Bounded, ephemeral answer previews. Only Requests settles durable results. */
import {createReplySpeechPrefix} from './reply-speech.mjs';

export function createReplyStream({events,enabled=true,now=Date.now,delayMs=40}={}) {
  const states=new Map();let latest,closed=false;
  const copy=state=>state?.draft?structuredClone({...state.draft,timings:state.timings}):null;
  const emit=state=>{clearTimeout(state.timer);state.timer=undefined;if(closed||!state.draft)return;
    state.draft.revision=++state.revision;events?.publish('reply.stream',copy(state),state.id);};
  const abandon=(state,reason)=>{if(!state?.draft||state.draft.status==='abandoned')return;
    state.draft.status='abandoned';state.draft.reason=reason;emit(state);};
  // A snapshot can expose speech before the timer fires. Compare every new
  // projection to the last exposed prefix, including on an immediate finish.
  const flushSpeech=state=>{
    if(!state.timer)return true;
    const speechText=state.project(state.draft.text);
    if(!speechText.startsWith(state.draft.speechText)){
      abandon(state,'speech_projection_changed');return false;
    }
    state.draft.speechText=speechText;
    if(speechText)state.timings.firstSpeechDraftAt??=state.lastTextAt;
    return true;
  };
  const schedule=state=>{
    if(state.timer)return;
    state.timer=setTimeout(()=>{if(flushSpeech(state))emit(state);},delayMs);
    state.timer.unref?.();
  };
  return {
    enabled,
    begin(id,priorRevision=0){
      if(closed)return;
      clearTimeout(states.get(id)?.timer);
      const revision=Math.max(states.get(id)?.revision??0,priorRevision);
      const state={id,revision,timings:{submittedAt:now()}};states.set(id,state);latest=id;
      while(states.size>32){const key=states.keys().next().value;clearTimeout(states.get(key).timer);states.delete(key);}
    },
    observe(frame,active){
      if(closed||!active||active.cancelled||active.signal?.aborted||!active.started||
        frame.purpose==='compaction'||frame.sessionId!==active.sessionId)return;
      const state=states.get(active.id);if(!state||state.finished)return;
      if(frame.type==='start'){
        if(state.attemptId!==frame.attemptId){
          state.progress={outputChars:0,progressChars:0};
          delete state.timings.lastModelAttempt;
        }
        if(state.draft&&state.attemptId!==frame.attemptId)abandon(state,'attempt_replaced');
        state.attemptId=frame.attemptId;state.timings.modelRequestedAt??=frame.at;
      }
      if(frame.attemptId!==state.attemptId)return;
      if(frame.type==='request-dispatched')state.timings.lastModelAttempt={startedAt:frame.at,phase:'first_response'};
      const attempt=state.timings.lastModelAttempt;
      if(attempt){
        if(frame.type==='response-headers')attempt.headersAt=frame.at;
        if(frame.type==='model-completed')attempt.phase='complete';
        if(frame.type==='request-ended')attempt.endedAt=frame.at;
      }
      if(frame.type==='model-text')state.timings.firstModelTextAt??=frame.at;
      if(state.progress&&(frame.type==='model-text'||frame.type==='model-progress')){
        const key=frame.type==='model-text'?'outputChars':'progressChars';
        if(Number.isSafeInteger(frame[key])&&frame[key]>state.progress[key]){
          state.progress[key]=frame[key];active.deadline?.progress();
          if(attempt){
            attempt.phase='stream';
            attempt.firstProgressAt??=frame.at;
            attempt.lastProgressAt=frame.at;
          }
        }
      }
      if(frame.type==='model-completed')state.timings.modelCompletedAt=frame.at;
      if(['model-completed','abandoned','settled'].includes(frame.type))delete state.progress;
      if(!enabled)return;
      if(frame.type==='answer-start'){
        state.project=createReplySpeechPrefix();
        state.draft={requestId:state.id,attemptId:frame.attemptId,revision:state.revision,status:'streaming',text:'',speechText:'',speechEligible:true};
        emit(state);
      }else if(frame.type==='text'&&state.draft?.status==='streaming'){
        // Validate every cumulative frame. Slice equality keeps the comparison
        // in the fast string path even for long UTF-16 prefixes on Node 24.
        const previous=state.draft.text;
        if(typeof frame.text!=='string'||frame.text.length>16000||frame.text.slice(0,previous.length)!==previous)return abandon(state,'stream_changed');
        state.draft.text=frame.text;state.lastTextAt=frame.at;
        state.timings.firstDraftAt??=frame.at;
        schedule(state);
      }else if(frame.type==='settled'){
        state.timings.modelCompletedAt=frame.at;
        if(state.draft?.status==='streaming'&&flushSpeech(state)){state.draft.status='settled';emit(state);}
      }else if(frame.type==='abandoned')abandon(state,frame.reason);
    },
    finish(id,result,{error,cancelled=false}={}){
      const state=states.get(id);if(!state)return {};
      state.finished=true;state.timings.botCompletedAt=now();
      if(error||cancelled)abandon(state,cancelled?'cancelled':'request_failed');
      else if(state.draft&&state.draft.status!=='abandoned'&&flushSpeech(state)){
        if(result?.text!==state.draft.text||!result?.speechText?.startsWith(state.draft.speechText))abandon(state,'final_result_changed');
        else {state.draft.status='settled';emit(state);}
      }
      return {replyTimings:{...state.timings},...(state.draft?{replyStream:copy(state),...(error||cancelled?{partialText:state.draft.text}:{})}:{})};
    },
    cancel(id){const state=states.get(id);if(state)abandon(state,'cancelled');},
    snapshot(id=latest){const state=states.get(id);if(state)flushSpeech(state);return copy(state);},
    close(){closed=true;for(const state of states.values())clearTimeout(state.timer);states.clear();},
  };
}

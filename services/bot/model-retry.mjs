import {errorEvent} from '../agent/errors.mjs';

/** Observe native retries; scheduling, cancellation and history stay owned by DSH. */
export function installModelRetryObserver(ctx,{ops,requests,onRetry=()=>{}}){
  ctx.on('session/event',(session,event)=>{
    const active=requests.active,data=event.data??{};
    if(!active?.started||session.id!==active.sessionId)return;
    if(['step/start','assistant/message','turn/end'].includes(event.type))delete active.shortAnswerSession;
    const previous=ops.request(active.id).modelRetry;
    // A reconnect starts a native turn at one while the project continues at its parked step.
    const step=Number.isSafeInteger(data.step)?data.step+(active.checkpoint?.step??1)-1:undefined;
    let retry;
    if(event.type==='llm/retry'){
      if(active.cancelled||data.provider!=='opennova-chatgpt')return;
      const sameStep=previous?.retryId===data.retryId&&previous.turn===data.turn&&previous.step===step;
      retry={status:'waiting',retryId:data.retryId,turn:data.turn,step,
        retry:data.retry,maxRetries:data.maxRetries,delayMs:data.delayMs,startedRetries:sameStep?(previous.startedRetries??0):0,
        diagnostic:errorEvent(data.failure,'conversation')};
    }else if(previous&&data.turn===previous.turn){
      if(event.type==='llm/retry-started'&&data.retryId===previous.retryId&&step===previous.step&&data.retry===previous.retry&&
          previous.status==='waiting'&&data.retry>previous.startedRetries&&data.retry<=previous.maxRetries&&!active.cancelled){
        retry={...previous,status:'requesting',startedRetries:data.retry};
        active.deadline?.progress();
        if(previous.diagnostic?.code==='model_output_recovery_requested')active.shortAnswerSession=session.id;
      }else if(event.type==='assistant/message'&&step===previous.step&&!data.interrupted)
        retry={...previous,status:'recovered'};
      else if(event.type==='turn/end'&&['waiting','requesting'].includes(previous.status))
        retry={...previous,status:active.cancelled?'cancelled':data.reason?.kind==='completed'?'recovered':data.reason?.kind==='error'?'failed':'cancelled'};
    }
    if(!retry)return;
    retry.updatedAt=Date.now();
    ops.finish(active.id,{modelRetry:retry});
    onRetry({bridgeRequestId:active.id,sessionId:session.id,...retry});
  });
}

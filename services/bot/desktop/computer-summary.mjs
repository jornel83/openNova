import {errorEvent} from '../../agent/errors.mjs';
import {createTextCompletion} from '../../agent/text-completion.mjs';
import {computerEvidence,computerReceiptText} from './computer-receipts.mjs';

const unavailable=()=>Error('computer_summary_unavailable');
const system='仅用中文简短概括以下按顺序核实的电脑操作回执。明确区分已核实结果和只发出点击的操作。不要推测应用、输入内容或最终效果，不要建议重做，也不要生成命令或链接。';

function relevant(record){
  return record.computerOnly===true&&record.source==='web'&&['completed','failed','cancelled'].includes(record.status)&&
    record.binding?.focus==='work'&&record.projectId&&record.binding.projectId===record.projectId&&
    record.sessionId&&record.sessionId===record.binding.sessionId;
}

// Host events start with the admitted user message. Stored sessions can include
// other requests, earlier failures and later turns, so anchor by the RPC id.
export function computerReport(record,events){
  if(!relevant(record))return {};
  const start=events.findIndex(e=>e.type==='user/message'&&e.data?.source?.kind==='user'&&e.data.source.rpcId===record.id);
  if(start<0)return {};
  // Harness can append runtime context and the skill catalog inside the same step.
  const end=events.findIndex((e,i)=>i>start&&(e.type==='turn/end'||e.type==='turn/start'||
    e.type==='user/message'&&!['runtime-context','skill-catalog'].includes(e.data?.source?.kind)));
  const terminal=events[end];
  if(terminal?.type!=='turn/end'||!Number.isSafeInteger(terminal.data?.turn))return {};
  const reason=terminal.data.reason?.kind;
  if(record.status==='completed'&&reason!=='completed')return {};
  const turn=events.slice(start+1,end).filter(e=>e.data?.turn===terminal.data.turn);
  const calls=turn.filter(e=>e.type==='tool/call');
  if(!calls.some(e=>e.data.name==='computer_use')&&(record.tool||calls.length||record.status!=='completed'))return {};
  const result=computerEvidence(turn);
  const receipts=result.computerReceipts;
  if(record.status!=='failed'||reason!=='error'||!receipts?.length)return result;
  const last=turn.findLast(e=>['step/start','assistant/message','assistant/attempt'].includes(e.type));
  const step=record.diagnostic?.modelStep;
  // Partial receipts can be displayed. Only a subsequent failed model attempt
  // with every tool accounted for can be summarized.
  if(record.diagnostic?.stage!=='conversation'||!Number.isSafeInteger(step)||step<2||
    last?.type!=='assistant/attempt'||last.data.step!==step||
    !Array.isArray(last.data.stream)||last.data.stream.at(-1)?.chunk?.reason?.kind!=='error'||
    calls.length!==receipts.length||calls.some(e=>e.data.step>=step))return result;
  let ref=record.computerModelRef;
  if(!ref&&record.foregroundProvider==='chatgpt'){
    // Before build 40 only ChatGPT retained the exact selected model in its
    // replay metadata. Never infer a destination from current settings.
    const models=new Set(turn.filter(e=>e.type==='assistant/message').map(e=>
      Array.isArray(e.data.stream)&&e.data.stream.at(-1)?.chunk?.replayState?.response?.model));
    const [model]=models;
    if(models.size===1&&typeof model==='string'&&/^[\w.-]{1,100}$/.test(model))ref={id:'chatgpt',model};
  }
  if(!ref||ref.id!==record.foregroundProvider)return result;
  return {...result,computerModelRef:ref,computerSummary:{status:'ready',attempt:0}};
}

// Recover metadata only. Never acquire a write handle, start a turn, open an
// application, or dispatch a model request during startup.
export async function restoreComputerSummaries(ops,readSession){
  const sessions=new Map();
  for(let record of ops.list('request')){
    if(!relevant(record))continue;
    if(record.computerSummary?.status==='pending'){
      record={...record,computerSummary:{status:'interrupted',attempt:record.computerSummary.attempt}};
      ops.put(record);
    }
    if(!record.computerOutcome&&record.tool==='computer_use'){
      if(!sessions.has(record.sessionId))sessions.set(record.sessionId,[]);
      sessions.get(record.sessionId).push(record);
    }
  }
  for(const [id,records] of sessions){
    let events;
    try{events=await readSession(id);}catch{continue;} // Older sessions may have been removed.
    for(const record of records){
      const recovered=computerReport(record,events);
      if(!recovered.computerOutcome)continue;
      // Never replace an existing summary attempt or revise past evidence.
      if(record.computerReceipts&&JSON.stringify(record.computerReceipts)!==JSON.stringify(recovered.computerReceipts))continue;
      ops.put({...recovered,...record,computerOutcome:recovered.computerOutcome});
    }
  }
}

// Summary requests have no agent, message history, attachments or tools.
// The browser supplies only a request identity and a compare-and-set counter.
export function createComputerSummary({ops,requests,models,project,hasReview,clientFactory,home,signal}){
  return body=>{
    if(typeof body?.id!=='string'||!Number.isSafeInteger(body.attempt)||body.attempt<0||
      Object.keys(body).length!==2)throw unavailable();
    const {id,attempt}=body;
    return requests.exclusive(async()=>{
      let record;
      try{record=ops.request(id);}catch{throw unavailable();}
      const scope=project(),ref=record.computerModelRef,prior=record.computerSummary;
      if(!relevant(record)||record.status!=='failed'||scope.focus!=='work'||scope.projectId!==record.projectId||
        !ref||ref.id!==record.foregroundProvider||!prior||hasReview())throw unavailable();
      if(!['ready','failed','interrupted'].includes(prior.status)||prior.attempt!==attempt)
        throw Error('computer_summary_stale');
      const receipts=record.computerReceipts;
      if(!Array.isArray(receipts)||!receipts.length||receipts.length>24||!receipts.every(code=>computerReceiptText(code)))
        throw unavailable();
      const active=models.activeRef();
      if(ref.id!==active.id||ref.model!==active.model||ref.id!=='chatgpt'&&ref.endpointKey!==active.endpointKey)
        throw Error('computer_summary_model_changed');
      const provider=models.resolveRef(active);
      const complete=createTextCompletion({getProvider:()=>provider,modelProviderHome:home,clientFactory});
      const save=state=>{
        const computerSummary={attempt:attempt+1,...state};
        // Preserve the failed turn, its original timestamps and audit evidence.
        ops.put({...ops.request(id),computerSummary});
        return {computerSummary};
      };
      const timeout=AbortSignal.timeout(45000);
      const abort=AbortSignal.any([timeout,signal]);
      abort.throwIfAborted();
      save({status:'pending'});
      let text;
      try{
        text=await complete({system,text:receipts.map(computerReceiptText).join('\n'),signal:abort});
        abort.throwIfAborted();
        if(text.length>2000)throw Error('response_too_large');
      }catch(error){
        if(signal.aborted)return save({status:'interrupted'});
        return save({status:'failed',diagnostic:errorEvent(timeout.aborted?Error('agent_timeout'):error,'conversation')});
      }
      return save({status:'completed',text:text.trim()});
    });
  };
}

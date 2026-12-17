// The bridge journal is the checkpoint. Timers and reachability probes own no
// model or tool execution and may be discarded when the process exits.
import {createHash} from 'node:crypto';

export function networkTarget(provider, googleProjectId) {
  if (!provider) return null;
  let url;
  if(provider.id==='chatgpt'){
    url='https://api.openai.com/v1/responses';
  }else if(provider.id==='google') {
    if(!googleProjectId)return null;
    url='https://aiplatform.googleapis.com/v1/projects/'+encodeURIComponent(googleProjectId)+'/locations/global/endpoints/openapi/chat/completions';
  }else if(provider.baseUrl){
    url=provider.baseUrl+'/chat/completions';
  }else return null;
  const key=createHash('sha256').update(JSON.stringify([provider.id,provider.model,url])).digest('hex');
  return {url,key};
}

export async function modelEndpointReachable(target,signal) {
  // 401 and 405 establish reachability too. Never send project input, provider
  // keys, cookies, or a generation request to test whether connectivity is back.
  const response=await fetch(target.url,{method:'HEAD',credentials:'omit',redirect:'manual',
    signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])});
  await response.body?.cancel();
  return true;
}

const delayFor=attempt=>Math.min(60_000,5000*2**Math.min(attempt-1,4));

export function interruptComputerRequest(ops,id) {
  ops.finish(id,{status:'interrupted',error:'computer_interrupted',networkWait:undefined,
    networkResumePhase:undefined,modelRetry:undefined,diagnostic:undefined,userMessage:undefined});
}

export class NetworkWaitQueue {
  constructor({ops,target,reason,available,resume,probe=modelEndpointReachable,now=Date.now}) {
    Object.assign(this,{ops,target,reason,available,resume,probe,now});
    this.waiting=new Map();
    // A desktop observation belongs to the admitted request. Preserve its pin
    // while this process lives; an unreferenced window path never goes on disk.
    this.desktopPins=new Map();
  }
  restore(record) {
    if(record.computerOnly!==true&&record.status==='waiting_network'&&record.networkWait)this.waiting.set(record.id,record.networkWait);
  }
  start() {this.started=true;this.schedule();}
  stop() {
    this.started=false;clearTimeout(this.timer);
    this.inflight?.controller.abort();this.waiting.clear();this.desktopPins.clear();
  }
  cancel(id) {
    if(!this.waiting.delete(id))return false;
    this.desktopPins.delete(id);
    if(this.inflight?.id===id)this.inflight.controller.abort();
    this.ops.finish(id,{status:'cancelled',networkWait:undefined,diagnostic:undefined,userMessage:undefined,error:undefined});
    this.schedule();return true;
  }
  park(record,active,diagnostic,preview) {
    // Only a failed native model step in a committed project conversation may
    // enter recovery. Routing, maintenance, tool failures and user stops cannot.
    if(record.computerOnly===true||active.computerOnly===true||
       diagnostic.code!=='model_network_unavailable'||diagnostic.stage!=='conversation'||!diagnostic.modelStep||
       !record.sessionId||!active.started||active.projectChanged||active.binding?.focus!=='work'||!active.networkTarget)return false;
    const prior=active.networkResume?active.checkpoint:null;
    const attempt=prior?prior.attempt+1:1;
    const step=diagnostic.modelStep;
    const networkWait={step,attempt,targetKey:active.networkTarget.key,reason:'offline',
      fileReferences:active.fileReferences??[],objectReads:[...(active.objectReads??[])],
      activeElapsedMs:(prior?.activeElapsedMs??0)+Math.max(0,this.now()-active.sliceStartedAt),
      since:prior?.since??this.now(),nextRetryAt:this.now()+delayFor(attempt)};
    this.ops.finish(record.id,{...preview,status:'waiting_network',sessionId:active.sessionId,networkWait,
      networkResumePhase:undefined,diagnostic,modelRetry:undefined,error:undefined,userMessage:undefined});
    this.waiting.set(record.id,networkWait);
    if(active.entryOpenDocument)this.desktopPins.set(record.id,active.entryOpenDocument);
    this.schedule();return true;
  }
  schedule() {
    clearTimeout(this.timer);
    if(!this.started||this.inflight||!this.available()||!this.waiting.size)return;
    let first;
    for(const entry of this.waiting)if(!first||entry[1].nextRetryAt<first[1].nextRetryAt)first=entry;
    this.timer=setTimeout(()=>this.check(first[0],first[1]),Math.max(0,first[1].nextRetryAt-this.now()));
    this.timer.unref?.();
  }
  later(id,wait,reason) {
    // A failed or rejected probe also crosses an asynchronous boundary.
    if(!this.canWait(this.ops.request(id)))return;
    const attempt=reason==='offline'?wait.attempt+1:wait.attempt;
    const nextRetryAt=this.now()+(reason==='offline'?delayFor(attempt):60_000);
    const next={...wait,attempt,reason,nextRetryAt};
    this.ops.finish(id,{networkWait:next});this.waiting.set(id,next);
  }
  canWait(record) {
    if(record.status==='waiting_network'&&record.computerOnly!==true)return true;
    this.waiting.delete(record.id);this.desktopPins.delete(record.id);
    if(record.status==='waiting_network')interruptComputerRequest(this.ops,record.id);
    return false;
  }
  validate(record,wait) {
    if(!this.canWait(record))return null;
    const reason=this.reason(record);
    if(reason==='stale'){
      this.waiting.delete(record.id);this.desktopPins.delete(record.id);
      this.ops.finish(record.id,{status:'interrupted',networkWait:undefined,diagnostic:undefined,error:'network_resume_context_changed'});
      return null;
    }
    let target;
    try{target=this.target();}catch{ /* Invalid or removed model settings cannot receive a saved turn. */ }
    if(reason||target?.key!==wait.targetKey) {
      this.later(record.id,wait,reason||'model_changed');return null;
    }
    return target;
  }
  async check(id,wait) {
    if(!this.started||this.inflight||this.waiting.get(id)!==wait||!this.available())return this.schedule();
    const controller=new AbortController();
    this.inflight={id,controller};
    try{
      const record=this.ops.request(id);
      const target=this.validate(record,wait);
      if(!target)return;
      const ready=await this.probe(target,controller.signal);
      if(controller.signal.aborted||this.waiting.get(id)!==wait)return;
      if(!ready){this.later(id,wait,'offline');return;}
      const pending=this.ops.request(id);
      if(!this.available()||!this.validate(pending,wait))return;
      // Claim synchronously, with no gap in which a second timer or an incoming
      // /ask can start the same continuation.
      this.resume(pending,this.desktopPins.get(id));
      this.waiting.delete(id);this.desktopPins.delete(id);
    }catch{
      if(!controller.signal.aborted&&this.waiting.get(id)===wait)this.later(id,wait,'offline');
    }finally{
      this.inflight=null;this.schedule();
    }
  }
}

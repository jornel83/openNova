/** Serial foreground admission; client lifetimes do not own the running work. */
import {diagnosticHint,errorEvent} from '../agent/errors.mjs';
import {NetworkWaitQueue,interruptComputerRequest} from './projects/network-wait.mjs';
import {publicRequest} from './operations.mjs';
import {computerReport} from './desktop/computer-summary.mjs';
export class Requests {
  constructor(ops,run,{context,events,replyStream,admit,openDocuments,networkRecovery}={}) {
    this.admit=admit;this.openDocuments=openDocuments;
    this.context=context;this.events=events;this.replyStream=replyStream;
    this.ops=ops;this.run=run;
    if(networkRecovery)this.network=new NetworkWaitQueue({...networkRecovery,ops,available:()=>!this.closed&&!this.active&&!this.mutation,
      resume:(record,desktopPin)=>this.start(record,true,desktopPin)});
    for(let r of ops.list('request')){
      // A saved restriction is never permission to replay a desktop action.
      if(r.computerOnly===true){
        if(['queued','running','waiting_network'].includes(r.status))interruptComputerRequest(ops,r.id);
        continue;
      }
      if(r.status==='running'&&r.networkResumePhase==='claiming'&&r.networkWait&&this.network)
        r=ops.finish(r.id,{status:'waiting_network',networkResumePhase:undefined});
      else if(['queued','running'].includes(r.status))ops.finish(r.id,{status:'interrupted',error:'host_restarted_check_state_before_retry'});
      this.network?.restore(r);
    }
  }
  submit(id,text,source='text',entry,interactiveWeb=false) {
    let prior;try{prior=this.ops.request(id);}catch(e){if(e.message!=='unknown_id')throw e;}
    if(this.closed)throw Error('host_stopping');
    if((this.active||this.mutation)&&!prior)throw Error('bot_busy');
    const input={...entry,id,text,source};
    delete input.computerOnly;delete input.computerPreparing;delete input.interactiveWeb;
    const {computerOnly,...admitted}=prior?{}:this.admit?.(input,interactiveWeb===true)??{};
    if(interactiveWeb===true&&source==='web'&&computerOnly===true)admitted.computerOnly=true;
    const r=this.ops.submit(id,text,source,prior?.context??admitted.context??this.context?.capture(),admitted);
    if(r.duplicate)return r;
    this.start(r,false,undefined,interactiveWeb);
    return r;
  }
  start(r,networkResume,desktopPin,interactiveWeb=false) {
    if(r.computerOnly===true&&(networkResume||interactiveWeb!==true||r.source!=='web'||r.status!=='queued'))
      throw Error('computer_interrupted');
    const {id,input,source}=r,controller=new AbortController();
    const current={id,inputText:input,events:[],cancelled:false,controller,signal:controller.signal,
      ...(r.shortVideoRef?{videoDiscussion:true}:{}),
      interactiveWeb:interactiveWeb===true&&!networkResume,...(r.computerOnly===true?{computerOnly:true,computerPreparing:true}:{}),
      networkResume,sliceStartedAt:this.network?.now()??Date.now()};
    if(this.network){try{current.networkTarget=this.network.target();}catch{}}
    if(networkResume){
      current.checkpoint=r.networkWait;
      current.savedBinding=r.binding;
      current.entryOpenDocument=desktopPin;
      current.objectReads=new Map(r.networkWait.objectReads??[]);
      this.ops.finish(id,{status:'running',networkResumePhase:'claiming',phase:'model',diagnostic:undefined,
        networkResumeCount:(r.networkResumeCount??0)+1,modelRetry:undefined,partialText:undefined,replyStream:undefined});
      current.markNetworkResumeAdmitted=()=>{
        current.signal.throwIfAborted();
        this.ops.finish(id,{networkResumePhase:undefined,networkWait:undefined});
      };
    }
    this.active=current;
    if(this.openDocuments&&!networkResume&&!current.videoDiscussion){
      // Pin the window when Send is accepted, before routing or model latency.
      // Unreferenced desktop paths stay out of the request journal and prompt.
      try{current.entryOpenDocument=Promise.resolve(this.openDocuments.capture({source})).catch(()=>({status:'unavailable'}));}
      catch{current.entryOpenDocument=Promise.resolve({status:'unavailable'});}
    }
    this.replyStream?.begin(id,networkResume?r.replyStream?.revision:0);
    current.work=Promise.resolve().then(async()=>{
      if(current.cancelled)return;
      if(!networkResume)this.ops.finish(id,{status:'running',startedAt:Date.now()});
      const result=await this.run(r,current);
      if(current.cancelled)return;
      const report=current.computerOnly?computerReport({...this.ops.request(id),status:'completed'},current.events):{};
      this.ops.finish(id,{...result,...report,...this.replyStream?.finish(id,result),networkResumePhase:undefined,networkWait:undefined,status:'completed'});
    }).catch(error=>{
      if(current.cancelled)return;
      const diagnostic=errorEvent(error,error?.stage??'conversation');
      if(current.checkpoint&&diagnostic.modelStep)diagnostic.modelStep+=current.checkpoint.step-1;
      const preview=this.replyStream?.finish(id,undefined,{error});
      if(!current.computerOnly&&this.network?.park(this.ops.request(id),current,diagnostic,preview))return;
      const report=current.computerOnly?computerReport({...this.ops.request(id),status:'failed',diagnostic},current.events):{};
      this.ops.finish(id,{...preview,...report,networkResumePhase:undefined,networkWait:undefined,status:'failed',
        error:diagnostic.code,diagnostic,userMessage:diagnosticHint(diagnostic)});
    })
      .finally(async()=>{try{await current.cancelling;}catch{}if(current.cancelError)return;this.settle(current);});
  }
  async exclusive(fn) {
    if(this.closed)throw Error('host_stopping');
    if(this.active||this.mutation)throw Error('bot_busy');
    const work=Promise.resolve().then(fn);this.mutation=work;
    try{return await work;}finally{if(this.mutation===work){this.mutation=undefined;this.events?.publish('request.updated',{busy:false});this.network?.schedule();}}
  }
  async close() {
    this.closed=true;this.network?.stop();
    if(this.active)await this.cancel(this.active.id,{shutdown:true});
    await this.mutation?.catch(()=>{});
  }
  async cancel(id,{shutdown=false}={}) {
    if(this.network?.cancel(id))return this.ops.request(id);
    const current=this.active;
    if(current?.id===id){
      if(!shutdown)current.restoreWaitOnShutdown=false;
      else if(!current.cancelled&&current.networkResume&&this.ops.request(id).networkResumePhase==='claiming'){
        current.restoreWaitOnShutdown=true;
      }
      current.cancelled=true;current.controller.abort();
      this.replyStream?.cancel(id);
      current.cancelling??=Promise.resolve().then(()=>current.cancel?.()).then(()=>{delete current.cancelError;},error=>{
        current.cancelError=true;this.ops.finish(id,{error:'cancel_cleanup_failed'});throw error;
      });
      try{await current.cancelling;}catch(error){current.cancelling=undefined;throw error;}
      await current.work;this.settle(current);
    }
    return this.ops.request(id);
  }
  settle(current){
    if(this.active!==current)return;
    if(current.restoreWaitOnShutdown)this.ops.finish(current.id,{status:'waiting_network',networkResumePhase:undefined});
    else if(current.cancelled)this.ops.finish(current.id,{
      ...(current.computerOnly?computerReport({...this.ops.request(current.id),status:'cancelled'},current.events):{}),
      ...this.replyStream?.finish(current.id,undefined,{cancelled:true}),status:current.timedOut?'failed':'cancelled',networkWait:undefined,networkResumePhase:undefined,error:current.timedOut?'agent_timeout':undefined,
      ...(current.timedOut?{timeoutReason:current.timeoutReason}:{}),
      diagnostic:current.timedOut?errorEvent(Error('agent_timeout'),'conversation'):undefined,
      userMessage:current.timedOut?diagnosticHint({code:'agent_timeout'}):undefined});
    this.active=undefined;this.events?.publish('request.updated',publicRequest(this.ops.request(current.id)),current.id);this.network?.schedule();
  }
}

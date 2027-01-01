/** Durable rules and deliveries. Event consumption and new Runs commit together. */
import {isAbsolute,join} from 'node:path';
import {readFileSync,realpathSync,statSync} from 'node:fs';
import {eventHash,fileObservation,watchedPaths,githubSource,githubComments} from './event-sources.mjs';
import {assertTaskOpen,taskIsClosed} from './closure.mjs';
const assertOpen=(tasks,task)=>tasks.assertOpen?tasks.assertOpen(task):assertTaskOpen(task);
const idOk=v=>typeof v==='string'&&/^[\w-]{1,100}$/.test(v);
const active=new Set(['queued','running','pausing','cancelling']);

function ruleState(rule,now){
  if(!rule.enabled)return 'disabled';
  if(!(rule.expiresAt>now))return 'expired';
  if(!(rule.usedRuns<rule.maxRuns))return 'exhausted';
  return rule.sourceStopped?'attention':'enabled';
}

// Agent tasks pre-dating project bindings stored their original root in cwd.
// Neither the selected project nor the host default can repair an ambiguous binding.
function fileWorkspace(task){
  const root=task.sourceWorkspace??task.cwd;
  if(task.kind!=='agent'||typeof root!=='string'||!isAbsolute(root))return null;
  if(task.sourceWorkspace==null&&[task.specWorkspace,task.projectContext?.project?.workspace].some(path=>path!=null&&path!==root))return null;
  return root;
}
function availableWorkspace(task){
  const root=fileWorkspace(task);
  // A canonical directory saved at admission must not turn into a link to another project.
  try{if(root&&realpathSync(root)===root&&statSync(root).isDirectory())return root;}catch{}
  return null;
}
function observeFiles(task,rule){
  const workspace=availableWorkspace(task);
  if(!workspace)throw Error('event_workspace_unavailable');
  return {workspace,...fileObservation(workspace,rule.source.paths)};
}
function fileBaseline(task,rule){
  const {workspace,digest}=observeFiles(task,rule);
  return {workspace,baseline:digest};
}
export class TaskEventEngine{
  constructor(tasks,{now=Date.now,fetcher=fetch,githubTokenPath}={}){
    Object.assign(this,{tasks,db:tasks.db,now,fetcher,githubTokenPath});this.controller=new AbortController();this.nextPoll=0;
    for(const kind of ['event','rule','delivery'])this.db.exec(`CREATE TABLE IF NOT EXISTS background_${kind} (id TEXT PRIMARY KEY, body TEXT NOT NULL)`);
    this.db.exec("CREATE INDEX IF NOT EXISTS delivery_task ON background_delivery(json_extract(body,'$.taskId')); CREATE INDEX IF NOT EXISTS delivery_pending ON background_delivery(json_extract(body,'$.status')); CREATE INDEX IF NOT EXISTS rule_task ON background_rule(json_extract(body,'$.taskId'))");
  }
  rows(kind){return this.db.prepare(`SELECT body FROM background_${kind} ORDER BY rowid`).all().map(r=>JSON.parse(r.body));}
  find(kind,id){const r=this.db.prepare(`SELECT body FROM background_${kind} WHERE id=?`).get(id);return r?JSON.parse(r.body):null;}
  put(kind,row){return this.tasks.put(kind,row);}
  rules(taskId){return this.db.prepare("SELECT body FROM background_rule WHERE json_extract(body,'$.taskId')=? ORDER BY rowid").all(taskId).map(r=>JSON.parse(r.body));}
  pending(){return this.db.prepare("SELECT body FROM background_delivery WHERE json_extract(body,'$.status')='pending' ORDER BY rowid").all().map(r=>JSON.parse(r.body));}
  usable(rule){
    if(ruleState(rule,this.now())!=='enabled')return false;
    const task=this.tasks.row('task',rule.taskId);
    return !taskIsClosed(task)&&!this.tasks.developmentLocked?.(task);
  }
  assertCapacity(rule,now){
    // A temporarily paused task keeps its slots. Expired and spent rules remain in history only.
    let total=0,local=0,hasCheck=false;
    for(const row of this.db.prepare("SELECT body FROM background_rule WHERE json_extract(body,'$.enabled')=1 AND json_extract(body,'$.expiresAt')>?").iterate(now)){
      const current=JSON.parse(row.body);
      if(ruleState(current,now)!=='enabled')continue;
      if(++total>=100)throw Error('event_rule_limit');
      if(current.taskId!==rule.taskId)continue;
      if(++local>=10)throw Error('event_rule_limit');
      if(current.type==='check')hasCheck=true;
    }
    if(rule.type==='check'&&hasCheck)throw Error('event_check_rule_exists');
  }
  eventForView(task,event){
    if(event?.type!=='file.changed'||event.data?.workspace&&event.data.workspace===fileWorkspace(task))return event;
    return {id:event.id,type:event.type,createdAt:event.createdAt};
  }
  fileEventError(task,rule,event){
    if(rule?.type!=='file'&&event?.type!=='file.changed')return;
    const workspace=availableWorkspace(task);
    if(!workspace)return 'event_workspace_unavailable';
    if(rule?.type!=='file'||rule.taskId!==task.id||event?.type!=='file.changed'||event.data?.workspace!==workspace)return 'event_workspace_mismatch';
  }
  view(task){
    const now=this.now(),rules=this.rules(task.id).map(r=>({...r,state:ruleState(r,now)}));
    const deliveries=this.db.prepare("SELECT body FROM background_delivery WHERE json_extract(body,'$.taskId')=? ORDER BY rowid DESC LIMIT 50").all(task.id)
      .map(r=>JSON.parse(r.body)).map(d=>({...d,event:this.eventForView(task,this.find('event',d.eventId))}));
    return {paused:!!task.automationPaused,rules,deliveries};
  }
  validate(input){
    const {id,taskId,type,instruction,maxRuns=2,ttlHours=24,enabled=false}=input;
    const task=this.tasks.row('task',taskId);
    assertOpen(this.tasks,task);
    if(task.kind!=='agent'||!idOk(id)||!['check','task','file','github'].includes(type)||typeof instruction!=='string'||!instruction.trim()||instruction.length>4000||typeof enabled!=='boolean')throw Error('invalid_event_rule');
    if(!Number.isInteger(maxRuns)||maxRuns<1||maxRuns>5||!Number.isInteger(ttlHours)||ttlHours<1||ttlHours>168)throw Error('invalid_event_budget');
    let source={};
    if(type==='check'){if(task.mode!=='edit')throw Error('event_check_requires_edit');}
    if(type==='task'){
      const from=this.tasks.row('task',input.source?.taskId),run=this.tasks.row('run',input.source?.runId);
      if(taskIsClosed(from))throw Error('event_source_closed');
      if(from.id===taskId||from.kind==='agent'||run.taskId!==from.id||from.parentTaskId)throw Error('invalid_event_source');
      source={taskId:from.id,runId:run.id};
    }
    if(type==='file')source={paths:watchedPaths(input.source?.paths)};
    if(type==='github')source=githubSource(input.source);
    return {id,taskId,type,instruction:instruction.trim(),maxRuns,ttlHours,enabled,source};
  }
  add(input,{atomic=true}={}){
    if(this.tasks.closed)throw Error('host_stopping');
    const spec=this.validate(input),fingerprint=eventHash(JSON.stringify(spec)),old=this.find('rule',spec.id);
    if(old){if(old.fingerprint!==fingerprint)throw Error('task_id_conflict');return old;}
    if(this.rules(spec.taskId).length>=50)throw Error('event_rule_limit');
    const at=this.now(),rule={...spec,fingerprint,createdAt:at,expiresAt:at+spec.ttlHours*3600000,revision:1,usedRuns:0,eventCount:0,sourceState:{since:at,nextPollAt:at}};
    if(spec.enabled)this.assertCapacity(rule,at);
    if(spec.type==='file')rule.sourceState=fileBaseline(this.tasks.row('task',spec.taskId),spec);
    const save=()=>{this.put('rule',rule);if(spec.enabled&&spec.type==='task')this.importCompletion(rule);};
    if(atomic)this.tasks.atomic(save);else save();
    return rule;
  }
  setEnabled({id,enabled,revision}){
    if(typeof enabled!=='boolean')throw Error('invalid_event_rule');const rule=this.tasks.row('rule',id);
    const task=this.tasks.row('task',rule.taskId);
    if(enabled)assertOpen(this.tasks,task);
    if(rule.revision!==revision)throw Error('event_rule_changed');
    if(rule.enabled===enabled)return rule;
    if(enabled){
      const now=this.now();
      if(rule.usedRuns>=rule.maxRuns||rule.expiresAt<=now)throw Error('event_rule_exhausted');
      this.assertCapacity(rule,now);
    }
    const baseline=enabled&&rule.type==='file'?fileBaseline(task,rule):null;
    this.tasks.atomic(()=>{
      Object.assign(rule,{enabled,revision:rule.revision+1,error:null,sourceStopped:false});
      if(enabled)rule.sourceState=baseline??{since:this.now(),nextPollAt:this.now()};
      this.put('rule',rule);
      if(!enabled)for(const d of this.pending().filter(d=>d.ruleId===id))this.put('delivery',{...d,status:'cancelled',reason:'rule_disabled'});
      if(enabled&&rule.type==='task')this.importCompletion(rule);
    });
    const run=this.tasks.row('run',task.runId);
    if(!enabled&&task.status==='queued'&&run.trigger?.ruleId===id)this.tasks.pause({id:task.id,runId:run.id});
    this.tasks.changed(this.tasks.row('task',rule.taskId));return rule;
  }
  setPaused({id,paused}){
    if(typeof paused!=='boolean')throw Error('invalid_event_rule');const task=this.tasks.row('task',id);if(task.kind!=='agent')throw Error('not_agent_task');
    if(!paused)assertOpen(this.tasks,task);
    if(paused)delete task.followSubmittedFilmVideo;
    task.automationPaused=paused;this.tasks.put('task',task);
    if(paused&&task.filmProduction)this.tasks.video?.stop(task.id);
    if(paused&&task.status==='queued'&&this.tasks.row('run',task.runId).trigger)this.tasks.pause({id,runId:task.runId});
    this.tasks.changed(this.tasks.row('task',id));return this.tasks.row('task',id);
  }
  canCheck(id){return this.rules(id).some(r=>r.type==='check'&&this.usable(r))&&!this.tasks.row('task',id).automationPaused;}
  importCompletion(rule){
    const run=this.tasks.row('run',rule.source.runId),job=this.tasks.row('job',run.jobId);
    if(job.cleanupConfirmed&&['completed','failed'].includes(run.status)){
      const task=this.tasks.row('task',rule.source.taskId);this.recordCompletion({...task,runId:run.id},run,job,[rule]);
    }
  }
  recordCompletion(task,run,job,rules=this.rows('rule')){
    if(taskIsClosed(task)||task.kind==='agent'||!job.cleanupConfirmed||!['completed','failed'].includes(run.status))return;
    const id=eventHash('command.finished\0'+run.id),old=this.find('event',id);let event=old;
    if(!event){let output='';try{output=readFileSync(join(this.tasks.directory(job),'output.log'),'utf8').slice(-6000);}catch(e){if(e.code!=='ENOENT')throw e;}
      event={id,type:'command.finished',createdAt:this.now(),data:{taskId:task.id,runId:run.id,title:task.title,cwd:task.cwd,status:run.status,exitCode:job.exitCode,error:job.error,parentTaskId:task.parentTaskId,parentRunId:task.parentRunId,output}};this.put('event',event);
    }
    for(const rule of rules){
      const match=rule.type==='check'?task.parentTaskId===rule.taskId:rule.type==='task'&&rule.source.taskId===task.id&&rule.source.runId===run.id;
      if(match&&this.usable(rule))this.deliver(rule,event);
    }
  }
  deliver(rule,event){
    const id=eventHash(rule.id+'\0'+event.id);if(this.find('delivery',id))return;
    this.put('delivery',{id,ruleId:rule.id,eventId:event.id,taskId:rule.taskId,status:'pending',createdAt:this.now()});
  }
  publishSource(rule,data,key){
    if(!this.usable(rule))return;
    const id=eventHash(rule.type+'\0'+rule.id+'\0'+key);if(this.find('event',id))return;
    if(rule.eventCount>=200){rule.sourceStopped=true;rule.error='event_source_limit';return;}
    if(rule.type==='file')for(const d of this.pending().filter(d=>d.ruleId===rule.id))this.put('delivery',{...d,status:'ignored',reason:'superseded'});
    const event={id,type:rule.type==='file'?'file.changed':'github.comment',createdAt:this.now(),data};
    this.put('event',event);this.deliver(rule,event);rule.eventCount++;
  }
  dispatch(){
    if(this.tasks.closed||this.tasks.applying)return;
    for(const delivery of this.pending()){
      const rule=this.tasks.row('rule',delivery.ruleId),task=this.tasks.row('task',delivery.taskId),event=this.tasks.row('event',delivery.eventId);
      if(this.tasks.developmentLocked?.(task))continue;
      if(taskIsClosed(task)){this.put('delivery',{...delivery,status:'cancelled',reason:'task_closed'});continue;}
      // Dispatch precedes polling on restart. Old deliveries need their own ownership check.
      const fileError=this.fileEventError(task,rule,event);
      if(fileError){
        if(fileError==='event_workspace_unavailable')this.put('rule',{...rule,sourceStopped:true,error:fileError});
        this.put('delivery',{...delivery,status:'ignored',reason:fileError});continue;
      }
      if(event.type==='command.finished'&&taskIsClosed(this.tasks.row('task',event.data.taskId))){this.put('delivery',{...delivery,status:'ignored',reason:'source_task_closed'});continue;}
      if(!this.usable(rule)){this.put('delivery',{...delivery,status:'ignored',reason:rule.enabled?'rule_exhausted':'rule_disabled'});continue;}
      if(rule.type==='check'&&event.data.parentRunId!==task.runId){this.put('delivery',{...delivery,status:'ignored',reason:'source_run_superseded'});continue;}
      let reason;
      if(task.automationPaused)reason='automation_paused';
      else if(active.has(task.status))reason='task_busy';
      // A user asked only to recover the report. Keep queued events intact,
      // but require an explicit ordinary continuation before resuming work.
      else if(this.tasks.row('run',task.runId).summaryRecovery)reason='manual_continuation_required';
      else if(!['completed','waiting_event','paused'].includes(task.status))reason='manual_continuation_required';
      else if(!this.tasks.summary(task).canContinue)reason='cleanup_unconfirmed';
      else if((this.tasks.queries?.counts({statuses:[...active],includeManagement:true}).total??this.tasks.all().filter(t=>active.has(t.status)).length)>=100)reason='queue_full';
      const budget=this.tasks.supervisor?.continuationBudget(task)??{};
      reason??=budget.reason;
      if(reason){if(delivery.reason!==reason)this.put('delivery',{...delivery,reason});continue;}
      this.tasks.atomic(()=>{
        const previousRunId=task.runId;delete task.stopIntent;
        this.tasks.newRun(task,this.tasks.row('run',previousRunId).number+1,rule.instruction,{trigger:{ruleId:rule.id,eventId:event.id,deliveryId:delivery.id,previousRunId},eventContext:event,...budget.executionBudget?{executionBudget:budget.executionBudget}:{}});
        this.put('rule',{...rule,usedRuns:rule.usedRuns+1,lastTriggeredAt:this.now()});
        this.put('delivery',{...delivery,status:'dispatched',reason:null,runId:task.runId,dispatchedAt:this.now()});
      });
      this.tasks.changed(task);
    }
  }
  tick(){
    this.dispatch();
    if(!this.polling&&this.now()>=this.nextPoll){this.nextPoll=this.now()+1000;this.polling=this.poll().finally(()=>{this.polling=null;});this.polling.catch(()=>{});}
  }
  async poll(){
    for(const original of this.rows('rule').filter(r=>this.usable(r)&&['file','github'].includes(r.type))){
      if(this.controller.signal.aborted)return;
      let rule=this.tasks.row('rule',original.id);
      if(rule.type==='github'&&rule.sourceState.nextPollAt>this.now())continue;
      try{
        if(rule.type==='file'){
          const {workspace,digest,files}=observeFiles(this.tasks.row('task',rule.taskId),rule),state=rule.sourceState;
          // Unscoped digests and debounce candidates may describe the old host default.
          if(state?.workspace!==workspace)rule.sourceState={workspace,baseline:digest};
          else if(digest===state.baseline){if(state.candidate)delete state.candidate;else continue;}
          else if(state.candidate?.digest!==digest)state.candidate={digest,since:this.now()};
          else if(this.now()-state.candidate.since>=2000){
            this.tasks.atomic(()=>{
              this.publishSource(rule,{files,workspace},String(rule.eventCount)+':'+digest);
              rule.sourceState={workspace,baseline:digest};
              if(!rule.sourceStopped)rule.error=null;
              this.put('rule',rule);
            });continue;
          }
          this.put('rule',rule);
        }else{
          const started=this.now();
          const comments=await githubComments(rule.source,{since:rule.sourceState.since,tokenPath:this.githubTokenPath,workspace:this.tasks.workspace,fetcher:this.fetcher,signal:AbortSignal.any([this.controller.signal,AbortSignal.timeout(15000)])});
          if(this.controller.signal.aborted)return;
          const current=this.tasks.row('rule',rule.id);if(current.revision!==rule.revision||!this.usable(current))continue;rule=current;
          this.tasks.atomic(()=>{for(const comment of comments)this.publishSource(rule,{...comment,repository:rule.source.repository,number:rule.source.number},String(comment.id));rule.sourceState={since:Math.max(rule.createdAt,started-1000),nextPollAt:this.now()+60000};if(!rule.sourceStopped)rule.error=null;this.put('rule',rule);});
        }
      }catch(error){
        if(this.controller.signal.aborted)return;
        const current=this.tasks.row('rule',rule.id);if(current.revision!==rule.revision||!this.usable(current))continue;rule=current;
        rule.error=/^(github_|event_|invalid_github_)/.test(String(error.message))?error.message:'event_source_unavailable';
        rule.sourceState??={};rule.sourceState.failures=(rule.sourceState.failures||0)+1;
        rule.sourceState.nextPollAt=this.now()+Math.min(3600000,Math.max(error.retryAfterMs||0,60000*2**Math.min(6,rule.sourceState.failures-1)));
        if(rule.type==='file')rule.sourceStopped=true;this.put('rule',rule);
      }
    }
  }
  async close(){this.controller.abort();await this.polling?.catch(()=>{});}
}

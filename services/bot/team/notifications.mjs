/** Durable assistant-only task reports. Speech is claimed once, never replayed. */
import {createHash} from 'node:crypto';
import {filmReportNotice} from './film-report-notice.mjs';
import {deliveryArtifacts,recoveredCommandIds} from './report-readiness.mjs';
import {taskIsClosed} from '../tasks/closure.mjs';
export {filmReportNotice};

const hash=value=>createHash('sha256').update(value).digest('hex');
const terminalReview=new Set(['needs_user','budget_exhausted','failed']);
const conversationKinds="kind IN ('request','task_notification')";
const projectEntry=`kind='request' AND json_extract(body,'$.projectId') IS NULL AND json_extract(body,'$.entryProject.focus')='work'`;
const ident=value=>typeof value==='string'&&/^[\w-]{1,128}$/.test(value);
const captureAllowsSpeech=value=>['listening','muted'].includes(value);
const interruptsSpeech=control=>control.status==='queued'&&!['mute','unmute'].includes(control.action);
const clean=(value,max=180)=>String(value??'').replace(/```[\s\S]*?```/g,'[代码片段]').replace(/```[^\n]*\n?/g,' ').replace(/\[([^\]]+)\]\([^)]*\)/g,'$1')
  .replace(/(?:https?:\/\/|\/Users\/|\/home\/|\/private\/|\/var\/|[A-Za-z]:\\)\S+/g,'[引用]')
  .replace(/\b(?:Bearer\s+\S+|(?:sk-|sk_)[A-Za-z0-9_-]{12,})/gi,'[凭据已隐藏]')
  .replace(/\b(?:api[_-]?key|token|password|secret)\s*[:=]\s*[^\s,;]+/gi,'[凭据已隐藏]')
  .replace(/[*#`<>]/g,'').replace(/\s+/g,' ').trim().slice(0,max);

function incompleteReviewText(report){
  if(report.question)return '自动检查没有给出结论。本轮还需要你回答：'+clean(report.question);
  if(report.status==='completed' && report.evidence?.commandVideos?.length &&
      report.artifacts?.some(file=>file.deliveryRole==='primary'&&file.status==='available')){
    const recovered=recoveredCommandIds(report);
    const failures=report.evidence.commands?.filter(c=>!recovered.has(c.stepId)&&(c.status==='failed'||c.exitCode>0))??[];
    if(failures.length)return '成片已归档。制作期间有 '+failures.length+' 条命令执行失败，整轮任务未通过自动验收。你可以先播放成片，在任务详情中核对执行记录。';
    return '成片已归档，自动验收未完成。你可以先播放成片，再查看执行报告。';
  }
  if(report.status==='completed')return '本轮工作已结束，自动检查没有给出结论。请打开这次汇报，核对交付结果。';
  return '自动检查没有给出结论。请打开这次汇报，查看执行记录和仍待处理的问题。';
}

export class TaskNotifications {
  constructor({ops,tasks,events,voice,projects,foregroundBusy=()=>false,now=Date.now,voiceTtlMs=120000}){
    Object.assign(this,{ops,tasks,events,voice,projects,foregroundBusy,now,voiceTtlMs,db:ops.db,pending:new Set()});
    this.db.exec(`CREATE TABLE IF NOT EXISTS task_notification_state (id TEXT PRIMARY KEY,body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS records_conversation_created ON records(json_extract(body,'$.createdAt') DESC) WHERE ${conversationKinds};
      CREATE INDEX IF NOT EXISTS records_conversation_project ON records(json_extract(body,'$.projectId'),json_extract(body,'$.createdAt')) WHERE ${conversationKinds};
      CREATE INDEX IF NOT EXISTS records_conversation_entry ON records(json_extract(body,'$.entryProject.projectId'),json_extract(body,'$.createdAt')) WHERE ${projectEntry}`);
    // Voice leases are process-local. Text remains durable, but a restarted host
    // must never replay audio whose actual playback is unknowable.
    for(const record of ops.list('task_notification'))if(record.voiceStatus==='pending')this.save({...record,voiceStatus:'skipped',voiceReason:'host_restarted'});
    const initialized=this.seen('initialized');
    for(const task of tasks.all())this.observe(task,{baseline:!initialized,recovery:true});
    this.db.prepare('INSERT OR IGNORE INTO task_notification_state VALUES (?,?)').run('initialized',JSON.stringify({at:now()}));
  }
  seen(id){return !!this.db.prepare('SELECT id FROM task_notification_state WHERE id=?').get(id);}
  remember(id){this.db.prepare('INSERT OR IGNORE INTO task_notification_state VALUES (?,?)').run(id,JSON.stringify({at:this.now()}));}
  save(record){this.ops.put(record);return record;}
  changed(task){
    try{
      this.observe(task);
      // A task closing/rework transition permanently retires pending speech;
      // reopening the same run later cannot resurrect an old announcement.
      for(const row of this.db.prepare("SELECT body FROM records WHERE kind='task_notification' AND json_extract(body,'$.taskId')=? AND json_extract(body,'$.voiceStatus')='pending'").all(task.id)){
        const record=JSON.parse(row.body);if(!this.valid(record))this.save({...record,voiceStatus:'skipped',voiceReason:'task_updated'});
      }
      this.pending.delete(task.id);if(!this.pending.size)this.lastError=null;
    }
    catch(error){this.pending.add(task.id);this.lastError=String(error.message);}
  }
  tick(){for(const id of [...this.pending].slice(0,10))this.changed(this.tasks.row('task',id));}
  current(task,{verify=false}={}){
    if(!task||task.managementReview||task.parentTaskId||taskIsClosed(task)||this.tasks.closureAncestor?.(task))return null;
    const reportId=this.tasks.reports.currentId(task),report=reportId?this.tasks.reports.raw(reportId):null;
    if(!report)return null;
    const review=this.tasks.supervisor?.history(task.id).find(r=>r.reportId===reportId&&r.runId===task.runId&&r.assignmentVersion===(task.assignmentVersion??1));
    let status,reason;
    if(review?.status==='accepted'){
      if(task.status!=='completed'||verify&&this.tasks.supervisor.summary(task).reviewStatus!=='accepted')return null;
      status='accepted';reason=clean(report.summary,160);
    }else if(terminalReview.has(review?.status)&&['completed','waiting_input','failed','interrupted','paused'].includes(task.status)){
      status='needs_user';reason=review.status==='budget_exhausted'?'自动处理已达到本任务的执行预算，需要你决定是否继续。':
        clean(review.decision?.summary)||(review.error==='management_review_incomplete'?incompleteReviewText(report):'自动验收未能完成，需要你查看任务详情并决定下一步。');
    }else if(task.status==='interrupted'||(!task.management?.enabled||task.management.paused)&&['completed','waiting_input','failed'].includes(task.status)){
      status='needs_user';reason=task.status==='completed'?'任务已执行完成，自动检查未开启，请查看成果并验收。':clean(report.question||report.summary||'任务需要你确认下一步。');
    }
    if(!status)return null;
    const id='notice-'+hash(JSON.stringify([task.id,task.runId,task.assignmentVersion??1,reportId,status]));
    return {id,task,report,review,status,reason};
  }
  observe(task,{baseline=false,recovery=false}={}){
    if(this.tasks.closed)return;
    const state=this.current(task);if(!state||this.seen(state.id))return;
    if(baseline){this.remember(state.id);return;}
    if(!this.current(task,{verify:true}))return;
    const {id,report,review,status,reason}=state,title=clean(task.title,100)||'后台任务',ownerName=clean(this.tasks.team?.owner?.(task)?.ownerName,40);
    const artifacts=deliveryArtifacts(report).filter(a=>a.status==='available').map(a=>({id:a.id,name:clean(a.name,100)})).slice(0,10);
    const projectName=task.projectId&&this.projects?.store.get(task.projectId,{includeDeleted:true})?.name;
    const subject=(projectName?`「${clean(projectName,60)}」`:'')+(ownerName?ownerName+'的':'')+`“${title}”`,heading=status==='accepted'?`${subject}已完成并通过验收。`:`${subject}需要你处理。`;
    const filmNotice=filmReportNotice(this.tasks,task,report,review);
    const files=artifacts.length?'成果：'+artifacts.map(a=>a.name).join('、')+'。':'';
    const currentVoice=this.voice?.snapshot(),target=!recovery&&this.inFocus(task)&&currentVoice?.connected?currentVoice.voiceInstanceId:null;
    const record={id,kind:'task_notification',role:'assistant',source:'task',status:'completed',text:filmNotice?.text??[heading,reason,files].filter(Boolean).join('\n'),
      speechText:filmNotice?clean(filmNotice.text,240):[heading,clean(reason,90),artifacts.length?'成果已保存在任务详情。':''].filter(Boolean).join(' ').slice(0,240),createdAt:this.now(),
      projectId:task.projectId,projectName,taskId:task.id,taskTitle:title,runId:task.runId,reportId:report.id,assignmentVersion:task.assignmentVersion??1,assignedBotId:task.assignedBotId,ownerName,
      notificationStatus:status,reviewId:review?.id,originRequestId:task.requestId,artifacts,
      voiceInstanceId:target,voiceStatus:target?'pending':'skipped',voiceExpiresAt:this.now()+this.voiceTtlMs,...(!target?{voiceReason:recovery?'recovered_text_only':'voice_not_connected'}:{})};
    // Both inserts share the caller's SQLite transaction if there is one. The
    // record's stable primary key also handles a crash before the seen marker.
    if(!this.db.prepare("SELECT id FROM records WHERE id=? AND kind='task_notification'").get(id))this.save(record);
    this.remember(id);this.events?.publish('task.notification',{id,taskId:task.id});
    return this.ops.get(id);
  }
  presentation(record){
    const task=this.tasks.row('task',record.taskId);
    if(record.projectId!==task.projectId)return {notificationObsolete:true};
    if(record.notificationStatus==='film_queued'){
      return {notificationObsolete:task.runId!==record.runId||task.status!=='queued'||taskIsClosed(task)};
    }
    const current=this.current(task,{verify:true});
    const obsolete=current?.id!==record.id;
    if(record.notificationStatus!=='needs_user'||!record.reviewId)return {notificationObsolete:obsolete};
    if(obsolete&&current?.status==='accepted'&&current.review?.reviewOnly&&current.review.id===record.reviewId&&
        current.review.reportId===record.reportId&&current.review.runId===record.runId&&current.review.assignmentVersion===record.assignmentVersion&&
        current.review.failedAttempts?.some(attempt=>attempt.error==='management_decision_missing')){
      return {notificationObsolete:true,displayText:'首次自动验收未完成。同一份成果后来已复验通过。'};
    }
    if(!obsolete&&current.review?.id!==record.reviewId)return {notificationObsolete:false,displayText:current.reason};
    const review=obsolete?this.tasks.supervisor?.history(task.id).find(r=>r.id===record.reviewId):current.review;
    if(review?.error!=='management_review_incomplete'||review.runId!==record.runId||review.reportId!==record.reportId||
        review.assignmentVersion!==record.assignmentVersion||review.decision)return {notificationObsolete:obsolete};
    const report=this.tasks.reports.raw(record.reportId);
    // Text may be recovered after the user already reviewed the files. Bind the
    // decision to the original review, not the later recovery insertion time.
    const since=Math.min(record.createdAt,review.finishedAt??record.createdAt);
    const notice=filmReportNotice(this.tasks,task,report,review,{since});
    const handled=notice?.state==='handled';
    if(obsolete&&!handled)return {notificationObsolete:true,displayText:'当时的自动检查没有给出结论。后续进度请查看任务详情。'};
    return {notificationObsolete:obsolete||handled,displayText:notice?.text??incompleteReviewText(report),
      ...(notice?{notificationResolution:notice.state,...handled?{handledAt:notice.handledAt}:{filmReviewTargets:notice.pendingTargets}}:{})};
  }
  valid(record){
    try{return !this.presentation(record).notificationObsolete;}catch{return false;}
  }
  present(record){
    try{
      const fields=this.presentation(record);
      return {...record,...fields,...fields.displayText?{speechText:clean(fields.displayText,240)}:{}};
    }catch{return {...record,notificationObsolete:true};}
  }
  conversation(limit=50,{projectId,unclassified=false,includeProjectEntries=false}={}){
    const select="SELECT body,json_extract(body,'$.createdAt') created,rowid FROM records WHERE ";
    let sql=select+conversationKinds;
    const params=[];
    if(unclassified||projectId===null){
      sql+=" AND json_extract(body,'$.projectId') IS NULL AND json_type(body,'$.projectId') IS ?";
      params.push(unclassified?null:'null');
    }else if(projectId!==undefined){
      sql+=" AND json_extract(body,'$.projectId')=?";
      params.push(projectId);
      if(includeProjectEntries){
        // The two disjoint ranges can be merged in time order without
        // walking unrelated projects to fill a sparse conversation.
        sql+=` UNION ALL ${select}${projectEntry} AND json_extract(body,'$.entryProject.projectId')=?`;
        params.push(projectId);
      }
    }
    const rows=this.db.prepare(sql+' ORDER BY created DESC,rowid DESC LIMIT ?').all(...params,limit+1);
    const messages=rows.slice(0,limit).reverse().map(({body})=>{const r=JSON.parse(body);return r.kind==='task_notification'?this.present(r):r;});
    return {messages,hasMore:rows.length>limit};
  }
  context(before=this.now(),projectId){
    if(this.projects&&projectId==null)return [];
    const clause=this.projects?" AND json_extract(body,'$.projectId')=?":'';
    return this.db.prepare("SELECT body FROM records WHERE kind='task_notification' AND json_extract(body,'$.createdAt')<=?"+clause+" ORDER BY json_extract(body,'$.createdAt') DESC,rowid DESC LIMIT 5").all(before,...(this.projects?[projectId]:[])).map(row=>{
      const r=this.present(JSON.parse(row.body));return {id:r.id,taskId:r.taskId,taskTitle:r.taskTitle,runId:r.runId,reportId:r.reportId,notificationStatus:r.notificationStatus,notificationObsolete:r.notificationObsolete,...r.notificationResolution?{notificationResolution:r.notificationResolution}:{},text:r.displayText??r.text};
    });
  }
  inFocus(record){const state=this.projects?.state();return !state||state.focus==='work'&&record.projectId===state.projectId;}
  focusChanged(){
    for(const record of this.ops.list('task_notification'))if(['pending','claimed'].includes(record.voiceStatus)&&!this.inFocus(record))this.save({...record,voiceStatus:'skipped',voiceReason:'conversation_focus_changed'});
  }
  voiceReady(instanceId){
    if(!ident(instanceId)||this.foregroundBusy()||this.tasks.closed)return false;
    const state=this.voice?.snapshot();
    return !!(state?.connected&&state.voiceInstanceId===instanceId&&captureAllowsSpeech(state.capture)&&state.recognition==='idle'&&state.playback==='idle'&&!state.draft&&!state.requestId&&!state.controls?.some(c=>c.status==='queued'));
  }
  eligible(record,instanceId){
    return record?.kind==='task_notification'&&this.inFocus(record)&&record.voiceStatus==='pending'&&record.voiceInstanceId===instanceId&&record.voiceExpiresAt>this.now()&&this.valid(record);
  }
  next({voiceInstanceId,excludeIds=[]}){
    if(!Array.isArray(excludeIds)||excludeIds.length>256||excludeIds.some(value=>!ident(value)))throw Error('invalid_task_notification_exclusions');
    if(!this.voiceReady(voiceInstanceId))return {notification:null};
    const excluded=new Set(excludeIds);
    // Iterate beyond obsolete rows; a stale backlog must not starve new speech.
    const rows=this.db.prepare("SELECT body FROM records WHERE kind='task_notification' AND json_extract(body,'$.voiceStatus')='pending' AND json_extract(body,'$.voiceInstanceId')=? AND json_extract(body,'$.voiceExpiresAt')>? ORDER BY rowid").iterate(voiceInstanceId,this.now());
    for(const row of rows){const record=JSON.parse(row.body);if(!excluded.has(record.id)&&this.eligible(record,voiceInstanceId))return {notification:this.present(record)};}
    return {notification:null};
  }
  claim({id,voiceInstanceId}){
    if(!ident(id)||!this.voiceReady(voiceInstanceId))return {notification:null};
    let record;try{record=this.ops.get(id);}catch{return {notification:null};}
    if(!this.eligible(record,voiceInstanceId))return {notification:null};
    const claimed={...record,voiceStatus:'claimed',voiceClaimedAt:this.now()};
    const change=this.db.prepare("UPDATE records SET body=? WHERE id=? AND kind='task_notification' AND json_extract(body,'$.voiceStatus')='pending'").run(JSON.stringify(claimed),id);
    return {notification:change.changes?this.present(claimed):null};
  }
  active({id,voiceInstanceId}){
    if(!ident(id)||!ident(voiceInstanceId)||this.foregroundBusy()||this.tasks.closed)return {valid:false};
    const state=this.voice?.snapshot();
    if(!state?.connected||state.voiceInstanceId!==voiceInstanceId||!captureAllowsSpeech(state.capture)||state.recognition!=='idle'||state.draft||state.requestId||state.playback==='error'||state.controls?.some(interruptsSpeech))return {valid:false};
    let record;try{record=this.ops.get(id);}catch{return {valid:false};}
    return {valid:record.kind==='task_notification'&&this.inFocus(record)&&record.voiceStatus==='claimed'&&record.voiceInstanceId===voiceInstanceId&&record.voiceExpiresAt>this.now()&&this.valid(record)};
  }
  ack({id,voiceInstanceId,status}){
    if(!ident(id)||!ident(voiceInstanceId)||!['played','interrupted','failed','skipped'].includes(status))throw Error('invalid_task_notification_ack');
    let record;try{record=this.ops.get(id);}catch{return {acknowledged:false};}
    if(record.kind!=='task_notification'||record.voiceInstanceId!==voiceInstanceId||record.voiceStatus!=='claimed')return {acknowledged:false};
    this.save({...record,voiceStatus:status,voiceFinishedAt:this.now()});return {acknowledged:true};
  }
}

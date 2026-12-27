/** Durable mutation journal shared by direct tools and legacy manual controls. */
import {initDeliveryInbox} from './projects/delivery-inbox.mjs';
import {initDeliveryDecisions} from './projects/delivery-decisions.mjs';
import {initChatImages} from './projects/chat-images.mjs';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync,readFileSync,writeFileSync,renameSync,lstatSync,realpathSync,existsSync,unlinkSync} from 'node:fs';
import {join,resolve,relative,dirname,isAbsolute} from 'node:path';
import {randomUUID,createHash} from 'node:crypto';

const hash=x=>createHash('sha256').update(x).digest('hex');
const copy=x=>JSON.parse(JSON.stringify(x));
const operationKinds="kind IN ('approval','tool')";
const outstanding=`(json_extract(body,'$.proposal.status') IN ('pending','conflict')
  OR json_extract(body,'$.status') IN ('pending','applying','running'))`;
// NULL is the shared history. A project-only receipt without a project must
// never join that history. Keep this expression aligned with operationRecords.
const operationScope=`CASE WHEN json_extract(body,'$.proposal') NOT IN (0,'')
  OR json_extract(body,'$.imageEdit')=1
  OR json_extract(body,'$.sourceEdition') NOT IN (0,'') OR json_extract(body,'$.artifact.sourceEdition') NOT IN (0,'')
  OR json_extract(body,'$.operation') IN ('document_proposal_decide','project_handoff','project_edition','project_experiment')
  THEN coalesce(json_extract(body,'$.projectId'),0) END`;
const operationTime="CAST(json_extract(body,'$.createdAt') AS NUMERIC)";
const routingRequest=`kind='request' AND json_extract(body,'$.source') IS NOT 'project-panel'
  AND json_extract(body,'$.status')='completed'`;
export function isProjectResult(record){
  return !!(record.imageEdit===true||record.sourceEdition||record.artifact?.sourceEdition||
    ['project_handoff','project_edition','project_experiment'].includes(record.operation));
}
// A video discussion persists a bounded model snapshot. The workbench only needs
// the public target to render the turn and to request an edit from its id.
export function publicRequest(record){
  if(!record||!Object.hasOwn(record,'shortVideoContext'))return record;
  const {shortVideoContext,...visible}=record;
  return visible;
}
export class Operations {
  constructor({home,workspace,legacyWorkspace=workspace,events,getRequestId=()=>undefined}) {
    mkdirSync(home,{recursive:true,mode:0o700});mkdirSync(workspace,{recursive:true,mode:0o700});
    this.workspace=realpathSync(workspace);this.events=events;this.getRequestId=getRequestId;
    this.db=new DatabaseSync(join(home,'bridge.sqlite'));
    this.db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, kind TEXT NOT NULL, body TEXT NOT NULL)');
    // Replace stale scope expressions once, including on an existing workbench.
    const scopeIndex=this.db.prepare("SELECT sql FROM sqlite_master WHERE name='operation_recent'").get();
    if(scopeIndex&&!scopeIndex.sql.includes('$.imageEdit'))
      this.db.exec('DROP INDEX IF EXISTS operation_recent; DROP INDEX IF EXISTS operation_outstanding');
    // Expression indexes also cover records written before this version.
    this.db.exec(`CREATE INDEX IF NOT EXISTS records_routing_requests ON records(kind) WHERE ${routingRequest};
      CREATE INDEX IF NOT EXISTS operation_recent ON records(${operationScope},${operationTime},kind DESC) WHERE ${operationKinds};
      CREATE INDEX IF NOT EXISTS operation_outstanding ON records(${operationScope}) WHERE ${operationKinds} AND ${outstanding};
      CREATE INDEX IF NOT EXISTS operation_request ON records(json_extract(body,'$.requestId')) WHERE ${operationKinds};
      CREATE INDEX IF NOT EXISTS operation_proposal ON records(json_extract(body,'$.proposal.id'))
        WHERE ${operationKinds} AND json_extract(body,'$.proposal.id') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS project_document_proposals ON records(json_extract(body,'$.projectId')) WHERE kind='document_proposal';
      CREATE INDEX IF NOT EXISTS project_document_artifacts ON records(json_extract(body,'$.projectId')) WHERE kind='document_artifact'`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS project_delivery_operations ON records(json_extract(body,'$.projectId'),coalesce(json_extract(body,'$.finishedAt'),json_extract(body,'$.deliveredAt'),json_extract(body,'$.createdAt'),0))
      WHERE kind IN ('tool','task_media') AND json_extract(body,'$.operation') IN ('image_generate','gif_generate','media_export','document_generate');
      CREATE INDEX IF NOT EXISTS project_music_operations ON records(json_extract(body,'$.projectId'),json_extract(body,'$.finishedAt'))
      WHERE kind='music_job';
      CREATE INDEX IF NOT EXISTS project_delivery_editions ON records(json_extract(body,'$.projectId'),json_extract(body,'$.createdAt'))
      WHERE kind IN ('project_handoff_edition','experiment_run')`);
    initChatImages(this.db);
    initDeliveryDecisions(this.db);
    initDeliveryInbox(this.db);
    this.db.exec(`CREATE INDEX IF NOT EXISTS project_image_operations ON records(json_extract(body,'$.projectId'))
      WHERE kind='tool' AND json_extract(body,'$.operation')='image_generate'`);
    // Also indexes pre-existing editions; ordinary text edits must never replace a managed Word/PDF.
    this.db.exec("CREATE INDEX IF NOT EXISTS document_artifact_path ON records(json_extract(body,'$.path')) WHERE kind='document_artifact'");
    this.documentArtifactAtPath=this.db.prepare("SELECT 1 FROM records WHERE kind='document_artifact' AND json_extract(body,'$.path')=? LIMIT 1");
    // Pre-project records referred to the isolated test directory. Bind once;
    // never let a relative old proposal resolve against a new workspace.
    for(const r of this.list('approval'))if(r.operation==='file'&&!r.workspace)this.put({...r,workspace:resolve(legacyWorkspace)});
  }
  close(){this.db.close();}
  put(record){
    if(record.kind==='approval'&&!record.requestId&&!this.db.prepare('SELECT id FROM records WHERE id=?').get(record.id))record={...record,requestId:this.getRequestId()};
    if(record.requestId&&!Object.hasOwn(record,'projectId')){
      try{const source=this.request(record.requestId);if(Object.hasOwn(source,'projectId'))record={...record,projectId:source.projectId};}catch{}
    }
    this.db.prepare('INSERT INTO records VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(record.id,record.kind,JSON.stringify(record));
    if(record.kind==='request')this.events?.publish('request.updated',publicRequest(record),record.id);
    else if(['tool','approval'].includes(record.kind)){
      // Project-specific comparisons are read from the scoped snapshot after this invalidation.
      const event=record.proposal||isProjectResult(record)?{id:record.id,operation:record.operation,status:record.status,projectId:record.projectId,...(record.phase?{phase:record.phase}:{})}:record;
      this.events?.publish('operation.updated',event,record.requestId);
    }
    return copy(record);}
  get(id){const row=this.db.prepare('SELECT body FROM records WHERE id=?').get(id);if(!row)throw Error('unknown_id');return JSON.parse(row.body);}
  list(kind){return this.db.prepare('SELECT body FROM records WHERE kind=? ORDER BY rowid DESC').all(kind).map(r=>JSON.parse(r.body));}
  *requestHistory(){
    for(const row of this.db.prepare("SELECT body FROM records WHERE kind='request' ORDER BY rowid DESC").iterate())yield JSON.parse(row.body);
  }
  *routingRequests(){
    const page=this.db.prepare(`SELECT rowid,body FROM records WHERE ${routingRequest} AND rowid<? ORDER BY rowid DESC LIMIT 8`);
    let before=Infinity;
    for(;;){
      const rows=page.all(before);
      for(const row of rows)yield JSON.parse(row.body);
      if(rows.length<8)return;
      before=rows.at(-1).rowid;
    }
  }
  snapshotOperations(state,messages){
    const projectId=state?.focus==='work'&&typeof state.projectId==='string'?state.projectId:null;
    // A missing timestamp made the old JS comparator return NaN, so there is
    // no corresponding SQL order. Probe the two index ranges before paging.
    const undated=this.db.prepare(`SELECT 1 FROM records WHERE ${operationKinds}
      AND ${operationScope} IS ? AND ${operationTime} IS NULL LIMIT 1`);
    if(undated.get(null)||(projectId!==null&&undated.get(projectId)))return null;
    // Merge the two ordered index ranges before applying the cutoff. The old
    // stable sort placed approvals before tools, then newest rowid first.
    const recent=`SELECT rowid rid,kind,${operationTime} created FROM records WHERE ${operationKinds} AND ${operationScope}`;
    const rows=this.db.prepare(`WITH recent AS MATERIALIZED (
      ${recent} IS NULL
      ${projectId===null?'':`UNION ALL ${recent} = $project`}
      ORDER BY created DESC,kind ASC,rid DESC LIMIT 30
    ), selected AS (
      SELECT rid FROM recent
      UNION SELECT rowid FROM records INDEXED BY operation_outstanding WHERE ${operationKinds} AND ${outstanding} AND ${operationScope} IS NULL
      UNION SELECT rowid FROM records INDEXED BY operation_outstanding WHERE ${operationKinds} AND ${outstanding} AND ${operationScope}=$project
      UNION SELECT rowid FROM records INDEXED BY operation_request WHERE ${operationKinds}
        AND json_extract(body,'$.requestId') IN (SELECT value FROM json_each($messages))
      UNION SELECT rowid FROM records INDEXED BY operation_proposal WHERE ${operationKinds}
        AND json_extract(body,'$.proposal.id') IN (
          SELECT json_extract(body,'$.proposalId') FROM recent JOIN records ON records.rowid=recent.rid
          WHERE json_extract(body,'$.operation')='document_proposal_decide')
    )
    SELECT body FROM records WHERE rowid IN selected AND (${operationScope} IS NULL OR ${operationScope}=$project)
      ORDER BY ${operationTime} DESC,kind ASC,rowid DESC`).all({$project:projectId,$messages:JSON.stringify(messages.map(m=>m.id))});
    return rows.map(row=>JSON.parse(row.body));
  }
  isDocumentArtifactPath(path){return !!this.documentArtifactAtPath.get(path);}
  filePath(name) {
    if(typeof name!=='string'||!name||isAbsolute(name)||name.split(/[\\/]/).some(p=>p==='..'||p==='.'||!p)||name.includes('\0'))throw Error('invalid_workspace_path');
    const path=resolve(this.workspace,name),rel=relative(this.workspace,path);
    if(!rel||rel.startsWith('..')||isAbsolute(rel))throw Error('invalid_workspace_path');
    let part=this.workspace;
    for(const piece of rel.split('/')) {
      part=join(part,piece);
      if(existsSync(part)){const stat=lstatSync(part);if(stat.isSymbolicLink()||(!stat.isDirectory()&&!stat.isFile())||(stat.isFile()&&stat.nlink!==1))throw Error('invalid_workspace_path');}
      else if(part!==path)throw Error('workspace_parent_missing');
    }
    if(!realpathSync(dirname(path)).startsWith(this.workspace+'/')&&realpathSync(dirname(path))!==this.workspace)throw Error('invalid_workspace_path');
    return path;
  }
  readFile(name){const path=this.filePath(name);if(lstatSync(path).size>65536)throw Error('file_too_large');return readFileSync(path,'utf8');}
  proposeFile(name,content,executionMode='manual') {
    if(typeof content!=='string'||Buffer.byteLength(content)>65536)throw Error('file_too_large');
    const path=this.filePath(name),before=existsSync(path)?this.readFile(name):null;
    return this.put({id:randomUUID(),kind:'approval',operation:'file',workspace:this.workspace,executionMode,status:'pending',path:name,beforeHash:before===null?null:hash(before),afterHash:hash(content),content,
      diff:`--- ${name}\n+++ ${name}\n${(before??'').split('\n').map(l=>'-'+l).join('\n')}\n${content.split('\n').map(l=>'+'+l).join('\n')}`,createdAt:Date.now()});
  }
  writeFile(name,content) {
    const record=this.proposeFile(name,content,'direct');
    try{return this.approveFile(record.id);}catch(error){
      const current=this.get(record.id);
      this.put({...current,status:error.message==='file_conflict'?'conflict':current.status==='pending'?'failed':current.status,error:String(error.message).slice(0,250)});
      throw error;
    }
  }
  recoverDirectFiles() {
    for(const r of this.list('approval').reverse())if(r.operation==='file'&&r.executionMode==='direct'&&['pending','applying'].includes(r.status)){
      try{this.approveFile(r.id);}catch(error){this.put({...this.get(r.id),status:error.message==='file_conflict'?'conflict':'failed',error:String(error.message).slice(0,250)});}
    }
  }
  approveFile(id) {
    const r=this.get(id);if(r.kind!=='approval'||r.operation!=='file')throw Error('invalid_approval');
    if(r.status==='applied')return r;
    if(r.workspace!==this.workspace)throw Error('historical_workspace_mismatch');
    if(!['pending','applying'].includes(r.status))throw Error('approval_not_pending');
    const path=this.filePath(r.path),current=existsSync(path)?hash(this.readFile(r.path)):null;
    // Reconcile a crash after rename but before the SQLite commit.
    if(r.status==='applying'&&current===r.afterHash)return this.put({...r,status:'applied',appliedAt:Date.now()});
    if(current!==r.beforeHash)throw Error('file_conflict');
    this.put({...r,status:'applying'});
    const tmp=join(dirname(path),`.nova-${randomUUID()}.tmp`);
    try{writeFileSync(tmp,r.content,{mode:0o600,flag:'wx'});this.filePath(r.path);
      const final=existsSync(path)?hash(this.readFile(r.path)):null;
      if(final!==r.beforeHash)throw Error('file_conflict');
      renameSync(tmp,path);}
    finally{if(existsSync(tmp))unlinkSync(tmp);}
    return this.put({...r,status:'applied',appliedAt:Date.now()});
  }
  proposeMemory(tool,args,executionMode='manual') {
    if(!['remember','forget'].includes(tool)||!args||typeof args!=='object')throw Error('invalid_memory');
    if(args.scope&&args.scope!=='own')throw Error('only_own_memory');
    const text=tool==='remember'?args.text:args.entry;
    if(typeof text!=='string'||!text.trim()||text.length>300)throw Error('invalid_memory');
    return this.put({id:randomUUID(),kind:'approval',operation:'memory',executionMode,status:'pending',tool,args:{...args,scope:'own'},createdAt:Date.now()});
  }
  reject(id){
    const record=this.get(id);
    if(record.kind!=='approval')throw Error('invalid_approval');
    if(record.status!=='pending')throw Error('approval_not_pending');
    return this.put({...record,status:'rejected'});
  }
  retireMemory(text,messageIds=[]){if(!text)return;this.put({id:'retired-'+hash(text),kind:'retired',text,messageIds,createdAt:Date.now()});}
  restoreMemory(text){this.db.prepare('DELETE FROM records WHERE id=? AND kind=?').run('retired-'+hash(text),'retired');}
  retired(){return this.list('retired').map(r=>({text:r.text,messageIds:r.messageIds}));}
  startTask(label,durationMs=15000,now=Date.now()) {
    if(typeof label!=='string'||!label.trim()||label.length>200||!Number.isInteger(durationMs)||durationMs<1000||durationMs>120000)throw Error('invalid_task');
    return this.put({id:randomUUID(),kind:'task',label,status:'running',createdAt:now,dueAt:now+durationMs});
  }
  task(id,now=Date.now()){const r=this.get(id);if(r.kind!=='task')throw Error('unknown_task');return r.status==='running'&&now>=r.dueAt?this.put({...r,status:'completed',completedAt:r.dueAt,result:'受控计时任务已完成；未执行外部作业。'}):r;}
  cancelTask(id,now=Date.now()){const r=this.task(id,now);return r.status==='running'?this.put({...r,status:'cancelled',cancelledAt:now}):r;}
  submit(id,text,source='text',context={kind:'none'},entry={}) {
    if(typeof id!=='string'||!/^[\w-]{1,100}$/.test(id)||typeof text!=='string'||!text.trim()||text.length>8000)throw Error('invalid_request');
    let old;try{old=this.get(id);}catch(e){if(e.message!=='unknown_id')throw e;}
    if(old){if(old.kind!=='request'||old.input!==text||old.source!==source)throw Error('request_conflict');return {...old,duplicate:true};}
    return this.put({...entry,id,kind:'request',input:text,source,context,status:'queued',createdAt:Date.now()});
  }
  request(id){const r=this.get(id);if(r.kind!=='request')throw Error('unknown_request');return r;}
  finish(id,result){return this.put({...this.request(id),...result,updatedAt:Date.now()});}
}

/** Deleting a folder is a separate, interactive workbench capability.
 * Model/terminal mutations never acquire it, even with a valid project ID. */
import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {DEFAULT_PROJECT_ID} from './store.mjs';
import {inspectTrashTarget} from './trash-guard.mjs';
import {assertTrashAvailable,moveProjectToTrash} from './trash-native.mjs';

const confirmationTTL=120_000;
const validId=value=>typeof value==='string'&&/^[\w-]{1,128}$/.test(value);
const settled=new Set(['completed','failed','cancelled','interrupted']);
const resting=new Set([...settled,'waiting_event','waiting_input','paused']);
function busy(){throw Error('project_delete_busy');}
function changed(){throw Error('project_delete_changed');}

function assertIdle(store,tasks,projectId){
  const {db}=store;
  const rows=(table,condition='1')=>store.hasTable(table)?
    db.prepare("SELECT body FROM "+table+" WHERE "+condition).iterate():[];
  const ids=new Set();
  if(store.hasTable('background_task')){
    const query=db.prepare("SELECT id,json_extract(body,'$.status') AS status,json_extract(body,'$.closure.status') AS closure FROM background_task WHERE json_extract(body,'$.projectId')=?");
    for(const task of query.iterate(projectId)){
      ids.add(task.id);
      if(task.closure==='closing'||(!settled.has(task.status)&&task.closure!=='closed'))busy();
    }
  }
  const belongs=entry=>entry.projectId===projectId||ids.has(entry.taskId);
  for(const table of ['background_run','background_job']){
    if(!store.hasTable(table))continue;
    const query=db.prepare("SELECT id,json_extract(body,'$.projectId') AS projectId,json_extract(body,'$.taskId') AS taskId,json_extract(body,'$.status') AS status,json_extract(body,'$.cleanupConfirmed') AS cleanup FROM "+table);
    for(const row of query.iterate()){
      if(belongs(row)&&(!resting.has(row.status)||row.cleanup===0||table==='background_job'&&tasks?.workers?.has(row.id)))busy();
    }
  }
  for(const table of ['opennova_ai_edit','opennova_image_edit']){
    if(store.hasTable(table)&&db.prepare("SELECT 1 FROM "+table+" WHERE project_id=? AND json_extract(body,'$.status') IS NOT 'ready'").get(projectId))busy();
  }
  if(store.hasTable('records')&&db.prepare(`SELECT 1 FROM records WHERE kind IN ('music_job','short_video','social_image')
    AND json_extract(body,'$.projectId')=? AND json_extract(body,'$.status') IN ('queued','running')`).get(projectId))busy();
  // A chat turn can finish before its separate confirmation starts work.
  // Keep the project directory in place until that writer has settled.
  if(store.hasTable('records')&&db.prepare(`SELECT 1 FROM records WHERE kind='tool'
    AND json_extract(body,'$.operation')='image_generate' AND json_extract(body,'$.projectId')=?
    AND json_extract(body,'$.imagePlan.version')=1 AND (json_extract(body,'$.status') IN ('running','pending')
      OR json_extract(body,'$.phase')='reviewing')`).get(projectId))busy();
  for(const row of rows('records',"kind='request' AND COALESCE(json_extract(body,'$.status'),'') NOT IN ('completed','failed','cancelled','interrupted')")){
    const request=JSON.parse(row.body);
    if([request.projectId,request.entryProject?.projectId,request.binding?.projectId].includes(projectId))busy();
  }
  for(const row of rows('task_video_remote',"json_extract(body,'$.following')=1"))if(belongs(JSON.parse(row.body)))busy();
  for(const row of rows('background_delivery',"json_extract(body,'$.status')='pending'"))if(belongs(JSON.parse(row.body)))busy();
  for(const row of rows('background_rule',"json_extract(body,'$.enabled')=1")){
    const rule=JSON.parse(row.body);
    if(belongs(rule)&&(tasks?.automation?.usable?.(rule)??(!rule.expiresAt||rule.expiresAt>store.now())))busy();
  }
}

export class ProjectTrash {
  constructor({projects,tasks,available=assertTrashAvailable,move=moveProjectToTrash}){
    Object.assign(this,{projects,tasks,available,move});
    this.previews=new Map();
    this.writers=new Map();
  }

  // Uploads stream before they acquire the request lock. A deletion must not
  // move their output directory while a stream or image edit still owns it.
  async writing(body,write){
    const id=body?.expectedProject?.projectId??body?.projectId;
    if(!id)return write();
    this.writers.set(id,(this.writers.get(id)??0)+1);
    try{return await write();}
    finally{
      const left=this.writers.get(id)-1;
      if(left)this.writers.set(id,left);else this.writers.delete(id);
    }
  }

  inspect({projectId,revision}){
    const {store}=this.projects;
    const project=store.expected(projectId,revision);
    if(projectId===DEFAULT_PROJECT_ID||project.selfDevelopment)throw Error('project_delete_protected');
    if(this.writers.has(projectId))busy();
    assertIdle(store,this.tasks,projectId);
    const identity=inspectTrashTarget(store,project);
    this.available();
    return {projectId,revision,name:project.name,managedWorkspace:project.managedWorkspace,
      identity,selection:store.state()};
  }

  prepare(input){
    const snapshot=this.inspect(input);
    const {projectId,revision,name,managedWorkspace,identity:{directory}}=snapshot;
    const confirmationId=randomUUID(),now=this.projects.store.now();
    for(const [id,entry] of this.previews)if(entry.expiresAt<=now)this.previews.delete(id);
    if(this.previews.size>=64)this.previews.delete(this.previews.keys().next().value);
    this.previews.set(confirmationId,{snapshot,expiresAt:now+confirmationTTL});
    return {target:{projectId,revision,name,managedWorkspace,directory,confirmationId}};
  }

  async action(input){
    const {action,projectId,revision,confirmationId,actionId}=input;
    const keys=['action','projectId','revision'];
    if(action==='delete')keys.push('confirmationId','actionId');
    if(!validId(projectId)||!Number.isSafeInteger(revision)||Object.keys(input).some(k=>!keys.includes(k)))
      throw Error('invalid_project_action');
    if(action==='prepare-delete')return this.prepare(input);
    if(action!=='delete'||!validId(actionId)||!validId(confirmationId))throw Error('invalid_project_action');

    const {store}=this.projects;
    // Replaying the same committed request returns its receipt even after a
    // restart. An action ID reused with different arguments is a conflict.
    if(store.db.prepare('SELECT 1 FROM opennova_project_action WHERE id=?').get(actionId))
      return store.action('project-delete',input);
    const preview=this.previews.get(confirmationId);
    this.previews.delete(confirmationId);
    const check=()=>{
      if(!preview||preview.expiresAt<=store.now()||preview.snapshot.projectId!==projectId||
        preview.snapshot.revision!==revision||!isDeepStrictEqual(preview.snapshot,this.inspect(input)))changed();
    };
    check();
    const before=preview.snapshot.selection,current=before.projectId===projectId;
    let moved=false;
    const commit=()=>store.action('project-delete',input,()=>{
      // Session activation can await user work. Repeat all protection and busy
      // checks inside the transaction with no async gap before the OS call.
      check();
      const project=store.get(projectId),now=store.now();
      store.remember('project',project);
      if(current)store.put('opennova_project_state',{id:'selection',projectId:DEFAULT_PROJECT_ID,
        focus:'daily',revision:before.revision+1,updatedAt:now});
      // Keep a path-free history marker for task receipts. Neither archived
      // projects nor future upgrade backups may follow the former directory.
      return store.put('opennova_project',{id:projectId,name:project.name,status:'deleted',
        revision:revision+1,createdAt:project.createdAt,deletedAt:now,updatedAt:now});
    },()=>{
      this.move(preview.snapshot.identity);
      moved=true;
    });
    try{
      if(!current)return commit();
      return await this.projects.activateProject({project:store.get(DEFAULT_PROJECT_ID),focus:'daily',before},commit);
    }catch(error){
      // SQLite and the system Trash cannot share an atomic commit. Never report
      // success or retry a filesystem operation if the acknowledgement was lost.
      if(moved)throw Error('project_delete_uncertain',{cause:error});
      throw error;
    }
  }
}

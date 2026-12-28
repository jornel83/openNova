import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdtempSync,mkdirSync,readFileSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createControls} from '../controls.mjs';
import {createBridge} from '../http.mjs';
import {Operations} from '../operations.mjs';
import {Requests} from '../requests.mjs';
import {TaskManager} from '../tasks/manager.mjs';
import {ProjectStore,DEFAULT_PROJECT_ID} from '../projects/store.mjs';
import {ProjectService} from '../projects/service.mjs';
import {ProjectTrash} from '../projects/trash.mjs';

// Use a private sibling directory as the fake OS Trash. Nothing here touches
// Finder, an installed profile, a real project or the user's Trash.
function fixture(t,{managed=false}={}){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'nova-project-trash-')));
  const profile=join(root,'profile'),home=join(profile,'bot'),workspace=join(profile,'Workspace');
  const external=join(root,'测试 项目'),destination=join(root,'simulated-trash');
  mkdirSync(profile);mkdirSync(external);
  const ops=new Operations({home,workspace});
  t.after(()=>{ops.close();rmSync(root,{recursive:true,force:true});});
  let now=1000;
  const store=new ProjectStore({ops,home,workspace,now:()=>now});
  const target=store.mutate({action:'create',actionId:'create-target',name:'二季度资料',
    ...(managed?{}:{directory:external})}).result;
  const folder=target.workspace;
  mkdirSync(join(folder,'nested'));
  writeFileSync(join(folder,'nested','keep.txt'),'keep me');
  const sessions={
    current:{projectId:DEFAULT_PROJECT_ID,focus:'work'},
    checkpoint(){return this.current;},
    async restore(previous){this.current=previous;},
    async activate({project,focus}){this.current={projectId:project.id,focus};}
  };
  const context={capture:()=>({kind:'none'}),restore(){}};
  const projects=new ProjectService({ops,store,sessions,context});
  const tasks={workers:new Map()},requests=new Requests(ops,()=>assert.fail('unexpected task'));
  let moves=0;
  const trash=new ProjectTrash({projects,tasks,available(){},move(identity){
    assert.equal(identity.directory,folder);
    assert.ok(identity.directory.startsWith(root+'/'));
    moves++;renameSync(folder,destination);
  }});
  const handle=createControls({ops,projects,requests,tasks,trash});
  const invoke=body=>handle('/project-action',body,true);
  const prepare={action:'prepare-delete',projectId:target.id,revision:target.revision};
  const confirm=async()=>{
    const {target:{confirmationId}}=await invoke(prepare);
    return {...prepare,action:'delete',actionId:'delete-1',confirmationId};
  };
  const select=()=>projects.transition({projectId:target.id,actionId:'select-target'});
  const put=(table,record)=>{
    ops.db.exec('CREATE TABLE IF NOT EXISTS '+table+'(id TEXT PRIMARY KEY,body TEXT NOT NULL)');
    ops.db.prepare('INSERT INTO '+table+' VALUES (?,?)').run(record.id,JSON.stringify(record));
  };
  return {root,home,workspace,ops,store,projects,sessions,requests,tasks,trash,handle,invoke,select,target,
    folder,destination,prepare,confirm,put,advance:ms=>{now+=ms;},get moves(){return moves;}};
}

test('only an authenticated interactive project menu can prepare and confirm a deletion',async t=>{
  const f=fixture(t);
  await assert.rejects(f.handle('/project-action',f.prepare),/project_delete_unavailable/);
  const server=createBridge({token:'test-only',web:{assets:f.workspace},handle:f.handle});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const origin='http://127.0.0.1:'+server.address().port;
  const post=(path,body,headers={})=>fetch(origin+'/web/'+path,{method:'POST',body:JSON.stringify(body),
    headers:{Origin:origin,'Content-Type':'application/json','X-OpenNova-Web':'1',...headers}});
  const route='api/project-action';
  assert.equal((await post(route,f.prepare)).status,401);
  const session=await post('session',{});
  const Cookie=session.headers.get('set-cookie').split(';')[0];
  const auth={Cookie,'X-OpenNova-CSRF':(await session.json()).csrf};
  assert.equal((await post(route,f.prepare,{Cookie})).status,403);
  const {target}=await (await post(route,f.prepare,auth)).json();
  assert.equal(target.name,f.target.name);
  assert.equal(target.directory,f.folder);
  assert.equal(target.projectId,f.target.id);
  assert.equal(f.moves,0);
  const command={...f.prepare,action:'delete',confirmationId:target.confirmationId,actionId:'web-delete'};
  await assert.rejects(f.handle('/project-action',command),/project_delete_unavailable/);
  assert.equal((await post(route,command,{Cookie})).status,403);
  assert.ok(existsSync(f.folder));
  const reply=await (await post(route,command,auth)).json();
  assert.equal(reply.result.status,'deleted');
  assert.equal(reply.result.id,f.target.id);
  assert.equal(reply.state.projectId,DEFAULT_PROJECT_ID);
  assert.ok(!reply.projects.some(p=>p.id===f.target.id));
  assert.equal(f.moves,1);
});

test('non-current delete moves the entire folder once, preserves selection and is distinct from archive',async t=>{
  const f=fixture(t),before=f.store.state(),cmd=await f.confirm();
  const originalSession=f.sessions.current;
  const result=await f.invoke(cmd);
  assert.deepEqual(result.state,before);
  assert.equal(f.sessions.current,originalSession);
  assert.equal(existsSync(f.folder),false);
  assert.equal(readFileSync(join(f.destination,'nested/keep.txt'),'utf8'),'keep me');
  assert.ok(existsSync(f.workspace));
  assert.ok(!f.store.list({includeArchived:true}).some(p=>p.id===f.target.id));
  assert.throws(()=>f.store.active(f.target.id),/project_deleted/);
  assert.throws(()=>f.store.mutate({actionId:'restore',action:'restore',projectId:f.target.id,revision:2}),/project_deleted/);
  assert.equal(f.store.row('opennova_project',f.target.id).workspace,undefined);
  mkdirSync(f.folder);
  const replay=await f.invoke(cmd);
  assert.equal(replay.replayed,true);
  assert.ok(existsSync(f.folder));
  assert.equal(f.moves,1);
  await assert.rejects(f.invoke({...cmd,actionId:'attempt-again'}),/project_delete_changed/);
  await assert.rejects(f.invoke({...cmd,projectId:DEFAULT_PROJECT_ID}),/project_action_conflict/);
  const restored=new ProjectStore({home:f.home,workspace:f.workspace,ops:f.ops});
  assert.deepEqual(restored.list().map(p=>p.id),[DEFAULT_PROJECT_ID]);
});

test('deleting the selected managed workspace activates daily and changes the selection atomically',async t=>{
  const f=fixture(t,{managed:true});
  await f.select();
  const before=f.store.state();
  const result=await f.invoke(await f.confirm());
  assert.deepEqual(result.state,{projectId:DEFAULT_PROJECT_ID,focus:'daily',revision:before.revision+1});
  assert.deepEqual(f.sessions.current,{projectId:DEFAULT_PROJECT_ID,focus:'daily'});
  assert.ok(existsSync(join(f.home,'projects',f.target.id)));
  assert.equal(existsSync(f.folder),false);
  assert.ok(existsSync(join(f.destination,'nested/keep.txt')));
  assert.throws(()=>f.projects.validateExpected(before),/project_state_changed/);
});

test('native failure restores session and rolls back all metadata and replay receipts',async t=>{
  const f=fixture(t);
  await f.select();
  const before=f.store.view(),session=f.sessions.current,command=await f.confirm();
  f.trash.move=()=>{throw Error('project_trash_failed');};
  await assert.rejects(f.invoke(command),/project_trash_failed/);
  assert.deepEqual(f.store.view(),before);
  assert.equal(f.sessions.current,session);
  assert.equal(f.ops.db.prepare('SELECT id FROM opennova_project_action WHERE id=?').get(command.actionId),undefined);
  assert.ok(existsSync(f.folder));
  await assert.rejects(f.invoke(command),/project_delete_changed/);
});

test('no move on a failed SQL write or a failed session transition',async t=>{
  const f=fixture(t);
  f.ops.db.exec("CREATE TRIGGER reject_delete BEFORE INSERT ON opennova_project_action WHEN NEW.id='delete-1' BEGIN SELECT RAISE(ABORT,'test_full'); END");
  await assert.rejects(f.invoke(await f.confirm()),/test_full/);
  assert.equal(f.moves,0);
  await f.select();
  f.sessions.activate=async()=>{throw Error('session_rejected');};
  await assert.rejects(f.invoke(await f.confirm()),/session_rejected/);
  assert.equal(f.moves,0);
  assert.equal(f.store.active(f.target.id).revision,1);
});

test('rejects expiry, spoofed IDs, paths, changed project revisions and directory replacement',async t=>{
  const f=fixture(t);
  await assert.rejects(f.invoke({...f.prepare,projectId:DEFAULT_PROJECT_ID}),/project_delete_protected/);
  await assert.rejects(f.invoke({...f.prepare,directory:f.folder}),/invalid_project_action/);
  await assert.rejects(f.invoke({...f.prepare,action:'delete',actionId:'unconfirmed'}),/invalid_project_action/);
  await assert.rejects(f.invoke({...await f.confirm(),projectId:DEFAULT_PROJECT_ID}),/project_delete_changed/);
  const expired=await f.confirm();f.advance(150000);
  await assert.rejects(f.invoke(expired),/project_delete_changed/);
  const swapped=await f.confirm();
  renameSync(f.folder,join(f.root,'former'));mkdirSync(f.folder);
  await assert.rejects(f.invoke(swapped),/project_delete_changed/);
  const updated=await f.confirm();
  f.store.mutate({action:'update',projectId:f.target.id,revision:1,actionId:'update',name:'changed'});
  await assert.rejects(f.invoke(updated),/project_changed/);
  assert.equal(f.moves,0);
  assert.ok(existsSync(f.folder));
});

test('an upload or job starting after preview blocks the move, even during asynchronous session switching',async t=>{
  const f=fixture(t);
  const command=await f.confirm();
  await f.trash.writing({projectId:f.target.id},async()=>{
    await assert.rejects(f.invoke(command),/project_delete_busy/);
  });
  await f.select();
  const next=await f.confirm();
  f.sessions.activate=async()=>f.put('background_task',{id:'task',status:'running',projectId:f.target.id});
  await assert.rejects(f.invoke(next),/project_delete_busy/);
  assert.equal(f.moves,0);
  assert.equal(f.store.state().projectId,f.target.id);
  assert.equal(f.sessions.current.projectId,f.target.id);
});

test('remote generations, image work, automation and unfinished cleanup are protected; completed receipts survive',async t=>{
  const f=fixture(t),projectId=f.target.id;
  const task={id:'task',projectId,status:'completed'};
  f.put('background_task',task);
  f.put('background_task',{id:'other',projectId:DEFAULT_PROJECT_ID,status:'running'});
  for(const [table,body] of [
    ['task_video_remote',{taskId:'task',following:true}],
    ['background_rule',{taskId:'task',enabled:true,expiresAt:5000}],
    ['background_delivery',{taskId:'task',status:'pending'}],
    ['background_job',{projectId,status:'failed',cleanupConfirmed:false}],
    ['background_run',{projectId,status:'queued'}]
  ]){
    f.put(table,{id:'busy',...body});
    await assert.rejects(f.invoke(f.prepare),/project_delete_busy/);
    f.ops.db.exec('DELETE FROM '+table);
  }
  f.ops.db.exec('CREATE TABLE opennova_ai_edit(project_id TEXT PRIMARY KEY,body TEXT NOT NULL)');
  f.ops.db.prepare('INSERT INTO opennova_ai_edit VALUES (?,?)').run(projectId,JSON.stringify({status:'running'}));
  await assert.rejects(f.invoke(f.prepare),/project_delete_busy/);
  f.ops.db.exec('DELETE FROM opennova_ai_edit');
  const image={id:'chat-image',kind:'tool',operation:'image_generate',projectId,imagePlan:{version:1}};
  for(const [status,phase] of [['running','planning'],['pending','generating'],['completed','reviewing']]){
    f.ops.put({...image,status,phase});
    await assert.rejects(f.invoke(f.prepare),/project_delete_busy/);
  }
  f.ops.put({...image,status:'completed',phase:'committed'});
  const receipt={id:'delivered',taskId:task.id,following:false};
  f.put('task_video_remote',receipt);
  await f.invoke(await f.confirm());
  assert.deepEqual(JSON.parse(f.ops.db.prepare('SELECT body FROM task_video_remote').get().body),receipt);
  const manager={projects:f.projects,closureAncestor:()=>null};
  assert.throws(()=>TaskManager.prototype.assertOpen.call(manager,task),/project_deleted/);
  assert.equal(f.store.get(projectId,{includeDeleted:true}).name,f.target.name);
});

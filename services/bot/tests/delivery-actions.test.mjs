import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,readFileSync,realpathSync,rmSync,truncateSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Operations} from '../operations.mjs';
import {Requests} from '../requests.mjs';
import {ProjectService} from '../projects/service.mjs';
import {createControls} from '../controls.mjs';
import {createBridge} from '../http.mjs';
import {listProjectDeliveries} from '../projects/deliveries.mjs';
import {applyWorkspace,git,prepareWorkspace,workspaceDiff} from '../tasks/workspace.mjs';
import {TeamReports} from '../team/reports.mjs';
import {recoveredVerificationReport} from './fixtures/recovered-verification.mjs';
import {addAnalysisSidecar} from './fixtures/analysis-support.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const ref=({id,version})=>({id,version});
function fixture(t){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-delivery-actions-'))),workspace=join(home,'workspace');
  const events={publish(){}};
  const ops=new Operations({home,workspace,events}),state={projectId:'p1',focus:'work',revision:1};
  const store={state:()=>({...state}),get:id=>({id,status:'active',revision:1,workspace})};
  const projects=new ProjectService({store,ops,context:{capture:()=>({kind:'none'})}});
  const requests=new Requests(ops,async()=>({text:'received'}),{admit:input=>projects.admit(input)});
  const tasks={},opened=[];
  const handle=createControls({ops,projects,tasks,requests,events,documents:{open(c,opts){opened.push({c,opts});return {status:'dispatched'};}}});
  t.after(async()=>{await requests.close();ops.close();rmSync(home,{recursive:true,force:true});});
  function image(name,content){
    const path=join(workspace,name+'.png');writeFileSync(path,content);
    const artifact={path,bytes:Buffer.byteLength(content),sha256:hash(content),format:'png'};
    ops.put({kind:'tool',operation:'image_generate',id:name,createdAt:1,finishedAt:2,projectId:'p1',status:'completed',file:{id:'file-'+name,path},artifact});
    return listProjectDeliveries({ops,tasks},{projectId:'p1'}).items.find(i=>i.source.operationId===name);
  }
  return {ops,state,store,opened,image,handle,home,workspace,tasks,list:()=>listProjectDeliveries({ops,tasks},{projectId:'p1'}).items,
    expectedProject:{projectId:'p1',revision:1}};
}

test('batch selection validates every version, atomically records only those selected, and replays after a file is replaced',async t=>{
  const x=fixture(t),a=ref(x.image('a','first')),b=ref(x.image('b','second')),other=x.image('c','third');
  const body={expectedProject:x.expectedProject,items:[a,b],actionId:'select-both'};
  await assert.rejects(x.handle('/delivery-accept',{...body,items:[a,{...b,version:'different'}]}),/delivery_version_changed/);
  assert.ok(x.list().every(i=>!i.accepted));
  const result=await x.handle('/delivery-accept',body);
  assert.equal(result.items.length,2);
  assert.ok(x.list().filter(i=>i.id!==other.id).every(i=>i.accepted));
  assert.ok(!x.list().find(i=>i.id===other.id).accepted);
  writeFileSync(join(x.workspace,'a.png'),'replaced');
  assert.deepEqual(await x.handle('/delivery-accept',{...body,items:[b,a]}),result);
  await assert.rejects(x.handle('/delivery-accept',{...body,items:[b]}),/delivery_action_conflict/);
  await assert.rejects(x.handle('/delivery-accept',{...body,actionId:'new'}),/delivery_version_changed/);
});

test('after switching to fixed recast, prior generated candidates remain viewable but cannot be selected',async t=>{
  const x=fixture(t),candidate=x.image('old-candidate','original bytes'),r=ref(candidate);
  assert.equal(candidate.capabilities.accept,true);
  const original=x.store.get;
  x.store.get=id=>({...original(id),sceneId:'film',recastMode:'fixed-template'});
  const {items}=await x.handle('/project-deliveries',{projectId:'p1'});
  assert.equal(items[0].capabilities.accept,false);
  assert.equal(items[0].capabilities.feedback,false);
  assert.equal(items[0].capabilities.preview,true);
  await assert.rejects(x.handle('/delivery-accept',{items:[r],expectedProject:x.expectedProject,actionId:'stale-choice'}),/delivery_version_changed/);
});

test('a displayed project can preview with read-only scope, while opening a file requires a current project and exact saved version',async t=>{
  const x=fixture(t),r=ref(x.image('img','local bytes'));
  x.state.projectId='p2';
  const preview=await x.handle('/delivery-preview',{...r,projectId:'p1'});
  assert.equal(preview.contentType,'image/png');assert.equal(preview.bytes.toString(),'local bytes');
  await assert.rejects(x.handle('/delivery-preview',{...r,projectId:'p2'}),/delivery_version_changed/);
  await assert.rejects(x.handle('/delivery-open',{...r,expectedProject:x.expectedProject,actionId:'open'}),/project_state_changed/);
  assert.equal(x.opened.length,0);
  x.state.projectId='p1';
  await x.handle('/delivery-open',{...r,expectedProject:x.expectedProject,actionId:'open'});
  assert.equal(x.opened[0].c.path,join(x.workspace,'img.png'));
  assert.equal(x.opened[0].opts.selectContext,false);
  writeFileSync(join(x.workspace,'img.png'),'new content');
  await assert.rejects(x.handle('/delivery-preview',{...r,projectId:'p1'}),/delivery_version_changed/);
  assert.equal(x.opened.length,1);
});

test('a historical analysis copy is folded in chat without changing its stored role or hiding requested audio',async t=>{
  const x=fixture(t),{db}=x.ops;
  db.exec('CREATE TABLE background_task(id TEXT PRIMARY KEY,body TEXT); CREATE TABLE team_report(id TEXT PRIMARY KEY,body TEXT)');
  const owner={id:'local',kind:'agent',runId:'run',status:'completed',createdAt:1,projectId:'p1'};
  db.prepare('INSERT INTO background_task VALUES(?,?)').run(owner.id,JSON.stringify(owner));
  const report=addAnalysisSidecar(recoveredVerificationReport({taskId:owner.id,runId:owner.runId}));
  Object.assign(report,{projectId:'p1',createdAt:2});
  for(const file of report.artifacts)file.path=join(x.home,file.name);
  const raw=JSON.stringify(report);
  db.prepare('INSERT INTO team_report VALUES(?,?)').run(report.id,raw);
  const read=async()=> (await x.handle('/project-deliveries',{projectId:'p1'})).items.find(i=>i.name==='analysis.f32');
  assert.equal((await read()).deliveryRole,'supporting');
  assert.equal(db.prepare('SELECT body FROM team_report').get().body,raw);
  report.goal+=' and include analysis.f32';
  db.prepare('UPDATE team_report SET body=?').run(JSON.stringify(report));
  assert.equal((await read()).deliveryRole,undefined);
});

test('a project export gets a session-bound player URL, precise ranges and a folded source receipt',async t=>{
  const x=fixture(t),{db}=x.ops,root=join(x.home,'archive');
  mkdirSync(root);
  db.exec('CREATE TABLE background_task(id TEXT PRIMARY KEY,body TEXT); CREATE TABLE team_report(id TEXT PRIMARY KEY,body TEXT)');
  const owner={id:'local',kind:'agent',runId:'run',status:'completed',createdAt:1,projectId:'p1'};
  db.prepare('INSERT INTO background_task VALUES(?,?)').run(owner.id,JSON.stringify(owner));
  function saved(id,deliveryRole,name,bytes){
    const path=join(root,name);
    writeFileSync(path,bytes);
    return {id,name,path,status:'available',size:bytes.length,sha256:hash(bytes),deliveryRole};
  }
  const movie=saved('film','primary','stage.mp4','MOVIE');
  const source=saved('code','supporting','stage.py','print(1)');
  const audio=saved('music','supporting','track.wav','WAVE');
  // A sparse movie keeps the test small while crossing the in-memory preview limit.
  const digest=createHash('sha256').update('MOVIE'),silence=Buffer.alloc(1024*1024);
  for(let i=0;i<64;i++)digest.update(silence);
  movie.sha256=digest.digest('hex');
  movie.size+=64*silence.length;
  truncateSync(movie.path,movie.size);
  const report={id:'local-report',taskId:owner.id,runId:owner.runId,projectId:'p1',status:'completed',createdAt:2,version:1,
    artifacts:[source,audio,movie],evidence:{commandVideos:[{artifactId:movie.id,size:movie.size,sha256:movie.sha256,
      runId:owner.runId,taskId:owner.id,width:1280,height:720,duration:15,audioCodec:'aac'}]}};
  db.prepare('INSERT INTO team_report VALUES(?,?)').run(report.id,JSON.stringify(report));
  x.tasks.reports={root,artifact:({artifactId})=>report.artifacts.find(a=>a.id===artifactId)};
  const first=await x.handle('/project-deliveries',{projectId:'p1',limit:1});
  const film=first.items[0],body={...ref(film),projectId:'p1'};
  assert.equal(film.deliveryRole,'primary');
  assert.equal(film.capabilities.preview,true);
  assert.deepEqual(film.videoInfo,{width:1280,height:720,duration:15,hasAudio:true});
  const rest=await x.handle('/project-deliveries',{projectId:'p1',limit:2,cursor:first.nextCursor});
  assert.deepEqual(rest.items.map(item=>item.deliveryRole),['supporting','supporting']);
  const music=rest.items.find(item=>item.kind==='audio'),code=rest.items.find(item=>item.kind==='file');
  const clip=await x.handle('/delivery-preview',{...ref(music),projectId:'p1'});
  assert.equal(clip.contentType,'audio/wav');
  assert.equal(clip.bytes.toString(),'WAVE');
  await assert.rejects(x.handle('/delivery-preview',body),/delivery_preview_unavailable/);
  const server=createBridge({token:'mock-key',web:{assets:x.workspace},handle:x.handle});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const origin='http://127.0.0.1:'+server.address().port;
  const post=(path,data,headers={})=>fetch(origin+path,{method:'POST',
    headers:{Origin:origin,'Content-Type':'application/json','X-OpenNova-Web':'1',...headers},body:JSON.stringify(data)});
  const login=await post('/web/session',{}),{csrf}=await login.json();
  const Cookie=login.headers.get('set-cookie').split(';')[0];
  const issue=(data,headers={Cookie,'X-OpenNova-CSRF':csrf})=>post('/web/api/delivery-media',data,headers);
  assert.equal((await issue(body,{Cookie})).status,403);
  for(const invalid of [{...body,projectId:'p2'},{...body,path:movie.path},{...body,version:'wrong'},{...ref(code),projectId:'p1'}]){
    assert.equal((await issue(invalid)).status,400);
  }
  const ticket=await (await issue(body)).json();
  assert.deepEqual(Object.keys(ticket),['url']);
  assert.match(ticket.url,/^\/web\/media\/[0-9a-f]{64}$/);
  const get=(headers={},method='GET')=>fetch(origin+ticket.url,{method,headers:{Cookie,...headers}});
  assert.equal((await fetch(origin+ticket.url)).status,401);
  assert.equal((await get({Origin:'https://example.invalid'})).status,403);
  assert.equal((await get({'Sec-Fetch-Site':'cross-site'})).status,403);
  const head=await get({},'HEAD');
  assert.equal(head.status,200);
  assert.equal(head.headers.get('content-length'),String(movie.size));
  assert.equal(head.headers.get('content-type'),'video/mp4');
  assert.equal(head.headers.get('accept-ranges'),'bytes');
  const intro=await get({Range:'bytes=0-1'});
  assert.equal(intro.status,206);
  assert.equal(intro.headers.get('content-range'),'bytes 0-1/'+movie.size);
  assert.equal(await intro.text(),'MO');
  for(const Range of ['bytes=-3','bytes='+(movie.size-3)+'-','bytes='+(movie.size-3)+'-'+(movie.size+99)]){
    const tail=await get({Range});
    assert.equal(tail.status,206);
    assert.equal((await tail.arrayBuffer()).byteLength,3);
  }
  for(const Range of ['bytes=-0','bytes=3-1','bytes=0-2,4-6','bytes='+movie.size+'-']){
    const rejected=await get({Range});
    assert.equal(rejected.status,416);
    assert.equal(rejected.headers.get('content-range'),'bytes */'+movie.size);
  }
  writeFileSync(movie.path,'OTHER');
  truncateSync(movie.path,movie.size);
  assert.equal((await get({Range:'bytes=0-3'})).status,409);
  assert.equal((await issue(body)).status,400);
});

test('reveal resolves a verified film export in the active project and rejects stale versions and client paths',async t=>{
  const x=fixture(t),{db}=x.ops,path=join(x.workspace,'修订成片 2.mp4'),bytes=Buffer.from('film export');
  writeFileSync(path,bytes);
  const task={id:'master',projectId:'p1',status:'completed',createdAt:1,sourceWorkspace:x.workspace,filmProduction:{version:'v2',shots:[]}};
  db.exec('CREATE TABLE background_task(id TEXT PRIMARY KEY,body TEXT); CREATE TABLE task_video_remote(id TEXT PRIMARY KEY,body TEXT)');
  db.prepare('INSERT INTO background_task VALUES(?,?)').run(task.id,JSON.stringify(task));
  x.tasks.row=()=>task;
  x.tasks.filmStatus=()=>({version:'v2',shots:[],output:{path,sha256:hash(bytes),size:bytes.length,readyAt:2},outputStatus:'available'});
  const film=x.list().find(item=>item.source.type==='film');
  const body={...ref(film),actionId:'reveal-v2',expectedProject:x.expectedProject,reveal:true};
  await assert.rejects(x.handle('/delivery-open',{...body,path}),/invalid_delivery_action/);
  await assert.rejects(x.handle('/delivery-open',{...body,reveal:'true'}),/invalid_delivery_action/);
  await assert.rejects(x.handle('/delivery-open',{...body,version:'older'}),/delivery_version_changed/);
  x.state.projectId='p2';
  await assert.rejects(x.handle('/delivery-open',body),/project_state_changed/);
  x.state.projectId='p1';
  assert.equal(x.opened.length,0);
  assert.deepEqual(await x.handle('/delivery-open',body),{status:'dispatched'});
  assert.equal(x.opened[0].c.path,path);
  assert.equal(x.opened[0].opts.reveal,true);
  assert.equal(x.opened[0].opts.selectContext,false);
  assert.deepEqual(JSON.parse(x.opened[0].opts.deliveryVersion),['p1',film.id,hash(bytes)]);
  writeFileSync(path,'film edited');
  await assert.rejects(x.handle('/delivery-open',{...body,actionId:'stale'}),/delivery_version_changed/);
  assert.equal(x.opened.length,1);
});

test('feedback is bound to exactly the displayed delivery on admission, survived replay cannot change text or target',async t=>{
  const x=fixture(t),r=ref(x.image('object','data')),other=ref(x.image('different','v2'));
  const ask={id:'request-comment',text:'调整标题',deliveryRef:r,source:'web',projectScoped:true,expectedProject:x.expectedProject};
  const request=await x.handle('/ask',ask);
  assert.deepEqual(request.deliveryRef,r);
  assert.equal(request.deliveryContext.source.operationId,'object');
  assert.equal(request.deliveryContext.file.sha256,r.version);
  assert.match(request.input,/调整标题/);
  assert.ok(x.list().find(i=>i.id===r.id).feedbackAt);
  assert.ok(!x.list().find(i=>i.id===other.id).feedbackAt);
  writeFileSync(join(x.workspace,'object.png'),'overwritten');
  assert.equal((await x.handle('/ask',ask)).duplicate,true);
  await assert.rejects(x.handle('/ask',{...ask,text:'另一条'}),/request_conflict/);
  await assert.rejects(x.handle('/ask',{...ask,deliveryRef:other}),/request_conflict/);
  await assert.rejects(x.handle('/ask',{...ask,deliveryRef:undefined}),/request_conflict/);
  await assert.rejects(x.handle('/ask',{...ask,id:'new-comment'}),/delivery_version_changed/);
});

test('archived patch application compares the displayed diff before dispatch, records the revision before dispatch, and replays only that revision',async t=>{
  const x=fixture(t),{db}=x.ops,runId='run01',id='job01',archiveRoot=join(x.home,'reports');
  db.exec('CREATE TABLE background_task(id TEXT PRIMARY KEY,body TEXT); CREATE TABLE team_report(id TEXT PRIMARY KEY,body TEXT)');
  db.prepare('INSERT INTO background_task VALUES(?,?)').run(id,JSON.stringify({id,kind:'agent',mode:'edit',projectId:'p1',runId,assignmentVersion:1,createdAt:1,status:'completed'}));
  mkdirSync(archiveRoot);const path=join(archiveRoot,'changes.patch'),patch='diff --git a/file b/file\n-one\n+two\n';
  writeFileSync(path,patch);
  const artifact={id:'a-patch',name:'changes.patch',path,sha256:hash(patch),size:Buffer.byteLength(patch),status:'available'};
  const report={id:'report01',taskId:id,runId,assignmentVersion:1,projectId:'p1',status:'completed',version:1,createdAt:2,evidence:{codeChanges:[{name:'file'}]},artifacts:[artifact]};
  db.prepare('INSERT INTO team_report VALUES(?,?)').run(report.id,JSON.stringify(report));
  x.tasks.reports={root:archiveRoot,artifact(){return artifact;}};
  let calls=0,change=true,disconnected=true;
  x.tasks.diff=async()=>({patch,patchSha256:hash(change?patch+'changed':patch),revision:'git-rev'});
  x.tasks.applyChanges=async args=>{
    assert.equal(args.revision,'git-rev');assert.equal(args.id,id);assert.equal(args.runId,runId);calls++;
    if(disconnected)throw Error('interrupted_response');
    return {application:{revision:args.revision,status:'applied'}};
  };
  const item=x.list().find(i=>i.kind==='patch');assert.ok(item.capabilities.apply);
  const body={...ref(item),actionId:'apply-once',expectedProject:x.expectedProject};
  await assert.rejects(x.handle('/delivery-apply',body),/delivery_version_changed/);assert.equal(calls,0);
  change=false;
  await assert.rejects(x.handle('/delivery-apply',body),/interrupted_response/);
  change=true;disconnected=false;
  const result=await x.handle('/delivery-apply',body);
  assert.equal(result.status,'applied');assert.equal(calls,2);
  assert.deepEqual(await x.handle('/delivery-apply',body),result);assert.equal(calls,2);
});

test('archived Git patches match pending task bytes across new files, edits and incremental delivery',async t=>{
  const x=fixture(t),{tasks,workspace}=x,{db}=x.ops,home=join(x.home,'agent');
  const task={id:'code',kind:'agent',mode:'edit',projectId:'p1',assignmentVersion:1,teamReportVersion:1,createdAt:1,status:'completed'};
  db.exec('CREATE TABLE background_task(id TEXT PRIMARY KEY,body TEXT)');
  Object.assign(tasks,{db,root:x.home,agentHome:()=>home,directory:()=>join(home,'job'),all:()=>[task],row:()=>task,
    diff:()=>workspaceDiff(home),applyChanges:async body=>({application:await applyWorkspace(home,body)})});
  tasks.reports=new TeamReports(tasks);
  await git(workspace,['init','-q']);writeFileSync(join(workspace,'base.txt'),'base\n');
  writeFileSync(join(workspace,'.gitignore'),'ignored.txt\n');
  await git(workspace,['add','.']);await git(workspace,['-c','user.name=Fixture','-c','user.email=test@localhost','commit','-qm','fixture']);
  const w=await prepareWorkspace({source:workspace,home,taskId:task.id,mode:'edit'}),gbk=Buffer.from('c4e3bac30a','hex');
  writeFileSync(join(w.path,'new.txt'),gbk);
  writeFileSync(join(w.path,'ignored.txt'),gbk);await git(w.path,['add','-f','ignored.txt']);
  for(const runId of ['first','second']){
    task.runId=runId;
    db.prepare('INSERT OR REPLACE INTO background_task VALUES(?,?)').run(task.id,JSON.stringify(task));
    const bytes=Buffer.concat([Buffer.from(runId+'\n'),gbk]);
    writeFileSync(join(w.path,'base.txt'),bytes);
    const index=await git(w.path,['write-tree']);
    const report=tasks.reports.capture(task,{id:runId,taskId:task.id},{taskId:task.id,runId,status:'completed',cleanupConfirmed:true});
    assert.equal(await git(w.path,['write-tree']),index);
    const patch=report.artifacts.find(a=>a.name==='changes.patch'),archived=readFileSync(patch.path);
    assert.ok(archived.includes(gbk));assert.equal(patch.sha256,hash(archived));
    const diff=await workspaceDiff(home);
    assert.equal(diff.patchSha256,patch.sha256);assert.notEqual(hash(diff.patch),patch.sha256);
    const item=x.list().find(i=>i.kind==='patch'&&i.source.runId===runId);
    const body={...ref(item),actionId:'apply-'+runId,expectedProject:x.expectedProject};
    assert.equal((await x.handle('/delivery-apply',body)).status,'applied');
    assert.deepEqual(readFileSync(join(workspace,'new.txt')),gbk);
    assert.deepEqual(readFileSync(join(workspace,'ignored.txt')),gbk);
    assert.deepEqual(readFileSync(join(workspace,'base.txt')),bytes);
    assert.equal(x.list().find(i=>i.id===item.id).applied,true);
  }
});

test('answer and cancellation bind to the report or run shown even if the task advances between clicks',async t=>{
  const x=fixture(t), {db}=x.ops, task={id:'t1',runId:'first',projectId:'p1',kind:'agent',status:'waiting_input',assignmentVersion:1,requestId:'ask-owner',createdAt:1};
  db.exec('CREATE TABLE background_task(id TEXT PRIMARY KEY,body TEXT); CREATE TABLE team_report(id TEXT PRIMARY KEY,body TEXT)');
  const save=()=>db.prepare('INSERT OR REPLACE INTO background_task VALUES(?,?)').run(task.id,JSON.stringify(task));
  save();
  const report={id:'r1',taskId:task.id,projectId:task.projectId,runId:task.runId,status:'waiting_input',question:'选哪版？',version:1,createdAt:3,artifacts:[],evidence:{execution:{cleanupConfirmed:true}}};
  db.prepare('INSERT INTO team_report VALUES(?,?)').run(report.id,JSON.stringify(report));
  const runs={first:{taskId:task.id,status:'waiting_input'},second:{taskId:task.id,status:'running'}};
  x.tasks.row=(kind,id)=>kind==='task'?task:runs[id];
  x.tasks.supervisor={history:()=>[]};x.tasks.reports={currentId:()=>report.id,get:()=>report};
  let answered=0,stopped=0;
  x.tasks.review=binding=>{
    assert.equal(binding.id,task.id);assert.equal(binding.runId,report.runId);assert.equal(binding.reportId,report.id);
    assert.equal(binding.action,'answer');assert.equal(binding.text,'第二版');
    task.runId='second';task.status='running';task.updatedAt=4;save();
    answered++;return {decision:{status:'answered'}};
  };
  x.tasks.cancel=(id,runId)=>{
    assert.equal(id,task.id);assert.equal(runId,'second');
    stopped++;runs.second.status='cancelling';task.status='cancelling';save();
    return {task};
  };
  const item=x.list().find(i=>i.capabilities.answer);
  const answer={expectedProject:x.expectedProject,...ref(item),actionId:'answer',text:'第二版'};
  assert.equal((await x.handle('/delivery-answer',answer)).status,'answered');
  assert.equal((await x.handle('/delivery-answer',answer)).status,'answered');assert.equal(answered,1);
  await assert.rejects(x.handle('/delivery-answer',{...answer,text:'改主意了'}),/delivery_action_conflict/);
  const current=x.list().find(i=>i.capabilities.cancel);
  const cancel={expectedProject:x.expectedProject,...ref(current),actionId:'cancel'};
  assert.equal((await x.handle('/delivery-cancel',cancel)).status,'cancelling');
  task.runId='third';task.status='running';save();
  assert.equal((await x.handle('/delivery-cancel',cancel)).status,'cancelling');assert.equal(stopped,1);
});

test('only a pending whole report can accept or return its run, independently of individual file selections',async t=>{
  const x=fixture(t),{db}=x.ops,op=ref(x.image('image','pixels'));
  db.exec('CREATE TABLE background_task(id TEXT PRIMARY KEY,body TEXT); CREATE TABLE team_report(id TEXT PRIMARY KEY,body TEXT)');
  const task={id:'task',kind:'agent',projectId:'p1',runId:'current',assignmentVersion:3,createdAt:1,status:'completed'};
  db.prepare('INSERT INTO background_task VALUES(?,?)').run(task.id,JSON.stringify(task));
  const report={id:'report',taskId:task.id,runId:task.runId,assignmentVersion:3,projectId:'p1',status:'completed',version:1,createdAt:2,summary:'已完成编辑',evidence:{execution:{cleanupConfirmed:true}},artifacts:[]};
  db.prepare('INSERT INTO team_report VALUES(?,?)').run(report.id,JSON.stringify(report));
  const history=[];
  x.tasks.supervisor={history:()=>history};
  x.tasks.reports={currentId:()=>report.id,get:()=>report};
  x.tasks.row=()=>task;
  x.tasks.review=b=>{
    assert.equal(b.id,task.id);assert.equal(b.runId,task.runId);assert.equal(b.reportId,report.id);assert.equal(b.assignmentVersion,3);
    const decision={status:'accepted',source:'user',...b};history.push(decision);return {decision};
  };
  const whole=x.list().find(i=>i.capabilities.reviewAccept);
  assert.ok(whole.capabilities.reviewReturn);
  const accept={expectedProject:x.expectedProject,...ref(whole),actionId:'whole',decision:'accept'};
  await assert.rejects(x.handle('/delivery-review-run',{...accept,...op}),/delivery_action_unavailable/);
  await assert.rejects(x.handle('/delivery-review-run',{...accept,decision:'request_changes'}),/invalid_delivery_action/);
  await x.handle('/delivery-review-run',accept);
  assert.equal(history.length,1);
  assert.equal(x.list().find(i=>i.id===whole.id).reviewStatus,'accepted');
  assert.ok(!x.list().find(i=>i.id===op.id).accepted);
  assert.deepEqual(await x.handle('/delivery-review-run',accept),{status:'accepted'});assert.equal(history.length,1);
  await assert.rejects(x.handle('/delivery-review-run',{...accept,actionId:'second-op',decision:'request_changes',text:'补充一处'}),/delivery_action_unavailable/);
});

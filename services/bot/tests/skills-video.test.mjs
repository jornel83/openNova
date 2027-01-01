import test from 'node:test';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync,realpathSync,symlinkSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,basename} from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {Operations} from '../operations.mjs';
import {filmStatus,filmWaitingReceipt,updateFilmScope} from '../tasks/film-production.mjs';
import {VideoService,VIDEO_TOOL_NAMES,videoToolDefinitions,createVideoTransport} from '../skills/video.mjs';
import {ROOT} from '../../runtime/sources.mjs';
import {archiveBundle,captureBundle,skillDocument} from '../skills/bundle.mjs';
import {offlineSparkVideo} from './fixtures/spark-video-api.mjs';

const deferred=()=>{let resolveDone;const promise=new Promise(r=>{resolveDone=r;});return {promise,resolve:resolveDone};};
const portraitConfig=(extra={})=>({prompt:'A calm portrait with natural blinking.',model:'doubao-seedance-2-0-fast-260128',first_frame:'asset://asset-portrait-test',duration:4,resolution:'480p',generate_audio:false,...extra});
function fixture(t,options={}){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-skills-video-'))),workspace=join(home,'workspace'),agentHome=join(home,'agent');mkdirSync(workspace);mkdirSync(agentHome);
  writeFileSync(join(agentHome,'workspace.json'),JSON.stringify({path:workspace}));
  const ops=new Operations({home,workspace}),task={id:'task-1',runId:'run-1',assignmentVersion:1,assignedBotId:'employee',policyVersion:2,permission:'full',status:'running'},run={id:'run-1',taskId:'task-1',assignmentVersion:1,status:'running',skills:[{name:'video-production',version:'v1'}]};
  const tasks={row:(kind,id)=>{const value=kind==='task'?task:run;if(id!==value.id)throw Error('unknown_task');return structuredClone(value);},agentHome:()=>agentHome};
  const calls=[],events=[];let at=100000;
  const transport=options.transport??(async call=>{calls.push(call);return {status:call.name==='video_submit'?'submitted':call.name==='video_validate'?'validated':'running',...(call.name==='video_validate'?{}:{task_id:'remote-1'})};});
  const config={db:ops.db,home,root:ROOT,tasks,events:{publish:(...args)=>events.push(args)},credential:()=> 'test-secret',now:()=>at,pollMs:1000,transport,...options};
  const service=new VideoService(config),instances=[service];
  t.after(async()=>{for(const instance of instances)await instance.close();ops.close();rmSync(home,{recursive:true,force:true});});
  const execute=(name,args={},stepId='step-1',extra={})=>service.execute({taskId:task.id,runId:run.id,stepId,name,args,...extra});
  const waiting=()=>{task.status='waiting_event';run.status='waiting_event';};
  return {service,execute,home,workspace,ops,tasks,task,run,calls,config,instances,events,waiting,advance:n=>at+=n};
}

test('video catalog preserves the low-level schemas and exposes nonblocking wait semantics',()=>{
  const definitions=videoToolDefinitions();assert.deepEqual(definitions.map(d=>d[0]),VIDEO_TOOL_NAMES);
  assert.equal(definitions.find(d=>d[0]==='video_submit')[2].output_dir.required,undefined);
  assert.match(definitions.find(d=>d[0]==='video_wait')[1],/让出执行位置/);
  assert.equal(definitions.find(d=>d[0]==='video_submit')[2].config.properties.reference_images.type,'array');
  for(const name of ['video_validate','video_submit']){
    const config=definitions.find(d=>d[0]===name)[2].config.properties;
    assert.equal(config.first_frame.type,'string');assert.match(config.first_frame.description,/asset/);
    assert.equal(config.watermark.type,'boolean');assert.equal(config.return_last_frame.type,'boolean');
  }
});

test('every nested video schema compiles through the real Harness defineTool API',async()=>{
  const {defineTool,validateArgs}=await import('../../../engine/harness/packages/core/tools/lib/index.js');
  for(const [name,description,parameters] of videoToolDefinitions()){
    assert.doesNotThrow(()=>defineTool({name,description,parameters,output:{schema:{type:'string'},render:(_,value)=>[{type:'text',text:value}]},execute:async()=>''}));
    if(parameters.task_id){assert.equal(parameters.task_id.pattern,undefined);assert.match(parameters.task_id.description,/pattern=/);}
    if(parameters.config?.properties.prompt)assert.equal(parameters.config.properties.prompt.required,true);
  }
  const edit=videoToolDefinitions().find(d=>d[0]==='video_edit')[2];
  assert.equal(edit.config.properties.clips.items.properties.path.required,true);
  assert.ok(validateArgs(edit,{config:{clips:[{}],output:'out.mp4'}}).length>0);
});

test('formal tools execute the pinned Python and schema even after the installed version changes',async t=>{
  const archiveHome=realpathSync(mkdtempSync(join(tmpdir(),'nova-video-versions-')));
  t.after(()=>rmSync(archiveHome,{recursive:true,force:true}));
  const createVersion=(version,minimum)=>{
    const schemas=JSON.parse(readFileSync(join(ROOT,'tools/video/tool-definitions.json'),'utf8'));
    for(const entry of schemas)if(entry.function.parameters.properties.config?.properties.duration)entry.function.parameters.properties.config.properties.duration.minimum=minimum;
    return archiveBundle(archiveHome,{name:'video-production',description:'Pinned video fixture',content:'Use the pinned video tools.',source:'bundled',files:new Map([
      ['skills/video-production/SKILL.md',Buffer.from(skillDocument('video-production','Pinned video fixture','Use the pinned video tools.'))],
      ['tools/video/tool-definitions.json',Buffer.from(JSON.stringify(schemas))],
      ['tools/video/tool.py',Buffer.from('import json, sys\nrequest = json.load(sys.stdin)\nprint(json.dumps({"ok": True, "result": {"status": "validated", "metadata": {"executor": "'+version+'", "action": request["action"]}}}))\n')],
    ])});
  };
  const first=createVersion('version-one',4),second=createVersion('version-two',10);
  const f=fixture(t,{root:second.archiveRoot,transport:createVideoTransport({root:second.archiveRoot})});
  f.run.skills=[first];
  const old=await f.execute('video_validate',{config:{prompt:'offline',duration:4}});
  assert.equal(old.status,'validated');assert.equal(old.metadata.executor,'version-one');
  await f.service.close();const restored=new VideoService(f.config);f.instances.push(restored);
  assert.equal((await restored.execute({taskId:f.task.id,runId:f.run.id,stepId:'after-restart',name:'video_validate',args:{config:{prompt:'offline',duration:4}}})).metadata.executor,'version-one');
  f.run.skills=[second];
  await assert.rejects(restored.execute({taskId:f.task.id,runId:f.run.id,stepId:'new-schema-rejects-old',name:'video_validate',args:{config:{prompt:'offline',duration:4}}}),/invalid_video_arguments/);
  const current=await restored.execute({taskId:f.task.id,runId:f.run.id,stepId:'new-schema',name:'video_validate',args:{config:{prompt:'offline',duration:10}}});
  assert.equal(current.metadata.executor,'version-two');
});

test('only the current full-access task with a pinned video skill may invoke tools',async t=>{
  const f=fixture(t),invoke=()=>f.execute('video_validate',{config:{prompt:'a scene'}});
  f.run.skills=[];await assert.rejects(invoke(),/video_skill_required/);
  f.run.skills=[{name:'video-production'}];f.task.permission='read-only';await assert.rejects(invoke(),/video_permission_denied/);
  f.task.permission='full';f.task.policyVersion=1;await assert.rejects(invoke(),/video_permission_denied/);
  f.task.policyVersion=2;f.run.assignmentVersion=2;await assert.rejects(invoke(),/video_actor_stale/);
  f.run.assignmentVersion=1;f.task.managementReview={};await assert.rejects(invoke(),/video_actor_stale/);
  delete f.task.managementReview;f.task.status='paused';await assert.rejects(invoke(),/video_actor_stale/);
  f.task.status='running';delete f.run.skills;f.run.employee={skills:[{name:'video-production'}]};
  assert.equal((await invoke()).status,'validated');assert.equal(f.calls.length,1);
});

test('invalid fields, nested credentials, config pairing and changed action IDs fail before dispatch',async t=>{
  const f=fixture(t);
  for(const args of [{action:'submit',config:{prompt:'x'}},{config:{prompt:'x',api_key:'secret'}},{config:{prompt:'x'},config_path:'missing.json'},{config:{prompt:'x',reference_images:'file.png'}},{config:{prompt:'x',duration:1}}])await assert.rejects(f.execute('video_validate',args),/invalid_video_arguments/);
  await assert.rejects(f.execute('video_status',{task_id:'foreign'}),/video_task_not_owned/);
  await f.execute('video_validate',{config:{prompt:'x'}});
  await assert.rejects(f.execute('video_validate',{config:{prompt:'other'}}),/video_action_conflict/);
  assert.equal(f.calls.length,1);
});

test('configuration-file inputs resolve relative to their file and preserve full-access paths',async t=>{
  const f=fixture(t),folder=join(f.home,'materials');mkdirSync(folder);writeFileSync(join(folder,'config.json'),JSON.stringify({prompt:'x',reference_images:['image.png']}));
  const result=await f.execute('video_validate',{config_path:'../materials/config.json'});
  assert.equal(result.status,'validated');assert.deepEqual(f.calls[0].args.config.reference_images,[join(folder,'image.png')]);assert.equal(f.calls[0].args.config_path,undefined);
});

test('duplicate in-flight submission and a second action for the same default directory do not submit twice',async t=>{
  const entered=deferred(),release=deferred(),calls=[],f=fixture(t,{transport:async call=>{calls.push(call);entered.resolve();await release.promise;return {status:'submitted',task_id:'remote-1'};}});
  const args={config:{prompt:'one shot'}};const first=f.execute('video_submit',args);await entered.promise;
  const repeated=f.execute('video_submit',args);await assert.rejects(f.execute('video_submit',{config:{prompt:'another'}}),/video_action_conflict/);
  release.resolve();assert.deepEqual(await repeated,await first);assert.equal(calls.length,1);
  const next=await f.execute('video_submit',args,'step-2');assert.equal(next.alreadySubmitted,true);assert.equal(next.task_id,'remote-1');assert.equal(calls.length,1);
  assert.ok(next.output_dir.startsWith(join(f.workspace,'output','video')));
});

test('missing credentials never dispatch or reserve a billable operation',async t=>{
  const f=fixture(t,{credential:()=>undefined});
  await assert.rejects(f.execute('video_submit',{config:{prompt:'x'}}),/video_credentials_unavailable/);
  assert.equal(f.calls.length,0);assert.equal(f.service.view(f.task.id).records.length,0);
  assert.equal((await f.execute('video_validate',{config:{prompt:'x'}})).status,'validated');
});

test('output-directory aliases cannot bypass an existing remote binding',async t=>{
  const f=fixture(t),directory=join(f.workspace,'video'),link=join(f.workspace,'alias');mkdirSync(directory);symlinkSync(directory,link);
  const first=await f.execute('video_submit',{config:{prompt:'x'},output_dir:directory});
  const repeated=await f.execute('video_submit',{config:{prompt:'x'},output_dir:link},'again');
  assert.equal(first.videoRecordId,repeated.videoRecordId);assert.equal(repeated.alreadySubmitted,true);assert.equal(f.calls.length,1);
});

test('ambiguous submission is durable and errors never expose credentials or signed URLs',async t=>{
  let calls=0;const f=fixture(t,{transport:async()=>{calls++;throw Error('test-secret https://media.example/video.mp4?signature=private timeout');}});
  const args={config:{prompt:'x'}},result=await f.execute('video_submit',args);
  assert.equal(result.status,'unknown');assert.doesNotMatch(JSON.stringify(result),/test-secret|signature=private/);
  assert.equal(f.service.view(f.task.id).records[0].remoteStatus,'submission_not_confirmed');
  await f.service.close();const reopened=new VideoService(f.config);f.instances.push(reopened);
  assert.deepEqual(await reopened.execute({taskId:f.task.id,runId:f.run.id,stepId:'step-1',name:'video_submit',args}),result);
  assert.equal(calls,1);await assert.rejects(reopened.execute({taskId:f.task.id,runId:f.run.id,stepId:'query',name:'video_status',args:{}}),/video_submission_not_confirmed/);
});

test('bundled CLI and host distinguish Ark submission refusal from uncertainty for generate and submit',async t=>{
  const code='InputImageSensitiveContentDetected.PrivacyInformation',detail={code,message:'Mock Ark explicitly refused the first frame.'};
  const cases=[
    ['refused',[400,{error:detail}],'failed'],
    ['generic',[400,{error:{code:'BadRequest',message:code}}],'unknown'],
    ['incomplete',[400,{error:{code}}],'unknown'],
    ['no-id',[200,{status:'submitted'}],'unknown'],
    ['malformed',[200,'not-json'],'unknown'],
    ['timeout','timeout','unknown'],['offline','offline','unknown'],
    ['id-with-error',[400,{id:'remote-confirmed',error:detail}],'known'],
  ];
  // Only urlopen is replaced; actual bundled Python, CLI JSON, host reservation,
  // SQLite receipts and film projection all execute. The mock never opens a socket.
  const wrapper=`import importlib, io, json, pathlib, sys
from urllib.error import HTTPError, URLError
script, scenario = sys.argv[1:3]
sys.path.insert(0, str(pathlib.Path(script).parent))
video = importlib.import_module('tool')
case = json.loads(scenario)
def mock(request, **kwargs):
    if request.get_method() == 'GET':
        assert request.full_url.endswith(video.TASKS + '/remote-confirmed')
        return io.BytesIO(b'{"id":"remote-confirmed","status":"running"}')
    assert request.get_method() == 'POST' and request.full_url.endswith(video.TASKS)
    if case == 'timeout': raise TimeoutError('mock timeout')
    if case == 'offline': raise URLError('mock disconnected')
    status, body = case
    raw = (json.dumps(body) if isinstance(body, dict) else body).encode()
    if status != 200: raise HTTPError(request.full_url, status, 'mock', {}, io.BytesIO(raw))
    return io.BytesIO(raw)
video.urlopen = mock
sys.argv = [script, '--request', '-']
sys.exit(video.main())`;
  for(const name of ['video_generate','video_submit'])for(const [label,response,outcome] of cases){
    await t.test(`${name}: ${label}`,async t=>{
      const f=fixture(t,{transport:createVideoTransport({python:'python3.11',spawn:(python,[script],options)=>spawn(python, ['-B','-c',wrapper,script,JSON.stringify(response)],options)})});
      const config=portraitConfig(),outputDir='exports/S02';
      if(name==='video_generate')Object.assign(f.task,{cwd:f.workspace,filmProduction:{version:'fixture',shots:[{id:'S02',kind:'generate',model:config.model,outputDir}],scope:{generateShots:['S02'],allowEdit:false}}});
      const result=await f.execute(name,{config,output_dir:outputDir});
      const record=f.service.get('remote',result.videoRecordId),disk=JSON.parse(readFileSync(join(f.workspace,outputDir,'task.json'),'utf8'));
      assert.equal(result.status,outcome==='known'?(name==='video_generate'?'running':'submitted'):outcome);
      assert.equal(record.remoteStatus,outcome==='unknown'?'submission_not_confirmed':result.status);
      assert.equal(record.remoteTaskId,outcome==='known'?'remote-confirmed':undefined);
      if(outcome==='failed'){
        assert.equal(disk.status,'failed');assert.equal(disk.id,undefined);
        assert.equal(result.submission_rejection.code,code);assert.deepEqual(record.submissionRejection,disk.submission_rejection);
        assert.match(record.lastError,/explicitly refused/);assert.equal(record.following,false);
      }else assert.equal(record.submissionRejection,undefined);
      if(f.task.filmProduction)assert.equal(filmStatus(f.ops.db,f.task).shots[0].status,outcome==='known'?'running':outcome);
      if(outcome==='unknown')assert.equal(disk.status,'submission_not_confirmed');
      assert.deepEqual(f.service.evidence(f.task.id,f.run.id)[0].result,result);
    });
  }
});

test('missing CLI receipts and replies with an ID but no usable status never become refusal',async t=>{
  for(const name of ['video_generate','video_submit'])for(const reply of ['','null','{"ok":true,"result":{"task_id":"known-id"}}']){
    await t.test(`${name}: ${reply||'missing'}`,async t=>{
      const f=fixture(t,{transport:createVideoTransport({python:'python3.11',spawn:(python,_args,options)=>spawn(python,['-c','import sys; sys.stdin.read(); print(sys.argv[1])',reply],options)})});
      const result=await f.execute(name,{config:portraitConfig(),output_dir:'shot',...(name==='video_generate'?{timeout_seconds:0}:{})});
      const remote=f.service.get('remote',result.videoRecordId),hasId=reply.includes('known-id');
      assert.equal(remote.remoteStatus,hasId?(name==='video_generate'?'running':'submitted'):'submission_not_confirmed');
      assert.equal(remote.remoteTaskId,hasId?'known-id':undefined);
      assert.equal(remote.submissionRejection,undefined);
    });
  }
});

test('a default output symlink cannot replay an ambiguous paid submission by its real path',async t=>{
  let calls=0;const f=fixture(t,{transport:async()=>{calls++;throw Error('submit response lost');}}),target=join(f.home,'media-output');
  mkdirSync(target);symlinkSync(target,join(f.workspace,'output'));
  const first=await f.execute('video_submit',{config:{prompt:'one generation'}});
  const repeated=await f.execute('video_submit',{config:{prompt:'one generation'},output_dir:join(target,'video',basename(first.output_dir))},'real-output-path');
  assert.equal(first.status,'unknown');assert.equal(repeated.alreadySubmitted,true);assert.equal(first.videoRecordId,repeated.videoRecordId);assert.equal(calls,1);
});

test('restart reconciles a saved remote ID but never replays a lost submission receipt',async t=>{
  const f=fixture(t),args={config:{prompt:'x'}};await f.execute('video_submit',args);
  const remote=f.service.view(f.task.id).records[0];mkdirSync(remote.outputDir,{recursive:true});writeFileSync(join(remote.outputDir,'task.json'),JSON.stringify({id:'remote-1',status:'submitted'}));
  f.service.put('remote',{...remote,remoteStatus:'submitting',remoteTaskId:undefined});
  const action=JSON.parse(f.ops.db.prepare('SELECT body FROM task_video_action').get().body);f.service.put('action',{...action,status:'running',result:undefined});
  await f.service.close();const reopened=new VideoService(f.config);f.instances.push(reopened);
  assert.equal(reopened.view(f.task.id).records[0].remoteTaskId,'remote-1');
  const result=await reopened.execute({taskId:f.task.id,runId:f.run.id,stepId:'step-1',name:'video_submit',args});
  assert.equal(result.status,'unknown');assert.equal(f.calls.length,1);
});

test('wait yields immediately and durable ready delivery retries until acknowledged',async t=>{
  let queryCount=0,deliveries=0,ack=false;
  const f=fixture(t,{transport:async({name})=>name==='video_submit'?{status:'submitted',task_id:'remote-1'}:{status:++queryCount>1?'succeeded':'running',task_id:'remote-1'},onReady:async record=>{deliveries++;assert.equal(record.runId,'run-1');assert.equal(record.resumeIntent,true);return ack;}});
  const submitted=await f.execute('video_submit',{config:{prompt:'x'}});
  const result=await f.execute('video_wait',{output_dir:submitted.output_dir},'wait');assert.equal(result.waitingForVideo,true);assert.equal(queryCount,1);
  f.waiting();f.advance(1001);await f.service.tick();assert.equal(queryCount,2);assert.equal(deliveries,1);assert.equal(f.service.view(f.task.id).records[0].following,true);
  await f.service.close();const reopened=new VideoService(f.config);f.instances.push(reopened);ack=true;f.advance(1001);await reopened.tick();
  assert.equal(queryCount,2,'terminal delivery does not poll provider again');assert.equal(deliveries,2);assert.equal(reopened.view(f.task.id).records[0].localStatus,'delivered');
  f.advance(1001);await reopened.tick();assert.equal(deliveries,2);
});

test('remote failure resumes handling once without automatically generating a replacement',async t=>{
  let posts=0,queries=0,ready=0;const f=fixture(t,{transport:async({name})=>{if(name==='video_submit'){posts++;return {status:'submitted',task_id:'remote-1'};}return {status:++queries===1?'running':'failed',task_id:'remote-1'};},onReady:async record=>{ready++;assert.equal(record.remoteStatus,'failed');return true;}});
  await f.execute('video_submit',{config:{prompt:'x'}});await f.execute('video_wait',{},'wait');f.waiting();f.advance(1001);await f.service.tick();f.advance(1001);await f.service.tick();assert.equal(posts,1);assert.equal(ready,1);
});

test('a bounded wait expiry does not claim remote failure and can resume polling the same task',async t=>{
  const deliveries=[],f=fixture(t,{onReady:async record=>{deliveries.push(record);return true;}});
  await f.execute('video_submit',{config:{prompt:'x'}});await f.execute('video_wait',{timeout_seconds:1,poll_seconds:1},'wait');f.waiting();f.advance(1001);await f.service.tick();
  assert.equal(deliveries.length,1);assert.equal(deliveries[0].waitingTimedOut,true);assert.equal(deliveries[0].remoteStatus,'running');assert.equal(f.calls.length,2);
  f.task.status='running';f.run.status='running';await f.execute('video_wait',{timeout_seconds:30},'wait-again');
  const record=f.service.view(f.task.id).records[0];assert.equal(record.waitingTimedOut,false);assert.equal(record.following,true);assert.equal(record.remoteTaskId,'remote-1');assert.equal(f.calls.filter(c=>c.name==='video_submit').length,1);
});

test('a local stop during status polling remains stopped and never claims remote cancellation',async t=>{
  const entered=deferred(),release=deferred();let queries=0,ready=0;
  const f=fixture(t,{transport:async({name})=>{if(name==='video_submit')return {status:'submitted',task_id:'remote-1'};if(++queries===1)return {status:'running',task_id:'remote-1'};entered.resolve();await release.promise;return {status:'succeeded',task_id:'remote-1'};},onReady:async()=>{ready++;return true;}});
  await f.execute('video_submit',{config:{prompt:'x'}});await f.execute('video_wait',{},'wait');f.waiting();f.advance(1001);const polling=f.service.tick();await entered.promise;
  f.service.stop(f.task.id);release.resolve();await polling;
  const record=f.service.view(f.task.id).records[0];assert.equal(record.localStatus,'stopped');assert.equal(record.remoteStatus,'succeeded');assert.equal(ready,0);
});

test('a failed pending poll cannot overwrite a local stop',async t=>{
  const entered=deferred(),release=deferred();let queries=0,ready=0;
  const f=fixture(t,{transport:async({name})=>{if(name==='video_submit')return {status:'submitted',task_id:'remote-1'};if(++queries===1)return {status:'running',task_id:'remote-1'};entered.resolve();await release.promise;throw Error('offline query failed');},onReady:async()=>{ready++;return true;}});
  await f.execute('video_submit',{config:{prompt:'x'}});await f.execute('video_wait',{},'wait');f.waiting();f.advance(1001);const polling=f.service.tick();await entered.promise;
  f.service.stop(f.task.id);release.resolve();await polling;f.advance(1001);await f.service.tick();
  assert.equal(f.service.view(f.task.id).records[0].localStatus,'stopped');assert.equal(queries,2);assert.equal(ready,0);
});

test('follow-up stops when the task is paused or closed',async t=>{
  const f=fixture(t);await f.execute('video_submit',{config:{prompt:'x'}});await f.execute('video_wait',{},'wait');f.task.status='paused';f.run.status='paused';f.advance(1001);await f.service.tick();assert.equal(f.service.view(f.task.id).records[0].following,false);assert.equal(f.calls.length,2);
});

test('task IDs and output paths cannot select another task remote operation',async t=>{
  const f=fixture(t);const result=await f.execute('video_submit',{config:{prompt:'x'}});
  await assert.rejects(f.execute('video_status',{task_id:'remote-other'},'foreign'),/video_task_not_owned/);
  await assert.rejects(f.execute('video_status',{output_dir:join(f.workspace,'other')},'foreign-dir'),/video_task_not_owned/);
  const record=f.service.view(f.task.id).records[0];f.service.put('remote',{...record,taskId:'another-task'});
  await assert.rejects(f.execute('video_submit',{config:{prompt:'x'},output_dir:result.output_dir},'foreign-submit'),/video_task_not_owned/);
});

test('download and edit evidence exposes local artifact paths without provider payloads',async t=>{
  const f=fixture(t,{transport:async({name,args})=>name==='video_submit'?{status:'submitted',task_id:'remote-1'}:{status:name==='video_edit'?'completed':'succeeded',task_id:name==='video_edit'?undefined:'remote-1',path:name==='video_edit'?args.config.output:join(args.output_dir,'video.mp4'),size_bytes:42,metadata:{width:720,height:1280},task:{authorization:'test-secret',content:{video_url:'https://media.example/private'}}}});
  await f.execute('video_submit',{config:{prompt:'x'}});const downloaded=await f.execute('video_download',{},'download');
  const edited=await f.execute('video_edit',{config:{clips:[{path:downloaded.path}],output:'final.mp4'}},'edit');assert.equal(edited.path,join(f.workspace,'final.mp4'));
  assert.equal(f.service.artifacts(f.task.id,f.run.id).length,2);assert.equal(f.service.evidence(f.task.id,f.run.id).length,3);assert.doesNotMatch(JSON.stringify(f.service.evidence(f.task.id,f.run.id)),/test-secret|media.example/);
});

test('bundled Python transport performs offline validation with JSON stdin',async t=>{
  const f=fixture(t,{transport:createVideoTransport({root:ROOT,python:'python3.11'})});
  const result=await f.execute('video_validate',{config:{prompt:'A quiet landscape',duration:4}});
  assert.equal(result.status,'validated');assert.equal(result.reference_count,0);assert.equal(result.settings.duration,4);
});

test('registered video edit path creates a real local FFmpeg artifact',async t=>{
  if(spawnSync('ffmpeg',['-version'],{stdio:'ignore'}).status!==0||spawnSync('ffprobe',['-version'],{stdio:'ignore'}).status!==0){t.skip('FFmpeg unavailable');return;}
  const f=fixture(t,{transport:createVideoTransport({root:ROOT,python:'python3.11'})}),input=join(f.workspace,'input.mp4');
  assert.equal(spawnSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=blue:s=160x90:r=24','-t','0.5','-c:v','libx264',input],{encoding:'utf8'}).status,0);
  const result=await f.execute('video_edit',{config:{clips:[{path:'input.mp4',duration:0.5}],output:'final.mp4',width:160,height:90}},'edit');
  assert.equal(result.status,'completed');assert.equal(result.metadata.width,160);assert.equal(result.metadata.height,90);assert.equal(readFileSync(result.path).length,result.size_bytes);assert.equal(f.service.view(f.task.id).artifacts.length,1);
});

test('transport cancellation waits for a real child to exit and never surfaces private stderr',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'nova-video-child-')));mkdirSync(join(root,'tools/video'),{recursive:true});
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'tools/video/tool.py'),"import json, os, signal, sys, time\njson.load(sys.stdin)\ndef stop(signum, frame):\n    time.sleep(0.05)\n    sys.exit(0)\nsignal.signal(signal.SIGTERM, stop)\nwith open('pid', 'w') as f:\n    time.sleep(0.05)\n    f.write(str(os.getpid()))\nsys.stderr.write('test-secret private provider details')\nsys.stderr.flush()\ntime.sleep(60)\n");
  let child,closed=false;
  const transport=createVideoTransport({root,python:'python3.11',spawn:(...args)=>{child=spawn(...args);child.once('close',()=>{closed=true;});return child;}}),controller=new AbortController();
  const result=transport({name:'video_validate',args:{config:{prompt:'x'}},workspace:root,credential:'test-secret',signal:controller.signal});
  t.after(()=>{if(!closed)controller.abort();});
  const pid=child.pid;assert.ok(Number.isSafeInteger(pid)&&pid>0);
  // File creation precedes the PID write. Number('') is 0, which would probe
  // our own process group instead of the Python child on a loaded test runner.
  const ready=()=>existsSync(join(root,'pid'))&&readFileSync(join(root,'pid'),'utf8').trim()===String(pid);
  const deadline=Date.now()+5000;while(!ready()&&Date.now()<deadline)await delay(10);
  assert.equal(ready(),true);assert.equal(closed,false);controller.abort();
  await assert.rejects(result,error=>error.message==='video_cancelled');assert.equal(closed,true,'transport must await child close, including its delayed SIGTERM handler');
  assert.throws(()=>process.kill(pid,0),error=>error.code==='ESRCH');
});

test('asset first-frame inputs are rejected before credentials, transport or durable submission records',async t=>{
  let credentials=0;const f=fixture(t,{credential:()=>{credentials++;return 'test-secret';}});
  const invalid=[
    ...['portrait.png','https://example.com/portrait.png','data:image/png;base64,YQ==','asset://asset-','asset://asset-valid?signature=secret','asset://asset-valid/extra','asset://asset-valid#fragment','asset://asset-valid\n','asset://asset-'+('a'.repeat(250))].map(first_frame=>portraitConfig({first_frame})),
    ...[undefined,'','   '].map(model=>{const config=portraitConfig({model});if(model===undefined)delete config.model;return config;}),
    portraitConfig({reference_images:['portrait.png']}),portraitConfig({reference_videos:['motion.mp4']}),portraitConfig({omni_reference_task_type:'reference'}),
    portraitConfig({watermark:'true'}),portraitConfig({return_last_frame:1}),
    portraitConfig({duration:16}),portraitConfig({resolution:'1080p'}),
    portraitConfig({model:'doubao-seedance-2-5-260628',ratio:'9:16'}),
  ];
  for(const name of ['video_validate','video_submit'])for(const config of invalid){
    await assert.rejects(f.execute(name,{config}),/invalid_video_arguments/);
  }
  const path=join(f.workspace,'invalid-portrait.json');writeFileSync(path,JSON.stringify(portraitConfig({reference_images:['portrait.png']})));
  await assert.rejects(f.execute('video_submit',{config_path:path}),/invalid_video_arguments/);
  assert.equal(credentials,0);assert.equal(f.calls.length,0);assert.equal(f.service.view(f.task.id).records.length,0);
  assert.equal(f.ops.db.prepare('SELECT count(*) AS count FROM task_video_action').get().count,0);
});

test('asset URIs survive config files and results without local-path resolution',async t=>{
  const calls=[];const f=fixture(t,{transport:async call=>{
    calls.push(call);return {status:'validated',generation_mode:'first_frame',first_frame:call.args.config.first_frame,asset_validation:'not_checked'};
  }});
  const folder=join(f.home,'materials');mkdirSync(folder);
  const config=portraitConfig({ratio:'9:16',watermark:true,return_last_frame:true,reference_images:[],reference_videos:[]});
  writeFileSync(join(folder,'portrait.json'),JSON.stringify(config));
  const result=await f.execute('video_validate',{config_path:'../materials/portrait.json'});
  assert.deepEqual(calls[0].args.config,config);assert.equal(calls[0].args.config_path,undefined);
  assert.equal(calls[0].credential,'');assert.equal(result.first_frame,config.first_frame);
  assert.equal(result.generation_mode,'first_frame');assert.equal(result.asset_validation,'not_checked');
  assert.equal(f.service.evidence(f.task.id,f.run.id)[0].result.asset_validation,'not_checked');
  const inline=await f.execute('video_validate',{config},'inline');
  assert.equal(inline.first_frame,config.first_frame);assert.deepEqual(calls[1].args.config,config);
});

test('first-frame model defaults remain provider-aware and endpoint IDs are not guessed',async t=>{
  const f=fixture(t);
  for(const [index,config] of [
    portraitConfig({duration:15,resolution:'720p',ratio:'9:16'}),
    portraitConfig({model:'doubao-seedance-2-0-260128',resolution:'1080p'}),
    portraitConfig({model:'doubao-seedance-2-5-260628',duration:30,resolution:'1080p'}),
    portraitConfig({model:'ep-user-endpoint',duration:30,resolution:'1080p',ratio:'16:9'}),
  ].entries())assert.equal((await f.execute('video_validate',{config},'model-'+index)).status,'validated');
  assert.equal(f.calls.length,4);
  assert.equal(f.calls[2].args.config.ratio,undefined,'Python applies adaptive when the first-frame ratio is omitted');
});

test('asset first-frame submissions retain idempotency across restart and distinct asset identities',async t=>{
  const f=fixture(t),config=portraitConfig({watermark:true,return_last_frame:true});
  const first=await f.execute('video_submit',{config});
  assert.equal(f.calls[0].args.config.first_frame,config.first_frame);
  const duplicate=await f.execute('video_submit',{config},'repeat');
  assert.equal(duplicate.alreadySubmitted,true);assert.equal(duplicate.videoRecordId,first.videoRecordId);assert.equal(f.calls.length,1);
  await f.service.close();const restored=new VideoService(f.config);f.instances.push(restored);
  const replay=await restored.execute({taskId:f.task.id,runId:f.run.id,stepId:'after-restart',name:'video_submit',args:{config}});
  assert.equal(replay.alreadySubmitted,true);assert.equal(replay.task_id,first.task_id);assert.equal(f.calls.length,1);
  const other=await restored.execute({taskId:f.task.id,runId:f.run.id,stepId:'other-asset',name:'video_submit',args:{config:portraitConfig({first_frame:'asset://asset-other'})}});
  assert.notEqual(other.output_dir,first.output_dir);assert.equal(f.calls.length,2);
});

test('first-frame support follows the pinned schema instead of upgrading an older video run',async t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-first-frame-pins-')));t.after(()=>rmSync(home,{recursive:true,force:true}));
  const current=JSON.parse(readFileSync(join(ROOT,'tools/video/tool-definitions.json'),'utf8'));
  const legacy=structuredClone(current);
  for(const item of legacy){
    const config=item.function.parameters.properties.config;
    if(!config?.properties.prompt)continue;
    for(const field of ['first_frame','watermark','return_last_frame'])delete config.properties[field];
    delete config.allOf;
  }
  const snapshot=(definitions)=>archiveBundle(home,{name:'video-production',description:'Pinned portrait test',content:'Use the pinned video executor.',source:'bundled',files:new Map([
    ['skills/video-production/SKILL.md',Buffer.from(skillDocument('video-production','Pinned portrait test','Use the pinned video executor.'))],
    ['tools/video/tool-definitions.json',Buffer.from(JSON.stringify(definitions))],
    ['tools/video/tool.py',Buffer.from('import json, sys\nr=json.load(sys.stdin)\nc=r["config"]\nprint(json.dumps({"ok":True,"result":{"status":"validated","generation_mode":"first_frame" if "first_frame" in c else "text","first_frame":c.get("first_frame")}}))\n')],
  ])});
  const old=snapshot(legacy),next=snapshot(current),f=fixture(t,{transport:createVideoTransport({root:ROOT,python:'python3.11'})});
  f.run.skills=[old];
  await assert.rejects(f.execute('video_validate',{config:portraitConfig()}),/invalid_video_arguments/);
  assert.equal((await f.execute('video_validate',{config:{prompt:'An old text job.'}},'old-text')).generation_mode,'text');
  f.run.skills=[next];
  const result=await f.execute('video_validate',{config:portraitConfig()},'new-frame');
  assert.equal(result.generation_mode,'first_frame');assert.equal(result.first_frame,'asset://asset-portrait-test');
});

test('real Python asset first-frame validation is offline and preserves explicit provider switches',async t=>{
  const f=fixture(t,{credential:()=>{throw Error('offline validation must not read credentials');},transport:createVideoTransport({root:ROOT,python:'python3.11'})});
  const result=await f.execute('video_validate',{config:portraitConfig({watermark:true,return_last_frame:true})});
  assert.equal(result.status,'validated');assert.equal(result.generation_mode,'first_frame');assert.equal(result.first_frame,'asset://asset-portrait-test');
  assert.equal(result.asset_validation,'not_checked');assert.equal(result.settings.ratio,'adaptive');
  assert.equal(result.settings.watermark,true);assert.equal(result.settings.return_last_frame,true);
  assert.equal(f.service.view(f.task.id).records.length,0);
});

for(const model of ['minimax-h3-spark','minimax-h3-veda'])test(`${model} resolves local inputs and follows its owned job without Ark credentials`,async t=>{
  const f=fixture(t,{credential:()=>{throw Error('unexpected Ark credential lookup');}});
  const directory=join(f.workspace,'shot');mkdirSync(directory);
  const config={model,first_frame_path:'tape.png',prompt:'Turn and return',duration:4};
  writeFileSync(join(directory,'config.json'),JSON.stringify(config));
  const job=await f.execute('video_submit',{config_path:'shot/config.json'});
  assert.equal(f.calls[0].args.config.first_frame_path,join(directory,'tape.png'));
  assert.equal(f.calls[0].credential,'');assert.equal(job.task_id,'remote-1');
  assert.equal(f.service.view(f.task.id).records[0].provider,model);
  const otherModel=model==='minimax-h3-spark'?'minimax-h3-veda':'minimax-h3-spark';
  await assert.rejects(f.execute('video_submit',{config:{...config,model:otherModel},output_dir:job.output_dir},'same-dir'),/video_output_provider_mismatch/);
  await f.execute('video_wait',{output_dir:job.output_dir},'wait');
  f.waiting();f.advance(1100);await f.service.tick();
  assert.deepEqual(f.calls.map(c=>c.name),['video_submit','video_status','video_status']);
  assert.ok(f.calls.every(c=>c.credential===''));
  f.task.status=f.run.status='running';
  await assert.rejects(f.execute('video_submit',{config:{...config,first_frame:'asset://asset-id'}},'bad-mix'),/invalid_video_arguments/);
  await assert.rejects(f.execute('video_submit',{config:{...config,model:'ark-model',seed:1101}},'bad-provider'),/invalid_video_arguments/);
});


test('Veda validation works in the bundled executor and requires a Veda-capable snapshot',async t=>{
  const f=fixture(t,{transport:createVideoTransport({root:ROOT,python:'python3.11'}),credential:()=>{throw Error('offline validation');}});
  const bundle=captureBundle(join(ROOT,'skills/video-production'),{root:ROOT,source:'bundled'});
  f.run.skills=[archiveBundle(f.home,bundle)];
  const config={model:'minimax-h3-veda',prompt:'Turn and return.',first_frame_path:'image.png'};
  writeFileSync(join(f.workspace,'image.png'),Buffer.from('89504e470d0a1a0a','hex'));
  const result=await f.execute('video_validate',{config});
  assert.equal(result.settings.model,'minimax-h3-veda');assert.equal(result.settings.generated_sparsity,'90%');
  assert.equal(result.settings.frames,107);assert.equal(result.first_frame,join(f.workspace,'image.png'));
  assert.deepEqual([result.settings.width,result.settings.height],[576,1024]);
  for(const first_frame_path of [undefined,'image.png']){
    const wide={model:config.model,prompt:config.prompt,ratio:'16:9',...first_frame_path?{first_frame_path}:{}};
    const clip=await f.execute('video_validate',{config:wide},first_frame_path?'wide-frame':'wide-text');
    assert.deepEqual([clip.settings.width,clip.settings.height],[1024,576]);
  }
  await assert.rejects(f.execute('video_submit',{config:{...config,duration:16}},'long'),/invalid_video_arguments/);
  f.run.skills.push('aesthetic-video-workflow');
  const seedance=await f.execute('video_validate',{config:{prompt:'Blink.',first_frame:'asset://asset-example'}},'real-default');
  assert.equal(seedance.settings.model,'doubao-seedance-2-0-fast-260128');assert.equal(seedance.generation_mode,'first_frame');
  const definitions=JSON.parse(bundle.files.get('tools/video/tool-definitions.json'));
  for(const {function:tool} of definitions){
    const shape=tool.parameters.properties.config;
    if(!shape?.properties.prompt)continue;
    const [asset,spark]=shape.allOf;
    spark.if.properties.model={const:'minimax-h3-spark'};
    shape.allOf=[asset,spark];
  }
  bundle.files.set('tools/video/tool-definitions.json',Buffer.from(JSON.stringify(definitions)));
  f.run.skills=[archiveBundle(f.home,bundle),'aesthetic-video-workflow'];
  await assert.rejects(f.execute('video_submit',{config:{prompt:'Blink.',first_frame:'asset://asset-original'}},'old-default'),/invalid_video_arguments/);
  await assert.rejects(f.execute('video_submit',{config},'unsupported-veda'),/invalid_video_arguments/);
  assert.equal(f.service.view(f.task.id).records.length,0);
});


test('legacy aesthetic runs retain Seedance defaults and explicit Veda selections',async t=>{
  let keyReads=0;
  const f=fixture(t,{credential:()=>{keyReads++;return 'ark-test';}});
  const config={prompt:'Face the camera.',first_frame:'asset://asset-test',duration:4};
  await assert.rejects(f.execute('video_validate',{config},'generic-no-model'),/invalid_video_arguments/);
  f.run.skills.push({name:'aesthetic-video-workflow'});
  await f.execute('video_validate',{config},'workflow-validation');
  const seedance='doubao-seedance-2-0-fast-260128';
  assert.equal(f.calls[0].args.config.model,seedance);assert.equal(keyReads,0);
  writeFileSync(join(f.workspace,'shot.json'),JSON.stringify(config));
  const shot=await f.execute('video_submit',{config_path:'shot.json'},'workflow-submit');
  assert.equal(f.calls.at(-1).args.config.model,seedance);assert.equal(f.calls.at(-1).credential,'ark-test');assert.equal(keyReads,1);
  assert.equal(f.service.view(f.task.id).records[0].provider,'ark');assert.equal(f.service.view(f.task.id).records[0].model,seedance);
  const replay=await f.execute('video_submit',{config:{...config,model:seedance}},'explicit-same-shot');
  assert.equal(replay.task_id,shot.task_id);assert.equal(replay.alreadySubmitted,true);assert.equal(f.calls.length,2);
  await assert.rejects(f.execute('video_submit',{config:{...config,model:''}},'empty-model'),/invalid_video_arguments/);
  const beforeVeda=keyReads;
  await assert.rejects(f.execute('video_validate',{config:{model:'minimax-h3-veda',prompt:config.prompt,ratio:'16:9'}},'legacy-wide'),/invalid_video_arguments/);
  const veda=await f.execute('video_submit',{config:{model:'minimax-h3-veda',prompt:config.prompt,first_frame_path:'portrait.png'}},'local-shot');
  assert.notEqual(veda.output_dir,shot.output_dir);assert.equal(f.calls.at(-1).args.config.model,'minimax-h3-veda');
  assert.equal(f.service.view(f.task.id).records[0].provider,'minimax-h3-veda');assert.equal(keyReads,beforeVeda);
});

test('new aesthetic tasks use Veda for inline and file configs and reject other providers before dispatch',async t=>{
  const f=fixture(t,{credential:()=>assert.fail('Veda must not request Ark credentials')});
  f.task.aestheticVideoModel='minimax-h3-veda';
  f.run.skills.push({name:'aesthetic-video-workflow'});
  const config={prompt:'A subtle blink.',first_frame_path:'portrait.png'};
  writeFileSync(join(f.workspace,'portrait.png'),Buffer.from('89504e470d0a1a0a','hex'));
  writeFileSync(join(f.workspace,'shot.json'),JSON.stringify(config));
  await f.execute('video_validate',{config},'validate');
  const shot=await f.execute('video_submit',{config_path:'shot.json'},'submit');
  assert.equal(f.calls[0].args.config.model,'minimax-h3-veda');
  assert.equal(f.calls.at(-1).args.config.model,'minimax-h3-veda');
  const replay=await f.execute('video_submit',{config:{...config,model:'minimax-h3-veda'}},'replay');
  assert.equal(replay.task_id,shot.task_id);
  await assert.rejects(f.execute('video_generate',{config:{...config,ratio:'16:9'}},'recast-wide'),/invalid_video_arguments/);
  for(const model of ['doubao-seedance-2-0-fast-260128','minimax-h3-spark','custom-model']){
    await assert.rejects(f.execute('video_generate',{config:{...config,model}},'reject-'+model),/aesthetic_video_requires_minimax_h3_veda/);
  }
  assert.equal(f.calls.length,2);
});

test('aesthetic edit resolves each source beside the config and enforces a single timeline',async t=>{
  const f=fixture(t), inputs=Object.fromEntries(['template','before','after','wrap','tape','card'].map(key=>[key,key+(key==='card'?'.png':'.mp4')]));
  const config={aesthetic_timeline:{...inputs,source_in_frames:{before:20}},output:'result.mp4',show_ai_badge:true};
  const folder=join(f.workspace,'edit');mkdirSync(folder);
  writeFileSync(join(folder,'plan.json'),JSON.stringify(config));
  for (const [step,args,base] of [
    ['edit-file',{config_path:'edit/plan.json',dry_run:true},folder],
    ['edit-inline',{config,dry_run:true},f.workspace],
  ]){
    await f.execute('video_edit',args,step);
    const sent=f.calls.at(-1).args.config;
    for(const [key,filename] of Object.entries(inputs))assert.equal(sent.aesthetic_timeline[key],join(base,filename));
    assert.equal(sent.output,join(base,'result.mp4'));assert.equal(sent.show_ai_badge,true);
    assert.deepEqual(sent.aesthetic_timeline.source_in_frames,{before:20});
  }
  await assert.rejects(f.execute('video_edit',{config:{...config,clips:[{path:'clip.mp4'}]}},'both'),/invalid_video_arguments/);
  await assert.rejects(f.execute('video_edit',{config:{output:'out.mp4'}},'neither'),/invalid_video_arguments/);
  await assert.rejects(f.execute('video_edit',{config:{...config,show_ai_badge:'false'}},'bad-flag'),/invalid_video_arguments/);
});

test('video_generate follows one Spark job through restart, retries its download and delivers a verified preview',async t=>{
  const calls=[],deliveries=[],bytes=Buffer.from('fixture video bytes');
  const sha256=createHash('sha256').update(bytes).digest('hex');
  const f=fixture(t,{credential:()=>{throw Error('Spark must not read Ark credentials');},onReady:async record=>{deliveries.push(record);return true;},transport:async call=>{
    calls.push(call);assert.equal(call.name,'video_generate');assert.equal(call.args.timeout_seconds,0);
    if(call.args.config)return {task_id:'veda_fixture',status:'queued'};
    assert.equal(call.args.task_id,'veda_fixture');
    if(calls.length===2)throw Error('download connection interrupted');
    const path=join(call.args.output_dir,call.args.filename);mkdirSync(call.args.output_dir,{recursive:true});writeFileSync(path,bytes);
    return {task_id:'veda_fixture',status:'succeeded',path,size_bytes:bytes.length,sha256,metadata:{duration:4}};
  }});
  const frame=join(f.workspace,'frame.png');writeFileSync(frame,'fixture first frame');
  const args={config:{model:'minimax-h3-veda',prompt:'Blink.',first_frame_path:'frame.png',duration:4},filename:'shot.mp4'};
  const pending=await f.execute('video_generate',args);
  assert.equal(pending.waitingForVideo,true);assert.equal(calls[0].args.config.first_frame_path,frame);
  assert.deepEqual(await f.execute('video_generate',args),pending);assert.equal(calls.length,1);
  await assert.rejects(f.execute('video_generate',{...args,filename:'other.mp4'},'other-name'),/video_output_config_conflict/);
  writeFileSync(frame,'different frame at the same path');
  await assert.rejects(f.execute('video_generate',args,'replaced-frame'),/video_output_config_conflict/);
  f.waiting();await f.service.close();
  const restored=new VideoService(f.config);f.instances.push(restored);f.advance(1001);await restored.tick();
  assert.equal(restored.view(f.task.id).records[0].following,true);assert.equal(deliveries.length,0);
  f.advance(1001);await restored.tick();f.advance(1001);await restored.tick();
  assert.equal(calls.length,3);assert.equal(deliveries.length,1);
  const {artifact,id}=deliveries[0];assert.equal(artifact.sha256,sha256);assert.equal(artifact.name,'shot.mp4');
  assert.equal(restored.evidence(f.task.id,f.run.id)[0].result.path,artifact.path);
  assert.equal(restored.artifacts(f.task.id)[0].size,bytes.length);
  assert.deepEqual((await restored.preview(f.task.id,id)).bytes,bytes);
  await assert.rejects(restored.preview('other-task',id),/video_task_not_owned/);
  writeFileSync(artifact.path,Buffer.alloc(bytes.length));
  await assert.rejects(restored.preview(f.task.id,id),/video_artifact_changed/);
});

test('video_generate can adopt a submitted Seedance job or check once without starting a background wait',async t=>{
  const calls=[],f=fixture(t,{transport:async call=>{calls.push(call);return {task_id:'ark-1',status:'running'};}});
  const submitted=await f.execute('video_submit',{config:portraitConfig()});
  const result=await f.execute('video_generate',{task_id:submitted.task_id,timeout_seconds:0},'single-check');
  assert.equal(result.waitingForVideo,undefined);assert.equal(result.task_id,'ark-1');
  assert.equal(calls[1].credential,'test-secret');assert.equal(calls[1].args.config,undefined);
  assert.equal(f.service.view(f.task.id).records[0].following,false);
  await assert.rejects(f.execute('video_generate',{task_id:'another-job'},'foreign'),/video_task_not_owned/);
  await assert.rejects(f.execute('video_generate',{config:portraitConfig(),task_id:'ark-1'},'mixed'),/invalid_video_arguments/);
});

test('Veda API text generation survives restart, pauses on revocation and resumes only its original identity',async t=>{
  const api=offlineSparkVideo(),deliveries=[];
  const f=fixture(t,{transport:undefined,spawn:api.spawn,onReady:r=>{deliveries.push(r);return true;},
    credential:()=>assert.fail('unexpected cloud credential')});
  f.run.skills=[api.setup(f)];
  const first=await f.execute('video_generate',{config:{model:'minimax-h3-veda',prompt:'A river.',duration:4}});
  assert.equal(first.status,'running',JSON.stringify(first));
  assert.match(first.task_id,/^veda_[0-9a-f]{32}$/);
  assert.equal(first.waitingForVideo,true);
  const args={task_id:first.task_id,output_dir:first.output_dir};
  const file=join(first.output_dir,'task.json'),saved=JSON.parse(readFileSync(file));
  assert.equal(saved.transport,'api');
  assert.equal(saved.memory_limit_gib,64);
  assert.equal(saved.host,undefined);
  assert.ok(f.service.get('remote',first.videoRecordId).sparkApiDigest);
  await f.service.close();
  const next=new VideoService(f.config);f.instances.push(next);
  api.setMode('revoked');f.waiting();
  for(let i=0;i<4;i++){f.advance(1001);await next.tick();}
  assert.equal(deliveries.length,1);
  assert.equal(deliveries[0].resumeCode,'spark_api_unauthorized');
  assert.equal(deliveries[0].remoteTaskId,first.task_id);
  const count=api.calls().length;
  api.setMode('running');
  f.task.status=f.run.status='running';
  const follow=stepId=>next.execute({taskId:f.task.id,runId:f.run.id,name:'video_generate',args,stepId});
  api.profile({disabled:true});
  assert.equal((await follow('disconnected')).error,'spark_api_disconnected');
  api.profile({userId:'other'});
  assert.equal((await follow('other')).error,'spark_api_identity_changed');
  api.profile();
  writeFileSync(file,JSON.stringify({id:saved.id,provider:saved.provider,host:'agent-gpu'}));
  assert.equal((await follow('downgrade')).error,'video_receipt_invalid');
  assert.equal(api.calls().length,count);
  writeFileSync(file,JSON.stringify(saved));
  const resumed=await follow('restored');
  assert.equal(resumed.waitingForVideo,true);
  assert.equal(api.calls().filter(call=>call.startsWith('PUT jobs/')).length,1);
  assert.equal(api.calls().at(-1),'GET jobs/'+first.task_id);
  assert.equal(existsSync(join(f.workspace,'forbidden')),false);
  const publicData=JSON.stringify([first,resumed,next.view(f.task.id),next.evidence(f.task.id,f.run.id)]);
  for(const sensitive of [api.connection.token,api.connection.endpoint,'sparkApiDigest'])assert.ok(!publicData.includes(sensitive));
  for(const name of ['task.json','generate.json','request.json','config.json'])
    assert.equal(readFileSync(join(first.output_dir,name),'utf8').includes(api.connection.token),false);
});

test('Veda API binds a landscape first-frame file request to its original job through polling',async t=>{
  const api=offlineSparkVideo(),f=fixture(t,{transport:undefined,spawn:api.spawn});
  f.run.skills=[api.setup(f)];
  api.setMode('landscape');
  const config={model:'minimax-h3-veda',prompt:'A coastline.',first_frame_path:'frame.png',ratio:'16:9'};
  writeFileSync(join(f.workspace,'frame.png'),Buffer.from('89504e470d0a1a0a','hex'));
  writeFileSync(join(f.workspace,'shot.json'),JSON.stringify(config));
  const first=await f.execute('video_submit',{config_path:'shot.json'},'wide');
  assert.equal(first.status,'submitted',JSON.stringify(first));
  const again=await f.execute('video_submit',{config},'same-wide');
  assert.equal(again.alreadySubmitted,true);assert.equal(again.task_id,first.task_id);
  await assert.rejects(f.execute('video_submit',{config:{...config,ratio:'9:16'},output_dir:first.output_dir},'same-dir'),/video_output_config_conflict/);
  const next=await f.execute('video_status',{task_id:first.task_id,output_dir:first.output_dir},'status');
  assert.equal(next.status,'running');
  assert.equal(JSON.parse(readFileSync(join(first.output_dir,'task.json'))).ratio,'16:9');
  assert.equal(api.calls().filter(call=>call.startsWith('PUT jobs/')).length,1);
  assert.equal(api.calls().filter(call=>call.startsWith('PUT uploads/')).length,1);
  assert.equal(existsSync(join(f.workspace,'forbidden')),false);
});

test('a portrait-only Spark service rejects Veda landscape before any upload or job PUT',async t=>{
  const api=offlineSparkVideo(),f=fixture(t,{transport:undefined,spawn:api.spawn});
  f.run.skills=[api.setup(f)];
  writeFileSync(join(f.workspace,'frame.png'),Buffer.from('89504e470d0a1a0a','hex'));
  const config={model:'minimax-h3-veda',prompt:'A coastline.',first_frame_path:'frame.png',ratio:'16:9'};
  const result=await f.execute('video_submit',{config});
  assert.equal(result.status,'failed',JSON.stringify(result));
  assert.equal(result.error,'spark_api_landscape_unsupported');
  assert.deepEqual(api.calls(),['GET capabilities']);
});

test('Veda API split tools take the archived path, reject new P2 jobs and stop before dispatch for old skills',async t=>{
  const api=offlineSparkVideo(),f=fixture(t,{transport:undefined,spawn:api.spawn});
  const current=api.setup(f);
  f.run.skills=[current];
  writeFileSync(join(f.workspace,'frame.png'),Buffer.from('89504e470d0a1a0a','hex'));
  const config={model:'minimax-h3-veda',prompt:'Snowfall.',duration:4,first_frame_path:'frame.png'};
  const p2=await f.execute('video_submit',{config:{...config,model:'minimax-h3-spark'}},'p2');
  assert.equal(p2.error,'spark_api_model_unsupported');
  const prior=captureBundle(join(ROOT,'skills/video-production'),{root:ROOT,source:'bundled'});
  prior.files.delete('tools/spark_api.py');
  prior.files.set('tools/video/spark_veda.py',Buffer.from('# old SSH archive\n'));
  prior.files.set('tools/video/tool.py',Buffer.from('# old SSH archive\n'));
  f.run.skills=[archiveBundle(f.home,prior)];
  const old=await f.execute('video_generate',{config},'old');
  assert.equal(old.error,'spark_api_upgrade_required');
  assert.equal(f.service.view(f.task.id).records.length,0);
  assert.deepEqual(api.calls(),[]);
  f.run.skills=[current];
  const first=await f.execute('video_submit',{config},'submit');
  assert.equal(first.status,'submitted',JSON.stringify(first));
  for(const name of ['video_status','video_wait']){
    const result=await f.execute(name,{task_id:first.task_id,output_dir:first.output_dir},name);
    assert.equal(result.status,'running');
    assert.equal(result.task_id,first.task_id);
  }
  assert.equal(api.calls().filter(call=>call.startsWith('PUT uploads/')).length,1);
  assert.equal(api.calls().filter(call=>call.startsWith('PUT jobs/')).length,1);
  assert.equal(api.calls().filter(call=>call.startsWith('GET jobs/')).length,2);
  assert.equal(existsSync(join(f.workspace,'forbidden')),false);
});

test('only a matching legacy Spark task can reach the SSH launcher after API activation',async t=>{
  const api=offlineSparkVideo(),f=fixture(t),envs=[];
  api.setup(f);
  const run=createVideoTransport({home:f.home,spawn:(_,args,options)=>{
    envs.push({env:options.env,stdio:options.stdio});
    throw Error('offline');
  }});
  const file=join(f.workspace,'task.json'),id='veda_'+'c'.repeat(32),provider='minimax-h3-veda';
  const follow=()=>run({workspace:f.workspace,name:'video_status',provider,args:{task_id:id,output_dir:f.workspace}});
  for(const bad of [null,{id,provider},{id,provider,host:'agent-gpu',sparkApi:null},
    {id:'other',provider,host:'agent-gpu'},{id,provider,host:'agent-gpu',transport:'api'}]){
    if(bad)writeFileSync(file,JSON.stringify(bad));
    await assert.rejects(follow(),/video_receipt_invalid/);
  }
  assert.equal(envs.length,0);
  writeFileSync(file,JSON.stringify({id,provider,host:'agent-gpu'}));
  await assert.rejects(follow(),/video_process_unavailable/);
  api.profile({disabled:true});
  await assert.rejects(follow(),/spark_api_legacy_denied/);
  assert.equal(envs.length,1);
  for(const {env,stdio} of envs){
    assert.equal(env.OPENNOVA_SPARK_API_FD,undefined);
    assert.equal(env.OPENNOVA_SPARK_API_ONLY,undefined);
    assert.equal(stdio.length,3);
  }
});

test('current catalog exposes text and strict first-frame modes on both providers',async t=>{
  const f=fixture(t,{transport:createVideoTransport({root:ROOT,python:'python3.11'})});
  writeFileSync(join(f.workspace,'frame.png'),Buffer.from('89504e470d0a1a0a','hex'));
  for(const model of ['doubao-seedance-2-0-fast-260128','minimax-h3-veda']){
    for(const frame of [false,true]){
      const config={model,prompt:'A slow turn',duration:frame?4:6,...frame?{first_frame_path:'frame.png'}:{}};
      const result=await f.execute('video_validate',{config},model+'-'+frame);
      assert.equal(result.generation_mode,frame?'first_frame':'text');
    }
  }
});

test('the Spark gateway accepts 4 through 15 seconds for text and first-frame H3 requests',async t=>{
  const f=fixture(t,{credential:()=>{throw Error('unexpected Ark credentials');}});
  writeFileSync(join(f.workspace,'frame.png'),Buffer.from('89504e470d0a1a0a','hex'));
  const statuses={video_validate:'validated',video_submit:'submitted',video_generate:'running'};
  for(const [name,status] of Object.entries(statuses)){
    for(const frame of [false,true]){
      const config={model:'minimax-h3-veda',prompt:'Ripples.'};
      if(frame)config.first_frame_path='frame.png';
      for(let duration=4;duration<=15;duration++){
        const step=name+'-'+frame+'-'+duration;
        const args={config:{...config,duration}};
        if(name!=='video_validate')args.output_dir=step;
        if(name==='video_generate')args.timeout_seconds=0;
        const result=await f.execute(name,args,step);
        assert.equal(result.status,status);
        assert.equal(f.calls.at(-1).args.config.duration,duration);
      }
      for(const duration of [3,16,4.5]){
        await assert.rejects(f.execute(name,{config:{...config,duration}},'invalid-duration'),/invalid_video_arguments/);
      }
    }
  }
  const p2={model:'minimax-h3-spark',prompt:'Ripples.',first_frame_path:'frame.png'};
  assert.equal((await f.execute('video_validate',{config:{...p2,duration:5}},'p2-five')).status,'validated');
  await assert.rejects(f.execute('video_validate',{config:{...p2,duration:7}},'p2-seven'),/invalid_video_arguments/);
  await assert.rejects(f.execute('video_validate',{config:{model:p2.model,prompt:p2.prompt}},'p2-text'),/invalid_video_arguments/);
});

test('only standalone Veda accepts landscape on all three generation tools, including first frames',async t=>{
  const f=fixture(t);
  // A general task can have the aesthetic skill available without selecting it.
  f.task.aestheticVideoModel=null;
  f.run.skills.push('aesthetic-video-workflow');
  writeFileSync(join(f.workspace,'frame.png'),Buffer.from('89504e470d0a1a0a','hex'));
  for(const name of ['video_validate','video_submit','video_generate']){
    for(const mode of ['text','frame']){
      const config={model:'minimax-h3-veda',prompt:'A coastline.',ratio:'16:9',...mode==='frame'?{first_frame_path:'frame.png'}:{}};
      const step=name+'-'+mode;
      const args={config,...name!=='video_validate'?{output_dir:step}:{},...name==='video_generate'?{timeout_seconds:0}:{}};
      await f.execute(name,args,step);
      assert.equal(f.calls.at(-1).args.config.ratio,'16:9');
      for(const ratio of ['adaptive','1:1','4:3']){
        await assert.rejects(f.execute(name,{config:{...config,ratio}},step+'-bad-ratio'),/invalid_video_arguments/);
      }
      if(mode==='frame')await assert.rejects(f.execute(name,{config:{...config,model:'minimax-h3-spark'}},step+'-p2'),/invalid_video_arguments/);
    }
  }
  assert.equal(f.calls.length,6);
});

test('a frozen H3 catalog retains its portrait and duration limits after a gateway upgrade',async t=>{
  const f=fixture(t),bundle=captureBundle(join(ROOT,'skills/video-production'),{root:ROOT,source:'bundled'});
  const definitions=JSON.parse(bundle.files.get('tools/video/tool-definitions.json'));
  for(const {function:tool} of definitions){
    const common=tool.parameters.properties.config?.allOf?.find(item=>item.if?.properties?.model?.enum?.includes('minimax-h3-veda'));
    if(common)common.then.properties={ratio:{const:'9:16'}};
    const rule=tool.parameters.properties.config?.allOf?.find(item=>item.if?.properties?.model?.const==='minimax-h3-veda');
    if(rule)rule.then={properties:{duration:{enum:[4,6]}},if:{required:['first_frame_path']},then:{properties:{duration:{const:4}}}};
  }
  bundle.files.set('tools/video/tool-definitions.json',Buffer.from(JSON.stringify(definitions)));
  f.run.skills=[archiveBundle(f.home,bundle)];
  const text={model:'minimax-h3-veda',prompt:'Ripples.'},frame={...text,first_frame_path:'frame.png'};
  assert.equal((await f.execute('video_validate',{config:{...text,duration:6}},'text-six')).status,'validated');
  assert.equal((await f.execute('video_validate',{config:{...frame,duration:4}},'frame-four')).status,'validated');
  await assert.rejects(f.execute('video_submit',{config:{...text,duration:5}},'text-five'),/invalid_video_arguments/);
  await assert.rejects(f.execute('video_generate',{config:{...frame,duration:6}},'frame-six'),/invalid_video_arguments/);
  await assert.rejects(f.execute('video_generate',{config:{...frame,ratio:'16:9'}},'frame-wide'),/invalid_video_arguments/);
  await assert.rejects(f.execute('video_submit',{config:{...text,ratio:'16:9'}},'text-wide'),/invalid_video_arguments/);
  assert.equal(f.calls.length,2);
});

test('a confirmed pre-submission validation failure leaves a usable output directory',async t=>{
  const api=offlineSparkVideo(),f=fixture(t,{transport:createVideoTransport({root:ROOT,spawn:api.spawn})});
  api.setup(f);
  writeFileSync(join(f.workspace,'bad.png'),'not an image');
  const args={config:{model:'minimax-h3-veda',prompt:'Turn.',first_frame_path:'bad.png'},output_dir:'one-shot'};
  const result=await f.execute('video_generate',args);
  assert.equal(result.status,'failed');assert.match(result.error,/PNG or JPEG/);
  assert.equal(api.calls().length,0);
  assert.equal(f.service.view(f.task.id).records.length,0);
  assert.equal(existsSync(join(f.workspace,'one-shot','task.json')),false);
});

test('a new step can replay a completed Seedance file after its credentials are removed',async t=>{
  let key='enabled',queries=0;
  const bytes=Buffer.from('saved clip'),sha256=createHash('sha256').update(bytes).digest('hex');
  const f=fixture(t,{credential:()=>key,transport:async({args,credential})=>{
    queries++;const path=join(args.output_dir,args.filename);mkdirSync(args.output_dir,{recursive:true});
    if(args.config){assert.equal(credential,'enabled');writeFileSync(path,bytes);}
    else{assert.equal(credential,'');assert.equal(args.task_id,'cached-ark-job');}
    return {status:'succeeded',task_id:'cached-ark-job',path,size_bytes:bytes.length,sha256};
  }});
  const result=await f.execute('video_generate',{config:portraitConfig()});
  key=null;
  const replay=await f.execute('video_generate',{task_id:result.task_id},'resume-asset');
  assert.equal(replay.sha256,result.sha256);assert.equal(replay.status,'succeeded');assert.equal(queries,2);
});

test('restart retains the acknowledged provider job ID when the output directory has a conflicting receipt',async t=>{
  const f=fixture(t);
  await f.execute('video_submit',{config:{prompt:'original'}});
  const remote=f.service.view(f.task.id).records[0];
  assert.equal(remote.remoteTaskId,'remote-1');
  mkdirSync(remote.outputDir,{recursive:true});
  writeFileSync(join(remote.outputDir,'task.json'),JSON.stringify({id:'other-job',status:'submitted'}));
  f.service.put('remote',{...remote,remoteStatus:'submitting'});
  await f.service.close();
  const restored=new VideoService(f.config);f.instances.push(restored);
  const persisted=restored.view(f.task.id).records[0];
  assert.equal(persisted.remoteTaskId,'remote-1');
  await restored.execute({taskId:f.task.id,runId:f.run.id,stepId:'check-after-restart',name:'video_status',args:{output_dir:remote.outputDir}});
  assert.deepEqual(f.calls.map(call=>call.name),['video_submit','video_status']);
  assert.equal(f.calls[1].args.task_id,'remote-1');
});

function filmAttemptFixture(t, options) {
  const f = fixture(t, options);
  f.task.cwd = f.workspace;
  const seed = (directory, overrides = {}) => {
    const outputDir = join(f.workspace, directory);
    const id = 'video-' + createHash('sha256').update(outputDir).digest('hex');
    return f.service.put('remote', {
      id, outputDir, taskId: f.task.id, runId: f.run.id, assignmentVersion: 1,
      model: 'doubao-seedance-2-0-fast-260128', provider: 'ark',
      filename: 'video.mp4', remoteTaskId: 'fixture-' + directory, remoteStatus: 'failed',
      generationActionId: 'action-' + directory, autoGenerate: true, following: false,
      resumeIntent: true, createdAt: 1, ...overrides,
    });
  };
  const select = (record, history = []) => {
    const shot = {id: 'S02', kind: 'generate', outputDir: basename(record.outputDir), model: record.model};
    f.task.filmProduction = {version: 'fixture', shots: [shot], scope: {generateShots: ['S02'], allowEdit: false}};
    f.task.filmAttempts = history.map(old => ({
      shotId: shot.id, outputDir: basename(old.outputDir), model: old.model, recordId: old.id, taskId: old.taskId,
    }));
  };
  return {...f, seed, select};
}

test('saved film attempts remain inspectable and only the selected attempt accepts follow-up tools', async t => {
  const f = filmAttemptFixture(t);
  const first = f.seed('first'), current = f.seed('current');
  f.select(current, [first]);
  for (const [name, args] of [
    ['video_generate', {task_id: first.remoteTaskId}],
    ['video_generate', {output_dir: first.outputDir}],
    ['video_wait', {task_id: first.remoteTaskId}],
    ['video_status', {output_dir: first.outputDir}],
    ['video_download', {task_id: first.remoteTaskId}],
  ]) {
    await assert.rejects(f.execute(name, args, name + '-' + Object.keys(args)[0]), /film_shot_attempt_replaced/);
  }
  assert.deepEqual(f.service.get('remote', first.id), first);
  assert.equal(f.service.view(f.task.id).records.find(record => record.id === first.id).remoteTaskId, first.remoteTaskId);
  const otherShot = f.seed('other-shot');
  f.task.filmProduction.shots.push({id: 'S05', kind: 'generate', model: otherShot.model, outputDir: 'other-shot'});
  await assert.rejects(f.execute('video_wait', {task_id: otherShot.remoteTaskId}, 'other-shot-wait'), /film_shot_not_authorized/);
  assert.deepEqual(f.service.get('remote', otherShot.id), otherShot);
  assert.deepEqual(f.service.evidence(f.task.id, f.run.id), []);
  assert.equal(f.calls.length, 0);

  // A continuation follows the already-issued job on the selected attempt only.
  f.service.transport = async call => {
    f.calls.push(call);
    return {status: 'running', task_id: call.args.task_id};
  };
  const resumed = await f.execute('video_generate', {task_id: current.remoteTaskId}, 'current-followup');
  assert.equal(resumed.videoRecordId, current.id);
  assert.equal(resumed.waitingForVideo, true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].args.config, undefined);
  assert.equal(f.calls[0].args.output_dir, current.outputDir);
  assert.deepEqual(f.service.get('remote', first.id), first);
});

test('recovery leaves historical submissions and actions unchanged and reconciles the current submission', async t => {
  const f = filmAttemptFixture(t);
  const first = f.seed('first', {remoteStatus: 'submitting'});
  const current = f.seed('current', {remoteStatus: 'submitting'});
  f.select(current, [first]);
  const actions = [first, current].map(record => f.service.put('action', {
    id: record.generationActionId, taskId: f.task.id, runId: f.run.id,
    name: 'video_generate', stepId: basename(record.outputDir), status: 'running',
  }));
  await f.service.close();
  const restarted = new VideoService(f.config);
  f.instances.push(restarted);
  assert.deepEqual(restarted.get('remote', first.id), first);
  assert.deepEqual(restarted.get('action', actions[0].id), actions[0]);
  assert.equal(restarted.get('remote', current.id).remoteStatus, 'submitted');
  assert.equal(restarted.get('remote', current.id).following, true);
  assert.equal(restarted.get('action', actions[1].id).status, 'settled');
  assert.equal(f.calls.length, 0);
});

test('archived due followers do not delay recovery, delivery, or a local stop for the current film shot', async t => {
  const deliveries = [], polls = [];
  const f = filmAttemptFixture(t, {
    transport: async ({args}) => {
      polls.push(args.task_id);
      return {status: 'failed', task_id: args.task_id, error: 'fixture terminal result'};
    },
    onReady: record => { deliveries.push(record.id); return true; },
  });
  // Legacy records may still carry old follower flags. More than a poll batch
  // deliberately exercises scheduling while preserving the historical receipts.
  const old = Array.from({length: 5}, (_, i) => f.seed('old-' + i, {following: true, nextPollAt: i}));
  const current = f.seed('current', {remoteStatus: 'running', following: true, nextPollAt: 10});
  f.select(current, old);
  assert.equal(filmWaitingReceipt(f.ops.db, f.task, f.run)?.videoRecordId, current.id);
  f.waiting();
  await f.service.tick();
  assert.deepEqual(polls, [current.remoteTaskId]);
  assert.deepEqual(deliveries, [current.id]);
  assert.ok(f.service.get('remote', current.id).deliveredAt);
  f.service.stop(f.task.id);
  for (const record of old) assert.deepEqual(f.service.get('remote', record.id), record);
});

for (const outcome of ['succeeded', 'error']) {
  test('late ' + outcome + ' poll cannot change the archived receipt, generation action, or next shot', async t => {
    const entered = deferred(), release = deferred(), deliveries = [];
    const f = filmAttemptFixture(t, {
      transport: async ({args}) => {
        entered.resolve();
        await release.promise;
        if (outcome === 'error') throw Error('fixture poll ended');
        return {status: 'succeeded', task_id: args.task_id, path: join(args.output_dir, args.filename),
          size_bytes: 1, sha256: 'a'.repeat(64)};
      },
      onReady: record => { deliveries.push(record.id); return true; },
    });
    const first = f.seed('first', {following: true, remoteStatus: 'running', nextPollAt: 1});
    const current = f.seed('current');
    const originalAction = f.service.put('action', {id: first.generationActionId, taskId: f.task.id, runId: f.run.id,
      status: 'settled', result: {status: 'running', videoRecordId: first.id}});
    f.select(first);
    f.waiting();
    const pending = f.service.tick();
    await entered.promise;
    f.select(current, [first]);
    release.resolve();
    await pending;
    assert.deepEqual(f.service.get('remote', first.id), first);
    assert.deepEqual(f.service.get('remote', current.id), current);
    assert.deepEqual(f.service.get('action', originalAction.id), originalAction);
    assert.deepEqual(deliveries, []);
  });
}

test('a late delivery acknowledgement does not mark an archived shot delivered', async t => {
  const entered = deferred(), release = deferred();
  const f = filmAttemptFixture(t, {
    onReady: async () => { entered.resolve(); await release.promise; return true; },
  });
  const first = f.seed('first', {following: true, nextPollAt: 1});
  const current = f.seed('current');
  f.select(first);
  f.waiting();
  const pending = f.service.tick();
  await entered.promise;
  const atReplacement = f.service.get('remote', first.id);
  f.select(current, [first]);
  release.resolve();
  await pending;
  assert.deepEqual(f.service.get('remote', first.id), atReplacement);
  assert.deepEqual(f.service.get('remote', current.id), current);
});

test('continuation evidence follows the current film shot and preserves the saved history', t => {
  const f = filmAttemptFixture(t);
  const first = f.seed('first'), current = f.seed('current');
  const evidence = [first, current].map(record => {
    const path = join(record.outputDir, record.filename);
    const artifact = {path, size: 12, sha256: 'c'.repeat(64), name: record.filename};
    f.service.put('remote', {...record, remoteStatus: 'succeeded', artifact});
    return f.service.put('action', {id: record.generationActionId, taskId: f.task.id, runId: f.run.id,
      status: 'settled', result: {status: 'succeeded', path, artifacts: [artifact], videoRecordId: record.id}});
  });
  f.select(current, [first]);
  assert.deepEqual(f.service.artifacts(f.task.id, f.run.id), evidence[1].result.artifacts);
  assert.deepEqual(f.service.evidence(f.task.id, f.run.id).map(action => action.id), [evidence[1].id]);
  assert.equal(f.service.view(f.task.id).artifacts.length, 2);
  f.run.instructionSource = {previousRunId: f.run.id};
  f.run.id = f.task.runId = 'run-after-ready';
  f.run.eventContext = {kind: 'video', recordId: first.id};
  assert.deepEqual(f.service.evidence(f.task.id, f.run.id), []);
  assert.deepEqual(f.service.artifacts(f.task.id, f.run.id), []);
  f.run.eventContext.recordId = current.id;
  assert.deepEqual(f.service.artifacts(f.task.id, f.run.id), evidence[1].result.artifacts);
  assert.equal(f.service.evidence(f.task.id, f.run.id)[0].id, evidence[1].id);
  assert.deepEqual(f.service.get('action', evidence[0].id), evidence[0]);
});

test('original owner of an imported and replaced film attempt can inspect it and still follow its other jobs', async t => {
  const f = filmAttemptFixture(t);
  const imported = f.seed('imported'), sibling = f.seed('unrelated');
  f.task.projectId = 'film-project';
  f.ops.db.exec('CREATE TABLE background_task (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  const master = {
    id: 'master-task', projectId: f.task.projectId,
    filmProduction: {version: 'v2', shots: [{id: 'S02', kind: 'generate', model: 'minimax-h3-veda', outputDir: 'new-shot'}]},
    filmAttempts: [{shotId: 'S02', taskId: f.task.id, recordId: imported.id, outputDir: 'imported', model: imported.model}],
  };
  f.ops.db.prepare('INSERT INTO background_task VALUES (?,?)').run(master.id, JSON.stringify(master));
  await assert.rejects(f.execute('video_wait', {task_id: imported.remoteTaskId}), /film_shot_attempt_replaced/);
  assert.deepEqual(f.service.get('remote', imported.id), imported);
  assert.equal(f.service.view(f.task.id).records.find(record => record.id === imported.id).remoteTaskId, imported.remoteTaskId);
  assert.equal(f.calls.length, 0);
  f.service.transport = async call => { f.calls.push(call); return {status: 'running', task_id: call.args.task_id}; };
  assert.equal((await f.execute('video_wait', {task_id: sibling.remoteTaskId}, 'own-job')).waitingForVideo, true);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].args.task_id, sibling.remoteTaskId);
});

for (const name of ['video_wait', 'video_generate']) {
  test(name + ' ignores a transport receipt when the film attempt changes before completion', async t => {
    const entered = deferred(), release = deferred();
    const f = filmAttemptFixture(t, {
      transport: async ({args}) => {
        entered.resolve(); await release.promise;
        return {status: 'running', task_id: args.task_id};
      },
    });
    const first = f.seed('first'), current = f.seed('current');
    f.select(first);
    const reply = f.execute(name, {task_id: first.remoteTaskId});
    await entered.promise;
    const saved = f.service.get('remote', first.id);
    f.select(current, [first]);
    release.resolve();
    await assert.rejects(reply, /film_shot_attempt_replaced/);
    assert.deepEqual(f.service.get('remote', first.id), saved);
    assert.deepEqual(f.service.get('remote', current.id), current);
  });
}

test('stopping a follower permits a retry once its outstanding local retrieval has finished', async t => {
  const entered = deferred(), release = deferred();
  const f = filmAttemptFixture(t, {
    transport: async ({args}) => {
      entered.resolve();
      await release.promise;
      return {status: 'failed', task_id: args.task_id, error: 'fixture retrieval ended'};
    },
  });
  const first = f.seed('first', {remoteStatus: 'succeeded', following: true, nextPollAt: 1});
  f.select(first);
  f.task.filmRevision = 1;
  f.waiting();
  const polling = f.service.tick();
  await entered.promise;
  f.service.stop(f.task.id);
  const retry = () => updateFilmScope(f.ops.db, f.task, {
    generateShots: ['S02'], allowEdit: false, retries: [{shotId: 'S02', outputDir: 'next'}],
  }, 1, f.run);
  try {
    assert.throws(retry, /film_shot_in_progress/);
    assert.equal(f.task.filmRevision, 1);
  } finally {
    release.resolve();
    await polling;
  }
  retry();
  assert.equal(f.task.filmRevision, 2);
  assert.equal(f.task.filmProduction.shots[0].outputDir, 'next');
  assert.equal(f.task.filmAttempts[0].recordId, first.id);
});

test('direct Veda submit keeps an explicit terminal connection failure even with a reserved ID',async t=>{
  const job='veda_'+'a'.repeat(32);
  const f=fixture(t,{transport:async()=>({status:'failed',error_code:'spark_connection_timeout',task_id:job,error:'spark_connection_timeout'})});
  const result=await f.execute('video_submit',{config:{model:'minimax-h3-veda',prompt:'原创陶瓷杯'}});
  assert.equal(result.status,'failed');
  assert.equal(result.task_id,job);
  const saved=f.service.get('remote',result.videoRecordId);
  assert.equal(saved.remoteStatus,'failed');
  assert.equal(saved.following,false);
  assert.equal(saved.lastError,'spark_connection_timeout');
});

test('HappyWan validates offline in the frozen skill and needs its own credential to submit',async t=>{
  const f=fixture(t,{transport:createVideoTransport({root:ROOT,python:'python3.11'}),bailianCredential:()=>''});
  const bundle=captureBundle(join(ROOT,'skills/video-production'),{root:ROOT,source:'bundled'});
  f.run.skills=[archiveBundle(f.home,bundle)];
  const config={model:'happywan-prime',prompt:'Camera rises.',duration:45,resolution:'4K',ratio:'UHD',dynamic_range:'hdr'};
  const result=await f.execute('video_validate',{config});
  assert.equal(result.status,'validated');assert.equal(result.settings.model,config.model);
  assert.equal(result.settings.dynamic_range,'hdr');assert.equal(result.generation_mode,'text');
  await assert.rejects(f.execute('video_generate',{config},'no-key'),/bailian_credentials_unavailable/);
  assert.deepEqual(f.service.view(f.task.id).records,[]);
  const catalog='tools/video/tool-definitions.json',list=JSON.parse(bundle.files.get(catalog));
  for(const entry of list){
    const schema=entry.function.parameters.properties.config;
    if(schema?.allOf)schema.allOf=schema.allOf.filter(rule=>!rule.if?.properties?.model?.enum?.includes('happywan'));
  }
  bundle.files.set(catalog,Buffer.from(JSON.stringify(list)));
  f.run.skills=[archiveBundle(f.home,bundle)];
  await assert.rejects(f.execute('video_validate',{config},'legacy'),/video_schema_unavailable/);
});

test('HappyWan never broadens other provider limits or sends unsupported options to Ark',async t=>{
  const f=fixture(t);
  for(const [i,fields] of [
    {model:'happywan-test'},{duration:2},{duration:31},{resolution:'4K'},{ratio:'UHD'},
    {last_frame_path:'end.png'},{reference_audios:['sound.mp3']},{reference_images:Array(31).fill('i.png')},
    {model:'happywan',seed:7},{model:'happywan',duration:0},{model:'happywan',first_frame:'asset://asset-test'},
    {model:'happywan',reference_task_type:'edit',reference_videos:['a.mp4'],duration:6},
    {model:'happywan',reference_task_type:'extend',reference_videos:['a.mp4'],reference_images:['i.png']},
    {model:'happywan',last_frame_path:'end.png',reference_audios:['a.wav']},
    {model:'happywan',reference_audios:['https://example.invalid/file.wav']},
    {model:'happywan',resolution:'4K'},{model:'happywan-prime',dynamic_range:'hdr'},
  ].entries())await assert.rejects(f.execute('video_submit',{config:{prompt:'Move',...fields}},'bad-'+i),/invalid_video_arguments/);
  assert.equal(f.calls.length,0);
});

test('Bailian edit follows one remote job through restart, checking file identity and re-reading the selected key',async t=>{
  let key='bailian-first';
  const f=fixture(t,{credential:()=>assert.fail('Ark credential lookup'),bailianCredential:()=>key});
  const directory=join(f.workspace,'clips');mkdirSync(directory);
  const config={model:'happywan',prompt:'Follow the dance.',duration:-1,reference_task_type:'edit',
    reference_images:['figure.png'],reference_videos:['dance.mp4'],reference_audios:['music.wav']};
  for(const name of ['figure.png','dance.mp4','music.wav'])writeFileSync(join(directory,name),'media fixture');
  writeFileSync(join(directory,'config.json'),JSON.stringify(config));
  const args={config_path:'clips/config.json'};
  const pending=await f.execute('video_generate',args);
  assert.equal(pending.waitingForVideo,true);assert.equal(f.calls[0].credential,key);
  assert.equal(f.calls[0].args.config.reference_audios[0],join(directory,'music.wav'));
  assert.equal(f.service.view(f.task.id).records[0].provider,'bailian');
  writeFileSync(join(directory,'music.wav'),'changed audio');
  await assert.rejects(f.execute('video_generate',args,'audio-changed'),/video_output_config_conflict/);
  key='bailian-rotated';f.waiting();await f.service.close();
  const restored=new VideoService(f.config);f.instances.push(restored);f.advance(1200000);await restored.tick();
  assert.equal(f.calls.length,2);assert.ok(f.calls.every(c=>c.provider==='bailian'));
  assert.equal(f.calls[1].args.task_id,'remote-1');assert.equal(f.calls[1].credential,key);
  assert.equal(f.calls[1].args.config,undefined);
  assert.equal(restored.view(f.task.id).records[0].following,true);
  assert.doesNotMatch(JSON.stringify(restored.view(f.task.id)),/bailian-first|bailian-rotated/);
});

test('Bailian split tools follow the saved provider without model arguments',async t=>{
  const f=fixture(t,{credential:()=>assert.fail('Ark credential lookup'),bailianCredential:()=> 'bailian-test'});
  const config={model:'happywan-prime',prompt:'Wave.',first_frame_path:'start.png',last_frame_path:'end.png',duration:2};
  const job=await f.execute('video_submit',{config});
  assert.equal(f.calls[0].args.config.last_frame_path,join(f.workspace,'end.png'));
  await assert.rejects(f.execute('video_submit',{config:{...config,model:'happywan'},output_dir:job.output_dir},'switch-model'),/video_output_config_conflict/);
  for(const name of ['video_status','video_wait','video_download'])await f.execute(name,{output_dir:job.output_dir},name);
  assert.deepEqual(f.calls.map(c=>c.name),['video_submit','video_status','video_status','video_download']);
  assert.ok(f.calls.every(c=>c.provider==='bailian'&&c.credential==='bailian-test'));
});

test('the bundled child receives exactly the selected credential for a resumed task',async t=>{
  const envs=[],workspace=realpathSync(mkdtempSync(join(tmpdir(),'nova-video-env-')));
  t.after(()=>rmSync(workspace,{recursive:true,force:true}));
  const transport=createVideoTransport({spawn:(_python,_args,options)=>{
    envs.push(options.env);
    return spawn(process.execPath,['-e','process.stdin.resume();process.stdin.on("end",()=>console.log(JSON.stringify({ok:true,result:{status:"running"}})))'],options);
  }});
  const {setup,connection}=offlineSparkVideo();
  setup({home:workspace,workspace});
  const {token,...origin}=connection;
  writeFileSync(join(workspace,'task.json'),JSON.stringify({id:'existing',provider:'minimax-h3-veda',
    transport:'api',sparkApi:{version:1,...origin}}));
  const prior={ARK_API_KEY:process.env.ARK_API_KEY,DASHSCOPE_API_KEY:process.env.DASHSCOPE_API_KEY};
  try{
    process.env.ARK_API_KEY='parent-ark';process.env.DASHSCOPE_API_KEY='parent-bailian';
    for(const provider of ['bailian','ark','minimax-h3-veda'])await transport({workspace,home:workspace,name:'video_status',provider,
      args:{task_id:'existing',output_dir:workspace},credential:provider+'-child'});
  }finally{
    for(const [key,value] of Object.entries(prior))if(value===undefined)delete process.env[key];else process.env[key]=value;
  }
  assert.deepEqual(envs.map(e=>[e.ARK_API_KEY,e.DASHSCOPE_API_KEY]),[[undefined,'bailian-child'],['ark-child',undefined],[undefined,undefined]]);
});

test('Bailian stops on a conflicting receipt and retains the original task for explicit recovery',async t=>{
  const deliveries=[],calls=[];
  const f=fixture(t,{bailianCredential:()=> 'bailian-test',
    onReady:async record=>{deliveries.push(record);return true;},
    transport:async ({args})=>{
      calls.push(args);
      if(calls.length===2)throw Object.assign(Error('conflicting response'),{resumeCode:'happywan_invalid_response'});
      return {task_id:'first-job',status:'running'};
    }});
  const pending=await f.execute('video_generate',{config:{model:'happywan',prompt:'Wave.'}});
  f.waiting();
  for(let i=0;i<3;i++){f.advance(1001);await f.service.tick();}
  assert.equal(calls.length,2);assert.equal(deliveries.length,1);
  assert.equal(deliveries[0].resumeCode,'happywan_invalid_response');
  assert.equal(deliveries[0].remoteTaskId,'first-job');
  f.task.status=f.run.status='running';
  const retry=await f.execute('video_generate',{output_dir:pending.output_dir,task_id:'first-job'},'recover');
  assert.equal(retry.waitingForVideo,true);
  assert.equal(calls[2].config,undefined);assert.equal(calls[2].task_id,'first-job');
});

test('a swapped Bailian model receipt cannot be adopted after a restart',async t=>{
  const f=fixture(t,{bailianCredential:()=> 'test-bailian'});
  const job=await f.execute('video_generate',{config:{model:'happywan',prompt:'Blink.'}});
  mkdirSync(job.output_dir,{recursive:true});
  writeFileSync(join(job.output_dir,'task.json'),JSON.stringify({id:job.task_id,provider:'bailian',model:'happywan-prime'}));
  f.waiting();await f.service.close();
  const restored=new VideoService(f.config);f.instances.push(restored);
  f.advance(1001);await restored.tick();
  const record=restored.get('remote',job.videoRecordId);
  assert.equal(record.remoteTaskId,job.task_id);
  assert.equal(record.resumeCode,'video_receipt_invalid');
  assert.equal(f.calls.length,1);
});

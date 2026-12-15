import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {ROOT} from '../../runtime/sources.mjs';
import {createControls} from '../controls.mjs';
import {Operations} from '../operations.mjs';
import {captureBundle,archiveBundle} from '../skills/bundle.mjs';
import {VideoService} from '../skills/video.mjs';
import {TaskManager} from '../tasks/manager.mjs';

test('a real local video_edit export remains playable through the Workbench after model failure and a database restart', async t=>{
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-film-edit-'))), workspace=join(home,'project');
  mkdirSync(workspace);
  const projectId='project-fixture', projectRevision=1;
  function openHost(){
    const ops=new Operations({home,workspace}), tasks=new TaskManager({ops,home,workspace});
    // The test drives worker state transitions and never starts an agent.
    tasks.tick=()=>{};
    tasks.projects={taskBinding:()=>({projectId,cwd:workspace,projectRevision})};
    tasks.video=new VideoService({db:ops.db,home,tasks,credential:()=>{throw Error('local edit requested remote credentials');}});
    return {ops,tasks};
  }
  let host=openHost();
  t.after(async()=>{await host.tasks.close();host.ops.close();rmSync(home,{recursive:true,force:true});});
  const pinned=archiveBundle(home,captureBundle(join(ROOT,'skills/video-production'),{root:ROOT,source:'bundled'}));
  host.tasks.skills={snapshot:()=>[pinned],candidates:()=>[],recordUsage:()=>{}};
  const clips=['blue','red'].map(name=>{
    const path=name+'.mp4';
    execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i',`color=c=${name}:s=96x64:r=24`,
      '-t','0.5','-an','-c:v','libx264',join(workspace,path)]);
    return {path};
  });
  const plan={version:'test-v1',shots:[{id:'A',kind:'local',start:0,end:.5},{id:'B',kind:'local',start:.5,end:1}],
    scope:{generateShots:[],allowEdit:true},target:{duration:1,width:96,height:64,fps:24},
    timelinePath:'timeline.json',exportPath:'review.mp4'};
  writeFileSync(join(workspace,plan.timelinePath),JSON.stringify(plan.shots));
  writeFileSync(join(workspace,'edit.json'),JSON.stringify({clips,output:plan.exportPath,width:96,height:64,fps:24}));
  const {task}=host.tasks.create({id:'local-edit',kind:'agent',title:'Local edit',goal:'Assemble two local clips',
    permission:'full',skillNames:['video-production'],filmProduction:plan});
  const run=host.tasks.row('run',task.runId),job=host.tasks.row('job',run.jobId);
  const agentHome=host.tasks.agentHome(task), scratch=join(agentHome,'workspace');
  mkdirSync(scratch,{recursive:true});
  writeFileSync(join(agentHome,'workspace.json'),JSON.stringify({kind:'general',source:workspace,path:scratch}));
  host.tasks.put('task',{...host.tasks.row('task',task.id),status:'running'});
  host.tasks.put('run',{...run,status:'running'});
  const edit=await host.tasks.video.execute({taskId:task.id,runId:run.id,stepId:'edit',name:'video_edit',args:{config_path:'edit.json'}});
  assert.equal(edit.status,'completed',edit.error);
  const bytes=readFileSync(join(workspace,plan.exportPath));
  const sha256=createHash('sha256').update(bytes).digest('hex');
  assert.equal(edit.filmExport.sha256,sha256);
  execFileSync('ffmpeg',['-nostdin','-v','error','-xerror','-i',edit.path,'-f','null','-']);
  host.tasks.finish(host.tasks.row('task',task.id),host.tasks.row('run',run.id),job,
    {status:'failed',error:'model_endpoint_unreachable',cleanupConfirmed:true});

  await host.tasks.close();
  host.ops.close();
  host=openHost();
  const restored=host.tasks.filmStatus(task.id);
  assert.equal(restored.taskStatus,'failed');
  assert.equal(restored.error,'model_endpoint_unreachable');
  assert.equal(restored.outputStatus,'available');
  assert.equal(restored.progress.phase,'review_export');
  assert.deepEqual(host.tasks.detail(task.id).task.filmProduction.progress,restored.progress);
  assert.equal(host.ops.db.prepare("SELECT json_extract(body,'$.filmEdit') AS dispatched FROM task_video_action").get().dispatched,1);
  assert.deepEqual(restored.output.metadata,{...plan.target,has_audio:true});
  assert.equal(restored.output.size,bytes.length);
  const controls=createControls({tasks:host.tasks,projects:{validateExpected:()=>({projectId,revision:projectRevision,focus:'work'})}});
  const preview=await controls('/background-film-production-preview',{id:task.id,expectedProject:{projectId,revision:projectRevision},sha256});
  assert.equal(preview.contentType,'video/mp4');
  assert.deepEqual(preview.bytes,bytes);
  const accepted=await controls('/background-film-production-review',{id:task.id,expectedProject:{projectId,revision:projectRevision},sha256});
  assert.equal(accepted.progress.phase,'accepted');
  assert.equal(host.tasks.detail(task.id).task.filmProduction.progress.hideFromDock,true);
  rmSync(join(workspace,plan.exportPath));
  const missing=host.tasks.filmStatus(task.id);
  assert.equal(missing.progress.phase,'file_attention');
  assert.equal(missing.progress.hideFromDock,false);
  assert.equal(host.ops.db.prepare('SELECT COUNT(*) AS n FROM task_video_remote').get().n,0);
  assert.equal(host.ops.db.prepare('SELECT COUNT(*) AS n FROM task_video_action').get().n,1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,appendFileSync,rmSync,realpathSync,statSync,openSync,writeSync,closeSync,truncateSync,symlinkSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {videoBaseline,observeVideos,commandVideos,videoSupport,intermediateVideos} from '../tasks/command-video.mjs';
import {TeamReports} from '../team/reports.mjs';
import {VideoService} from '../skills/video.mjs';
import {normalizeReviewDecision,prepareReviewEvidence} from '../team/review.mjs';
import {saveJson} from '../tasks/agent-files.mjs';

const MiB=1024*1024;
function fixture(t,limits={}){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'nova-video-reports-'))),workspace=join(home,'workspace'),agentHome=join(home,'agent'),jobDir=join(home,'job');
  for(const directory of [workspace,agentHome,jobDir])mkdirSync(directory);
  saveJson(join(agentHome,'workspace.json'),{path:workspace,kind:'general'});
  const db=new DatabaseSync(join(home,'state.sqlite'));
  const task={id:'video-task',kind:'agent',title:'Video report fixture',teamReportVersion:1,runId:'video-run',assignmentVersion:1,assignedBotId:'employee',permission:'full',policyVersion:2,status:'running',cwd:workspace};
  const run={id:task.runId,taskId:task.id,assignmentVersion:1,status:'running',skills:[{name:'video-production',version:'fixture'}]};
  const job={id:'video-job',taskId:task.id,runId:run.id,kind:'agent',status:'completed',cleanupConfirmed:true,exitCode:0,agentResult:{text:'Video delivered.'},artifacts:[]};
  const tasks={db,root:join(home,'tasks'),row:(kind,id)=>{const value=kind==='task'?task:kind==='run'?run:job;if(value.id!==id)throw Error('unknown_task');return value;},all:()=>[task],agentHome:()=>agentHome,directory:()=>jobDir};
  let resultStatus='completed',sequence=0;
  const video=new VideoService({db,home,tasks,transport:async({args})=>({status:resultStatus,path:args.config.output,size_bytes:statSync(args.config.output).size})});tasks.video=video;
  const reports=new TeamReports(tasks,limits);tasks.reports=reports;
  t.after(async()=>{await video.close();db.close();rmSync(home,{recursive:true,force:true});});
  const receipt=async(path,status='completed')=>{resultStatus=status;return video.execute({taskId:task.id,runId:run.id,stepId:'edit-'+(++sequence),name:'video_edit',args:{config:{clips:[{path}],output:path}}});};
  const capture=()=>{task.status='completed';run.status='completed';return reports.capture(task,run,job);};
  return {home,workspace,task,run,job,tasks,video,reports,receipt,capture};
}

function largePlayableVideo(path){
  const generated=spawnSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=blue:s=160x90:r=24','-t','0.5','-c:v','libx264',path],{encoding:'utf8'});
  assert.equal(generated.status,0,generated.stderr);
  // A valid MP4 free box pads real on-disk media beyond the old 20 MiB limit.
  const padding=Buffer.alloc(21*MiB-statSync(path).size);padding.writeUInt32BE(padding.length,0);padding.write('free',4);appendFileSync(path,padding);
  assert.equal(statSync(path).size,21*MiB);
  assert.equal(spawnSync('ffprobe',['-v','error','-show_entries','format=duration','-of','default=noprint_wrappers=1',path],{stdio:'ignore'}).status,0);
}

test('a real 21 MiB video receives an independent snapshot and generation-only automatic acceptance',async t=>{
  const f=fixture(t),source=join(f.workspace,'result.mp4');largePlayableVideo(source);await f.receipt(source);
  const report=f.capture(),file=report.artifacts[0];
  assert.equal(report.artifacts.length,1,'the persisted receipt adds media even if directory scanning omitted it');
  assert.equal(file.media,true);assert.equal(file.status,'available');assert.equal(file.sourceStatus,'available');assert.equal(file.size,21*MiB);
  assert.notEqual(file.path,source);assert.notEqual(statSync(file.path).ino,statSync(source).ino,'snapshot must not be a hard link');
  const decision={action:'accept',summary:'The generated video file has been independently verified.',evidenceIds:[file.id]};
  assert.equal(normalizeReviewDecision(decision,report).action,'accept');
  assert.equal(normalizeReviewDecision(decision,report,{manual:true}).action,'accept');
  const evidenceDirectory=prepareReviewEvidence({report,task:f.task,directory:join(f.home,'review')});
  const evidence=JSON.parse(readFileSync(join(evidenceDirectory,'report.json'),'utf8'));assert.equal(evidence.artifacts[0].reviewContent,'generated_media');assert.match(evidence.artifacts[0].path,/\.generated\.json$/);
  const receipt=JSON.parse(readFileSync(join(evidenceDirectory,evidence.artifacts[0].path),'utf8'));assert.equal(receipt.generatedMedia.sha256,file.sha256);assert.equal(receipt.generatedMedia.size,file.size);
  assert.equal(normalizeReviewDecision(decision,evidence).action,'accept');
  const fd=openSync(source,'r+');try{writeSync(fd,Buffer.from([127]),0,1,100);}finally{closeSync(fd);}
  const changed=f.reports.get(report.id,{fresh:true});assert.equal(changed.artifacts[0].status,'available');assert.equal(changed.artifacts[0].sourceStatus,'changed');
  assert.throws(()=>f.reports.assertCurrent(f.task,report.id),/artifact_changed/);
  assert.equal(f.reports.artifact({id:f.task.id,reportId:report.id,artifactId:file.id}).path,file.path,'the historical immutable snapshot stays openable');
});

test('only a successful receipt for this task and Run grants the large-media allowance',async t=>{
  for(const scenario of ['unrecorded','old-run','other-task','failed']){
    await t.test(scenario,async t=>{
      const f=fixture(t),path=join(f.workspace,'result.mp4');writeFileSync(path,Buffer.alloc(21*MiB));
      if(scenario!=='unrecorded'){
        await f.receipt(path,scenario==='failed'?'failed':'completed');
        if(['old-run','other-task'].includes(scenario)){
          const action=JSON.parse(f.video.db.prepare('SELECT body FROM task_video_action').get().body);
          f.video.put('action',{...action,...scenario==='old-run'?{runId:'older-run'}:{taskId:'other-task'}});
        }
      }
      f.job.artifacts=[{name:'result.mp4',path}];const report=f.capture();
      assert.equal(report.artifacts[0].status,'too_large');assert.equal(report.artifacts[0].media,undefined);
      assert.throws(()=>normalizeReviewDecision({action:'accept',summary:'Do not accept an uncaptured output.'},report,{manual:true}),/not_ready_for_acceptance/);
    });
  }
});

test('trusted canonical external video output is snapshotted only under Full Access',async t=>{
  const f=fixture(t),outside=join(f.home,'external');mkdirSync(outside);const path=join(outside,'external.mp4');writeFileSync(path,Buffer.alloc(21*MiB));await f.receipt(path);
  const report=f.capture();assert.equal(report.artifacts[0].status,'available');assert.equal(report.artifacts[0].sourcePath,path);assert.equal(report.artifacts[0].media,true);
  const other=fixture(t),target=join(other.home,'untrusted.mp4');writeFileSync(target,'not a recorded delivery');other.job.artifacts=[{name:'external.mp4',path:target}];
  assert.equal(other.capture().artifacts[0].status,'changed','a matching-looking filename does not authorize an outside path');
  const scoped=fixture(t),scopedPath=join(scoped.home,'scoped.mp4');writeFileSync(scopedPath,'recorded media');await scoped.receipt(scopedPath);scoped.task.permission='read-only';
  assert.equal(scoped.capture().artifacts[0].status,'changed','a receipt does not expand current filesystem permissions');
});

test('media receipts cannot authorize redirected or replaced file paths',async t=>{
  const f=fixture(t),path=join(f.workspace,'result.mp4'),outside=join(f.home,'other.mp4');writeFileSync(path,'original');await f.receipt(path);writeFileSync(outside,'different');rmSync(path);symlinkSync(outside,path);
  const report=f.capture();assert.equal(report.artifacts[0].status,'changed');assert.equal(report.artifacts[0].path,undefined);
  const changed=fixture(t),replacement=join(changed.workspace,'result.mp4');writeFileSync(replacement,'initial');await changed.receipt(replacement);appendFileSync(replacement,'replaced');
  assert.equal(changed.capture().artifacts[0].status,'changed','receipt size must match the captured source');
});

test('video-specific file and total limits remain explicit while ordinary file limits stay unchanged',async t=>{
  const f=fixture(t);assert.equal(f.reports.maxMediaFileBytes,512*MiB);assert.equal(f.reports.maxMediaTotalBytes,1024*MiB);assert.equal(f.reports.maxFileBytes,20*MiB);assert.equal(f.reports.maxTotalBytes,64*MiB);
  const oversized=join(f.workspace,'oversized.mp4');writeFileSync(oversized,'');truncateSync(oversized,512*MiB+1);await f.receipt(oversized);
  const report=f.capture();assert.equal(report.artifacts[0].status,'too_large');assert.equal(report.artifacts[0].path,undefined,'oversized media is rejected before copying or hashing its contents');
  const total=fixture(t,{maxFileBytes:10,maxTotalBytes:16,maxMediaFileBytes:32,maxMediaTotalBytes:48});
  for(const name of ['one.mp4','two.mp4']){const path=join(total.workspace,name);writeFileSync(path,Buffer.alloc(32));await total.receipt(path);}
  for(const name of ['one.txt','two.txt']){const path=join(total.workspace,name);writeFileSync(path,Buffer.alloc(9));total.job.artifacts.push({name,path});}
  const limited=total.capture();assert.deepEqual(limited.artifacts.filter(file=>file.name.endsWith('.mp4')).map(file=>file.status).sort(),['available','too_large']);
  assert.deepEqual(limited.artifacts.filter(file=>file.name.endsWith('.txt')).map(file=>file.status).sort(),['available','too_large']);
});

test('typed image deliveries archive only verified artifacts at ordinary file limits',t=>{
  const f=fixture(t,{maxFileBytes:20,maxTotalBytes:64}),project=join(f.home,'project'),dir=join(f.home,'evidence');
  mkdirSync(project);mkdirSync(dir);f.task.sourceWorkspace=project;
  const files=[];
  function add(root,name,scope,format,role,bytes){
    const path=join(root,name);writeFileSync(path,Buffer.alloc(bytes));
    files.push({name,path,scope,format,role,size:bytes,sha256:createHash('sha256').update(Buffer.alloc(bytes)).digest('hex'),operationId:'task-media-origin'});
    return path;
  }
  add(project,'animation.gif','project','gif','gif',10);
  add(dir,'gif-contact-sheet.png','evidence','png','contactSheet',10);
  add(project,'source.mp4','project','mp4','video',21);
  const changed=add(f.workspace,'first-frame.png','task','png','firstFrame',10);writeFileSync(changed,Buffer.alloc(10,1));
  const untrusted=add(f.home,'outside.png','project','png','outside',10);
  f.job.artifacts=[{name:'scratch.txt',path:join(f.workspace,'scratch.txt')},{name:'outside.png',path:untrusted}];
  f.tasks.media={reportOnly:()=>true,evidenceRoot:dir,evidence:()=>[{id:'task-media-origin',status:'completed'}],artifacts:()=>files};
  const report=f.capture();
  assert.deepEqual(Object.fromEntries(report.artifacts.map(file=>[file.name,file.status])),{
    'animation.gif':'available','gif-contact-sheet.png':'available','source.mp4':'too_large','first-frame.png':'changed','outside.png':'changed',
  });
  assert.equal(report.evidence.media[0].id,'task-media-origin');
  assert.equal(report.artifacts.find(file=>file.name==='animation.gif').mediaRole,'gif');
  assert.throws(()=>f.reports.assertCurrent(f.task,report.id),/artifact_changed/);
});

function commandFixture(t){
  const f=fixture(t),{task,run,job,tasks}=f,agentHome=tasks.agentHome(),jobDir=tasks.directory();
  const root=join(agentHome,'workspace'),workspace={kind:'general',path:root};
  mkdirSync(join(root,'output'),{recursive:true});saveJson(join(agentHome,'workspace.json'),workspace);
  Object.assign(task,{workspaceMode:'general',goal:'交付音乐可视化动画。',inputFiles:['input.mp4']});
  const config={...task,taskId:task.id,workspace:root,agentHome};
  const worker={jobId:'make-video',runId:run.id,status:'completed',exitCode:0,cleanupConfirmed:true};
  const step={id:worker.jobId,taskId:task.id,runId:run.id,tool:'task_command',status:'completed',exitCode:0,createdAt:Date.now()};
  const result=join(jobDir,'commands',step.id,'result.json');
  saveJson(result,worker);
  return {...f,root,config,worker,step,result,save:()=>saveJson(join(jobDir,'steps',step.id+'.json'),step),
    candidates:()=>commandVideos({task,run,job,jobDir,workspace,agentHome,steps:[step]})};
}

test('an observed command export survives an overflow of frame files and keeps its own 21 MiB receipt',t=>{
  const f=commandFixture(t),path=join(f.root,'output','灯光.mp4'),before=videoBaseline(f.config);
  largePlayableVideo(path);
  f.step.videoExports=observeVideos(f.config,before,f.worker);f.save();
  for(let i=0;i<51;++i){
    const name='frame-'+i+'.png',path=join(f.root,name);
    writeFileSync(path,'frame');f.job.artifacts.push({name,path});
  }
  const report=f.capture(),[file]=report.artifacts,[receipt]=report.evidence.commandVideos;
  assert.equal(file.name,'output/灯光.mp4');assert.equal(file.size,21*MiB);assert.equal(file.media,true);
  assert.equal(receipt.sha256,file.sha256);assert.equal(receipt.artifactId,file.id);assert.equal(receipt.duration,.5);
  assert.equal(report.evidence.captureIncomplete,false);assert.equal(report.evidence.workingFilesTruncated,true);
  assert.equal(normalizeReviewDecision({action:'accept',summary:'成片已生成',evidenceIds:[file.id]},report).action,'accept');
  assert.throws(()=>normalizeReviewDecision({action:'accept',summary:'只看了命令',evidenceIds:[f.step.id]},report),/review_concrete_evidence_required/);
  rmSync(report.artifacts[1].sourcePath);
  assert.doesNotThrow(()=>f.reports.assertCurrent(f.task,report.id,{deliveryOnly:true}));
  assert.throws(()=>f.reports.assertCurrent(f.task,report.id),/artifact_changed/,'hand-off still requires the entire archive');
  rmSync(path);
  assert.throws(()=>f.reports.assertCurrent(f.task,report.id,{deliveryOnly:true}),/artifact_changed/);
  assert.equal(f.reports.artifact({id:f.task.id,reportId:report.id,artifactId:file.id}).size,21*MiB);
});

test('only current, successful command receipts for actual decodable output can enter the local media budget',t=>{
  const f=commandFixture(t),path=join(f.root,'output','final.mp4');
  const generate=color=>{
    const result=spawnSync('ffmpeg',['-v','error','-y','-f','lavfi','-i','color=c='+color+':s=160x90:r=24','-t','0.5','-c:v','libx264',path],{encoding:'utf8'});
    assert.equal(result.status,0,result.stderr);
  };
  generate('red');const before=videoBaseline(f.config);
  assert.deepEqual(observeVideos(f.config,before,f.worker),[],'a prior delivery and an unrelated command cannot qualify');
  writeFileSync(path,readFileSync(path));
  assert.deepEqual(observeVideos(f.config,before,f.worker),[],'an unchanged copy under the same name is still the previous delivery');
  generate('blue');
  const bytes=readFileSync(path);
  writeFileSync(join(f.root,'input.mp4'),bytes);
  symlinkSync(path,join(f.root,'linked.mp4'));
  writeFileSync(join(f.root,'bad.mp4'),Buffer.concat([bytes.subarray(0,32),Buffer.alloc(3*1024)]));
  assert.deepEqual(observeVideos(f.config,before,{...f.worker,status:'failed'}),[]);
  assert.equal(videoBaseline({...f.config,permission:'read-only'}),undefined);
  const receipts=observeVideos(f.config,before,f.worker);
  assert.deepEqual(receipts.map(file=>file.name),['output/final.mp4']);
  f.step.videoExports=receipts;
  assert.equal(f.candidates().size,1);
  for(const override of [{taskId:'other'},{runId:'older'},{stepId:'other'},{assignmentVersion:2},{name:'../outside.mp4'}]){
    f.step.videoExports=[{...receipts[0],...override}];assert.equal(f.candidates().size,0);
  }
  f.step.videoExports=receipts;
  saveJson(f.result,{...f.worker,runId:'old'});assert.equal(f.candidates().size,0);
  saveJson(f.result,f.worker);writeFileSync(path,Buffer.alloc(bytes.length));
  assert.equal(f.candidates().size,0,'a same-size replacement loses the original receipt');
});

test('explicit source delivery and unrelated tasks retain the ordinary review gate',()=>{
  const task={goal:'制作视频，另交付完整源代码。'};
  assert.equal(videoSupport(task,{},'stage.cpp'),false);
  assert.equal(videoSupport({goal:'写一个编译器测试'},{},'stage.cpp'),false);
  assert.equal(videoSupport({goal:'制作视频'},{instruction:'另外交付源码'},'stage.cpp'),false);
  assert.equal(videoSupport({goal:'制作视频和封面'},{},'cover.png'),false);
  assert.equal(videoSupport({goal:'制作视频，可自行编写脚本。'},{},'stage.cpp'),true);
  assert.equal(videoSupport({goal:'Make a stage lighting video'},{},'stage'),true);
});

test('a revision keeps an unchanged 21 MiB v1 in its own report and reviews only the new sound export',t=>{
  const f=commandFixture(t),v1=join(f.root,'v1.mp4'),v2=join(f.root,'v2.mp4'),silent=join(f.root,'silent.mp4');
  const before=videoBaseline(f.config);
  largePlayableVideo(v1);
  f.step.videoExports=observeVideos(f.config,before,f.worker);f.save();
  const first=f.capture(),original=first.artifacts[0];
  assert.equal(original.size,21*MiB);assert.equal(original.deliveryRole,'primary');
  f.run.id='revision';
  for(const item of [f.task,f.config,f.worker,f.step,f.job])item.runId=f.run.id;
  saveJson(f.result,f.worker);
  const previous=videoBaseline(f.config);
  writeFileSync(silent,readFileSync(v1));
  const result=spawnSync('ffmpeg',['-v','error','-i',silent,'-f','lavfi','-i','sine','-shortest','-c:v','copy','-c:a','aac',v2],{encoding:'utf8'});
  assert.equal(result.status,0,result.stderr);
  f.step.videoExports=observeVideos(f.config,previous,f.worker);f.save();
  f.job.artifacts=['v1.mp4','silent.mp4','v2.mp4'].map(name=>({name,path:join(f.root,name)}));
  const latest=f.capture();
  assert.deepEqual(latest.artifacts.map(a=>[a.name,a.deliveryRole]),[['v2.mp4','primary'],['silent.mp4','supporting']]);
  assert.equal(f.reports.get(first.id).artifacts[0].status,'available');
  assert.equal(normalizeReviewDecision({action:'accept',summary:'第二版已生成',evidenceIds:[latest.artifacts[0].id]},latest).action,'accept');
  f.run.id='next-revision';
  for(const item of [f.task,f.config,f.worker,f.step,f.job])item.runId=f.run.id;
  saveJson(f.result,f.worker);
  writeFileSync(v1,Buffer.alloc(original.size));
  const redo=videoBaseline(f.config);
  const v3=join(f.root,'v3.mp4');writeFileSync(v3,readFileSync(v2));
  f.step.videoExports=observeVideos(f.config,redo,f.worker);f.save();
  const third=f.capture();
  assert.deepEqual(third.artifacts.map(a=>[a.name,a.status]),[['v3.mp4','available'],['v1.mp4','too_large']]);
});

test('ambiguous edits, silent-only renders, and requested variants stay in the delivery gate',()=>{
  const videos=new Map([['draft',{name:'output/preview.mp4'}],['full',{name:'final.mp4'}]]);
  const classify=goal=>intermediateVideos({goal},{},videos);
  assert.deepEqual(classify('制作视频'),[]);
  videos.get('full').audioCodec='aac';
  assert.deepEqual(classify('制作视频'),['output/preview.mp4']);
  assert.deepEqual(classify('制作样片和正式成片'),[]);
  assert.deepEqual(classify('交付两个版本'),[]);
  videos.set('alternative',{name:'other.mp4',audioCodec:'aac'});
  assert.deepEqual(classify('制作视频'),[]);
});

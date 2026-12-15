import assert from 'node:assert/strict';
import {realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {filmNativeSpecAnswer,isFilmNativeSpecAnswer,isFilmNativeSpecQuestion} from '../film-spec-answer.mjs';
import {authorizeFilmTool,filmNativeSpecChoice} from '../tasks/film-production.mjs';
import {TeamSupervisor} from '../team/supervisor.mjs';

function fixture(t){
  const root=realpathSync(tmpdir()),db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE team_review(id TEXT PRIMARY KEY,body TEXT NOT NULL); CREATE TABLE task_video_remote(id TEXT PRIMARY KEY,body TEXT NOT NULL)');
  const shot={id:'S02',kind:'generate',model:'minimax-h3-veda',outputDir:'exports/test/S02-r3'},scope={generateShots:['S02'],allowEdit:false};
  const run={id:'original-switch',taskId:'master',projectId:'project',assignmentVersion:1,number:2,status:'waiting_input',
    instructionSource:{kind:'user',actionId:'switch',previousRunId:'legacy'}};
  const task={id:run.taskId,projectId:run.projectId,assignmentVersion:1,sourceWorkspace:root,kind:'agent',status:run.status,
    runId:run.id,filmRevision:3,filmProduction:{version:'template',scope,shots:[{...shot,id:'S01',outputDir:'exports/test/S01'},shot]},
    filmActions:[{id:'switch',at:50,revision:3,runId:'legacy',scope:structuredClone(scope),
      modelSwitch:{source:'foreground',version:'template',previousRevision:2,shotId:shot.id,model:shot.model,outputDir:shot.outputDir}}]};
  const report={id:'spec-report',createdAt:60,projectId:run.projectId,runId:run.id,taskId:task.id,assignmentVersion:1,status:run.status,
    question:'S02-r3 的首帧已核对。请确认：接受原生规格作为审阅试样，还是仅对 S02-r3 做放大处理？',
    evidence:{execution:{cleanupConfirmed:true},filmScope:structuredClone(scope),video:[{tool:'video_validate',status:'validated',result:{status:'validated',settings:{model:shot.model}}}]}};
  const origin={id:'answer-id',taskId:task.id,projectId:task.projectId,assignmentVersion:1,source:'user',reportId:report.id,runId:run.id};
  let next;
  // Exercise the supervisor's decision -> persisted review -> tool authorization contract.
  const supervisor=Object.assign(Object.create(TeamSupervisor.prototype),{db,now:()=>80,current:()=>({task,report}),
    usage:()=>({usedTokens:0,usedDurationMs:0}),management:()=>({enabled:true,usedReworks:0,tokenBudget:0,timeBudgetMs:0}),
    tasks:{row:kind=>kind==='run'?run:{cleanupConfirmed:true},atomic:fn=>fn(),changed(){},newRun(task,number,instruction,extra){
      next={...run,id:'next-run',number,status:'running',instruction,...extra};delete next.instructionSource;task.runId=next.id;task.status=next.status;
    }},put(review){db.prepare('INSERT OR REPLACE INTO team_review VALUES(?,?)').run(review.id,JSON.stringify(review));}});
  const answer=(text=filmNativeSpecAnswer,manual=true,action='answer',trusted=true)=>{
    const context=trusted?{trustedNativeSpecAnswer:true}:undefined;
    supervisor.apply({...origin,source:manual?'user':'supervisor'},{action,text},manual,context);return next;
  };
  const generate=(run=next,config={model:shot.model},dir=shot.outputDir)=>authorizeFilmTool(db,task,run,'video_generate',{config,output_dir:join(root,dir)});
  return {task,run,report,origin,shot,db,answer,generate,supervisor};
}

test('spec confirmation is an explicit choice for the identified shot',()=>{
  for(const value of [filmNativeSpecAnswer,'接受原生规格作为审阅式样。'])assert.equal(isFilmNativeSpecAnswer(value),true);
  for(const value of ['不接受原生规格作为审阅式样','接受原生规格作为审阅试样，但先不要生成','继续','不接受',null])assert.equal(isFilmNativeSpecAnswer(value),false);
  assert.ok(isFilmNativeSpecQuestion('S02-r3，是否接受原生规格作为审阅试样？','S02'));
  assert.ok(isFilmNativeSpecQuestion('是否同意按原生规格生成 S02 审阅试样？','S02'));
  for(const q of ['S020：接受原生规格作为审阅试样？','S02：不接受原生规格作为审阅试样？','S02 只做静音可以吗？'])
    assert.equal(isFilmNativeSpecQuestion(q,'S02'),false);
});

test('a human native-spec answer continues only the original switched shot and keeps editing closed',t=>{
  const f=fixture(t),next=f.answer('接受原生规格作为审阅式样');
  assert.equal(next.filmSpecConfirmation.switchActionId,'switch');
  assert.doesNotThrow(()=>f.generate());assert.throws(()=>f.generate(next,undefined,'exports/test/S01'),/film_shot_not_authorized/);
  assert.throws(()=>f.generate(next,{model:'old-model'}),/film_shot_not_authorized/);
  assert.throws(()=>authorizeFilmTool(f.db,f.task,next,'video_edit',{config:{output:'cut.mp4'}}),/film_edit_not_authorized/);
});

test('negative, ambiguous, rework and automatic answers keep the no-generation scope',t=>{
  for(const args of [['不接受原生规格作为审阅试样'],['继续'],[filmNativeSpecAnswer,true,'request_changes'],[filmNativeSpecAnswer,false],
    [filmNativeSpecAnswer,true,'answer',false]]){
    const f=fixture(t),next=f.answer(...args);assert.equal(next.filmSpecConfirmation,undefined);
    assert.throws(()=>f.generate(),/film_shot_not_authorized/);
  }
});

test('offer requires the specific switched run, matching report, scope and successful native validation',t=>{
  const deny=[
    f=>f.run.instructionSource.previousRunId='other',f=>f.run.instructionSource.actionId='other',
    f=>f.report.runId='other',f=>f.report.assignmentVersion=2,f=>f.report.projectId='other',f=>f.report.createdAt=1,
    f=>f.report.question='S07，接受原生规格作为审阅试样？',f=>f.run.managementTrigger={},
    f=>f.task.filmActions[0].modelSwitch.source='supervisor',f=>f.task.filmProduction.scope.allowEdit=true,
    f=>f.report.evidence.filmScope.generateShots.push('S01'),f=>f.report.evidence.captureIncomplete=true,
    f=>f.report.evidence.video[0].result.settings.model='other',f=>f.report.evidence.video[0].status='failed',
    f=>f.report.evidence.video.push({tool:'video_generate'}),f=>f.report.evidence.steps=[{tool:'video_submit'}],
  ];
  for(const change of deny){const f=fixture(t);change(f);assert.equal(filmNativeSpecChoice(f.task,f.run,f.report),null);}
});

test('scope changes or mismatched review and run identity invalidate the confirmation at dispatch',t=>{
  const deny=[
    (f,n)=>f.task.filmRevision++,(f,n)=>f.task.filmProduction.scope.allowEdit=true,
    (f,n)=>f.task.filmActions.at(-1).id='another-switch',(f,n)=>f.shot.model='another-model',
    (f,n)=>f.shot.outputDir='exports/test/new-dir',(f,n)=>f.task.runId='later-run',
    (f,n)=>{f.task.runId=n.id='later-run';},(f,n)=>n.managementTrigger.reportId='another-report',
    (f,n)=>n.managementReview={},(f,n)=>n.summaryRecovery={},(f,n)=>n.assignmentVersion=2,
    (f,n)=>f.db.exec('DELETE FROM team_review'),
  ];
  for(const change of deny){const f=fixture(t),next=f.answer();change(f,next);assert.throws(()=>f.generate(),/film_shot_not_authorized/);}
});

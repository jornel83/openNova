import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {recoveryReceipts} from '../projects/recovery-receipts.mjs';
test('recovery includes only receipts for the authorized project and request chain',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec('CREATE TABLE records(kind TEXT,body TEXT);CREATE TABLE background_task(id TEXT,body TEXT);CREATE TABLE task_video_remote(body TEXT)');
  const origin={projectId:'A',binding:{focus:'work'}};
  const requests={old:origin,manual:{...origin,continuationOf:'old'}};
  for(const [requestId,projectId] of [['old','A'],['manual','A'],['foreign','B'],['sibling','A']]){
    db.prepare("INSERT INTO records VALUES ('tool',?)").run(JSON.stringify({requestId,projectId,tool:'bash',callId:'shell-'+requestId,status:'completed',exitCode:0,stdout:'private raw data'}));
    db.prepare('INSERT INTO background_task VALUES (?,?)').run(requestId,JSON.stringify({projectId,requestId,status:'waiting_event'}));
    db.prepare('INSERT INTO task_video_remote VALUES (?)').run(JSON.stringify({taskId:requestId,remoteStatus:'submitted',remoteTaskId:'provider-'+requestId}));
  }
  db.prepare('INSERT INTO task_video_remote VALUES (?)').run(JSON.stringify({taskId:'old',remoteStatus:'submission_not_confirmed'}));
  const result=recoveryReceipts({db,request:id=>requests[id]},origin,'manual');
  assert.deepEqual(result.tools.map(t=>t.callId),['shell-manual','shell-old']);
  assert.deepEqual(result.jobs.map(t=>t.remoteId),['provider-manual',null,'provider-old']);
  assert.equal(result.jobs[1].remoteStatus,'submission_not_confirmed');
  assert.doesNotMatch(JSON.stringify(result),/private raw data|sibling|foreign/);
});

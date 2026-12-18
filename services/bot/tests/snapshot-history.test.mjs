import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Operations} from '../operations.mjs';
import {createControls} from '../controls.mjs';
import {TaskNotifications} from '../team/notifications.mjs';
import {ProjectService} from '../projects/service.mjs';

function fixture(t,records=[]){
  const home=mkdtempSync(join(tmpdir(),'nova-snapshot-'));
  // Start with the pre-index schema, including historical rows.
  const db=new DatabaseSync(join(home,'bridge.sqlite'));
  db.exec('CREATE TABLE records (id TEXT PRIMARY KEY,kind TEXT NOT NULL,body TEXT NOT NULL); BEGIN');
  const insert=db.prepare('INSERT INTO records VALUES (?,?,?)');
  for(const r of records)insert.run(r.id,r.kind,JSON.stringify(r));
  db.exec('COMMIT');db.close();
  const ops=new Operations({home,workspace:join(home,'work')});
  t.after(()=>{ops.close();rmSync(home,{recursive:true,force:true});});
  const notifications=new TaskNotifications({ops,tasks:{all:()=>[]}});
  const state={focus:'work',projectId:'a'};
  const store={state:()=>state,list:()=>[]};
  const projects=new ProjectService({ops,store});
  // Exercise the original list-only adapter alongside the indexed journal.
  const legacy={db:ops.db,list:ops.list.bind(ops)};
  const controls=(journal,notices=notifications)=>createControls({ops:journal,projects,requests:{},notifications:notices,health:()=>({})});
  return {state,ops,projects,store,legacy,controls};
}

const request=(id,createdAt,fields={})=>({id,createdAt,kind:'request',input:id,status:'completed',projectId:'a',...fields});
const tool=(id,createdAt,fields={})=>({id,createdAt,kind:'tool',status:'completed',operation:'read',projectId:'a',...fields});

test('snapshot agrees with full history across project changes, ties, pending operations and old proposal decisions',async t=>{
  const records=[
    request('in-flight',101,{projectId:undefined,entryProject:{focus:'work',projectId:'a'}}),
    request('daily',102,{projectId:null,entryProject:{focus:'work',projectId:'a'}}),
    request('chat',101),request('rerouted',103,{projectId:'b',entryProject:{focus:'work',projectId:'a'}}),
    {id:'notice',kind:'task_notification',projectId:'a',createdAt:104,taskId:'old'},
    tool('linked',1,{requestId:'chat'}),tool('linked-notice',1,{requestId:'notice'}),
    {id:'head',kind:'document_artifact',projectId:'a'},
    {id:'old-proposal',kind:'document_proposal',projectId:'a',status:'applied',basePath:'old.pdf',artifact:{id:'head',path:'new.pdf'}},
    tool('old',2,{operation:'document_generate',proposal:{id:'old-proposal',status:'applied'}}),
    tool('expired-decision',3,{operation:'document_proposal_decide',proposalId:'expired-proposal'}),
    tool('expired',3,{proposal:{id:'expired-proposal',status:'discarded'}}),
    tool('shared',4,{projectId:'b',status:'running',requestId:'chat'}),
    tool('manual',5,{kind:'approval',status:'pending'}),tool('applying',6,{kind:'approval',status:'applying'}),
    tool('conflict',7,{proposal:{id:'conflict',status:'conflict'}}),
    tool('proposal',8,{proposal:{id:'proposal',status:'pending'}}),
    ...Array.from({length:45},(_,i)=>tool('tie-'+i,50,{kind:i%3?'tool':'approval'})),
    tool('decision',51,{operation:'document_proposal_decide',proposalId:'old-proposal'}),
    tool('unbound',52,{operation:'project_handoff',projectId:undefined,status:'pending'}),
    ...Array.from({length:60},(_,i)=>tool('foreign-'+i,100+i,{projectId:'b',requestId:'chat',status:'running',
      ...[{operation:'project_handoff'},{operation:'project_edition'},{operation:'project_experiment'},{sourceEdition:{}},
        {artifact:{sourceEdition:{}}},{operation:'document_proposal_decide',proposalId:'old-proposal'},{proposal:{id:'old-proposal'}}][i%7]})),
  ];
  const {ops,state,legacy,controls}=fixture(t,records);
  const read=controls(ops),reference=controls(legacy);
  const first=await read('/snapshot',{projectId:'a'});
  assert.deepEqual(first.messages.map(r=>r.id),['chat','notice']);
  const ids=first.approvals.map(r=>r.id);
  assert.equal(first.approvals.find(r=>r.id==='old').proposal.undoAvailable,true);
  assert.equal(ids.length,new Set(ids).size);
  for(const id of ['decision','old','linked','linked-notice','shared','manual','applying','proposal','conflict'])assert.ok(ids.includes(id),id);
  assert.ok(!ids.includes('expired')&&!ids.includes('unbound')&&!ids.some(id=>id.startsWith('foreign-')));
  assert.deepEqual(ids.slice(0,3),['decision','tie-42','tie-39']);
  for(const focus of ['work','daily'])for(const projectId of ['a','b']){
    Object.assign(state,{focus,projectId});
    for(const body of [{},{projectId:'a',includeProjectEntries:true},{projectId:'b'},{projectId:null},{unclassified:true}]){
      assert.deepEqual(await read('/snapshot',body),await reference('/snapshot',body));
      assert.deepEqual(await controls(ops,null)('/snapshot',body),await controls(legacy,null)('/snapshot',body));
    }
  }
  assert.ok((await read('/operations',{})).length>30);
  Object.assign(state,{focus:'work',projectId:'a'});
  ops.put(tool('shared',4,{projectId:'b'}));
  assert.ok(!(await read('/snapshot',{})).approvals.some(r=>r.id==='shared'));
  ops.put(tool('undated',undefined,{kind:'approval'}));
  assert.deepEqual(await read('/snapshot',{}),await reference('/snapshot',{}));
});

function traceReads(ops){
  const reads=[],prepare=ops.db.prepare.bind(ops.db);
  ops.list=()=>assert.fail('unexpected full history read');
  ops.db.prepare=sql=>{
    const statement=prepare(sql),all=statement.all.bind(statement);
    statement.all=(...args)=>{
      const rows=all(...args);
      reads.push({count:rows.length,plan:prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(r=>r.detail).join('\n')});
      return rows;
    };
    return statement;
  };
  return reads;
}

test('a sparse project page and its linked operations use bounded index reads independent of history length',async t=>{
  const records=[];
  for(let i=0;i<1200;i++){
    const projectId=i<100?'a':'b';
    records.push(request('r'+i,i,{projectId}),tool('op'+i,i,{projectId,requestId:'r'+i}));
  }
  records.push(request('entry',99,{projectId:null,entryProject:{focus:'work',projectId:'a'}}));
  const {ops,controls}=fixture(t,records),read=controls(ops);
  const reads=traceReads(ops);
  const result=await read('/snapshot',{projectId:'a',limit:60,includeProjectEntries:true});
  assert.equal(result.hasMore,true);
  assert.equal(result.messages.length,60);
  assert.deepEqual(result.messages.slice(-2).map(m=>m.id),['r99','entry']);
  assert.equal(result.approvals.length,89); // 30 recent shared operations and 59 linked ones.
  assert.deepEqual(reads.map(r=>r.count),[61,89]);
  const plans=reads.map(r=>r.plan).join('\n');
  for(const index of ['records_conversation_project','records_conversation_entry','operation_recent','operation_request','operation_outstanding','operation_proposal']){
    assert.match(plans,new RegExp('SEARCH records USING .*INDEX '+index));
  }
  assert.doesNotMatch(plans,/SCAN records\b/);
});

test('routing pages by descending rowid past legacy failures, stops after four valid turns and preserves replies',t=>{
  const records=Array.from({length:500},(_,i)=>request('old'+i,1000+i));
  const failure={focus:'clarify',projectId:null,reason:'route_timeout',question:'话题识别暂时超时，当前项目保持不变，请稍后重试。'};
  records.push(request('one',12),request('two',3),request('three',2,{binding:{focus:'clarify'},reply:'x'.repeat(800),routing:{...failure,failure:null}}));
  for(let i=0;i<18;i++)records.push(request('failed'+i,i,{routing:failure}));
  records.push(request('four',1),request('panel',20,{source:'project-panel'}),request('waiting',22,{status:'waiting_network'}));
  const {ops,projects,store,legacy}=fixture(t,records);
  const expected=new ProjectService({ops:legacy,store}).recent();
  const reads=traceReads(ops);
  assert.deepEqual(projects.recent(),expected);
  assert.deepEqual(expected.map(r=>r.text),['one','two','three','x'.repeat(600),'four']);
  assert.deepEqual(reads.map(r=>r.count),[8,8,8]);
  assert.ok(reads.every(r=>r.plan.includes('records_routing_requests')));
  reads.length=0;
  for(let i=0;i<4;i++)ops.put(request('fresh'+i,0));
  assert.deepEqual(projects.recent().map(r=>r.text),['fresh0','fresh1','fresh2','fresh3']);
  assert.deepEqual(reads.map(r=>r.count),[8]);
});

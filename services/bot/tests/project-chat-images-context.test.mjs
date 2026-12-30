import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createControls} from '../controls.mjs';
import {initChatImages} from '../projects/chat-images.mjs';
import {projectImageContext,projectHistoricalChatImages} from '../projects/chat-image-context.mjs';

function fixture(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE records(id TEXT PRIMARY KEY,kind TEXT,body TEXT)');
  initChatImages(db);
  const put=r=>db.prepare('INSERT OR REPLACE INTO records VALUES (?,?,?)').run(r.id,r.kind,JSON.stringify(r));
  const ops={db,request:id=>JSON.parse(db.prepare("SELECT body FROM records WHERE id=? AND kind='request'").get(id).body)};
  const projectId='alpha',binding={focus:'work',projectId,cwd:'tmp/project'};
  const turn={kind:'request',id:'first',source:'web',sessionId:'s',projectId,binding,status:'completed',input:'帮我把角色换成射箭动作'};
  const record={...turn,id:'new',input:'按建议生成',status:'running'};
  const current={binding,sessionId:'s'};
  function image(n){
    const sha256=n.repeat(64),id='img-'+sha256;
    db.prepare('INSERT INTO project_chat_image VALUES (?,?,?,?,?,?,?,?)')
      .run(id,projectId,'secret.png','image/png',1,sha256,Buffer.from('not model input'),0);
    return {id,projectId,sha256,name:'secret.png',width:567,height:800};
  }
  const refs=[image('a'),image('b')];
  const tool={kind:'tool',operation:'image_generate',status:'awaiting_confirmation',id:'draft',requestId:turn.id,
    projectId,workspace:binding.cwd,imagePlan:{draft:true,text:turn.input,method:'redraw',size:'960x1280',frame:'3:4',quality:'1K',
      planRevision:'no-revision',prompts:['must not appear'],refs:[refs[1],refs[0]]}};
  const index=(request={},active={})=>projectImageContext(ops,{...record,...request},{...current,...active});
  return {put,turn,tool,refs,index};
}

test('same session image proposals preserve user action, ordered source identity and chosen size without pixels or account data',t=>{
  const {put,turn,tool,refs,index}=fixture(t);
  put({...turn,images:refs});
  put(tool);
  const value=index({images:[refs[1]]}),[draft]=value.drafts;
  assert.deepEqual(draft.refs.map(r=>r.sourceId),[refs[1].id,refs[0].id]);
  assert.equal(draft.refs[0].fingerprint,value.current[0].fingerprint);
  assert.equal(draft.refs[0].size,'567x800');
  assert.equal(draft.summary,turn.input);
  assert.equal(draft.size,'960x1280');
  assert.equal(draft.method,'redraw');
  assert.equal(draft.quality,'1K');
  put({...turn,id:'older',images:refs,sessionId:'elsewhere'});
  put({...tool,imagePlan:{...tool.imagePlan,refs:[{...refs[0],sourceRequestId:'older'}]}});
  assert.deepEqual(index().drafts[0].refs,[{position:1,missing:true}]);
  assert.doesNotMatch(JSON.stringify(value),/secret\.png|not model input|no-revision|must not appear|planRevision|tmp\/project/);
  put({...tool,imagePlan:{...tool.imagePlan,method:'choose'}});
  assert.match(index().drafts[0].next,/卡片选择/);
  put({...tool,imagePlan:{...tool.imagePlan,text:'token=private',refs:[{...refs[0],sha256:refs[1].sha256}]}});
  assert.deepEqual(index().drafts[0].refs,[{position:1,missing:true}]);
  assert.doesNotMatch(JSON.stringify(index()),/token=private/);
});

test('legacy preparation failure, superseded and revoked cards, missing sessions and restricted conversations',t=>{
  const {put,turn,tool,refs,index}=fixture(t);
  assert.equal(index(),undefined);
  put({...turn,images:refs});
  assert.deepEqual(index().previous[0].refs.map(r=>r.sourceId),refs.map(f=>f.id));
  put({...tool,status:'failed',phase:'preparing',imagePlan:undefined});
  assert.equal(index().drafts[0].status,'needs_review');
  for(const patch of [{status:'cancelled'},{status:'completed'},{imagePlan:{...tool.imagePlan,revoked:true}},
    {supersededBy:'new'},{generation:{taskId:'pending'}},{artifact:{path:'done.png'}}]){
    put({...tool,...patch});assert.equal(index(),undefined);
  }
  put(tool);
  for(const patch of [{sessionId:'prior'},{sessionId:undefined},{projectId:'other'},{shortVideoRef:{}},{source:'supervisor'},
    {status:'cancelled'},{binding:{...turn.binding,cwd:'changed'}},{deliveryRef:{}},{computerOnly:true},{networkResume:true}]){
    put({...turn,images:refs,...patch});assert.equal(index(),undefined);
  }
  put({...turn,images:refs});
  for(const patch of [{sessionId:'other'},{sessionId:undefined},{execution:{detached:true}},{projectChanged:true},
    {cancelled:true},{computerOnly:true},{networkResume:true},{videoDiscussion:true}])assert.equal(index({},patch),undefined);
  for(const patch of [{shortVideoRef:{}},{deliveryRef:{}},{filmShot:{}},{source:'background'},{continuationOf:'old'}])
    assert.equal(index(patch),undefined);
});

test('completed image context discloses only existence and dimensions in its own session',t=>{
  const {put,turn,tool,refs,index}=fixture(t);
  put({...turn,images:refs});
  put({...tool,status:'completed',artifact:{sha256:refs[0].sha256,path:'private.png'}});
  assert.deepEqual(index().latest,{completed:true,size:'960x1280'});
  assert.doesNotMatch(JSON.stringify(index()),/secret|private|射箭|must not appear|img-|no-revision/);
  for(const patch of [{sessionId:'other'},{status:'cancelled'},{filmShot:'private'}]){
    put({...turn,...patch,images:refs});
    assert.equal(index(),undefined);
  }
});

test('model projection strips prior user photos and expired proposals without rewriting the stored turn',()=>{
  const turn={id:'current',binding:{focus:'work'},projectId:'p'};
  const content=[{type:'text',text:'request'},{type:'text',text:'参考图 1 · secret.png'},
    {type:'image',attachment:{id:'stored'}},{type:'text',text:'{"kind":"project_image_context","old":"private"}'}];
  const message={role:'user',source:{rpcId:'old'},content};
  const options={messages:[message,{...message,source:{rpcId:'current'}},{role:'assistant',content}]};
  const projected=projectHistoricalChatImages(options,turn);
  assert.doesNotMatch(JSON.stringify(projected.messages[0]),/stored|private|secret/);
  assert.strictEqual(projected.messages[1].content,content);
  assert.strictEqual(projected.messages[2].content,content);
  assert.equal(message.content.length,4);
  assert.strictEqual(projectHistoricalChatImages(options,{}),options);
});

test('discarding a continuation also retires its earlier attachment-only turn',t=>{
  const {put,turn,tool,refs,index}=fixture(t);
  put({...turn,images:refs});put({...turn,id:'follow-up'});
  put({...tool,status:'cancelled',requestId:'follow-up',imagePlan:{revoked:true,
    refs:refs.map(f=>({...f,sourceRequestId:turn.id}))}});
  assert.equal(index(),undefined);
});

test('opt-in upload scope is web only and changes with account, session and project',async()=>{
  let accountLabel='user-private-1',sessionId='session1';
  const projects={store:{get:id=>({id,status:'active',workspace:'private-path'})},sessions:{scopeOf:()=>({sessionId})},detail:id=>({id})};
  const modelSettings=async()=>({activeProvider:'chatgpt',providers:[{id:'chatgpt',connected:true,accountLabel}]});
  const handle=createControls({projects,modelSettings});
  const scope=async(projectId='p')=>(await handle('/project-detail',{projectId,uploadDraft:true},true)).uploadScope;
  assert.deepEqual(await handle('/project-detail',{projectId:'p',uploadDraft:true}),{id:'p'});
  const first=await scope();
  assert.match(first,/^[0-9a-f]{64}$/);
  assert.equal(first,await scope());
  assert.notEqual(first,await scope('other'));
  accountLabel='user-private-2';
  assert.notEqual(first,await scope());
  accountLabel='user-private-1';sessionId='session2';
  assert.notEqual(first,await scope());
  sessionId=undefined;assert.equal(await scope(),undefined);
});

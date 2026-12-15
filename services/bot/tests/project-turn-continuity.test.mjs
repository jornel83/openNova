import assert from 'node:assert/strict';
import test from 'node:test';
import {workTurnContinuity} from '../projects/turn-continuity.mjs';

const record={id:'requestA',projectId:'A',input:'比较我的截图'};
const scope={focus:'work',projectId:'A'},active={id:record.id,binding:scope,projectId:'A'};
const handoff={kind:'bot',role:'handoff',form:'relay',exchangeId:'native-exchange',handoff:true,resume:true};
const original=['模板','成片'].map(name=>({type:'image',attachment:{name,attachmentId:name}}));
const options={sessionId:'s2',messages:[{role:'user',source:handoff,content:[{type:'text',text:'[Handoff · part 20]'}]},
  {role:'assistant',content:[]},{role:'tool',content:[]}]};
function prepare() {
  const turn=workTurnContinuity(record,'s1');
  const emit=(id,type,data={},previous)=>turn.observe(id,{type,data},previous);
  emit('s1','user/message',{source:{kind:'user',rpcId:record.id},content:original});
  return {turn,emit};
}
test('native hard handoff keeps the live request, image order and bounded separate tool evidence',()=>{
  const {turn,emit}=prepare();
  for(let i=0;i<35;i++){
    emit('s1','tool/call',{name:'read',callId:'c'+i,arguments:{path:'shot'+i}});
    emit('s1','tool/result',{message:{toolCallId:'c'+i,content:[{type:'text',text:'returned data '.repeat(160)}],isError:false}});
  }
  emit('s1','tool/call',{name:'edit',callId:'changed',arguments:{path:'saved'}});
  emit('s1','tool/result',{message:{toolCallId:'changed',content:[{type:'text',text:'do not project arbitrary mutation payload'}]}});
  emit('s1','turn/end',{reason:{kind:'blocked'}});
  emit('s2','user/message',{source:handoff},'s1');
  const projected=turn.project(options,active,scope);
  assert.deepEqual(projected.messages.map(m=>m.role),['user','user','user','assistant','tool']);
  const [,evidence,request]=projected.messages;
  assert.deepEqual(request.content.filter(b=>b.type==='image'),original);
  assert.equal(request.content[0].text,record.input);
  const {receipts}=JSON.parse(evidence.content[0].text);
  assert.equal(receipts.length,20);
  assert.equal(receipts[0].excerpt.length,600);
  assert.deepEqual(receipts.at(-1),{tool:'edit',status:'returned',target:'saved'});
  for(const other of [{...active,id:'later'},{...active,projectId:'B'},{...active,cancelled:true}])
    assert.equal(turn.project(options,other,scope),options);
  assert.equal(turn.project(options,active,{...scope,projectId:'B'}),options);
  assert.equal(turn.project({...options,purpose:'compaction'},active,scope).messages,options.messages);
  assert.equal(options.messages.length,3);
  emit('s2','turn/end',{reason:{kind:'stop'}});
  assert.equal(turn.project(options,active,scope),options);
});

test('an idle turn, unmatched part, stale request or plain message never restores the previous images',()=>{
  for(const [reason,source,previous] of [
    ['stop',handoff,'s1'],['blocked',handoff,'other'],['blocked',{...handoff,rpcId:'stale'},'s1'],
    ['blocked',{...handoff,resume:false},'s1'],['blocked',{kind:'user',rpcId:record.id},'s1'],
  ]){
    const {turn,emit}=prepare();
    emit('s1','turn/end',{reason:{kind:reason}});
    emit('s2','user/message',{source},previous);
    assert.equal(turn.project(options,active,scope),options);
  }
});

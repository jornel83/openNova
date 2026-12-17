import test from 'node:test';
import assert from 'node:assert/strict';
import {restoreRecastDiagnostics} from '../recast-diagnostics.mjs';

const original={id:'failed-read',kind:'request',status:'failed',source:'web',sessionId:'s',projectId:'p',
  binding:{focus:'work',projectId:'p',sessionId:'s',projectContext:{project:{id:'p',sceneId:'film',recastMode:'fixed-template'}}},
  diagnostic:{stage:'conversation',modelStep:1,code:'unsupported_tools'},updatedAt:123};
const error={message:'unsupported_tools',code:'unsupported_tools'};
function turn(id='failed-read'){
  return [
    {type:'user/message',data:{source:{kind:'user',rpcId:id}}},
    {type:'user/message',data:{source:{kind:'runtime-context'}}},
    {type:'user/message',data:{source:{kind:'skill-catalog'}}},
    {type:'request/header',data:{header:{tools:[{name:'recast_plan'},{name:'recast_first_frame'},{name:'document_read'}]}}},
    {type:'assistant/attempt',data:{turn:1,step:1,stream:[{chunk:{reason:{kind:'error',failure:error}}}]}},
    {type:'turn/end',data:{turn:1,reason:{kind:'error',error}}},
  ];
}

test('legacy diagnosis is scoped, additive, idempotent and never resubmits a request',async()=>{
  let row=structuredClone(original),writes=0,reads=0;
  const ops={list:()=>[row],put:value=>{row=value;writes++;}};
  const read=async id=>{reads++;assert.equal(id,'s');return [...turn('earlier'),...turn(),...turn('later')];};
  await restoreRecastDiagnostics(ops,read);
  await restoreRecastDiagnostics(ops,read);
  assert.deepEqual(row,{...original,toolDiagnostic:{missingTools:['recast_first_frame','recast_plan']}});
  assert.equal(writes,1);assert.equal(reads,1);
});

test('unrelated, deferred, ambiguous or incomplete turns cannot supply a missing-tool diagnosis',async()=>{
  for(const modify of [
    (r,e)=>{r.binding.sessionId='other';},(r,e)=>{r.projectId='other';},
    (r,e)=>{r.binding.projectContext.project.sceneId='social';},(r,e)=>{r.diagnostic.modelStep=2;},
    (r,e)=>{r.diagnostic.missingTools=[];},(r,e)=>{e[0].data.source.rpcId='other';},
    (r,e)=>{e[3].data.header.tools.shift();},(r,e)=>{e[3].data.header.tools.push({name:'private'});},
    (r,e)=>{e[3].data.header.tools[0].deferLoading=true;},(r,e)=>{e[5].data.turn++;},
    (r,e)=>{e.splice(4,0,{type:'tool/call'});},(r,e)=>{e.splice(4,0,{type:'turn/start'});},
    (r,e)=>{e.splice(4,0,e[3]);},(r,e)=>{e.pop();},(r,e)=>{e[3]=null;},
  ]){
    const row=structuredClone(original),events=turn();
    modify(row,events);
    await restoreRecastDiagnostics({list:()=>[row],put:()=>assert.fail('unexpected write')},
      async()=>[...events,...turn('next')]);
  }
  await restoreRecastDiagnostics({list:()=>[original],put:()=>assert.fail('absent session')},async()=>{throw Error('removed');});
});

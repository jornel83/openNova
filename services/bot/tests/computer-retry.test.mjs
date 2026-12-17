import test from 'node:test';
import assert from 'node:assert/strict';
import {computerRetryOffer,createComputerRetry} from '../desktop/computer-retry.mjs';

const scope={projectId:'example',focus:'work',revision:2};
const ref={id:'compatible',model:'test',endpointKey:'fixture'};
const timeout={id:'read',kind:'request',source:'web',status:'cancelled',projectScoped:true,
  tool:'computer_use',computerOnly:true,computerModelRef:ref,foregroundProvider:ref.id,
  input:'请查看示例窗口',entryProject:scope,projectId:scope.projectId,sessionId:'s',
  binding:{...scope,sessionId:'s'},computerOutcome:{status:'not_executed',reason:'timeout'}};

function fixture({record=timeout,state=scope,reason=()=>null,model=ref,review=false,requests={}}={}){
  const projects={state:()=>state,networkResumeReason:reason};
  const retry=createComputerRetry({ops:{request:()=>record},projects,requests:{submit:assert.fail,...requests},
    models:{activeRef:()=>model},computerUse:{hasReview:()=>review}});
  return {offer:computerRetryOffer([record],projects),submit:()=>retry({id:record.id})};
}

test('a timeout offer requires host evidence for the original plain-text computer request in its project and session',()=>{
  assert.equal(fixture().offer,timeout.id);
  for(const patch of [
    {source:'text'},{status:'failed'},{computerOnly:false},{tool:'other'},{input:'  '},{input:[{text:'task'}]},
    {images:[{id:'image'}]},{deliveryRef:{}},{filmShot:{}},{continuationOf:'older'},{networkWait:{}},
    {entryProject:{...scope,projectId:'elsewhere'}},{binding:{...scope,sessionId:'other'}},
    {computerModelRef:undefined},{foregroundProvider:'changed'},{computerModelRef:{...ref,endpointKey:undefined}},
    {computerOutcome:undefined,text:'确认超时'},{computerOutcome:{status:'not_executed',reason:'denied'}},
    {computerOutcome:{status:'uncertain',reason:'timeout'}},{computerReceipts:['read']},{computerSummary:{}},
  ]){
    const {offer,submit}=fixture({record:{...timeout,...patch}});
    assert.equal(offer,undefined,JSON.stringify(patch));
    assert.throws(submit,/computer_retry_unavailable/);
  }
  for(const change of [{state:{...scope,projectId:'elsewhere'}},{state:{...scope,focus:'daily'}},
    {reason:()=> 'stale'},{reason:()=>{throw Error('missing workspace');}}]){
    const {offer,submit}=fixture(change);
    assert.equal(offer,undefined);
    assert.throws(submit,/computer_retry_unavailable/);
  }
});

test('submission rechecks the exact model destination, unresolved writes and competing foreground work',()=>{
  for(const key of ['id','model','endpointKey']){
    assert.throws(fixture({model:{...ref,[key]:'changed'}}).submit,/computer_retry_model_changed/);
  }
  assert.throws(fixture({review:true}).submit,/computer_retry_unavailable/);
  for(const requests of [{active:{id:'another'}},{mutation:true}])assert.throws(fixture({requests}).submit,/bot_busy/);
});

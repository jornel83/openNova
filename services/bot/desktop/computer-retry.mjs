import {createHash} from 'node:crypto';

// A timeout on the first read has no receipts. A later approval timeout,
// uncertain dispatch, rejection or a model's account of a timeout never qualifies.
function firstReadTimeout(record){
  const ref=record?.computerModelRef;
  return record?.kind==='request'&&record.source==='web'&&record.computerOnly===true&&
    record.status==='cancelled'&&record.tool==='computer_use'&&
    record.computerOutcome?.status==='not_executed'&&record.computerOutcome.reason==='timeout'&&
    !record.computerReceipts&&!record.computerSummary&&!record.continuationOf&&
    !record.images&&!record.assets&&!record.deliveryRef&&!record.filmShot&&!record.networkWait&&
    typeof record.input==='string'&&record.input.trim()&&record.projectId&&
    record.entryProject?.focus==='work'&&record.entryProject.projectId===record.projectId&&
    record.binding?.focus==='work'&&record.binding.projectId===record.projectId&&
    record.sessionId&&record.sessionId===record.binding.sessionId&&
    ref?.id&&ref.id===record.foregroundProvider&&ref.model&&!!ref.endpointKey;
}

// Reuse the project service's latest-request, session and workspace checks
// without invoking network recovery or resuming the interrupted turn.
function eligible(record,projects,scope){
  if(!firstReadTimeout(record)||scope?.focus!=='work'||scope.projectId!==record.projectId)return false;
  try{return projects.networkResumeReason(record)===null;}
  catch{return false;} // The workspace may have disappeared since selection.
}

// Both conversation windows receive the same transient offer. Never persist it
// or infer eligibility from the last message in a paged or filtered transcript.
export function computerRetryOffer(messages,projects){
  const scope=projects?.state();
  if(scope?.focus!=='work')return;
  const row=messages.findLast(r=>r.kind==='request'&&r.source!=='project-panel'&&r.projectId===scope.projectId);
  if(eligible(row,projects,scope))return row.id;
}

export function createComputerRetry({ops,projects,requests,models,computerUse}){
  return body=>{
    if(typeof body?.id!=='string'||!body.id||Object.keys(body).length!==1)throw Error('computer_retry_unavailable');
    if(requests.active||requests.mutation)throw Error('bot_busy');
    let original;
    try{original=ops.request(body.id);}catch{throw Error('computer_retry_unavailable');}
    const state=projects.state();
    if(!eligible(original,projects,state)||computerUse.hasReview())throw Error('computer_retry_unavailable');
    const ref=original.computerModelRef,active=models.activeRef();
    if(ref.id!==active.id||ref.model!==active.model||ref.endpointKey!==active.endpointKey)
      throw Error('computer_retry_model_changed');
    // Synchronous foreground admission. The host enforces computer-only mode
    // before journaling. A new request never inherits a run, observation or grant.
    const id='computer-retry-'+createHash('sha256').update(original.id).digest('hex');
    const admitted=requests.submit(id,original.input,'web',{
      expectedProject:state,projectScoped:true,computerRetryOf:original.id,
    },true);
    if(admitted.duplicate)throw Error('computer_retry_unavailable');
    return {id};
  };
}

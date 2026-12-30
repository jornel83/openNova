import {hasSparkImageJob,sparkTransferFault} from './providers.mjs';

const limit=3;
const temporary=code=>sparkTransferFault(code)||code==='spark_image_status_unavailable';
export const downloadQueryFault=(status,code)=>status==='pending'&&
  (code==='spark_image_status_unavailable'||code==='spark_api_unavailable');

// A normal recover-only invocation may complete an interrupted upload/PUT.
// A download must already own a submitted job. Check at scheduling time and
// again at the process boundary, before opening the credential channel.
export function verifyDownloadJournal(saved,envelope,taskId,automatic=false){
  const {binding,operationId,sparkSeed}=envelope.context,args=envelope.arguments,g=saved?.generation;
  if(!hasSparkImageJob(g)||g.taskId!==taskId||saved.operationId!==operationId||saved.tool!==envelope.tool||
     saved.binding?.projectId!==binding.projectId||saved.binding?.requestId!==binding.requestId||
     g.model!==args.model||g.remoteCalls!==1||saved.sparkSeries||
     g.mode!==args.mode||g.size!==args.size||g.seed!==sparkSeed||
     (g.samplingSize!==undefined&&g.samplingSize!==args.size)||
     !['awaiting_provider','receiving','delivering','committed','unknown'].includes(saved.stage))
    throw Error('spark_image_receipt_mismatch');
  // The journal can be newer than the UI after a crash. Do not retry a
  // later permanent error merely because the last displayed one was transient.
  if(automatic&&(!['pending','running','completed'].includes(saved.status)||
     (!['downloading','succeeded'].includes(g.status)&&!downloadQueryFault(g.status,saved.error?.code))||
     saved.error&&!temporary(saved.error.code)))
    throw Error(saved.error?.code??'spark_image_receipt_mismatch');
}

// Only a validated provider receipt can create a retry budget. Neither stderr
// progress nor a transport error (which may also happen on upload) suffices.
export function downloadReceipt(row){
  return hasSparkImageJob(row.generation)&&row.generation.status==='downloading'&&
    (row.generation.remoteCalls===undefined||row.generation.remoteCalls===1);
}

export function bindDownload(row,fingerprint,code){
  if(!row.downloadRetry){
    if(!downloadReceipt(row))throw Error('invalid_image_executor_receipt');
    row.downloadRetry={taskId:row.generation.taskId,fingerprint,attempt:0};
  }
  const retry=row.downloadRetry;
  if(!hasSparkImageJob(row.generation)||retry.taskId!==row.generation.taskId||retry.fingerprint!==fingerprint||
      !Number.isInteger(retry.attempt)||retry.attempt<0||retry.attempt>limit)
    throw Error('spark_image_receipt_mismatch');
  if(code!==undefined)retry.reason=code;
  return retry;
}

export function retryableDownload({attempt,reason,manual}){
  return !manual&&attempt<limit&&temporary(reason);
}

export function showDownload(row,state,reason){
  const {imagePlan:plan,downloadRetry:retry}=row;
  const {downloadedBytes,totalBytes}=plan.download??{};
  plan.download={state,attempt:(retry?.attempt??0)+(state==='retrying'?1:0),downloadedBytes,totalBytes,reason};
  plan.canRecover=state==='manual'&&reason!=='spark_api_expired';
  if(state==='manual'){
    if(retry)retry.manual=true;
    row.error=reason;
  }else{
    delete row.error;
    delete row.finishedAt;
  }
}

// Each subprocess gets its own observer. Keep only bounded, displayable
// counters, including the offset the downloader actually resumed from.
export function observeDownload(row,save){
  let live=true,next=0;
  function progress(phase,value){
    if(!live||phase!=='downloading'||!value)return;
    const {downloadedBytes,totalBytes,bytesPerSecond}=value;
    if(![downloadedBytes,totalBytes,bytesPerSecond].every(n=>Number.isSafeInteger(n)&&n>=0)||
       totalBytes&&downloadedBytes>totalBytes)return;
    const now=Date.now();
    if(now<next&&(!totalBytes||downloadedBytes!==totalBytes))return;
    next=now+350;
    save({state:'downloading',attempt:row.downloadRetry?.attempt??0,downloadedBytes,totalBytes,bytesPerSecond});
  }
  return {progress,close(){live=false;}};
}

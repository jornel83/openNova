// A refusal is a create-POST outcome, not a provider job status. Never infer it
// from free-text errors or from project-side task.json alone.
const code='InputImageSensitiveContentDetected.PrivacyInformation';
export function arkSubmissionRejection(result,record){
  const proof=result?.submission_rejection;
  if(record.provider!=='ark'||record.remoteTaskId||result?.task_id!=null||result?.status!=='failed'||
      result.output_dir!==record.outputDir||typeof result.error!=='string'||!result.error.trim()||
      proof?.provider!=='ark'||proof.http_status!==400||proof.code!==code)return;
  return {provider:'ark',http_status:400,code};
}

// Old bundled CLI serialized Ark's structured HTTP error as a Python dict.
// Match only the known legacy receipt format, including the provider request ID
// (not a task ID). The caller must independently bind this to a host action.
export function legacyArkRejection(error){
  if(typeof error!=='string')return;
  const match=/^HTTP 400: \{'code': 'InputImageSensitiveContentDetected\.PrivacyInformation', 'message': "The request failed because the input image '(content\[\d+\])' may contain real person\. Request id: ([0-9a-f]{16,100})", 'param': '\1', 'type': 'BadRequest'\}$/.exec(error);
  if(match)return {provider:'ark',http_status:400,code,providerRequestId:match[2],input:match[1]};
}

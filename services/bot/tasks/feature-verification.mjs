/** Re-run the trusted verifier on an unchanged task patch without an editing session. */
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {featureCommand} from '../team/feature-evidence.mjs';
import {readJson,saveJson} from './agent-files.mjs';
import {runTaskCommand} from './agent-plugin.mjs';
import {developing} from './self-development.mjs';

process.umask(0o077);
const spec=readJson(process.argv[2]),workspace=readJson(join(spec.agentHome,'workspace.json'));
const {taskId,runId,runDir,featureVerification}=spec;
const signal=new AbortController();
for(const name of ['SIGTERM','SIGINT'])process.on(name,()=>signal.abort());
const step={id:randomUUID(),taskId,runId,tool:'task_command',initiatedBy:'host',status:'running',
  arguments:{command:featureCommand,timeoutMs:600000},createdAt:Date.now()};
const path=join(runDir,'steps',step.id+'.json');
let error;
try{
  if(!developing(spec)||!featureVerification?.patchSha256||workspace.source!==spec.candidateReview.source||
    (workspace.assignmentVersion??1)!==(spec.assignmentVersion??1))throw Error('self_development_verification_unavailable');
  saveJson(path,step);
  const result=await runTaskCommand({...spec,workspace:workspace.path},{id:step.id,step,signal:signal.signal},step.arguments,new Set());
  const {status,exitCode,cleanupConfirmed,logPath,output}=result;
  Object.assign(step,{status,exitCode,cleanupConfirmed,logPath,output});
  if(status!=='completed'||exitCode!==0||step.candidatePatchSha256!==featureVerification.patchSha256)
    throw Error('self_development_verification_failed');
}catch(e){
  error=e.message;process.exitCode=1;
  if(step.status==='running')step.status=signal.signal.aborted?'interrupted':'failed';
}
saveJson(path,{...step,finishedAt:Date.now(),error});
saveJson(join(runDir,'agent-result.json'),{taskId,runId,workspace,status:error?'failed':'completed',error,
  text:error?'宿主复验未通过，请核对验证日志。':'宿主已重新验证原补丁，工作台构建、新增测试和回归通过。未调用开发模型或修改源码。',
  featureVerification});

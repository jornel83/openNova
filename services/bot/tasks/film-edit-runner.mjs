// The host resolves the immutable run plan. This process only asks the scoped
// bridge to execute it and persists a normal worker result for crash recovery.
import {readFileSync} from 'node:fs';
import {request} from 'node:http';
import {once} from 'node:events';
import {join} from 'node:path';
import {saveJson} from './agent-files.mjs';

const spec=JSON.parse(readFileSync(process.argv[2],'utf8'));
const {taskId,runId,assignmentVersion,runDir,bridge,recastGeneration}=spec;
let result;
try{
  // The supervising worker enforces the task's own deadline. A long local
  // render can legitimately stay silent until the output has been probed.
  const route=recastGeneration?'/task-runtime/recast-generate':'/task-runtime/film-edit';
  const req=request(bridge.url+route,{method:'POST',
    headers:{Authorization:'Bearer '+readFileSync(bridge.tokenPath,'utf8').trim(),'Content-Type':'application/json'}});
  const ready=once(req,'response');
  req.end(JSON.stringify({taskId,runId,assignmentVersion}));
  const [response]=await ready;
  const chunks=[];
  for await(const chunk of response)chunks.push(chunk);
  const receipt=JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if(response.statusCode!==200)throw Error(receipt.error||'film_production_receipt_invalid');
  if(recastGeneration){
    if(receipt.waitingForVideo)result={status:'waiting_event',text:'后台继续跟进已提交的镜头。',
      awaiting:{kind:'video',videoRecordId:receipt.videoRecordId,task_id:receipt.task_id,output_dir:receipt.output_dir}};
    else if(receipt.status==='completed')result={status:'completed',text:receipt.retakenShot?
      receipt.retakenShot+' 新样片已生成，原成片已保留。核对后可在制作进度中另存新版成片。':'已收齐本版动态镜头。'};
    else if(receipt.status==='failed'&&receipt.failureMessage){
      result={status:'failed',error:receipt.error,text:receipt.failureMessage};
      process.exitCode=1;
    }else throw Error(receipt.error||'film_production_receipt_invalid');
  }else{
    if(receipt.status!=='completed'||!receipt.filmExport?.withinTarget)throw Error(receipt.error||'film_export_receipt_invalid');
    result={status:'completed',text:'本地剪辑已完成，成片已导出并通过规格核对。'};
  }
}catch(error){
  result={status:'failed',error:error.message,text:(recastGeneration?'本轮镜头生成未完成。':'本地合成未完成。')+error.message};
  process.exitCode=1;
}
saveJson(join(runDir,'agent-result.json'),{taskId,runId,...result});
console.log(result.text);

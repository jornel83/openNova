/** A projection check owns only a private Git index, never the task database. */
import {parentPort,workerData} from 'node:worker_threads';
import {candidateIndexClean,candidatePatch} from './candidate-patch.mjs';

const {workspace,index}=workerData;
if(index&&candidateIndexClean(workspace,index)){
  parentPort.postMessage({clean:true});
}else{
  const result=candidatePatch(workspace,{keepIndex:true});
  parentPort.postMessage({sha256:result.sha256,index:result.index.length<=4*1024*1024?result.index:undefined});
}

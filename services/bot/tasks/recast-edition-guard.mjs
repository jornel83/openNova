import {setTimeout as delay} from 'node:timers/promises';
import {readSparkImageMemory} from '../images/spark-memory.mjs';

// These are admission checks only. Spark still owns exclusivity, the startup
// floor and the in-flight memory protection for each actual job.
const minimumKiB=106*1024*1024;
const transientVision=new Set(['agent_timeout','connection_error','network_error','server_error','model_service_unavailable']);

function ready(sample){
  const {availableKiB,someAvg10,fullAvg10}=sample??{};
  if(!Number.isSafeInteger(availableKiB)||availableKiB<0||
    ![someAvg10,fullAvg10].every(n=>Number.isFinite(n)&&n>=0&&n<=100))
    throw Error('spark_image_memory_unavailable');
  return availableKiB>=minimumKiB && someAvg10<10 && fullAvg10<5;
}

// One budget for a single explicit edition shot, shared by vision and Spark.
// Never reconstruct an automatic retry on startup or from a stored error code.
export function editionGuard({home,check,signal,onProgress,waitMs,readNative,
  readMemory=readSparkImageMemory,sleep=delay,now=Date.now}){
  let retried=false;
  const deadline=now()+waitMs;
  function active(){
    signal?.throwIfAborted();
    check();
  }
  async function wait(ms){
    await sleep(ms,undefined,{signal});
    active();
  }
  async function retry(retryReason){
    active();
    const ms=retryReason==='spark_image_memory_pressure'?60_000:5_000;
    const retryAt=now()+ms;
    if(retried||retryAt>=deadline)return false;
    retried=true;
    onProgress?.('retry_wait',{retryReason,retryAttempt:1,retryLimit:1,retryAt});
    await wait(ms);
    if(now()>=deadline)return false;
    onProgress?.('retrying');
    return true;
  }
  async function readVision(input){
    try{return await readNative(input);}
    catch(error){
      const code=error?.code??error?.message;
      if(!transientVision.has(code)||!await retry(code==='agent_timeout'?
        'recast_revision_vision_timeout':'recast_revision_vision_failed'))throw error;
      return readNative(input);
    }
  }
  async function beforeSubmit(snapshot){
    if(now()>=deadline)throw Error('recast_edition_frame_timeout');
    const until=Math.min(deadline,now()+120_000);
    for(;;){
      active();
      const timeoutMs=Math.min(12_000,until-now());
      if(timeoutMs<=0)throw Error('spark_image_memory_busy');
      onProgress?.('memory_check');
      let sample;
      try{sample=await readMemory({home,snapshot,signal,timeoutMs});}
      catch{
        active();
        throw Error('spark_image_memory_unavailable');
      }
      active();
      if(now()>=until)throw Error('spark_image_memory_busy');
      if(ready(sample))return;
      const retryAt=now()+15_000;
      if(retryAt>=until)throw Error('spark_image_memory_busy');
      onProgress?.('cooling',{retryAt});
      await wait(15_000);
    }
  }
  return {deadline,readVision,beforeSubmit,retry};
}

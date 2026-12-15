import {sparkErrors} from '../spark-messages.mjs';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';

// Read for each new submission. A running container and its polling requests
// keep the settings saved in their own submission receipt.
export function vedaMemoryGiB(env=process.env){
  let value=64;
  if(env.OPENNOVA_APP_DATA){
    try{value=JSON.parse(readFileSync(join(env.OPENNOVA_APP_DATA,'config','veda.json'),'utf8'))?.memoryGiB;}
    catch(error){if(error.code!=='ENOENT')throw Error('invalid_veda_memory');}
  }
  if(env.OPENNOVA_PACKAGED!=='1'&&env.OPENNOVA_VEDA_MEMORY_GIB!==undefined){
    if(!/^\d{2}$/.test(env.OPENNOVA_VEDA_MEMORY_GIB))throw Error('invalid_veda_memory');
    value=Number(env.OPENNOVA_VEDA_MEMORY_GIB);
  }
  if(!Number.isInteger(value)||value<48||value>80)throw Error('invalid_veda_memory');
  return value;
}

// Never expose subprocess output, URLs or provider payloads on workbench cards.
// Exit 137 alone is SIGKILL and cannot establish the cause of the kill.
export function vedaFailure(shotId,result,lastError){
  const limit=result?.memory_limit_gib,peak=result?.memory_peak_bytes;
  const code=result?.error_code,exit=result?.exit_code;
  const details={};
  if(Number.isSafeInteger(limit)&&limit>0&&limit<=1024)details.memoryLimitGiB=limit;
  if(Number.isSafeInteger(peak)&&peak>0)details.memoryPeakBytes=peak;
  if(Number.isSafeInteger(exit))details.exitCode=exit;
  if(code==='spark_veda_oom'||result?.oom_killed===true){
    const suffix=details.memoryLimitGiB?'（容器上限 '+limit+' GiB）':'';
    return {...details,failureCode:'spark_veda_oom',failureMessage:'Spark Veda 内存不足'+suffix+'，'+shotId+' 生成中断。'};
  }
  if(code==='spark_veda_killed'||exit===137||/^Spark Veda exited 137\b/.test(lastError??result?.error??'')){
    return {...details,exitCode:137,failureCode:'spark_veda_killed',
      failureMessage:shotId+' 生成中断，Spark Veda 进程被终止（退出码 137），可能是容器内存不足。'};
  }
  if(Object.hasOwn(sparkErrors,code))return {...details,failureCode:code,failureMessage:shotId+' '+sparkErrors[code]};
  if([lastError,result?.error].some(value=>typeof value==='string'&&value.startsWith('Spark has no accepted job for this ID.'))){
    return {...details,failureCode:'spark_veda_not_accepted',
      failureMessage:'Spark 未查到 '+shotId+' 的接单记录。请核对连接和原任务，确认没有正在生成的同一镜头后再重试。'};
  }
  return {...details,failureCode:'spark_veda_failed',failureMessage:shotId+' 在 Spark Veda 上生成失败'+
    (details.exitCode?'（退出码 '+details.exitCode+'）':'')+'，请查看原任务记录。'};
}

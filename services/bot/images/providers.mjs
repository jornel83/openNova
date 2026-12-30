export const sparkImageModel='minimax-h3-image';

// Re-authentication and throttling cannot be resolved by short polling.
export const sparkApiPaused=code=>typeof code==='string'&&code.startsWith('spark_api_')&&code!=='spark_api_unavailable';

// These codes describe a transport fault, not proof that a job succeeded.
// Callers must check the receipt before treating it as a download.
export const sparkTransferFault=code=>['spark_image_download_timeout','spark_image_connect_timeout',
  'spark_image_network_interrupted','spark_image_service_unavailable','spark_image_download_pending',
  'spark_api_unavailable'].includes(code);
export const sparkFollowFault=code=>sparkTransferFault(code)||
  code==='spark_image_status_unavailable'||code==='spark_image_submit_unconfirmed';

export function usesSparkImage(args){
  return args?.provider==='spark'||args?.model===sparkImageModel;
}

export function hasSparkImageJob(generation){
  return generation?.provider==='spark'&&generation.model===sparkImageModel&&
    typeof generation.taskId==='string'&&/^h3-image-[a-f0-9]{32}$/.test(generation.taskId);
}

/** Only these operations have a provider job that the host can follow. */
export function hasRemoteMediaJob(record,generation=record?.generation){
  if(record?.name==='image_generate')return hasSparkImageJob(generation);
  return record?.name==='gif_generate'&&typeof generation?.taskId==='string'&&/^[A-Za-z0-9_-]{1,200}$/.test(generation.taskId);
}

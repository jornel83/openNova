export const sparkErrors={
  spark_connection_timeout:'连接 Spark 超时。请检查网络和 Spark 在线状态后再试。',
  spark_connection_failed:'暂时无法连接 Spark。请检查本机和 Spark 的网络连接。',
  spark_auth_failed:'Spark SSH 身份验证失败。请检查授权和主机身份。',
  spark_invalid_host:'Spark 主机配置无效，请检查连接设置。',
  spark_invalid_response:'Spark 返回的回执无法识别，请先核对原任务。',
  spark_remote_error:'Spark 未能执行请求，请检查原任务记录。',
  spark_image_follow_interrupted:'连续多次未能取回 Spark 图片回执，已暂停查询。已保留原任务编号，重启后将继续核对。',
  spark_submit_unconfirmed:'Spark 是否已接单尚未确认，请核对原任务，避免重复生成。',
  spark_upload_interrupted:'首帧上传尚未确认。请检查 Spark 连接，再核对原任务。',
  spark_upload_conflict:'首帧或任务记录与原任务不符，已停止续传。请核对原始文件和 Spark 任务目录。',
  spark_upload_memory_changed:'Veda 内存上限已变化，请先恢复原任务的内存设置，再按原编号续传。',
};
export const sparkPhases={
  connecting:'正在连接 Spark',
  reconnecting1:'Spark 连接中断，正在重连（1/3）',
  reconnecting2:'Spark 连接中断，正在重连（2/3）',
  reconnecting3:'Spark 连接中断，正在重连（3/3）',
};

export function uploadLabel(shot){
  if(shot?.recoveryCode==='spark_upload_interrupted')return '首帧上传待确认';
  if(shot?.recoveryCode==='spark_upload_conflict')return '原任务核验未通过';
  if(shot?.recoveryCode==='spark_upload_memory_changed')return '内存设置待恢复';
  if(shot?.connection?.phase==='verifying')return '正在核验首帧';
  if(shot?.connection?.phase==='uploading'){
    const {uploadedBytes,totalBytes}=shot.connection;
    // Never round an unfinished upload up to 100%.
    const percent=uploadedBytes===totalBytes?100:Math.min(99,Math.round(uploadedBytes/totalBytes*100));
    return '正在上传首帧 '+percent+'%';
  }
}

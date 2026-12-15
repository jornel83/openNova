/** Only the native agent loop executes this provider-owned retry policy. */
export const MODEL_RETRY_POLICY=Object.freeze({
  mode:'normal',maxRetries:2,retryableCodes:Object.freeze([
    'model_service_unavailable','model_empty_response','model_stream_interrupted','model_connection_interrupted',
    'model_endpoint_timeout','model_first_response_timeout','model_stream_idle_timeout',
    'model_temporarily_overloaded','model_rate_limited','model_output_recovery_requested',
  ]),
  initialDelayMs:1000,maxDelayMs:120_000,jitterRatio:0.2,
});

export function modelRetryLabel(record){
  const r=record?.modelRetry;
  if(record?.status!=='running'||!['waiting','requesting'].includes(r?.status))return '';
  const step=Number.isSafeInteger(r.step)&&r.step>0?`第 ${r.step} 个模型步骤`:'当前模型步骤';
  if(r.diagnostic?.code==='model_output_recovery_requested')return `${step}达到输出上限，正在用已有资料生成简短回答…`;
  const reason={
    model_service_unavailable:'模型服务暂时不可用',
    model_empty_response:'模型返回了空回复',
    model_stream_interrupted:'模型回复中途停止',
    model_connection_interrupted:'连接模型服务时中断',
    model_endpoint_timeout:'等待模型回复超时',
    model_first_response_timeout:'等待模型首次输出超时',
    model_stream_idle_timeout:'模型输出长时间没有更新',
    model_temporarily_overloaded:'模型服务暂时不可用',
    model_rate_limited:'模型服务暂时限制请求频率',
  }[r.diagnostic?.code];
  return `${reason?reason+'，':''}正在自动重试${step}（${r.retry}/${r.maxRetries}）…`;
}

export const PROJECT_CONTINUATION_TEXT='请按上一轮的原始要求和授权范围继续。沿用已有工具结果，从尚未完成的步骤接着做。对于结果不确定的操作，先核对执行记录。';

export function canContinueProjectRequest(record, projectId) {
  if (!projectId || !record?.id || record.computerOnly === true || record.projectId !== projectId ||
      record.binding?.focus !== 'work' || record.status !== 'failed' ||
      (record.diagnostic?.stage && record.diagnostic.stage !== 'conversation')) return false;
  const code = record.diagnostic?.code ?? record.error;
  if (code === 'agent_timeout') return Boolean(record.sessionId) && ['idle','total'].includes(record.timeoutReason);
  return ['model_endpoint_timeout','model_stream_interrupted','model_connection_interrupted','model_service_unavailable',
    'model_first_response_timeout','model_stream_idle_timeout','model_temporarily_overloaded','model_rate_limited','model_network_unavailable'].includes(code) ||
    (code === 'model_endpoint_rejected' && [408,504].includes(record.diagnostic?.status));
}

/** Keep actionable SDK metadata; never forward arbitrary messages, stderr or tokens. */
import {NOVA_MODEL_NAME,NOVA_MODEL_UNAVAILABLE} from './model.mjs';
import {toolFailureFields,toolFailureHint} from './tool-diagnostic.mjs';
const authorizationCodes = new Set([
  'sign_in_required', 'chatgpt_authorization_required', 'invalid_grant',
  'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
  'refresh_token_invalidated', 'refresh_token_reused',
]);
const requestFormatCodes = new Set(['invalid_tool_result', 'invalid_replay', 'unsupported_content', 'unsupported_role']);
const outputFormatCodes = new Set(['duplicate_tool_call', 'unsupported_model_content', 'unsupported_model_output']);
const providerHints = {
  antigravity_cli_missing:'没有找到官方 Antigravity CLI。请安装 agy 后重试。',
  antigravity_account_required:'请在终端运行 agy，使用订阅 Google AI Pro 的个人账号登录。',
  antigravity_subscription_required:'无法确认 Antigravity 个人订阅通道。请在 agy 中检查登录账号和订阅状态。',
  antigravity_credits_enabled:'请在 Antigravity 设置中关闭 Use AI Credits，仅使用订阅额度。',
  antigravity_cli_failed:'Antigravity CLI 未完成任务。请在终端运行 agy 检查登录与服务状态。',
  antigravity_invalid_response:'Antigravity CLI 未返回完整的任务结果。',
  antigravity_tool_approval_required:'Gemini 请求使用需要批准的工具。OpenNova 的文字模式无法批准这次操作，因此本轮未完成。',
  antigravity_empty_response:'Antigravity 已结束本轮，但没有返回可显示的文字。',
  antigravity_invalid_request:'Antigravity 任务的内容、工作目录或接续会话无效。',
  antigravity_quota_exhausted:'Antigravity 订阅额度已用完，请等待额度刷新。',
  antigravity_location_unsupported:'Google Antigravity 暂不支持当前访问地区，未能生成回复。',
  antigravity_timeout:'Antigravity CLI 等待超时，请核对会话后重试。',
  antigravity_host_tools_unsupported:'此操作依赖 OpenNova 专用工具或任务预算，当前 Antigravity 模式无法执行。请手动选择支持该操作的模式。',
  computer_image_unreadable:'本次屏幕图像格式无效或超出图片限额，未发送给模型。请重新获取屏幕图像。',
  chat_image_model_unsupported:'当前模型通道不支持图片分析，请切换到支持图片的 Gemini 或 ChatGPT 模型。',
  chat_image_request_rejected:'模型服务未接受含参考图的请求。请确认所选模型支持图片输入，或换用支持图片的模型重试。',
  chat_image_unreadable:'无法解码本轮参考图片，请重新选择图片后发送。',
  google_authorization_required:'请在工作台的模型设置中重新授权 Google 账号。',
  google_credentials_unavailable:'无法读取 Google 凭据，请检查模型设置并重新授权。',
  google_token_exchange_failed:'Google 授权暂时无法续期，请检查网络或重新登录。',
  model_endpoint_unreachable:'无法连接所选模型服务，请检查 API 地址、网络和代理设置。',
  model_endpoint_stream_failed:'所选模型服务的回复中断或格式异常，请稍后重试。',
  model_empty_response:'模型结束了这一步，但没有返回回答或工具调用。',
  model_stream_interrupted:'模型回复流在返回结束标记前中断。',
  model_connection_interrupted:'请求模型服务时连接暂时中断。',
  model_endpoint_timeout:'本步骤等待模型服务响应超时。',
  model_network_unavailable:'当前网络无法到达模型服务。',
  proxy_configuration_unavailable:'当前代理配置不可用，已暂停 ChatGPT 请求。请前往「设置与诊断 → 测试连接」检查代理，或选择直接连接后重试。',
  model_first_response_timeout:'模型服务在首响时限内没有返回正文、推理或工具调用内容。',
  model_stream_idle_timeout:'模型已开始回复，随后连续 3 分钟没有新的输出。',
  model_temporarily_overloaded:'模型服务暂时无法处理请求。',
  model_rate_limited:'模型服务暂时限制请求频率。',
  model_quota_exhausted:'模型账号的可用配额已耗尽，请检查额度。',
  model_output_limit:'模型达到本步输出上限，未返回完整回答。可以指定本次优先回答的一个问题。',
  model_output_recovery_requested:'模型达到本步输出上限，回答未完成。',
  model_content_filtered:'模型服务因内容过滤结束了这一步。',
  model_provider_changed:'本轮绑定的模型服务配置已变更。请核对模型设置后重新发起读取。',
  invalid_model_settings:'无法读取模型设置，请检查本机的提供商配置。',
  model_provider_failed:'模型服务调用失败，未返回可识别的错误原因。已完成的操作可在记录中查看。',
  model_provider_before_output:'已收到模型服务的响应头，但在检测到本步的首段输出前请求失败。具体原因未知。',
  model_provider_after_output:'已检测到本步的部分模型输出，但请求在回复完成前失败。具体原因未知。',
  server_error:'ChatGPT 报告了服务端错误，请稍后重试。',
  invalid_request_error:'ChatGPT 未接受本次模型请求的格式。',
  context_length_exceeded:'本次请求超出了模型的上下文长度，可减少随请求发送的内容后重试。',
  rate_limit_exceeded:'ChatGPT 请求受限，请稍后重试。',
  refresh_not_ready:'ChatGPT 授权暂时无法续期，请稍后重试。',
};
const codes = new Set([
  ...authorizationCodes,
  ...requestFormatCodes, ...outputFormatCodes, ...Object.keys(providerHints),'unsupported_tools',
  'model_endpoint_rejected', 'api_error', 'network_error', 'connection_error', 'cancelled', 'secure_storage_unavailable',
  'gpt_6_1_sol_unavailable', NOVA_MODEL_UNAVAILABLE, 'invalid_agent_configuration', 'invalid_token', 'invalid_api_key',
  'subscription_sharing_usage_limit_exceeded', 'subscription_sharing_usage_unavailable',
  'subscription_sharing_user_not_eligible', 'subscription_sharing_unsupported_capability',
  'sharing_not_enabled', 'chatpass_v2_scope_not_authorized', 'chatpass_v2_invalid_authorization_context',
  'invalid_client', 'model_not_found', 'stream_interrupted', 'incomplete_agent_turn',
  'routing_timeout','invalid_route_response','response_incomplete','invalid_stream',
  'harness_connection_closed','harness_dependency_missing',
  'input_too_large', 'invalid_request', 'unsupported_model',
  'web_api_key_missing','deepseek_api_key_missing','invalid_web_configuration','siwc_tools_extension_missing','siwc_build_missing',
  'model_budget_exceeded','tool_budget_exceeded','agent_timeout','web_time_budget',
  'response_too_large','invalid_speech_text','invalid_tool_call','invalid_tool_arguments',
  'agent_runtime_failed','incomplete_model_response','bridge_request_required','bot_model_not_allowed','model_service_unavailable',
]);
const stages = new Set(['authorization', 'model_catalog', 'harness_start', 'routing', 'conversation','context_maintenance']);
const requestIdOf=value=>typeof value==='string'&&/^(?:req_[A-Za-z0-9_-]{1,120}|[a-fA-F0-9]{16,64}(?:-[A-Z]{3})?|[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12})$/.test(value)?value:undefined;

export function errorEvent(error, stage) {
  let code = codes.has(error?.code) ? error.code
    : codes.has(error?.message) ? error.message : 'agent_runtime_failed';
  if (stage === 'harness_start' && error?.name === 'TransportClosedError') code = 'harness_connection_closed';
  if (stage === 'harness_start' && error?.code === 'ERR_MODULE_NOT_FOUND') code = 'harness_dependency_missing';
  const status = error?.status;
  const requestId=requestIdOf(error?.requestId);
  const retryAfter = error?.providerRetryAfterMs;
  return {type:'error', code, stage:stages.has(stage) ? stage : 'agent',
    ...(code==='unsupported_tools'?toolFailureFields(error):{}),
    ...(stage === 'conversation' && Number.isSafeInteger(error?.modelStep) && error.modelStep > 0 ? {modelStep:error.modelStep} : {}),
    ...(Number.isInteger(status) && status >= 400 && status <= 599 ? {status} : {}),
    ...(requestId?{requestId}:{}),
    ...(Number.isSafeInteger(retryAfter)&&retryAfter>0?{providerRetryAfterMs:retryAfter}:{})};
}

export function safeError(error,stage='conversation'){
  const {type,...facts}=errorEvent(error,stage);
  return Object.assign(new Error(facts.code),facts);
}

export function requiresChatGPTAuthorization(value){
  return authorizationCodes.has(errorEvent(value,value?.stage).code);
}

/** User-facing copy shared by the conversation view and the spoken error notice. */
export function diagnosticHint(value){
  const d=errorEvent(value,value?.stage);
  const networkHint='无法连接 ChatGPT，请检查网络或 OpenNova 的代理设置后重试。';
  const formatHint=d.code==='unsupported_tools'?toolFailureHint(d)
    :requestFormatCodes.has(d.code)?'OpenNova 无法将本轮的工具或对话记录转换为模型请求。'
    :outputFormatCodes.has(d.code)?'模型返回的内容或工具调用格式异常，本次输出无法使用。':undefined;
  const endpointHint = d.code === 'model_endpoint_rejected' ?
    ({400:'模型服务未接受请求，请检查模型 ID 和工具调用支持。',401:'模型服务拒绝了凭据，请在模型设置中更新 API 密钥或重新授权。',
      403:'当前账号没有此模型的访问权限，请检查账号或项目配置。',404:'未找到模型或 API 端点，请检查模型 ID 和 API 地址。',
      429:'所选模型请求受限，请检查配额并稍后重试。'}[d.status] ?? '所选模型服务未能完成请求，请稍后重试。') : undefined;
  const hint=endpointHint ?? (authorizationCodes.has(d.code)?'需要重新完成 OpenNova 的 ChatGPT 授权。':{
    network_error:networkHint,
    connection_error:networkHint,
    stream_interrupted:'ChatGPT 连接在回复完成前中断，请稍后重试。',
    routing_timeout:'等待模型判断话题超时，请稍后重试。',
    invalid_route_response:'模型返回的话题识别结果无法使用，请重新提交这句话。',
    response_incomplete:'ChatGPT 提前结束了回复，请稍后重试。',
    invalid_stream:'模型服务返回的回复格式异常。',
    incomplete_agent_turn:'本轮模型回复未完整完成，已执行的操作可在记录中查看。',
    incomplete_model_response:'模型没有返回完整的回答，请稍后重试。',
    model_not_found:'找不到所选模型或当前账号无权使用。请在「设置 → 模型」中核对模型 ID，或选择账号可用的模型。',
    model_service_unavailable:'模型服务暂时不可用，请稍后重试。',
    subscription_sharing_usage_limit_exceeded:'ChatGPT 共享用量已达上限。',
    agent_timeout:'本轮处理超时，已执行的操作可在记录中查看。',
    cancelled:'请求已取消。',
    [NOVA_MODEL_UNAVAILABLE]:`当前 ChatGPT 账号未提供 ${NOVA_MODEL_NAME}。`,
  }[d.code]??formatHint??providerHints[d.code]??({400:'ChatGPT 未接受请求格式，请检查模型配置。',401:'ChatGPT 拒绝了当前凭据，请检查授权。',403:'ChatGPT 拒绝了这次请求。请检查账号或应用的访问权限，或在「设置 → 模型」中选择账号可用的模型。',407:'代理要求身份验证，请检查代理设置后重试。',429:'ChatGPT 请求受限，请检查用量并稍后重试。'}[d.status]??(d.status>=500?'ChatGPT 服务暂时异常，请稍后重试。':'模型调用未完成，请查看 OpenNova 的运行日志。')));
  return d.stage==='routing'?'话题识别失败。'+hint+'当前项目保持不变。':hint;
}

export function diagnosticText(value){
  const d=errorEvent(value,value?.stage);
  return diagnosticHint(d)+' ['+[d.code,...d.status?[`HTTP ${d.status}`]:[],...d.requestId?[`服务请求 ${d.requestId}`]:[]].join(' · ')+']';
}

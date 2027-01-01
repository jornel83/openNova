// Shared by the native child, the Bot and the renderer. Never forward an
// arbitrary provider code, response, URL, exception message or request ID.
const knownErrors = new Set([
  'google_oauth_client_required','google_credentials_unavailable','google_authorization_required','google_token_exchange_failed',
  'google_authorization_denied','google_offline_access_required','oauth_cancelled','oauth_timeout','oauth_retry_required',
  'callback_port_unavailable','secure_storage_unavailable','discovery_failed','registration_upgrade_required','account_mismatch',
  'invalid_client','access_denied','sharing_not_enabled','same_account_selected','siwc_build_missing','network_error','connection_busy','connection_changed',
  'model_authorization_required','profile_not_found','api_error','invalid_response','connection_error','invalid_grant',
  'identity_verification_unavailable','invalid_authorization_arguments','invalid_model_settings','oauth_in_progress',
  'oauth_flow_not_found','invalid_request','request_too_large','model_oauth_failed','proxy_configuration_unavailable',
]);

export function authorizationFailure(cause) {
  const status = cause?.httpStatus ?? cause?.status;
  const valid = Number.isInteger(status) && status >= 100 && status <= 599;
  let code = [cause?.code,cause?.message].find(value => knownErrors.has(value));
  if (['storage_encryption_unavailable','storage_encryption_failed','storage_provider_mismatch','storage_decryption_failed'].includes(cause?.code))
    code = 'secure_storage_unavailable';
  if (cause?.code === 'cancelled') code = 'oauth_cancelled';
  if (cause?.code === 'EADDRINUSE') code = 'callback_port_unavailable';
  return {error:code || (valid ? 'api_error' : 'model_oauth_failed'), ...(valid ? {httpStatus:status} : {})};
}

export function authorizationFailureText(cause) {
  const {error, httpStatus} = authorizationFailure(cause);
  const detail = '（' + error + (httpStatus ? '，HTTP ' + httpStatus : '') + '）';
  const local = {
    callback_port_unavailable:'授权回调端口不可用，请先完成或取消其他窗口中的登录。',
    secure_storage_unavailable:'无法访问系统凭据存储，请检查钥匙串后重试。',
    siwc_build_missing:'缺少 ChatGPT 登录组件，请检查 OpenNova 安装是否完整。',
    oauth_cancelled:'已取消 ChatGPT 授权。',
    access_denied:'此次 ChatGPT 授权已取消或被拒绝。',
    sharing_not_enabled:'请重新授权并启用 ChatGPT 的模型共享。',
    account_mismatch:'本次登录的账号与原授权不同，请核对后重试。',
    profile_not_found:'本地授权已移除，请重新选择账号。',
    proxy_configuration_unavailable:'当前代理配置不可用，已暂停 ChatGPT 登录。请前往「设置与诊断 → 测试连接」检查代理，或选择直接连接后重试。',
  };
  if (!httpStatus && Object.hasOwn(local,error)) return local[error] + detail;
  if (!httpStatus && !['api_error','network_error','discovery_failed','invalid_response','connection_error','identity_verification_unavailable'].includes(error))
    return 'ChatGPT 授权未完成' + detail + '，请重新发起授权。';
  const reason = httpStatus === 403 ? '登录请求被拒绝，请检查当前网络的访问限制'
    : httpStatus === 429 ? '登录请求过于频繁，请稍后再试'
    : httpStatus >= 500 ? '登录服务或代理暂时不可用，请稍后再试'
    : error === 'discovery_failed' ? '无法验证 ChatGPT 登录配置'
    : error === 'invalid_response' ? '登录服务返回了无法识别的响应'
    : error === 'network_error' || error === 'connection_error' ? '无法连接 ChatGPT 登录服务'
    : 'ChatGPT 登录请求失败';
  return reason + detail + '。请在「设置与诊断 → 测试连接」检查网络和代理后重试。';
}

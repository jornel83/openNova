export const sparkErrors={
  spark_beta_chat_model_required:'请在设置的「模型」中添加对话模型。Spark 快速创作无需配置对话模型。',
  spark_music_output_invalid:'音乐文件与原任务不符，请核对任务和音频格式后再取回。',
  unsupported_spark_image_size:'当前生成方式不支持此原生尺寸。请重新选择可用画幅，改图时保持首图原比例。',
  spark_image_capabilities_unavailable:'暂时无法确认 Spark 支持的原生画幅，请检查连接并刷新后重试。',
  spark_image_size_mismatch:'生成尺寸或采样画布与请求不一致。请核对原任务，避免重复提交。',
  spark_image_receipt_mismatch:'图片回执与原任务不符，请核对任务编号、请求尺寸和采样画布。请勿重新提交。',
  spark_image_output_mismatch:'图片文件与原任务回执不符，请核对后取回原结果。',
  spark_image_download_timeout:'已连接 Spark，读取图片数据超时。',
  spark_image_connect_timeout:'连接 Spark 超时，请检查网络连接。',
  spark_image_network_interrupted:'传输图片时网络连接中断。',
  spark_image_service_unavailable:'Spark 服务暂时不可用，请稍后再试。',
  invalid_generated_image:'返回的图片格式或尺寸不符合要求，请核对原任务。',
  unsupported_spark_reference_aspect_ratio:'当前 MiniMax H3 Image 模式无法按参考图的原始比例处理。请换一张比例受支持的参考图。',
  spark_reference_size_mismatch:'目标画幅和参考图比例不匹配，请保持首图原比例，或使用手动裁剪工具另存一份。',
  spark_quick_invalid:'请选择图片、视频或音乐，填写 1～2000 字的生成描述。',
  spark_quick_busy:'请先核对已有任务，任务成功后先下载成品。',
  spark_quick_save:'无法安全保存文件。请检查下载文件夹权限和磁盘空间。',
  spark_quick_changed:'账号或任务已变更，请重新打开创作面板并核对原任务。',
  spark_api_legacy_denied:'当前连接无法继续旧 SSH 任务。请在原机主设备上核对机主连接，已有回执将保留。',
  spark_api_invalid_endpoint:'请输入完整的 Spark 私网 HTTPS 地址，端口为 9443。',
  spark_api_invalid_token:'请粘贴完整的 64 位 Spark 访问令牌。更换地址时需重新输入。',
  spark_api_certificate_error:'Spark 证书验证失败，请核对设备域名与证书。',
  spark_api_unauthorized:'访问令牌无效、已过期或已撤销。请在「设置 → 媒体生成 → Spark」重新授权。',
  spark_api_forbidden:'请核对机主授予的模型权限。私网用户还应核对 Tailscale 登录账号。',
  spark_api_consent_required:'请核对机主和域名，阅读素材发送说明并确认后再连接。',
  spark_api_image_not_granted:'当前 Spark 账号未获 H3 Image 图片权限。请联系机主授权，或在媒体生成设置中选择其他图片模型。',
  spark_api_video_not_granted:'当前 Spark 账号未获 H3 Veda 视频权限。请联系机主授权，或选择其他视频模型。',
  spark_api_music_not_granted:'当前 Spark 账号未获 ACE Music 音乐权限。请联系机主授权。',
  spark_api_invite_invalid:'邀请码无效、已使用或已过期。请向机主确认最新的一次性邀请码。',
  spark_api_invite_disconnect:'请先断开并清除当前 Spark 连接，再切换到其他邀请或私网连接。',
  spark_api_invite_uncertain:'激活结果未确认。请重新粘贴同一邀请码核对设备。若仍失败，请联系机主撤销该设备并换发邀请码。',
  spark_api_keychain:'无法使用 macOS 钥匙串保护 Spark 凭据。请检查钥匙串是否已解锁和应用是否完整。',
  spark_api_owner_required:'只有机主可以管理受邀访问。请核对已保存的机主连接与 Spark 服务版本。',
  spark_api_access_invalid:'请核对邀请码数量和到期时间。单独授权时请检查账号、名称、模型权限和配额。',
  spark_api_access_conflict:'受邀名单已变化、账号已存在或数量已达上限。请刷新名单后核对。',
  spark_api_access_uncertain:'无法确认这次权限变更。请刷新受邀名单，撤销未收到令牌或邀请码的设备后再添加。',
  spark_api_quota_daily:'今日 Spark 额度不足。请联系机主调整额度，或等到 UTC 零点刷新后再试。',
  spark_api_quota_video_daily:'今日受邀视频额度已用完。请等到 UTC 零点刷新后再试。',
  spark_api_duration_limit:'受邀视频限 4 秒，音乐最长 60 秒。请调整时长后再试。',
  spark_api_queue_full:'Spark 排队和运行中的任务已达你的上限。请等待已有任务完成。',
  spark_api_upload_limit:'Spark 的上传存储额度不足。请联系机主调整额度，或等素材到期后再试。',
  spark_api_upload_rate:'已达到每分钟上传上限。请稍后继续上传。',
  spark_api_model_unsupported:'Spark 直连暂不支持 P2 Turbo，视频生成请选择 H3 Veda。',
  spark_api_landscape_unsupported:'当前 Spark 服务未声明 H3 Veda 横屏能力。请先更新 Spark 服务，再使用 16:9。',
  spark_api_rate_limited:'请求过于频繁，请稍后再核对原任务。',
  spark_api_unavailable:'无法连接 Spark。请检查网络与 Spark 服务。私网用户还应检查 Tailscale 连接。',
  spark_api_invalid_response:'Spark 服务返回的信息不完整，请核对服务版本。',
  spark_api_settings_changed:'连接设置已更改，请重新打开设置后再试。',
  spark_api_upgrade_required:'当前技能版本不支持 Spark API。请使用新版技能创建任务。',
  spark_api_identity_changed:'Spark 设备或账号已变更。请恢复原连接后取回任务。',
  spark_api_conflict:'任务编号或素材与原记录不符，已停止提交。',
  spark_api_invalid_job:'Spark 作业与本机回执不符，请核对原任务。',
  spark_api_missing:'未找到原任务或对应文件，请核对原任务编号。',
  spark_api_storage_full:'Spark 存储空间不足，请联系机主。',
  spark_api_expired:'原任务已过期，请查看本机保存的结果。',
  spark_api_config_invalid:'无法使用本机保存的 Spark 凭据，请在媒体生成设置中重新配置。',
  spark_api_disconnected:'Spark 未连接。请在「设置 → 媒体生成 → Spark」中连接授权设备。',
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

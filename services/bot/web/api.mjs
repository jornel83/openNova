import {browserAccessRequest} from '../browser-access.mjs';
import {sparkErrors} from '../spark-messages.mjs';
import {chatImageReferenceErrors} from '../images/chat-image-messages.mjs';
export {imageReferenceNotice} from '../images/chat-image-messages.mjs';
import {readEvents} from './events.mjs';
import {notifyModelSettingsChanged} from './model-settings-events.mjs';
import {filmEditErrorText} from '../film-edit-messages.mjs';
import {diagnosticHint,diagnosticText,errorEvent} from '../../agent/errors.mjs';
const voiceDeviceLabels={voice_device_settings_changed:'设备设置已在其他窗口更新，请刷新并核对后保存。',voice_device_not_available:'所选设备已断开或不支持这个方向，请刷新设备列表。',voice_control_unavailable:'音频正在准备，请稍后再操作。',voice_devices_unsupported:'设备选择目前支持 macOS，请使用系统声音设置。',voice_devices_build_failed:'音频设备组件准备失败，请检查终端中的提示后重试。',voice_devices_unavailable:'暂时无法读取设备列表，请确认设备连接后刷新。',voice_device_settings_save_failed:'设备选择保存失败，请检查本地数据目录后重试。',voice_device_settings_invalid:'已保存的设备设置无法读取，请检查本地配置。',invalid_voice_devices:'设备选择无效，请刷新后重新选择。'};
export const labels={
  ...sparkErrors,
  invalid_browser_access:'请检查链接。浏览器连接仅支持已适配的视频站点。',
  browser_access_forbidden:'请回到工作台，点击对应按钮后重试。',
  browser_read_save_failed:'无法保存网页读取设置，请检查当前数据空间的配置后重试。',
  ...chatImageReferenceErrors,
  social_image_unavailable:'图片创作仅可在工作台中使用，请重新打开项目。',
  social_image_project_unavailable:'项目目录已更改或不可用，请恢复原目录后再试。',
  social_image_invalid:'请检查描述、参考图和画面设置，每轮可以生成 1～2 张图片。',
  social_image_legacy_size:'旧版生成方式不支持原生画幅。请重新编辑并选择可用尺寸，已有结果可以继续查看和取回。',
  social_image_changed:'创作记录已更新，请刷新后核对结果。',
  social_image_planning:'正在理解图片要求，请稍候再试。',
  social_image_wait_timeout:'等待分析结果超时，请先核对项目进度，避免重复提交。',
  social_image_wait_lost:'与工作台的连接已中断，请恢复连接后核对本轮分析结果。',
  social_image_busy:'正在生成图片，请等待本轮完成或停止等待。',
  social_image_missing_ref:'提示词引用的图片不存在，请重新选择 @ 主体。',
  social_image_input_size:'参考图短边需至少 15 像素，最长边不超过 16384 像素，总像素不超过 3600 万，长宽比不超过 16 倍。',
  social_image_file_changed:'这张图片已被移动或修改，请恢复原文件后再试。',
  social_image_unconfirmed:'暂时无法确认结果，请取回原任务，避免重复生成。',
  social_image_wait_stopped:'已停止等待，图片任务可能仍在运行。可稍后取回原任务的结果。',
  social_image_save_failed:'图片未另存，请检查所选目录和剩余空间后重试。项目里的原图已保留。',
  social_image_save_pending:'请先确认上一次另存结果。',
  social_image_invalid_receipt:'无法核对这张图的生成记录，请取回原任务的结果。',
  computer_summary_unavailable:'这条记录暂时无法单独总结，请核对已有操作。',
  computer_summary_model_changed:'模型已切换，请选回原模型后再生成总结。',
  computer_summary_stale:'总结状态已更新，请先查看最新记录。',
  invalid_project_edition:'这份成果引用无效，请重新打开原对话中的版本记录。',
  candidate_review_not_configured:'当前实例尚未登记候选版验收程序，请检查 Bot HOME 下的 candidate-review.json。',
  developer_mode_required:'当前为标准模式，此项目只可查看历史。',
  self_development_source_required:'请在「软件开发」中选择 OpenNova 的 Git 源码根目录，或在通用项目中关联该目录。',
  self_development_git_unavailable:'Git 未能启动或校验超时，请重试。若仍失败，请检查 OpenNova 安装是否完整。',
  self_development_already_applied:'此修改已应用。请新建自主开发任务，从更新后的源码继续迭代。',
  feature_upgrade_main_required:'升级需要使用主空间。请在 Mac 菜单栏选择「OpenNova → 数据空间 → 主空间」，完全退出 OpenNova 并重新打开后重试。',
  feature_upgrade_unavailable:'请在已安装的 macOS 正式版中升级，确认本机已准备 Python 3.11 和开发环境。',
  feature_upgrade_source:'当前项目与安装时登记的源码目录不一致，请从已登记的 OpenNova 工程升级。',
  feature_upgrade_replayed:'这次升级请求已处理，请查看任务中的安装进度。',
  feature_upgrade_superseded:'已有更新版本，无需重新安装。请刷新任务详情。',
  self_development_verification_unavailable:'请检查补丁版本和验收进度，只有待验证的原版修改可重新验证。',
  invalid_self_development:'自主开发任务配置无效，请重新选择「OpenNova 自主开发」模板后提交。',
  self_development_acceptance_required:'当前修改尚未通过验收。请核对验证结果，验收通过后再应用到原工程。',
  self_development_path_restricted:'只可在独立工作树内修改工作台前端，或添加新的测试文件。',
  self_development_existing_test:'自主开发需新增测试文件，不能改动已有测试。',
  self_development_command_restricted:'自主开发仅允许执行工作台验证器指定的命令。',
  candidate_feature_command_invalid:'未取得指定工作台验证命令的完整记录，请重新验证。',
  candidate_feature_command_overlap:'工作台验证记录的时间重叠，请等待前一次检查结束后再验证。',
  candidate_feature_marker_invalid:'工作台验证回执不完整或与当前修改不符，请重新验证。',
  candidate_review_kind_mismatch:'本轮验收记录与任务类型不符，请重新验证。',
  candidate_review_project_mismatch:'验收程序登记在另一个项目，请核对当前项目。',
  invalid_candidate_review_task:'候选验收需要使用独立代码工作树和可执行命令的权限。',
  invalid_candidate_review_profile:'候选验收配置无效，请核对项目、验证程序、回执目录和必测项。',
  candidate_command_missing:'本轮没有执行登记的候选验收命令。',
  candidate_final_command_failed:'最后一次候选验收命令执行失败。',
  candidate_patch_mismatch:'通过验证的补丁与本次提交的补丁不一致。',
  candidate_regression_missing_or_stale:'缺少针对最终补丁的成功回归记录。',
  candidate_workspace_mismatch:'回执中的源码基线或候选工作目录与本轮任务不符。',
  candidate_receipt_not_from_command:'回执时间与本轮验证命令不符。',
  candidate_chat_failed:'候选网页的文字回复未通过回显检查。',
  candidate_cleanup_unconfirmed:'候选服务端口的清理尚未得到确认。',
  candidate_evidence_unavailable:'候选回执或所需日志不可读取。',
  document_proposal_not_found:'当前项目找不到这份修改对照，请重新打开原对话。',invalid_document_proposal:'无法读取这份修改对照，请刷新后重试。',
  invalid_document_inputs:'请检查资料的类型和路径。通用模板最多 20 个文件，每个最多 20 MiB。文件研究最多 10 个文件，原生文档每个最多 20 MiB，文本每个最多 64 KiB。',
  ambiguous_task_input:'项目中有多个同名文件，请填写具体路径。',
  task_input_not_found:'项目中找不到这份研究资料，请核对文件名或路径。',
  task_input_search_incomplete:'项目文件较多，请填写资料的具体路径。',
  task_input_snapshot_corrupt:'启动时保存的资料副本无法核实，请检查任务记录。',
  current_file_required:'请先在 Nova 中关联一份文件，或输入文件名或路径。',
  task_document_input_output_conflict:'交付位置与输入文件相同，请为成品选择新文件名。',
  invalid_document_output:'请输入以 .docx 或 .pdf 结尾的新文件路径。',
  document_target_exists:'交付位置已有文件，请选择新的保存位置。',
  task_inputs_too_large:'研究资料超过大小限制，请减少输入文件。',
 task_summary_recovery_unavailable:'当前成果或执行状态已变化，不能仅补汇总。请刷新并核对原记录。',review_retry_unavailable:'当前验收已变化或暂不可恢复，请刷新后核对。',browser_disconnected:'浏览器扩展未连接。请打开已配对的 Chrome，再点击打开工作窗口；文字和本地文件仍可使用。',browser_not_enabled:'当前 Bot 未启用浏览器接入。结束当前任务后用 start.command --ui 重启服务。',browser_open_unknown:'开窗结果暂未确认。请查看 Chrome；再次点击只会补齐缺失窗口。',voice_unavailable:'语音进程未连接，请在终端启动语音。',stale_voice_control:'语音状态已变化，请重试当前操作。',voice_control_busy:'语音控制正在处理中，请稍候。',bot_busy:'OpenNova 正在处理另一条消息，请稍后再试。',file_conflict:'文件已被其他操作修改。请让 OpenNova 重新读取并提出修改。',
  approval_not_pending:'这项修改已经处理，请查看最新状态。',unknown_id:'没有找到这条记录。',host_stopping:'服务正在停止，请重新启动 Bot。',
  memory_match_changed:'原记忆已经变化，请重新提出修改。',invalid_request:'消息不能为空，且不能超过 8000 个字符。',
  cancelled:'回复已停止。',interrupted:'服务曾重启，这条回复未完成。',agent_timeout:'本轮回复超时，请重试。'};
Object.assign(labels,{timeout:'本次检索超时，已保留取得的资料。',budget_exhausted:'本轮检索预算已用尽，正在整理已有资料。',empty:'未取得可用的搜索结果或正文。',blocked:'网站暂时无法读取。',rate_limited:'搜索服务暂时限流。',auth:'搜索账号权限或额度不可用。',read_failures:'连续读取失败，已停止继续读取。',duplicate_research_call:'本轮已查询过该内容。'});
Object.assign(labels,voiceDeviceLabels);
Object.assign(labels,{
  delivery_version_changed:'这版交付已变化。请查看最新版本，再决定是否转用修改意见。',
  delivery_action_unavailable:'这版交付当前不能执行此操作，请刷新后查看。',
  delivery_preview_unavailable:'暂时无法预览这版文件，可以打开完整文件查看。',
  delivery_action_conflict:'这次操作与已提交的版本不一致，请刷新后重新选择。',
  invalid_delivery_action:'交付信息不完整，请刷新后重试。',
});
Object.assign(labels,{image_artifact_changed:'这版文件已被移动或修改。请重新选择项目文件。',image_preview_unavailable:'找不到这版生成文件。',project_state_changed:'当前项目已切换，请刷新后再试。'});
Object.assign(labels,{
  edit_reference_required:'请先选择要修改的图片。',
  image_model_unavailable:'所选图片模型暂不可用，请在「设置 → 媒体生成」检查连接和凭据。',
  image_model_changed:'图片模型设置已更改，请刷新后核对本轮模型，再决定是否生成。',
  image_model_ambiguous:'无法确定本轮使用的图片模型，请明确指定一个可用模型。',
  image_model_consent:'请先核对本轮图片模型和发送范围，再确认生成。',
  image_model_invalid:'图片模型设置无效，请重新选择并保存。',
  image_review_changed:'审图结果已更新，请刷新后重新核对修改建议。',
  image_authorization_required:'请在图片卡片上核对引用图片和模型，确认后再生成。',
  image_plan_changed:'图片方案已更新，请刷新后重新确认。',
  image_action_invalid:'本次图片操作不可用，请刷新后核对图片记录。',
  image_analysis_failed:'图片分析未完成，请检查模型连接后重试。',
  image_recovery_requires_review:'上次操作已中断，请核对图片任务记录后再继续。',
  unsupported_spark_image_size:'Spark 当前不支持所选尺寸或参考图比例，请重新核对可用画幅。',
  spark_image_capabilities_unavailable:'暂时无法核对 Spark 的可用尺寸，请检查连接后重试。',
  image_repair_unavailable:'当前图片无法再次修改，请检查原图和审阅记录。',
  seedream_image_size_mismatch:'方舟返回的图片尺寸与请求不符，请核对原任务，避免重复提交。',
  seedream_reference_size_mismatch:'参考图与目标比例不符，请按首图比例生成。',
  unsupported_seedream_size:'Seedream 暂不支持此画幅，请选择可用的原生尺寸。',
  image_credential_missing:'尚未配置图片生成所需的方舟凭据。',image_credential_invalid:'本机方舟生图凭证无法读取或格式有误。',media_target_exists:'同名文件已经存在，请使用新版本文件名。',
  bailian_credentials_unavailable:'请在「设置 → 媒体生成 → 阿里云百炼」中配置北京地域的 API Key，再使用 HappyWan。',
  ark_request_rejected:'方舟拒绝了这次生成请求。',generation_completion_unknown:'图片生成请求的结果待核对，请先查看生成记录。',
  image_completion_unknown:'图片生成请求的结果待核对，请先查看生成记录。',
  spark_image_submit_unconfirmed:'Spark 的提交结果待确认，OpenNova 会查询原任务。',
  spark_image_status_unavailable:'暂时无法连接 Spark，恢复连接后将继续跟进原任务。',
  spark_image_download_pending:'正在从 Spark 取回同一任务的图片。',
  spark_image_output_publish_failed:'Spark 已生成图片，保存到任务目录时失败。',
  spark_image_generation_failed:'Spark 图片任务执行失败。可按 Spark 任务编号核对运行日志。',
  invalid_spark_image_reference_count:'MiniMax H3 Image 改图需要至少一张参考图，文生图无需参考图。',
  spark_image_gpu_reserved:'Spark GPU 正在执行另一项独占任务。',
  spark_image_memory_pressure:'Spark 触发了资源保护，可能是显卡或容器繁忙、可用内存不足或内存压力过高。请等负载降低后再试。',
  spark_image_memory_busy:'Spark 内存压力或可用内存尚未达到启动条件。请等内存释放后再试。',
  spark_image_memory_unavailable:'暂时无法读取 Spark 内存状态。请检查 Spark 连接，稍后再试。',
  spark_image_deployment_unavailable:'Spark 图片模型服务暂时不可用。',
  image_snapshot_model_unavailable:'当前版本的图片制作技能缺少该模型，请核对技能版本。'
});
Object.assign(labels,{
  gif_reference_required:'请先选中要做成动图的静态图。',
  gif_credential_missing:'尚未配置 GIF 生成所需的方舟凭据。',
  gif_credential_invalid:'GIF 生成所用的方舟凭据不可用。',
  gif_submission_unknown:'方舟提交结果待核对，请查看操作记录。',
  gif_completion_unknown:'方舟任务结果待核对，请查看操作记录。',
  gif_status_query_pending:'暂时无法查询 Seedance，OpenNova 会继续跟进同一任务。',
  gif_download_pending:'视频暂时无法下载，OpenNova 会继续取回同一任务的视频。'
});
Object.assign(labels,{
  invalid_task_media:'请核对任务的媒体操作、角色和项目路径。',
  task_media_permission_denied:'当前任务权限不允许媒体操作。',
  task_media_skill_required:'请先为任务负责人绑定 image-production 技能。',
  image_production_skill_required:'当前执行轮未绑定 image-production 技能。',
  task_media_receipt_unavailable:'没有找到已完成的媒体回执。请查看执行记录。',
  task_media_submission_unknown:'生成提交结果待核对。请先核对远端记录，避免重复提交。',
  task_media_follow_timeout:'等待远端结果已超时。请先查询原任务。',
  task_media_prior_operation_requires_review:'本任务已有生成尝试。请先核对原操作记录。',
  task_media_input_changed:'项目素材在任务提交后已变化，请核对原素材版本。',
  task_media_project_changed:'任务绑定的项目或目录已变化，请核对后处理。',
});
Object.assign(labels,{network_error:'无法连接 ChatGPT，请检查当前网络或代理后重试。',connection_error:'无法连接 ChatGPT，请检查当前网络或代理后重试。',stream_interrupted:'ChatGPT 连接在回复完成前中断，请稍后重试。',incomplete_agent_turn:'本轮模型回复未完整完成，请重试；已执行的操作可在记录中查看。'});
Object.assign(labels,{title_only:'页面只有标题，没有可用正文。',encoding_error:'来源编码异常，未作为有效证据。',invalid_json:'接口响应不是有效 JSON。',http_failed:'脚本中的取数未完成，请查看 HTTP 记录。',script_failed:'研究脚本未成功完成。',input_artifact_changed:'输入文件已变化，请重新核对。'});
Object.assign(labels,{
  project_state_changed:'当前项目或话题已变化，请刷新并核对项目后重新提交。',
  project_continuation_unavailable:'这条任务的接续状态已变化，请查看最新项目对话。',
  project_task_mismatch:'该任务属于其他项目，请切换到任务所属项目后再操作。',
  project_object_changed_read_again:'当前引用文件已变化，请重新读取最新内容后再修改。',
  task_inputs_changed:'输入资料在排队期间已变化，请核对最新内容后重新提交任务。',
  project_work_request_required:'请从项目入口选择或接续工作项目后再创建任务。',
  project_required:'请先选择要使用的项目。',
  project_archived:'这个项目已归档，请恢复项目或选择其他项目后再操作。',
  project_changed:'项目已更新，请刷新后核对项目信息。',
  project_deleted:'项目已删除，历史任务无法再运行或写回原目录。',
  project_delete_protected:'这是受保护的项目或目录，不能删除。',
  project_delete_shared:'此目录与其他项目共用或相互包含，不能删除。请核对项目目录。',
  project_delete_busy:'项目仍在使用中。请先结束相关任务、关闭对应自动化，并等待生成、上传和清理完成。',
  project_delete_changed:'项目或目录已变化，请刷新后重新核对删除目标。',
  project_delete_unavailable:'当前环境无法安全地将项目移至废纸篓。',
  project_trash_failed:'未能将项目目录移至废纸篓，请检查目录和访问权限。',
  project_delete_uncertain:'无法确认移动结果。请先核对系统废纸篓并刷新项目列表，避免重复操作。',
  invalid_project_directory:'项目目录不存在或无法使用，请选择已有目录，也可以留空。',
  invalid_project_scene:'请选择医美影像、自媒体或通用场景。',
  ai_edit_unavailable:'AI 改图服务暂不可用。',
  beauty_consent:'请确认使用当前视觉模型分析原照。',
  beauty_invalid_plan:'请检查已选的美化项目、保持项和生成数量。',
  beauty_size_unsupported:'当前服务无法按原照比例和尺寸交付，请换一张原照或检查生成服务。',
  ai_edit_invalid:'请核对本轮图片、参考图号和生成设置。',
  ai_edit_busy:'图片正在生成，请等待本轮处理完毕。',
  ai_edit_changed:'改图版本或配置已变更，请核对当前版本再操作。',
  ai_edit_key_required:'请先配置 MiniMax API Key，草稿已保留。',
  ai_edit_consent:'请确认发送给当前生成服务的图片和要求。',
  ai_edit_image_invalid:'图片无法解码，请使用静态 JPG、PNG 或 WebP。',
  ai_edit_missing_reference:'要求中使用了不存在的图号，请重新选择参考图。',
  ai_edit_history_reference:'原来的改图要求用到了参考图，请带入对应的参考图，或从原图重新开始。',
  ai_edit_spark_unsupported:'本地 Spark 仅支持与底图精确同幅的生成尺寸。请核对服务能力、底图、参考图和清晰度。',
  minimax_request_too_large:'图片和要求合计超过 64 MiB，请减少参考图或换用较小的图片。',
  minimax_invalid_request:'请核对输入图片、累计修改要求和输出规格。',
  image_edit_invalid:'请核对输入图片、要求及要修改的分组后再试。',
  image_edit_changed:'图片编辑结果已更新，请核对最新结果后再操作。',
  image_edit_busy:'图片仍在处理中，请等待本轮完成。',
  image_edit_source_changed:'图片文件已变更，请重新核对原图和拆分结果。',
  image_edit_vision_consent:'需要允许当前视觉模型分析所选图片和要求。',
  image_edit_unavailable:'暂时无法处理图片，请检查视觉模型和本机服务。',
  image_edit_too_large:'每批最多 20 张图片，单张不超过 20 MiB，总计不超过 128 MiB。',
  image_edit_choose_group:'请选择要调整的组，或在要求里写明组号，如“第 2 组前后反了”。',
  directory_picker_unavailable:'当前环境暂不支持系统目录选择框，请直接输入本机绝对路径。',
  directory_pick_failed:'未能读取所选本地目录，请重试或手动输入路径。',
  project_directory_unavailable:'项目目录暂时不可用，请在项目概览修正目录；原项目和后台任务记录仍保留。',
  invalid_project_asset_name:'素材文件名无效，请重命名后重试。',
  unsupported_project_asset_type:'这里不支持该文件格式。通用项目可添加音频、视频、图片或常用文档。',
  project_asset_too_large:'单个音频或视频最大 200 MB，文档最大 20 MB，素材图片最大 30 MB。',
  project_asset_changed:'项目附件已被移动或修改，请移除后重新选择文件。',
  invalid_project_attachments:'请检查项目附件。每条消息最多添加 10 个文件，共计 512 MB，图片另计。',
  invalid_project_asset_content:'素材文件内容无法识别或已损坏，请检查原文件格式。',
  recast_input_unavailable:'请核对项目内上传的模板和前后状态原图是否齐全。',
  recast_inputs_changed:'上传素材已改变，请重新准备分镜。',
  recast_film_already_started:'这版已有制作任务，请从原任务查看进度。',
  recast_video_model_conflict:'本版视频模型与当前选择不一致，请核对分镜和已有制作任务，避免重复提交。',
  recast_preparation_failed:'分镜准备未完成，请核对素材后重试。',
  recast_frame_unreadable:'当前视觉模型未能读清模板帧，请核对模型的读图能力和模板画面。',
  recast_frame_description_invalid:'首帧描述不完整或有冲突，尚未提交这张图片。请核对画面要求后重试。',
  recast_image_download_failed:'Spark 已生成图片，但取回或校验失败。重试只会核对原任务并重新取回图片。',
  recast_image_status_unknown:'暂未查到 Spark 原任务。重试会核对原任务，不会重复生成。',
  recast_image_delivery_failed:'图片已生成，保存未完成。请检查项目空间和同名文件后重试，仅补办保存。',
  recast_image_blank:'生成的首帧疑似全黑、全白或纯色，已暂停使用。请重试该镜。',
  recast_image_disconnected:'暂时无法获取 Spark 状态，已暂停等待。重试只会跟进原任务。',
  recast_disk_space:'项目所在磁盘空间不足，请清理空间后继续。',
  recast_image_pending:'Spark 仍在处理首帧，继续准备会跟进原任务。',
  recast_image_failed:'Spark 首帧制作失败，请检查本地服务后重试。',
  recast_production_busy:'当前项目正在制作，暂时无法发送消息。草稿会保留，等待制作暂停或结束后再发送。',
  recast_control_stale:'本轮制作进度已变化，请核对最新状态后重试。',
  recast_control_unavailable:'当前阶段暂时无法执行此操作，请查看最新制作进度。',
  recast_revision_busy:'正在修改分镜，请等待新预览。',
  recast_storyboard_changed:'分镜或原成片已有变化，请刷新后核对当前版本。',
  invalid_recast_edition:'请检查修订镜号、时长、字幕和所选素材。',
  recast_edition_failed:'未能完成修订。原版已保留，请检查素材后重试。',
  recast_edition_frame_timeout:'本镜准备时间过长，尚未提交新的首帧任务。请稍后继续修订。',
  recast_edition_interrupted:'修订因工作台退出而中断。再次提交相同修改会先核对已有首帧。',
  recast_edition_frame_invalid:'参考帧不在该镜的模板时间范围内，请重新选择或使用默认帧。',
  recast_edition_audio_invalid:'请选择项目目录内有效的音频文件，并检查文件路径。',
  invalid_recast_revision:'请核对镜号并填写 1 至 1000 字的修改意见。',
  recast_revision_unavailable:'当前分镜无法单独重绘，请核对最新预览。',
  recast_revision_failed:'未能更新首帧，请重试。',
  recast_revision_vision_timeout:'视觉模型分析画面超时，本次尚未向 Spark 提交这张首帧。请检查模型连接后再试。',
  recast_revision_vision_failed:'视觉模型未能处理这次修改，本次尚未向 Spark 提交这张首帧。请稍后重试，或检查当前模型连接。',
  recast_retry_unavailable:'当前镜头暂时无法重试，请查看制作进度。',
  recast_retry_stale:'本版制作进度已更新，请核对最新状态。',
  recast_retry_output_missing:'已完成的镜头文件缺失或有变化，请核对后再重试。',
  recast_retake_unavailable:'当前镜头暂时无法重新生成，请查看制作进度。',
  recast_retake_stale:'样片或制作进度已更新，请核对最新版本。',
  invalid_recast_retake:'请核对当前镜头并填写 1 至 1000 字的修改意见。',
  recast_retake_feedback_changed:'修改意见已更新，请关闭后重新打开，核对最新意见。',
  recast_reference_image_unavailable:'本条反馈的附图缺失或无法解码。请重新附图提交意见。尚未提交视频。',
  recast_reference_template_changed:'模板文件与已确认的版本不一致。请核对模板后再试。尚未提交视频。',
  recast_reference_template_unavailable:'无法从已绑定的模板提取本镜画面。请检查原视频是否可用。尚未提交视频。',
  recast_motion_unreadable:'当前主模型无法可靠识别首帧。请核对首帧或更换支持读图的模型。尚未提交视频。',
  recast_motion_references_unreadable:'主模型无法可靠读取本镜的组合图片。请核对首帧、反馈附图和模板画面，或切换支持多图的模型。尚未提交视频。',
  recast_motion_partial:'主模型只能确认部分画面信息，复核后仍缺少关键依据。请补充要修改的位置、动作或出现时间。尚未提交视频。',
  recast_motion_auth:'当前主模型的授权不可用，请在模型设置中检查登录状态。尚未提交视频。',
  recast_motion_timeout:'整理镜头动作超时。尚未提交视频，请核对模型连接后重试。',
  recast_prompt_unavailable:'主模型暂时无法整理镜头动作。尚未提交视频，请检查模型连接后重试。',
  recast_prompt_unsupported:'当前主模型无法根据首帧拟写视频提示词。尚未提交视频，请切换到支持读图的模型后重试。',
  recast_prompt_invalid:'画面描述有冲突或格式异常。尚未提交视频，请核对镜头要求后重试。',
  recast_reference_unreadable:'未能读取样式参考图，请更换图片或仅用文字描述。',
  project_asset_write_failed:'素材写入项目目录失败，请检查磁盘空间与目录权限。',
  invalid_project_media_request:'项目媒体路径无效。',
  unsupported_project_media:'暂不支持在线预览该媒体格式。',
  project_media_not_found:'项目目录中未找到该媒体文件，可能已被移动或尚未生成。',
  film_artifact_changed:'文件或制作回执已有变化，请刷新并核对当前版本。',
  film_model_switch_user_confirmation_required:'换模确认已失效，请重新选择镜头和模型。',
  film_retry_model_unsupported:'这个制作任务所用的视频工具不支持该模型。',
  film_shot_already_attempted:'镜头已有生成记录，请刷新后查看当前尝试。',
  film_model_switch_single_shot_required:'请一次确认一个镜头的换模。',
  invalid_film_retry:'当前镜头状态或输出目录已变化，请重新查看换模选项。',
  film_revision_changed:'制作范围已有更新，请刷新后核对本轮要求。',
  film_production_not_found:'未找到这条任务的制作记录。',
});
function mediaErrorText(code){
  const media=/^recast_(media_short|media_invalid|overlay_invalid):([A-Za-z0-9_-]{1,64})$/.exec(code);
  if(media)return (media[2]==='audio'?'音轨':media[2])+' '+({media_short:'素材时长不足',media_invalid:'素材无法解码',overlay_invalid:'字幕图层尺寸或透明通道不正确'})[media[1]]+'。请核对素材后重试。';
}
// A saved failure or executor message may include private diagnostic details.
export function editionErrorText(error){
  const code=error?.code||error?.message;
  return mediaErrorText(code) || filmEditErrorText(code) ||
    (Object.hasOwn(labels,code)?labels[code]:'请核对素材和服务状态后再试。');
}
export function errorText(error){
  const dimension=/^ai_edit_dimensions_(\d+)$/.exec(error?.code||error?.message);
  if(dimension)return '图 '+dimension[1]+' 不符合云端规格，宽高需在 128～8192 像素之间，长边不能超过短边的 4 倍。';
  const media=mediaErrorText(error?.code||error?.message);
  if(media)return media;
  const filmError=filmEditErrorText(error?.code||error?.message);
  if(filmError)return filmError;
  if(error?.diagnostic)return diagnosticText(error.diagnostic);
  const diagnostic=errorEvent(error,error?.stage);
  if(diagnostic.stage!=='agent')return diagnosticText(diagnostic);
  const label=labels[error?.code]||labels[error?.message];
  if(label)return label;
  if(diagnostic.code!=='agent_runtime_failed'||[error?.code,error?.message].includes('agent_runtime_failed'))return diagnosticHint(diagnostic);
  return '操作未完成：'+(error?.message||'请检查 Bot 服务后重试。');
}
Object.assign(labels,{invalid_task_closure:'任务关闭信息不完整，请刷新后重试。',task_closed:'任务正在关闭或已关闭；请先恢复到任务列表，再决定是否执行。',task_reopen_unavailable:'任务尚未完成关闭，请等待清理完成后再恢复。',task_assignment_changed:'任务负责人已变化，请刷新后核对。'});
Object.assign(labels,{task_dependency_closed:'前置任务已关闭，请先恢复该任务，或重新选择前置成果。',event_source_closed:'事件来源任务已关闭，请选择仍开放的来源。'});
Object.assign(labels,{
  skill_program_base_changed:'原技能已有新版本，不能覆盖。请换个名称另存这份经验。',
  skill_program_evidence_changed:'程序文件或验证记录已变化，请核对来源成果后重新整理。',
  skill_program_conflict:'程序文件与已有技能冲突，请核对文件或换个技能名称另存。',
  skill_evaluation_unsupported:'这份草稿暂不支持回归评估。请检查是否为已启用的音乐灯光技能的改进版。',
  skill_evaluation_stale:'技能版本或草稿已变化，请刷新后重新评估。',
  skill_evaluation_running:'已有评估在进行，请稍后查看结果。',
  skill_evaluation_history_missing:'可用的历史样本不足，请核对已验收的任务和原始音乐。',
  skill_evaluation_input_changed:'历史样本已变更，请核对原始音乐后重新评估。',
  skill_evaluation_incomplete:'没有收到完整的回归结果和总管判断，请重新评估。',
  skill_repair_unavailable:'这次评估无法启动修复，请刷新后核对回归结果和候选版本。',
  skill_repair_incomplete:'修复结果不完整，已保留原草稿。请查看评估记录。',
  skill_repair_changed:'修复的程序或来源已有变更，请刷新后重新核对。',
  invalid_skill_policy:'请检查沉淀设置。自动修复或升级需要先开启自动评估。',
  event_workspace_unavailable:'无法核对任务的原项目目录。请检查原目录，再启用文件监听规则。',
  event_workspace_mismatch:'文件事件与任务的原项目目录不符，已隔离该事件。'
});
Object.assign(labels,{invalid_team_overview:'团队查询条件无效，请刷新后重试。',invalid_watch_page:'值守提醒查询条件无效。',invalid_watch_policy:'值守设置无效；时间须为 0（停用）或 1 秒至 7 天。',watch_policy_changed:'值守设置已被更新，请刷新后重新修改。',watch_action_conflict:'这次操作编号已被使用，请刷新后重新操作。',watch_alert_stale:'提醒对应的任务或执行轮已变化，请查看最新状态。',unknown_watch_alert:'未找到这条值守提醒，请刷新。',invalid_watch_ack:'提醒信息不完整，请刷新后重试。'});
Object.assign(labels,{skill_delete_forbidden:'仅经验技能可以删除。',skill_management_busy:'技能正在同步、整理或评估，请稍后刷新再试。',unknown_skill:'未找到这项技能，请刷新技能库。',unknown_skill_version:'未找到这个技能版本，请刷新版本记录。',skill_changed:'技能已被更新，已重新读取，请核对后再操作。',skill_assignment_changed:'员工技能配置已变化，请刷新后重新选择。',skill_policy_changed:'经验沉淀设置已变化，请刷新后重新保存。',skill_action_conflict:'这次操作与已保存请求不一致，请刷新后重试。',invalid_skill_name:'技能名称须为小写字母、数字及短横线，最多 32 个字符。',invalid_skill:'请填写有效的技能名称、适用场景和工作方法。',invalid_skill_selection:'技能选择无效，请重新选择。',skill_not_available:'这项技能未启用或尚未分配给当前负责人，请检查员工技能配置。',skill_content_unavailable:'技能正文暂不可读取，请刷新版本记录。',skill_source_not_accepted:'来源成果尚未验收通过，请查看当前成果。',skill_source_changed:'来源成果或验收已变化，请核对最新版本后重新整理。',skill_candidate_already_promoted:'这份经验已保存为技能，请刷新查看。',unknown_skill_candidate:'未找到这份经验候选，请刷新后重试。',skill_candidate_not_ready:'工作方法仍在整理中，完成后才能保存为技能。',skill_extraction_failed:'工作方法未能整理完成，可以重新整理。',skill_snapshot_changed:'本轮技能文件已有变化，请核对技能版本后再接续。',video_credentials_unavailable:'尚未配置视频服务凭据，请在本机配置后重试。',video_skill_required:'当前任务尚未使用视频制作技能。',video_submission_not_confirmed:'视频提交结果尚未确认，请先核对原远端任务，避免重复提交。',video_actor_stale:'任务执行轮已变化，请查看最新进度。',video_permission_denied:'当前任务的执行权限不允许这项视频操作。'});
// browserHandler rejects these credentials before dispatching any operation. A
// different tab may already have refreshed the shared cookie after a restart,
// leaving this tab's CSRF stale; other 403 errors must never replay an operation.
const sessionExpired=(response,value)=>response.status===401||(response.status===403&&value?.error==='unauthorized');
Object.assign(labels,{
  short_video_changed:'短视频项目已更新。请核对版本和镜头后重新发送。',
  short_video_feedback_invalid:'无法关联这条反馈，请核对成片版本并重新选取画面。',
  short_video_feedback_restore:'这是历史画面。如需按此版本修改，请先恢复该版并重新提意见。',
  chat_image_model_unsupported:'当前模型不支持图片，请切换到支持识图的模型后发送。',
  chat_image_request_rejected:'模型服务未接受这条带图消息，请确认所选模型支持图片输入后重试。',
  chat_image_unreadable:'未能读取参考图，请检查图片后重新发送。',
  invalid_chat_image:'请选择有效的 PNG、JPEG 或 WebP 图片。',invalid_chat_image_name:'图片文件名无效，请重命名后重试。',
  chat_image_too_large:'单张参考图最多 8 MB。',chat_images_too_large:'本次发送的图片合计最多 12 MB。',
  invalid_chat_image_selection:'每条消息可附 1 至 4 张不同的参考图。',chat_image_not_found:'找不到这张参考图，请重新选择。',
  chat_image_changed:'参考图校验失败，请重新选择图片。'
});
Object.assign(labels,{unsupported_file_type:'当前文件类型暂不支持直接打开，请按结果路径查看。',open_failed:'本机应用未能打开文件，请检查文件类型与默认应用。',open_timeout:'打开请求暂未确认，请检查本机应用。'});
Object.assign(labels,{
  invalid_document_revision_source:'请指定当前项目中由 Nova 生成的 Word 或 PDF。',
  document_proposal_action_failed:'暂时无法核对操作结果，请刷新对话后重试。',
  document_proposal_closed:'这份方案已处理，请查看对照卡上的最新状态。',
  document_proposal_busy:'这份方案正在处理，请稍后查看结果。',
  document_undo_source_changed:'当前版本已在磁盘上被修改，本次撤销已停止。请保留手改文件并核对内容。',
  document_undo_not_latest:'这次修改之后已有新版，请到最新一次修改的卡片查看。',
  document_undo_snapshot_unavailable:'无法核对应用前的文档快照，本次撤销已停止。',
  document_proposal_not_applied:'请打开最新一次已应用的文档修改。',
  document_proposal_changed:'修改方案已变化，请重新核对对照。',
  document_proposal_invalid:'暂时无法核对这份方案保存的内容，请重新提出修改。',
  document_rebase_already_matches:'磁盘文件已包含方案中的全部修改，无需生成新版。',
  document_rebase_unavailable:'暂时无法从当前文件可靠地生成对照。请核对文件内容，保存后可再次核对。',
  document_revision_source_changed:'文件内容或版本已变化。请核对当前文件后重新提出修改。',
  document_revision_source_missing:'原位置已找不到文件。请核对文件位置或恢复原件后重新提出修改。',
  document_revision_not_latest:'已有更新版本。请基于最新版本重新提出修改。',
  document_revision_artifact_not_found:'当前项目中没有找到这份文件的生成记录。',
  document_revision_ambiguous_source:'这个位置对应多个生成记录，请指定要编辑的成果编号。',
  document_revision_spec_unavailable:'无法核对生成时保存的内容规格，本次未修订。',
  document_revision_lineage_unavailable:'无法确认成果版本的来历，本次未修订。',
});
Object.assign(labels,{
  gif_review_animation_required:'这份 GIF 只有一帧，无法抽帧审阅动作。',gif_review_source_unavailable:'找不到这个项目里的 GIF，请核对文件路径。',
  gif_review_source_changed:'GIF 文件已变化，请重新选择要审阅的版本。',gif_review_unreadable:'未能确认检查页的画面内容；没有记录为通过。',
  gif_review_invalid_model_receipt:'读取器没有给出可核对的帧索引，本次审阅未完成。',gif_review_limit_exceeded:'这份 GIF 超过抽帧审阅的帧数或画面大小限制。',
});

Object.assign(labels,{invalid_task_command:'请填写任务名称和命令。',invalid_task_workdir:'请选择当前项目内存在的目录。',invalid_task_timeout:'运行时限应在 1 秒到 2 小时之间。',invalid_task_artifacts:'结果文件请使用项目内相对路径，最多 20 项。',task_id_conflict:'这次提交与已有任务不一致，请查看原任务。',task_run_changed:'任务已经开始新的执行，请刷新后操作。',task_retry_unavailable:'当前任务尚不能重试，请先核对是否已停止。',task_queue_full:'待处理任务已达上限，请先完成或取消部分任务。',unknown_task:'没有找到这项任务。',task_artifact_missing:'结果文件尚未生成或不可读取。',task_artifact_changed:'结果文件已发生变化，请重新核对后打开。'});
Object.assign(labels,{invalid_skill_candidate:'经验整理请求不完整，请刷新成果后重试。',skill_candidate_changed:'经验候选已有更新，请刷新后核对。',skill_candidate_source_changed:'经验来源已变化，请重新核对当前成果。',skill_candidate_private_literal:'工作方法中仍包含个人路径或凭据内容，请调整后重新整理。',video_followup_retry:'暂时未能刷新远端进度，后台会继续查询同一个任务。'});

export class WebApi {
  constructor(base=''){this.base=base;}
  async session(){
    const response=await fetch(this.base+'/web/session',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-OpenNova-Web':'1'},body:'{}',signal:AbortSignal.timeout(15000)});
    if(!response.ok)throw Error('无法连接网页会话，请使用启动脚本显示的本机地址。');
    this.csrf=(await response.json()).csrf;
  }
  async events(cursor,onEvent,{signal,retry=true}={}){
    if(!this.csrf)await this.session();signal?.throwIfAborted();
    const response=await fetch(this.base+'/web/events',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-OpenNova-Web':'1','X-OpenNova-CSRF':this.csrf},body:JSON.stringify({cursor}),signal});
    if(!response.ok){
      const value=await response.json();
      if(retry&&sessionExpired(response,value)){await this.session();return this.events(cursor,onEvent,{signal,retry:false});}
      throw Error(value.error||'event_stream_failed');
    }
    return readEvents(response,onEvent,{cursor,signal});
  }
  async call(name,body={},retry=true){
    if(name==='browser-access'){
      // Discard the caller's object before any network request or session retry.
      try{body=browserAccessRequest(body);}catch{throw Object.assign(Error(labels.invalid_browser_access),{code:'invalid_browser_access'});}
      if(body.action!=='status'&&(globalThis.document?.hidden||globalThis.navigator?.userActivation?.isActive===false))
        throw Object.assign(Error(labels.browser_access_forbidden),{code:'browser_access_forbidden'});
    }
    if(!this.csrf)await this.session();
    let response;
    if(name==='computer-use'&&body.action==='status'&&globalThis.document?.hidden)return null;
    const imagePlanning=name==='social-image-action'&&['generate','reanalyze','repair'].includes(body.action);
    const timeout=name==='computer-use'&&['status','stop'].includes(body.action)?3000:['recast-storyboard-prepare','recast-storyboard-confirm','background-task-feature-upgrade'].includes(name)?330000:
      imagePlanning||name==='project-image-action'?185000:
      name==='project-action'&&body.action==='delete'?60000:
      name==='project-directory-pick'||name==='social-image-save'||(name==='music-action'&&body.action==='save')?125000:['recast-storyboard-regenerate','recast-edition-discard','recast-edition-options'].includes(name)?120000:name==='computer-summary'?60000:30000;
    const signal=AbortSignal.timeout(timeout);
    let planningResult;
    try{
      response=await fetch(this.base+'/web/api/'+name,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-OpenNova-Web':'1','X-OpenNova-CSRF':this.csrf},body:JSON.stringify(body),signal});
      if(imagePlanning)planningResult=await response.json();
    }
    catch(error){
      if(imagePlanning){
        const code=signal.aborted||error?.name==='TimeoutError'?'social_image_wait_timeout':'social_image_wait_lost';
        throw Object.assign(Error(labels[code]),{code});
      }
      throw Object.assign(Error('连接中断，请检查 Bot 服务；重新连接后可以继续查看结果。'),{code:'network'});
    }
    if(response.ok&&['delivery-preview','background-video-preview','background-film-production-preview','image-preview','project-edition-file','experiment-evidence','project-media-preview','project-chat-image-preview'].includes(name))return response.blob();
    const value=imagePlanning?planningResult:await response.json();
    if(retry&&sessionExpired(response,value)){await this.session();return this.call(name,body,false);}
    if(!response.ok){
      const error=Object.assign(Error(value.error||'请求失败'),{code:value.error||'request_failed'});
      if(name==='model-oauth-start'&&Number.isInteger(value.httpStatus))error.httpStatus=value.httpStatus;
      if(name==='computer-use'&&body.action==='answer'&&error.code==='computer_expired'&&['allow','deny'].includes(value.acceptedDecision)){
        error.acceptedDecision=value.acceptedDecision;
      }
      throw error;
    }
    if(name.startsWith('model-') && name!=='model-settings' && Array.isArray(value?.providers)) notifyModelSettingsChanged();
    return value;
  }
  uploadProjectAsset({projectId,slot='asset',file,purpose='',actionId=crypto.randomUUID()},retry=true){
    return this.uploadProjectFile('project-asset',projectId,file,{
      'X-OpenNova-Action-Id':String(actionId||''),'X-OpenNova-Slot':String(slot||'asset'),'X-OpenNova-Purpose':encodeURIComponent(purpose||''),
    },retry);
  }
  uploadProjectChatImage({projectId,file}){
    return this.uploadProjectFile('project-chat-image',projectId,file,{},true);
  }
  async uploadProjectFile(route,projectId,file,headers,retry){
    if(!this.csrf)await this.session();
    let response;
    try{
      response=await fetch(this.base+'/web/upload/'+route,{
        method:'POST',
        credentials:'same-origin',
        headers:{
          'Content-Type':file?.type&&/^(?:image|video)\/[\w.+-]+$/i.test(file.type)?file.type:'application/octet-stream',
          'X-OpenNova-Web':'1',
          'X-OpenNova-CSRF':this.csrf,
          'X-OpenNova-Project-Id':String(projectId||''),
          'X-OpenNova-Filename':encodeURIComponent(file?.name||'asset'),
          ...headers,
        },
        body:file,
        signal:AbortSignal.timeout(180000),
      });
    }catch{
      throw Object.assign(Error('素材上传中断，请检查本机 Bot 服务后重试。'),{code:'network'});
    }
    const value=await response.json();
    if(retry&&sessionExpired(response,value)){await this.session();return this.uploadProjectFile(route,projectId,file,headers,false);}
    if(!response.ok)throw Object.assign(Error(value.error||'上传失败'),{code:value.error||'upload_failed'});
    return value;
  }
}

Object.assign(labels,{task_step_budget_exhausted:"本轮步骤预算已用尽，已保留进度；核对结果后可接续任务。",task_token_budget_exhausted:"本轮 Token 预算不足，已停止进一步调用；核对已有结果后可接续。",task_policy_not_ready:"任务规则未能加载，本轮未启动。请检查构建与任务日志。",unknown_task_step:"没有找到该命令步骤，请核对任务与执行记录。",invalid_agent_task:"请填写任务名称、目标和有效约束。",invalid_agent_budget:"请检查执行模式、步骤和 Token 预算。",invalid_task_message:"请填写有效的补充说明（最多 4000 字）。",task_message_limit:"补充记录已达上限。",task_workspace_busy:"请等待当前作业停止后再操作工作目录。",task_apply_conflict:"原工程中的文件已经变化，无法直接应用。请保留修改并手动核对。",task_diff_changed:"文件差异已变化，请重新查看差异后再应用。",task_diff_empty:"没有待应用的修改。",task_apply_unknown:"上次应用结果尚未确认，请先检查原工程文件。",task_apply_unsupported_file:"此修改包含符号链接或特殊文件，请在工作目录中手动审阅处理。",task_workspace_not_ready:"独立工作目录尚未准备完成。",workspace_preparation_interrupted:"工作目录准备曾中断，请核对目录与任务日志。"});

Object.assign(labels,{invalid_event_rule:'请填写有效的事件来源和处理要求。',invalid_event_budget:'接续次数应为 1–5 次，有效期应为 1–168 小时。',invalid_event_source:'请选择其他后台命令的明确执行记录。',invalid_event_paths:'请填写最多 10 个项目内普通文件，排除凭据、配置与构建目录。',event_rule_limit:'接续规则数量已达上限，请先关闭不用的规则。',event_check_rule_exists:'此任务已有启用的测试接续规则。',event_rule_changed:'规则已变化，请核对最新状态后重试。',event_rule_exhausted:'规则已过期或额度用尽。如需继续，请明确添加新规则。',event_path_outside_workspace:'监听路径不在项目内，或不是普通文件。',event_file_too_large:'监听文件超过 64 KB，请缩小到明确的文本文件。',event_source_limit:'此来源已达到 200 条事件上限，请核对后重新配置。',event_source_unavailable:'事件来源暂时不可读取，请检查路径或网络。',github_auth_required:'GitHub 授权不可用，请检查仓库外的只读凭据。',github_rate_limited:'GitHub 暂时限制读取频率，将稍后重试。',github_poll_failed:'GitHub 读取失败，请检查仓库、编号和读取权限。',github_token_must_be_external:'GitHub 授权文件必须保存在工程目录外。',invalid_github_token:'GitHub 授权文件格式不正确。',github_backlog_too_large:'GitHub 待检查评论超过读取上限，请关闭再重新启用规则以建立新起点。',invalid_github_source:'请填写 owner/repo 格式仓库和有效编号。',invalid_github_authors:'请填写允许触发接续的 GitHub 用户名。'});

Object.assign(labels,{
  team_board_changed:'看板已在其他窗口更新。请核对最新内容后重新编辑。',
  invalid_team_board_item:'请检查工作事项、负责人、项目、状态和优先级，工作事项最多 500 个字。',
  invalid_team_board_dates:'请检查日期，截止日期不能早于开始日期。',
  team_board_owner_unavailable:'该员工已停用或不存在，请重新选择负责人。',
  team_board_project_unavailable:'项目已归档或不存在，请重新选择所属项目。',
  team_disabled:'团队派工已关闭，总管仍可处理任务。',unknown_team_member:'员工不存在，请重新选择。',
  member_task_type_unavailable:'该员工未开放此类工作，请调整工作类型或负责人。',team_member_disabled:'员工已停用，请选择其他负责人。',
  team_member_changed:'员工资料已变化，请关闭编辑后重新打开。',team_name_taken:'员工姓名已存在，请选择其他姓名。',
  member_has_unfinished_tasks:'员工仍有未完成任务，请完成或取消后再停用。',team_has_unfinished_tasks:'团队仍有未完成任务，请处理后再关闭团队派工。',
  invalid_team_member:'请填写有效的姓名、职责名称和工作要求。',actor_denied:'当前执行身份无权进行此操作。',
  documents_no_git_diff:'通用与资料任务的交付文件在结果区域查看，不应用到原工程。',
  invalid_task_permission:'请选择“完整执行”或“只读”权限。',conflicting_task_permission:'提交的执行权限与旧模式不一致，请刷新页面后重新创建任务。',
  invalid_workspace_mode:'请选择通用工作、代码工程或文本资料整理模板。',
  task_tool_denied:'当前任务未获准使用此工具。',task_host_tool_denied:'此任务的执行权限不包含该桌面工具。',
  task_runtime_unauthorized:'任务运行凭据无效，请核对当前执行记录。',task_runtime_stale:'任务已停止或开始了新的执行，本轮工具调用未继续。',
  actor_stale:'执行身份已过期，请刷新后核对当前任务。',actor_disabled:'该员工或团队已停用，任务不能继续执行。',
  task_tool_action_conflict:'这次工具请求与原操作不一致，请核对执行记录。',
  background_window_close_unavailable:'后台员工只能关闭本任务的标签页；共享工作窗口请交由总管处理。',
});
Object.assign(labels,{
  invalid_acceptance_criteria:'验收标准应为不超过 8000 字的文字。',invalid_management_budget:'请检查总管跟进预算，自动返工次数应为 0–5 次。',invalid_management_policy:'请检查总管跟进设置与预算范围。',
  team_supervisor_unavailable:'总管跟进服务尚未就绪，请检查服务版本。',management_budget_exhausted:'总管跟进额度已用尽，请查看成果并决定下一步。',management_task_not_configurable:'内部检查任务由总管统一管理，请操作原员工任务。',
  invalid_review_action:'请选择验收通过、返工或补充回答。',invalid_review_summary:'请填写处理说明（最多 4000 字）。',review_instruction_required:'请说明返工要求或补充回答。',review_action_conflict:'本次处理与之前提交不同，请核对最新成果。',
  review_stale:'成果或任务已更新，请查看最新版本后处理。',team_report_stale:'当前成果已不是最新版本，请刷新后核对。',unknown_team_report:'没有找到这版成果，请刷新任务。',team_report_artifact_changed:'成果文件或原件已有变化，请核对后形成新成果再处理。',
  report_not_ready_for_acceptance:'当前成果尚不具备验收条件，请核对执行状态、退出码和交付文件。',report_has_no_question:'本版成果没有待回答的问题；如需调整，请填写返工要求。',review_cleanup_unconfirmed:'原作业是否停止尚未确认，暂不能接续或返工。',
  review_paused_requires_explicit_decision:'总管检查曾暂停，请查看成果后明确下一步。',review_evidence_changed:'验收证据文件已有变化，请重新核对成果。',
  invalid_task_dependencies:'请选择最多 20 项有效前置任务，并检查优先级与截止时间。',task_dependency_cycle:'前置任务不能形成循环依赖，请调整选择。',task_dependencies_locked:'任务已开始执行，当前不能修改前置任务。',task_dependencies_require_agent:'前置成果依赖只适用于 Agent 工作任务。',
  invalid_task_handoff:'请选另一位可用员工并填写交接说明（最多 4000 字）；正在交接的任务请等待完成。',
  accepted_report_evidence_changed:'已验收成果的文件或证据发生变化，请重新核对。',management_review_incomplete:'总管检查未完整完成，请查看成果并决定下一步。',review_verification_incomplete:'本次验收未能核实全部执行结果，请查看相关命令和检查记录。',review_requires_concrete_evidence:'总管需要实际成果或执行证据，不能只凭完成摘要验收。',review_artifact_not_readable:'当前成果格式无法由总管自动核验，请人工查看后决定。',
});

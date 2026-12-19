const errors={
  recast_route_invalid:'主模型未能给出可执行的制作方式或图形参数。请核对镜头动作、标记位置和出现时间后重试。尚未提交视频。',
  recast_overlay_invalid:'图形参数或时间范围无效，请核对本镜的修改意见。',
  recast_overlay_tracking_failed:'画面中缺少稳定的人脸跟踪点，已停止叠加。请核对人脸位置和遮挡情况。',
  recast_overlay_source_invalid:'原始底片缺失或已被改动，请先恢复对应版本的原文件。',
  recast_overlay_render_failed:'本地图形合成失败，请检查磁盘空间和本地运行环境。',
  recast_overlay_font_unavailable:'本地缺少可用字体，请检查字体或调整标注文字。',
  recast_overlay_mesh_unavailable:'本地三维面部网格模型不可用，请检查应用安装后重试。',
  invalid_veda_memory:'请将配置目录中 veda.json 的 memoryGiB 设为 48 到 80 之间的整数，再提交视频。',
  recast_local_first_frames_required:'当前项目按模板逐镜制作首帧，请在整版分镜中查看结果。',
  recast_storyboard_confirmation_required:'请在当前项目的本地分镜卡上确认整版后启动制作。',
  invalid_recast_storyboard:'分镜清单、预览或时间线不完整，请核对该版分镜。',
  recast_storyboard_changed:'分镜已更新，请查看最新预览后再确认。',
  film_output_occupied:'成片路径已有另一个文件，请核对该文件后再继续本地合成。',
  invalid_film_compose:'本地合成请求缺少制作版本信息，请重新打开任务。',
  film_edit_unavailable:'当前制作状态已变化，请查看最新进度后继续。',
  film_edit_timeline_invalid:'剪辑时间线缺少可执行的素材或镜头配置，请核对这版时间线。',
  film_edit_timeline_changed:'时间线已更新，请核对最新版本后再提交合成。',
  film_edition_confirmation_mismatch:'本版时间线、生成镜头或模型与已确认分镜不一致，请核对制作计划。',
  film_edit_host_scheduled:'整片合成已在本版分镜中获准，宿主将在镜头齐备后执行。',
  film_edit_output_exists:'成片路径已有文件，请核对现有成片或为新版选择其他路径。',
  film_export_receipt_invalid:'导出文件与本轮回执不一致，请核对输出文件。',
  film_export_spec_mismatch:'导出成片的时长、画幅或帧率与计划不符，请核对本版导出规格。',
};
const shotErrors={
  film_edit_input_missing:'缺少本地素材，请补齐后继续合成。',
  film_edit_input_changed:'的素材已变化，请核对当前文件后继续合成。',
  film_edit_unsupported:'的剪辑配置尚未支持，请调整该镜的时间线配置。',
};
export function filmEditErrorText(code){
  if(typeof code!=='string')return '';
  if(Object.hasOwn(errors,code))return errors[code];
  const pair=/^(film_edit_input_missing|film_edit_input_changed|film_edit_unsupported):([\p{L}\p{N}_][\p{L}\p{N}_. -]{0,63})$/u.exec(code);
  return pair?pair[2]+' '+shotErrors[pair[1]]:'';
}

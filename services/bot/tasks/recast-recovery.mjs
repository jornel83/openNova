// A local read/download failure says nothing about whether the remote shot
// ran. Keep the remote ID and never project a failed generation for it.
import {filmEditErrorText} from '../film-edit-messages.mjs';

const messages={
  spark_upload_interrupted:'首帧上传尚未确认，需核对原任务并续传。',
  spark_upload_conflict:'原任务或首帧校验不一致，已停止续传。请保留原文件并核对任务。',
  spark_upload_memory_changed:'请先将 Veda 内存上限恢复为原任务设置，再续传。',
  video_clip_too_short:'取回的视频短于要求时长。',
  video_clip_unreadable:'无法读取取回的视频，请检查文件完整性。',
  video_clip_trim_failed:'本地视频裁切或时长校验失败，请检查 FFmpeg 和磁盘空间。',
  video_receipt_invalid:'原任务编号或回执与本地目录不匹配，请核对原记录。',
  video_file_conflict:'本地视频已存在或已被改动，请核对文件。',
  video_storage_unavailable:'无法写入本地文件，请检查磁盘空间和写入权限。',
  video_download_stalled:'连续多次取回视频失败，请检查 Spark 连接和本地空间。',
  video_poll_stalled:'连续多次未能核实任务进度，请检查 Spark 连接及原任务。',
};

// New bundled tools provide stable codes. Older runs keep their pinned tools.
function permanent(error){
  if(Object.hasOwn(messages,error?.resumeCode))return error.resumeCode;
  const text=String(error?.message??error);
  const code=error?.resumeCode??text;
  // The initial dispatch can return a stable code as a result string.
  if(code.startsWith('spark_upload_')&&Object.hasOwn(messages,code))return code;
  if(code.startsWith('recast_overlay_')&&filmEditErrorText(code))return code;
  if(/Spark output is shorter/.test(text))return 'video_clip_too_short';
  if(/Cannot inspect video|video_artifact_invalid/.test(text))return 'video_clip_unreadable';
  if(/could not trim|Trimmed Spark output differs/.test(text))return 'video_clip_trim_failed';
  if(/Destination already exists/.test(text))return 'video_file_conflict';
  if(/No space left|Permission denied|Read-only file system/.test(text))return 'video_storage_unavailable';
  if(/video_response_task_mismatch|Resume requires|Task record no longer matches|same Spark SSH host/.test(text))
    return 'video_receipt_invalid';
}

export function noteRecastFailure(record,error,phase){
  const attempts=(record.followFailures??0)+1;
  const code=permanent(error)??(phase==='uploading'?'spark_upload_interrupted':
    attempts>=5?(phase==='downloading'?'video_download_stalled':'video_poll_stalled'):null);
  return {...record,followFailures:attempts,lastError:code??'video_followup_retry',
    ...(code?{resumeCode:code}:{})};
}

export function retryDelay(record,base){
  if(record.resumeCode)return base;
  return base*2**Math.min(3,Math.max(0,(record.followFailures??0)-1));
}

export function recoveryMessage(id,code){
  if(code?.startsWith('spark_upload_')&&Object.hasOwn(messages,code))return id+' '+messages[code]+'已保留原任务编号。';
  if(code?.startsWith('recast_overlay_'))return id+' '+filmEditErrorText(code)+'已保留生成底片，可复检并继续本地叠加。';
  return id+' '+(messages[code]??messages.video_poll_stalled)+'已暂停自动查询，保留原任务编号，未重新提交。';
}

export function preflightMessage(id,error){
  const text=filmEditErrorText(error)||
    (error==='film_host_rebooted'?'电脑已重启，可以复检后继续。':
     error==='recast_disk_space'?'本地磁盘空间不足，请清理后重试。':
     /^film_first_frame_/.test(error)?'首帧缺失或已改变，请恢复已确认的首帧。':'请检查素材、模型参数和本地运行环境。');
  if(error?.startsWith('recast_overlay_'))return id+' '+text;
  return id+' 尚未提交生成。'+text;
}

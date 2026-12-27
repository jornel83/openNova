// A local read/download failure says nothing about whether the remote shot
// ran. Keep the remote ID and never project a failed generation for it.
import {filmEditErrorText} from '../film-edit-messages.mjs';
import {isHappyWanModel,sparkVeda} from '../aesthetic-video-models.mjs';
import {sparkErrors} from '../spark-messages.mjs';
import {sparkApiPaused} from '../images/providers.mjs';

// The route describes how to render the shot. Only a local pass changes
// the receipt provider, and the original model still owns the take.
export function recastReceiptMatches(record,model){
  if(!record)return false;
  if(record.route==='local')return record.provider==='local-overlay'&&record.model===model;
  if(isHappyWanModel(model))return record.provider==='bailian'&&record.model===model;
  // Old Spark receipts may identify Veda by provider or model alone.
  return model===sparkVeda.id&&(record.provider===model||record.model===model)&&
    (record.provider===undefined||record.provider===model)&&(record.model===undefined||record.model===model);
}

const fileMessages={
  video_clip_too_short:'取回的视频短于要求时长。',
  video_clip_unreadable:'无法读取取回的视频，请检查文件完整性。',
  video_clip_trim_failed:'本地视频裁切或时长校验失败，请检查 FFmpeg 和磁盘空间。',
  video_receipt_invalid:'原任务编号或回执与本地目录不匹配，请核对原记录。',
  video_file_conflict:'本地视频已存在或已被改动，请核对文件。',
  video_storage_unavailable:'无法写入本地文件，请检查磁盘空间和写入权限。',
};

const sparkMessages={
  ...fileMessages,
  ...Object.fromEntries(Object.entries(sparkErrors).filter(([code])=>sparkApiPaused(code))),
  spark_upload_interrupted:'首帧上传尚未确认，需核对原任务并续传。',
  spark_upload_conflict:'原任务或首帧校验不一致，已停止续传。请保留原文件并核对任务。',
  spark_upload_memory_changed:'请先将 Veda 内存上限恢复为原任务设置，再续传。',
  video_download_stalled:'连续多次取回视频失败，请检查 Spark 连接和本地空间。',
  video_poll_stalled:'连续多次未能核实任务进度，请检查 Spark 连接及原任务。',
};

const cloudMessages={
  ...fileMessages,
  bailian_credentials_unavailable:'请在「设置 → 媒体生成 → 阿里云百炼」中检查北京地域的 API Key。',
  happywan_credentials:'请检查百炼北京地域的 API Key。',
  happywan_workspace:'请检查百炼工作空间及模型授权。',
  happywan_invalid_task:'百炼任务编号无效，请核对原回执。',
  happywan_invalid_response:'百炼任务回执异常，请核对原任务。',
  happywan_api:'无法查询百炼任务，请检查百炼授权及原任务。',
  happywan_download_url:'取回地址不可用，请核对百炼任务和视频有效期。',
  video_download_stalled:'连续多次取回视频失败，请检查百炼连接和本地空间。',
  video_poll_stalled:'连续多次未能核实任务进度，请检查百炼连接及原任务。',
};

// New bundled tools provide stable codes. Older runs keep their pinned tools.
function permanent(error,cloud){
  const text=String(error?.message??error);
  const code=String(error?.resumeCode??text);
  // The initial dispatch can return a stable code as a result string.
  if(cloud&&code.startsWith('spark_upload_'))return 'video_receipt_invalid';
  if(Object.hasOwn(cloud?cloudMessages:sparkMessages,code))return code;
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
  const cloud=record.provider==='bailian';
  const code=permanent(error,cloud)??(!cloud&&!record.sparkApiDigest&&phase==='uploading'?'spark_upload_interrupted':
    attempts>=5?(phase==='downloading'?'video_download_stalled':'video_poll_stalled'):null);
  return {...record,followFailures:attempts,lastError:code??'video_followup_retry',
    ...(code?{resumeCode:code}:{})};
}

export function retryDelay(record,base){
  if(record.resumeCode)return base;
  return base*2**Math.min(3,Math.max(0,(record.followFailures??0)-1));
}

export function recoveryMessage(id,code,model){
  const messages=isHappyWanModel(model)?cloudMessages:sparkMessages;
  if(code?.startsWith('spark_upload_')&&Object.hasOwn(messages,code))return id+' '+messages[code]+'已保留原任务编号。';
  if(code?.startsWith('recast_overlay_'))return id+' '+filmEditErrorText(code)+'已保留生成底片，可复检并继续本地叠加。';
  const message=Object.hasOwn(messages,code)?messages[code]:messages.video_poll_stalled;
  return id+' '+message+'已暂停自动查询，保留原任务编号，未重新提交。';
}

export function preflightMessage(id,error){
  const text=filmEditErrorText(error)||(Object.hasOwn(cloudMessages,error)&&cloudMessages[error])||
    (Object.hasOwn(sparkErrors,error)&&sparkErrors[error])||
    (error==='film_host_rebooted'?'电脑已重启，可以复检后继续。':
     error==='recast_disk_space'?'本地磁盘空间不足，请清理后重试。':
     /^film_first_frame_/.test(error)?'首帧缺失或已改变，请恢复已确认的首帧。':'请检查素材、模型参数和本地运行环境。');
  if(error?.startsWith('recast_overlay_'))return id+' '+text;
  return id+' 尚未提交生成。'+text;
}

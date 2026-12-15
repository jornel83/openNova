import { taskMediaStatus } from './task-view.mjs';
import { generationView } from './file-state.mjs';

export function arkCredentialNotice(records) {
  let missing = 0, invalid = 0, rejected = 0, unsubmittedImages = 0, unsubmittedOther = 0;
  for (const record of records) {
    if (!['image_generate', 'gif_generate'].includes(record.operation) || record.generation?.provider === 'spark') continue;
    const code = record.error?.code ?? record.error;
    const generation = record.generation;
    if (code === 'ark_request_rejected' && (generation?.httpStatus === 401 ||
        /^(InvalidApiKey|Unauthorized)(\.|$)/i.test(generation?.errorCode ?? ''))) {
      rejected++;
      continue;
    }
    if (code === 'image_credential_missing' || code === 'gif_credential_missing') missing++;
    else if (code === 'image_credential_invalid' || code === 'gif_credential_invalid') invalid++;
    else continue;
    if (generation?.remoteCalls === 0 && !generation.taskId) {
      if (record.operation === 'image_generate') unsubmittedImages++;
      else unsubmittedOther++;
    }
  }
  if (!missing && !invalid && !rejected) return null;
  const title = rejected ? '方舟未接受本次鉴权' : invalid ? '本机方舟 Ark 凭证无法使用' : '尚未配置方舟 Ark 凭证';
  const count = unsubmittedImages + unsubmittedOther;
  const prefix = !count ? '' : unsubmittedOther ? `${count} 个生成请求未提交。` : `${count} 张图片未提交。`;
  return { title, summary: prefix + '请在「媒体生成」检查并保存凭证，再回到这里重试。' };
}

const toolLabels = {
  read: '读取文件', glob: '查找文件', grep: '搜索工程', edit: '修改文件', write: '写入文件',
  file: '修改文件', bash: '执行命令', shell: '执行命令', memory: '更新记忆', remember: '保存记忆', forget: '更新记忆',
  browser: '操作网页', browser_open: '打开网页', browser_read: '读取网页', browser_click: '操作网页',
  browser_fill: '填写网页', browser_scroll: '浏览网页', browser_close: '关闭工作页面', nova_show: '打开 Nova 对话窗口',
  document_open: '打开文件', document_read: '读取文档', document_generate: '生成文档', document_proposal_decide: '处理文档修改',
  web_search: '联网搜索', web_fetch: '后台读取资料', research_sources: '回查来源', web_request: '获取接口数据',
  research_exec: '运行研究脚本', research_derive: '记录脚本结果', research_note: '保存研究笔记',
  image_generate: '生成图片', gif_generate: '制作 GIF', gif_review: '抽帧审阅 GIF', media_export: '本地导出媒体',
  project_handoff: '开发任务交接', project_edition: '成果版本', project_experiment: '实验记录',
};
export function operationLabel(record) {
  return toolLabels[record.tool] || toolLabels[record.operation] || record.operation || '处理任务';
}

export const statusLabels = {
  cancelled: '已取消', pending: '旧方案未执行', applying: '正在保存', applied: '已保存', approved: '已批准',
  rejected: '已拒绝', conflict: '需要重新核对', needs_clarification: '待明确文件', failed: '执行失败',
  completed: '已完成', dispatched: '打开请求已发送', unknown: '结果待核对',
  running: '执行中', timed_out: '已超时', interrupted: '已中断',
};
const gifPhases={preparing:'准备参考图',generating:'正在准备生成',submitting:'正在提交',polling:'正在生成视频',downloading:'正在下载视频',delivering:'正在导出 GIF'};
function gifStatus({phase,status,generation}){
  if(status==='running')return gifPhases[phase]||(generation?.taskId?'正在跟进 Seedance':'正在制作 GIF');
  if(status==='pending')return generation?.taskId?'正在跟进 Seedance':'待继续查询';
  if(status==='partial')return '部分文件已保存';
  return statusLabels[status];
}

export function operationStatus(record, doc = record.operation === 'document_generate' ? generationView(record) : null) {
  if (doc?.status) return doc.status;
  if (record.operation === 'gif_generate') return gifStatus(record) || '等待结果';
  if (record.operation === 'image_generate' && record.status === 'pending') return taskMediaStatus(record);
  if (record.status === 'pending' && (record.kind === 'tool' || record.executionMode === 'direct')) return '等待执行';
  return statusLabels[record.status] || '等待结果';
}

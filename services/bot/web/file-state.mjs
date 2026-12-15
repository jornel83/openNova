import {diagnosticHint,errorEvent} from '../../agent/errors.mjs';

/** A read receipt describes saved bytes; opening an app does not imply a read. */
function pageLabel(range,pageCount){
  if(!range||![range.startPage,range.endPage].every(page=>Number.isSafeInteger(page)&&page>0)||range.startPage>range.endPage||
    pageCount!=null&&(!Number.isSafeInteger(pageCount)||pageCount<range.endPage))return '';
  return `原文第 ${range.startPage===range.endPage?range.startPage:`${range.startPage}–${range.endPage}`} 页${pageCount!=null?`（共 ${pageCount} 页）`:''}`;
}
function pdfScopeLabel(scope){return scope?.mode==='pdf_pages'?pageLabel(scope,scope.pageCount):'';}
export function fileReadLabel(file={}) {
  if(file.invalid||file.diskStatus==='missing')return '文件已失效';
  if(file.artifactId&&file.diskStatus==='changed')return '磁盘版本与生成记录不同；继续修改前需核对';
  if(file.diskStatus==='changed')return '磁盘文件已更新，需重新读取';
  if(file.imageOperationId)return '继续改图时使用此版本';
  if(file.readStatus==='read'||file.readStatus==='partial'){
    const pages=pdfScopeLabel(file.readScope);
    if(pages)return `${pages} · ${file.readStatus==='partial'?'仅能确认部分内容':'已按本次问题读取'}`;
    return file.readStatus==='partial'?'已按本次问题读取部分内容':'已按本次问题读取保存版本';
  }
  if(file.artifactId&&file.generationStatus==='completed'){
    return Number.isSafeInteger(file.revision)&&file.revision>1?`已保存第 ${file.revision} 版 · 旧版保留在原位置`:'已保存生成的文档';
  }
  if(file.contentAccess==='native_file')return '正文可按需读取';
  if(file.contentAccess==='text_file')return '文本可另行读取磁盘保存版本';
  return '此格式正文尚未接入';
}

export const proposalStatusLabels={pending:'待确认',applied:'已应用',undone:'已撤销',discarded:'已放弃',conflict:'原文件有变化'};

export function documentProposal(row){
  const p=row?.proposal;
  return row?.operation==='document_generate'&&row.action==='revise'&&row.status==='completed'&&
    p?.id&&Object.hasOwn(proposalStatusLabels,p.status)&&['docx','pdf'].includes(p.format)?p:null;
}

/** Only a published artifact denotes a saved document; staging paths are not deliverables. */
export function generationView(row={}){
  const result={title:row.action==='revise'?'修订文档':row.action==='inspect'?'查看可修改内容':'生成文档'};
  const proposal=documentProposal(row);
  if(proposal)return {title:(proposal.format==='pdf'?'PDF':'Word')+' 修改对照',status:proposalStatusLabels[proposal.status],proposal};
  if(row.status==='completed'&&row.action==='inspect')return {...result,status:'已查看',summary:'已取得生成时保存的内容规格。'};
  if(row.status==='completed'&&row.artifact?.path){
    const a=row.artifact,revision=Number.isSafeInteger(a.revision)&&a.revision>1;
    return {...result,status:revision?`已保存第 ${a.revision} 版`:'已保存',path:a.path,previousPath:a.parentPath,
      summary:[row.contentValidation?.status==='passed'&&'内容核验通过',row.layoutValidation?.visual?.status==='not_checked'&&'未检查逐页外观'].filter(Boolean).join('；')};
  }
  if(row.error==='document_revision_source_changed')return {...result,status:'磁盘版本冲突',summary:'文件在 Nova 保存后已发生变化。本次未生成新版，磁盘文件未被覆盖。',sourcePath:row.errorDetails?.path};
  if(row.error==='document_revision_source_missing')return {...result,status:'找不到原文件',summary:'本次未生成新版。请核对原文件位置。',sourcePath:row.errorDetails?.path};
  if(row.error==='document_revision_not_latest')return {...result,status:'已有更新版本',summary:'当前引用的是旧版。本次未生成文件，请从最新版本继续修改。',latestPath:row.errorDetails?.latestPath};
  if(row.error==='document_target_exists')return {...result,status:'文件名冲突',summary:'目标位置已有文件，本次未覆盖。'};
  if(row.status==='running')return {...result,summary:row.action==='inspect'?'正在查找生成记录…':row.action==='revise'?'正在核对原件并整理修改对照…':'正在生成文档…'};
  return {...result,summary:row.status==='interrupted'?'操作已中断，请核对保存记录。':undefined};
}

export function readOperationReceipt(record){
  const pages=pdfScopeLabel(record.readScope),remaining=pageLabel(record.recovery?.remainingRange);
  const result=record.status==='completed'&&['read','partial'].includes(record.readStatus)?fileReadLabel({readStatus:record.readStatus,readScope:record.readScope}):
    [pages&&`本次范围：${pages}`,record.status==='running'?'等待读取结果':'未取得已确认的读取结果'].filter(Boolean).join(' · ');
  const window=record.source?.entry==='desktop_open'?(record.source.app||'桌面')+' 文档窗口':'';
  return [window,result,record.diskStatus==='changed'?'读取后磁盘版本已更新':record.diskStatus==='missing'?'磁盘原件已移除':'',remaining&&`可继续读取：${remaining}`].filter(Boolean).join(' · ');
}

const readFailureLabels={
  native_file_unreadable:'模型未能从这份附件中确认所问的内容。',
  invalid_file_read_result:'模型返回的附件读取结果格式异常，请重试。',
  file_not_found:'指定位置找不到文件，请核对路径。',
  file_access_denied:'OpenNova 没有读取此文件的权限。',
  file_empty:'文件为空，请核对保存的版本。',
  file_too_large:'文件超出读取大小上限。PDF 可指定较小的页码范围。',
  file_format_mismatch:'文件内容与扩展名不符，请核对文件格式。',
  file_changed_read_again:'文件版本已变化，请重新选择要读取的版本。',
  file_changed_during_read:'读取期间文件已变化，请重读保存后的版本。',
  file_snapshot_corrupt:'本地文件快照校验失败，请重新读取原件。',
  unsupported_file_type:'所选文件类型暂不支持读取。',
  current_file_required:'请指定要读取的文件。',
  file_search_incomplete:'未能完成文件查找，请提供完整路径。',
  invalid_pdf_page_range:'请提供有效的 PDF 起止页码。',
  pdf_page_range_out_of_bounds:'指定页码超出了 PDF 的页数。',
  pdf_page_range_too_large:'所选页数过多，请缩小页码范围。',
  pdf_pages_output_too_large:'选中页面超出读取大小上限，请缩小页码范围。',
  pdf_encrypted:'PDF 受密码保护，请选择已解锁的副本。',
  pdf_unreadable:'无法解析这份 PDF，请核对原件。',
  pdf_pages_failed:'无法提取指定的 PDF 页面，请核对原件。',
  pdf_pages_runtime_unavailable:'本机 PDF 页面读取组件不可用。',
  pdf_pages_timeout:'提取 PDF 页面超时，请缩小页码范围后重试。',
  pdf_range_requires_pdf:'按页读取适用于 PDF 文件。',
  invalid_file_read:'文档读取参数无效，请重新指定文件及阅读目标。',
  invalid_file_path:'文件路径无效，请核对保存位置。',
  file_not_local:'请选择本机已保存的文件。',
  project_request_mismatch:'读取时项目或任务已切换，请在原项目中重试。',
  project_work_request_required:'请在文件所属项目中重新读取。',
  agent_timeout:'文档读取超时，可以缩小读取范围后重试。',
};

export function documentReadFailure(record){
  if(record.operation!=='document_read'||record.status!=='failed')return '';
  const limitation=typeof record.limitation==='string'?record.limitation.trim():'';
  if(limitation){
    // This receipt predates support for the other model providers.
    if(limitation==='当前模型不支持 OpenNova 的原生附件读取。可在工作台设置中切换到 ChatGPT 后重试。')
      return '当时的 OpenNova 版本只支持通过 ChatGPT 读取附件。可以用当前版本重新读取。';
    return limitation;
  }
  const code=record.diagnostic?.code??record.error?.code??record.error;
  if(typeof code==='string'&&Object.hasOwn(readFailureLabels,code))return readFailureLabels[code];
  if(errorEvent({code}).code==='agent_runtime_failed')return '这次文档读取失败，记录中没有详细原因。';
  return diagnosticHint(record.diagnostic??{code});
}

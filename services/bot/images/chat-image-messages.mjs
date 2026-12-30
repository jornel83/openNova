// Shared by the host tool response, saved drafts and the workbench.
const legacyReferenceNotice='上次未能核对图片引用，旧记录没有说明具体原因。请在原项目的原对话中重新发送需求，系统会重新核对。';
export const chatImageReferenceErrors={
  image_reference_directory_unverified:'无法核对原项目目录。请确认原磁盘已挂载，项目仍在原位置，再重试。',
  image_reference_history_unverified:'无法核对历史图片的来源或授权。请在原项目、原会话中核对引用记录，或明确选择要使用的图片。',
  image_reference_changed:'无法核对所选图片，请确认引用的文件和版本。',
  image_reference_file_changed:'原图或引用的图片已缺失或发生变化。请恢复原文件，或重新选择要使用的图片。',
};

// A summary can omit the receipt body, but must preserve this distinction.
export function hasImageSubmission(record){
  return !!(record.hasImageSubmission||record.receipt||record.artifact?.path||record.artifactPath||
    record.providerTaskId||Object.values(record.generation??{}).some(value=>value!=null));
}
export function imageReferenceNotice(record){
  if(record.status!=='failed'||record.imagePlan?.revoked)return;
  const code=record.error?.code??record.error;
  // Related tasks reconstruct an empty generation object without a receipt.
  // Never suggest resending a request that could already have been sent.
  if(code==='image_reference_changed'&&record.phase==='preparing'&&!record.imagePlan&&!hasImageSubmission(record))
    return legacyReferenceNotice;
  if(Object.hasOwn(chatImageReferenceErrors,code))return chatImageReferenceErrors[code];
}

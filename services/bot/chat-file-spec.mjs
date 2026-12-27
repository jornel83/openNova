// Shared allowlist for general project attachments. Documents are never served as inline media.
export const audioTypes = Object.freeze({
  '.wav':'audio/wav', '.mp3':'audio/mpeg', '.flac':'audio/flac',
  '.m4a':'audio/mp4', '.aac':'audio/aac', '.ogg':'audio/ogg',
});
export const videoTypes = Object.freeze({
  '.mp4':'video/mp4', '.m4v':'video/mp4', '.mov':'video/quicktime', '.webm':'video/webm',
});
export const documentTypes = Object.freeze({
  '.pdf':'application/pdf', '.docx':'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx':'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.md':'text/markdown', '.txt':'text/plain', '.log':'text/plain', '.csv':'text/csv',
  '.tsv':'text/tab-separated-values', '.json':'application/json', '.yml':'application/yaml', '.yaml':'application/yaml',
});
export const CHAT_MEDIA_MAX_BYTES = 200 * 1024 * 1024;
export const CHAT_DOCUMENT_MAX_BYTES = 20 * 1024 * 1024;
export const CHAT_FILE_TOTAL_BYTES = 512 * 1024 * 1024;
export const CHAT_FILE_MAX_COUNT = 10;

import { CHAT_IMAGE_ACCEPT } from '../chat-image-spec.mjs';
import {
  audioTypes, videoTypes, documentTypes, CHAT_MEDIA_MAX_BYTES, CHAT_DOCUMENT_MAX_BYTES,
} from '../chat-file-spec.mjs';

const imageTypes = new Set(CHAT_IMAGE_ACCEPT.split(','));
const media = new Set([...Object.keys(audioTypes), ...Object.keys(videoTypes)]);
export const PROJECT_FILE_ACCEPT = [...media, ...Object.keys(documentTypes), CHAT_IMAGE_ACCEPT].join(',');

export function isChatImage(file) {
  return imageTypes.has(file.type.toLowerCase());
}

function extensionOf(file) {
  const dot = file.name.lastIndexOf('.');
  return dot > 0 ? file.name.slice(dot).toLowerCase() : '';
}

export function isProjectAudio(file) {
  return Object.hasOwn(audioTypes, extensionOf(file));
}

export function projectFileError(file) {
  const extension = extensionOf(file);
  const limit = media.has(extension) ? CHAT_MEDIA_MAX_BYTES : Object.hasOwn(documentTypes, extension) ? CHAT_DOCUMENT_MAX_BYTES : 0;
  if (!limit) return file.name + ' 格式不支持，请添加音频、视频、图片或常用文档。';
  if (file.name.length > 240 || /[/\\\p{Cc}]/u.test(file.name)) return '文件名无效，请重命名后重试。';
  if (!file.size) return file.name + ' 是空文件。';
  if (file.size > limit) return file.name + ' 超过单个文件 ' + limit / (1024 * 1024) + ' MB 限制。';
  return null;
}

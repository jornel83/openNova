import {withComputerVision} from './computer-vision.mjs';
import {modelCapabilities} from './model-capabilities.mjs';

// Keep native attachment references in durable Harness history. Inline the pixels
// only in the transient request built for the selected upstream model.
const requestBudget = 16 * 1024 * 1024;
const imageBudget = 2 * 1024 * 1024;

// Keep Harness image accounting and the outgoing request on the same limits.
export const chatImageTarget = ({width,height}) => ({
  width, height, maxImageBytes:imageBudget, imageTargetBytes:imageBudget,
});

export function supportsChatImages(provider) {
  return modelCapabilities(provider).vision;
}

const hasImage = message => message.content.some(block => block.type === 'image');
const placeholder = ref => ({type:'text', text:'[图片引用 '+(ref.name || '图片')+'，本次未附图像数据]'});

export async function prepareVisionRequest(options, selected, attachments, {computerVision=false}={}) {
  const {messages, remaining} = await projectAttachments(options, selected, attachments);
  // Even a text-only or disabled route must redact earlier desktop tool output.
  const outgoing = await withComputerVision(options, selected, messages, Math.min(remaining, imageBudget), computerVision);
  return outgoing === options.messages ? options : {...options, messages:outgoing};
}

async function projectAttachments(options, selected, attachments) {
  if (!options.messages.some(hasImage)) return {messages:options.messages, remaining:requestBudget};
  const messages = options.messages.slice();
  const latestUser = messages.findLastIndex(message =>
    message.role === 'user' && (!message.source || message.source.kind === 'user'));
  const supportsImages = supportsChatImages(selected);
  const versions = new Map();
  let remaining = requestBudget;
  // Fill the bounded request from newest to oldest, preserving block order in every message.
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!hasImage(message)) continue;
    const content = message.content.slice();
    for (let j = content.length - 1; j >= 0; j--) {
      const block = content[j];
      if (block.type !== 'image') continue;
      const ref = block.attachment;
      if (!ref?.attachmentId || !ref.mediaType) throw Error('chat_image_unreadable');
      const current = options.purpose !== 'compaction' && i === latestUser;
      if (current && !supportsImages) throw Error('chat_image_model_unsupported');
      if (!supportsImages || block.offloaded || options.purpose === 'compaction' || message.role !== 'user' || remaining <= 0) {
        if (current) throw Error('chat_image_unreadable');
        content[j] = placeholder(ref);
        continue;
      }
      if (!attachments) throw Error('chat_image_unreadable');
      let version = versions.get(ref.attachmentId);
      if (!version) {
        options.signal?.throwIfAborted();
        try {
          version = await attachments.readImageRequest(ref, chatImageTarget(ref), options.signal);
        } catch {
          options.signal?.throwIfAborted();
          throw Error('chat_image_unreadable');
        }
        versions.set(ref.attachmentId, version);
      }
      if (version.data.length > remaining) {
        if (current) throw Error('chat_image_unreadable');
        remaining = 0;
        content[j] = placeholder(ref);
        continue;
      }
      remaining -= version.data.length;
      content[j] = {type:'request-image', url:'data:'+version.mediaType+';base64,'+Buffer.from(version.data).toString('base64')};
    }
    messages[i] = {...message, content};
  }
  return {messages, remaining};
}

export function visionUserContent(content, format) {
  if (!content.some(block => block.type === 'request-image')) return null;
  return content.map(block => {
    if (block.type === 'text') return {type:format === 'responses' ? 'input_text' : 'text', text:block.text};
    if (block.type !== 'request-image') throw Error('unsupported_content');
    return format === 'responses'
      ? {type:'input_image', image_url:block.url, detail:'auto'}
      : {type:'image_url', image_url:{url:block.url}};
  });
}

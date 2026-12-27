import {audioTypes,videoTypes,documentTypes,CHAT_MEDIA_MAX_BYTES,CHAT_DOCUMENT_MAX_BYTES} from '../chat-file-spec.mjs';

export function attachmentSpec(ext) {
  if (audioTypes[ext]) return {kind:'audio', contentType:audioTypes[ext], maxBytes:CHAT_MEDIA_MAX_BYTES};
  if (videoTypes[ext]) return {kind:'video', contentType:videoTypes[ext], maxBytes:CHAT_MEDIA_MAX_BYTES};
  if (documentTypes[ext]) return {kind:'document', contentType:documentTypes[ext], maxBytes:CHAT_DOCUMENT_MAX_BYTES};
}

// Lightweight container signatures for admission, not a claim that all streams decode.
const boxes = new Set(['ftyp','moov','mdat','wide','free','skip','pnot']);
export function attachmentHeader(ext, header) {
  const sig = header.toString('latin1');
  switch (ext) {
    case '.wav': return /^(RIFF|RF64)/.test(sig) && sig.slice(8,12)==='WAVE';
    case '.flac': return sig.startsWith('fLaC');
    case '.ogg': return sig.startsWith('OggS');
    case '.mp3': return sig.startsWith('ID3') || (header[0]===255 && (header[1]&0xe6)===0xe2);
    case '.aac': return sig.startsWith('ID3') || (header[0]===255 && (header[1]&0xf6)===0xf0);
    case '.m4a': return sig.slice(4,8)==='ftyp';
    case '.mp4': case '.m4v': case '.mov': return boxes.has(sig.slice(4,8));
    case '.webm': return header.length>=4 && header.readUInt32BE(0)===0x1a45dfa3;
    case '.pdf': return sig.startsWith('%PDF-');
    case '.docx': case '.xlsx': case '.pptx': return sig.startsWith('PK\x03\x04');
    default: return !!documentTypes[ext] && !header.includes(0);
  }
}

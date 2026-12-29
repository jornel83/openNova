import { CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_MAX_COUNT, CHAT_IMAGE_TOTAL_BYTES } from '../chat-image-spec.mjs';

// A workflow revision guards writes. A draft belongs to the actual cut and its
// source material, which can survive many visual reviews and consent changes.
export function videoEditScope(w) {
  if (!w) return null;
  if (!w.board || w.proposal || w.pendingRepair || w.candidate ||
      (w.job && !['visualReview','inspect'].includes(w.job.kind)))
    return JSON.stringify([w.projectId,w.revision]);
  const cut=w.versions?.find(v=>v.number===w.currentVersion);
  const shots=w.board.shots.map(({audit,keyframe,fixText,useEmbedded,...shot})=>
    [shot,keyframe?.image,keyframe?.locked]);
  const looks=Object.entries(w.board.looks).map(([key,l])=>[key,l.image,l.name,l.description]);
  return JSON.stringify([w.projectId,w.stage,w.currentVersion,cut?.video,cut?.createdAt,
    w.brief.ratio,w.brief.quality,w.fps,w.coverAt,w.captions,w.music,shots,looks]);
}

export function feedbackLabel(ref) {
  const version = ref.version == null ? '分镜' : '第 ' + ref.version + ' 版';
  if (!Number.isInteger(ref.shotIndex) || !Number.isFinite(ref.time)) return version;
  const ms = Math.round(ref.time * 1000);
  const pad = n => String(n).padStart(2, '0');
  return version + ' · 第 ' + (ref.shotIndex + 1) + ' 镜 · ' + pad(Math.floor(ms/60000)) +
    ':' + pad(Math.floor(ms/1000)%60) + '.' + String(ms%1000).padStart(3,'0');
}

export function addFeedbackFrame(images, previous, file) {
  // Exactly one frame sets the target. Other references and their order survive a retake.
  const next = images.filter(image => image !== previous?.file);
  if (!file?.size || file.size > CHAT_IMAGE_MAX_BYTES) throw Error('chat_image_too_large');
  if (next.length >= CHAT_IMAGE_MAX_COUNT) throw Error('invalid_chat_image_selection');
  if (next.reduce((bytes, item) => bytes + item.size, file.size) > CHAT_IMAGE_TOTAL_BYTES)
    throw Error('chat_images_too_large');
  return [...next, file];
}

export function feedbackReference(w, frame, uploaded, imageIds) {
  const ref = {revision:w.revision,version:w.currentVersion ?? null};
  if (!frame) return ref;
  // Deduplication can shift this index, so bind the actual acknowledged upload.
  const imageIndex = imageIds?.indexOf(uploaded.get(frame.file)?.imageId) ?? -1;
  const {version,video,time,shotIndex} = frame;
  if (imageIndex < 0 || !w.versions.some(v => v.number === version && v.video === video))
    throw Error('short_video_feedback_invalid');
  return {...ref,version,video,time,shotIndex,imageIndex};
}

export function canPlanFromFeedback(w, ref) {
  return w?.stage === 'chat' && w.status === 'ready' && !w.pendingRepair && !!ref && ref.revision === w.revision &&
    ref.version === (w.currentVersion ?? null) && (!ref.video || !w.unsavedCut);
}

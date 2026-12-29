/** Speech timing and media identity are local. Only the authorized reviewer can
 * identify text, labels or duplicated lines; missing evidence stays unknown. */
export function checkReviewFailure(error,signal){
  signal?.throwIfAborted();
  if(['project_asset_changed','project_directory_unavailable','project_state_changed',
      'short_video_changed','short_video_analysis_permission'].includes(error?.message))throw error;
}

export async function visualEvidence(reviewVisual,options,signal){
  signal?.throwIfAborted();
  if(!reviewVisual)return;
  try{
    const review=await reviewVisual(options);
    signal?.throwIfAborted();
    if(['passed','failed','uncertain','accepted'].includes(review?.status))return review;
  }catch(error){
    checkReviewFailure(error,signal);
  }
}

// Pre-upgrade cached reports sometimes said "passed" while also naming
// problem cells. Missing cells in older reports do not imply a contradiction.
export const contradictoryCells=r=>r?.status==='passed'&&r.cells!==undefined&&
  (!Array.isArray(r.cells)||r.cells.length>0);

export function reviewedText(review){
  if(contradictoryCells(review))return 'unknown';
  if(review?.checked!==true||review.partial||!['passed','failed'].includes(review.status))return 'unknown';
  if(review.embeddedText==='present'||review.duplicates===true||review.embeddedKinds?.length)return 'present';
  return review.embeddedText==='clear'?'clear':'unknown';
}

const round=n=>Math.round(n*10000)/10000;
export function validBand(r){
  return !!r&&[r.x,r.y,r.w,r.h].every(Number.isFinite)&&r.x>=0&&r.y>=0&&r.w>=.01&&r.h>=.01&&
    r.h<=.22&&r.x+r.w<=1&&r.y+r.h<=1;
}

// Source timestamps may include an automatic trim or a speech-rate adjustment.
// A model rectangle is a candidate for human inspection, never a repair order.
export async function inspectFrames({shot,audio,duration,reviewVisual,signal}){
  const start=audio.offset,limit=audio.audioEnd??start+shot.seconds,end=Math.min(duration,limit);
  const visualReview=end>start?await visualEvidence(reviewVisual,{start,end},signal):undefined;
  return visualFields(shot,visualReview,start,limit,end);
}

function visualFields(shot,visualReview,start,limit,end){
  const embeddedText=reviewedText(visualReview),burnIn=embeddedText==='present';
  const visualChecked=embeddedText!=='unknown';
  const embeddedKinds=burnIn?visualReview.embeddedKinds??[]:[];
  const physicalText=visualChecked&&visualReview.physicalText===true;
  const duplicates=burnIn&&visualReview.duplicates===true;
  const missing=visualChecked?visualReview.missing??[]:[];
  const warnings=[],captionCandidates=[];
  if(burnIn){
    const at=t=>round((t-start)*shot.seconds/(limit-start));
    for(const r of visualReview.regions??[]){
      if(!validBand(r)||!Number.isFinite(r.start)||!Number.isFinite(r.end)||r.start<start||r.end>end||r.end-r.start<.04)continue;
      const from=at(r.start),to=at(r.end);
      if(to-from<.04)continue;
      const {x,y,w,h}=r;
      captionCandidates.push({x,y,w,h,start:from,end:to});
    }
    warnings.push(duplicates?'视觉审阅发现重复叠字，请回看对应时段。':'原片已有字幕或标题，请检查是否重复叠字。');
  }else if(embeddedText==='unknown')warnings.push('尚未确认片内文字，请视觉审阅或人工复核。');
  if(missing.length)warnings.push('抽帧未见部分计划动作，补拍前请回看原片。');
  if(visualReview?.status==='failed'||visualReview?.status==='uncertain')
    warnings.push(...(visualReview.issues?.length?visualReview.issues:[visualReview.reason]).filter(Boolean));
  const visualWarnings=[...new Set(warnings)];
  return {visualChecked,visualReview,burnIn,embeddedText,embeddedKinds,physicalText,duplicates,missing,
    warnings:[...visualWarnings],visualWarnings,repairs:[],captionCandidates};
}

// Replace only conclusions about visible content on reinspection. Legacy audits
// mixed technical, audio and visual messages in a single array.
const legacyVision=new Set([
  '未完成片内字幕定位，请复核。','仅部分样本可判读，请复核。','抽帧中人物外观或出镜安排可能有偏差。',
  '抽帧未见部分计划动作，补拍前请回看原片。','部分动作无法从抽帧确认。','视觉检查未完成，请人工核对动作与字幕。',
  '可能已有片内字幕或标题，请检查是否重复叠字。','疑似片内文字，请核对字幕、标题与实物标签。',
  '无法确认片内文字，请人工复核。','同一时段出现多行疑似文字，请复核是否重复。',
  '原片文字无法判读，请复核后再加字幕。','原片疑似已有文字，请先复核冲突时段。',
  '原片已有叠字，请先复核冲突时段。','未能完成画面检查，请手动核对。',
]);
export function mergeShotVisual(shot,visualReview){
  const audit=shot.audit??{offset:shot.offset??0,cues:[]};
  const start=shot.manualOffset?shot.offset??0:audit.audioStart??audit.offset??shot.offset??0;
  const limit=shot.manualOffset?start+shot.seconds:audit.audioEnd??start+shot.seconds;
  const visual=visualFields(shot,visualReview,start,limit,Math.min(audit.sourceDuration??limit,limit));
  if(visualReview?.textOnly&&audit.missing?.length){
    visual.missing=audit.missing;
    visual.warnings.push('抽帧未见部分计划动作，补拍前请回看原片。');
    visual.visualWarnings=[...visual.warnings];
  }
  const retained=(audit.warnings??[]).filter(s=>!legacyVision.has(s)&&!audit.visualWarnings?.includes(s));
  return {...audit,...visual,warnings:[...new Set([...retained,...visual.warnings])]};
}

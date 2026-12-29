/** Image text never belongs in model requests. These cues use shot-relative output seconds. */
import {reviewedText,validBand} from './short-video-audit-vision.mjs';
export const overlayPositions={dialogue:'bottom',teaching:'middle',title:'top'};
const valid=(row,seconds)=>row&&Number.isFinite(row.start)&&Number.isFinite(row.end)&&
  row.start>=0&&row.end<=seconds&&row.end-row.start>=.04-1e-8;
const invalid=()=>{throw Error('short_video_invalid');};
const order=(a,b)=>a.start-b.start||a.end-b.end;

export function normalizeOverlays(rows,seconds){
  if(!Array.isArray(rows)||rows.length>32||!Number.isInteger(seconds)||seconds<1||seconds>15)invalid();
  let length=0;
  return Array.from(rows,row=>{
    if(!valid(row,seconds)||typeof row.kind!=='string'||!Object.hasOwn(overlayPositions,row.kind)||
      typeof row.text!=='string'||!row.text.isWellFormed()||/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(row.text)||
      !row.text.trim()||row.text.length>500||(length+=row.text.length)>4000)invalid();
    const {kind,start,end,position=overlayPositions[kind],enabled=true}=row;
    if(!['top','middle','bottom'].includes(position)||typeof enabled!=='boolean')invalid();
    return {kind,text:row.text.trim(),start,end,position,enabled};
  });
}

export function independentNarration(shot,lines=[]){
  const narration=shot.narration?.trim()??'';
  if(!narration)return '';
  const compact=value=>value.replace(/\s+/gu,'');
  const key=compact(narration);
  const spoken=rows=>rows.map(r=>typeof r==='string'?r:r.text).join('');
  return [shot.dialogue??'',spoken(shot.lines??[]),spoken(lines)].some(s=>compact(s).includes(key))?'':narration;
}

function dialogueRows(shot){
  const cues=shot.cues??(!shot.manualOffset&&shot.subtitle==null&&shot.audit?.cues?.length?shot.audit.cues:null);
  const text=shot.subtitle??shot.dialogue;
  const lines=cues??(text?.trim()?[{text,start:0,end:shot.seconds}]:[]);
  const narration=independentNarration(shot,lines);
  if(!narration||shot.subtitle!=null)return lines;
  if(!text?.trim())return [{text:narration,start:0,end:shot.seconds}];
  // Without aligned narration, estimate the transition on the scripted speaking order.
  const split=Math.min(shot.seconds-.04,Math.max(.04,Math.round(100*shot.seconds*text.length/(text.length+narration.length))/100));
  return [{text,start:0,end:split},{text:narration,start:split,end:shot.seconds}];
}

// Omitted dialogue retains the old subtitle override and speech-aligned cue behaviour.
// A disabled dialogue row, by contrast, is an explicit decision to omit this line.
export function overlayRows(shot){
  const rows=shot.overlays==null?[]:normalizeOverlays(shot.overlays,shot.seconds);
  if(!rows.some(row=>row.kind==='dialogue')){
    for(const {start,end,text} of dialogueRows(shot))rows.push({kind:'dialogue',text,start,end,position:'bottom',enabled:true});
  }
  return rows;
}

// Work in half-open intervals, so ending one caption at a cut cannot mute the next one.
function exclude(parts,{start,end}){
  return parts.flatMap(p=>p.start>=end||p.end<=start?[p]:[
    ...(p.start<start?[{...p,end:start}]:[]),
    ...(p.end>end?[{...p,start:end}]:[]),
  ]);
}

function pendingWindows(shot,bands){
  const a=shot.audit;
  const confirmed=shot.textRepair?.media===shot.media?shot.textRepair?.regions??[]:[];
  const repaired=shot.repairs??[...confirmed,...(shot.fixText&&!shot.insert?(a?.repairs?.length?a.repairs:a?.captionCandidates??[]):[])];
  // A repair clears only its own rectangle and interval. Leave every
  // other line (including one at the very same time) protected.
  return bands.flatMap(b=>{
    let windows=[b];
    for(const r of repaired){
      if(r.x<=b.x&&r.y<=b.y&&r.x+r.w>=b.x+b.w&&r.y+r.h>=b.y+b.h)
        windows=exclude(windows,r);
    }
    return windows;
  });
}

// A full-shot sample can miss short-lived overlays. Scope narrow reviews to
// both the immutable asset IDs and the source clock used for this cut.
export function sourceWindow(shot,a=shot.audit){
  const start=shot.manualOffset?shot.offset??0:a?.audioStart??a?.offset??shot.offset??0;
  const limit=shot.manualOffset?start+shot.seconds:a?.audioEnd??start+shot.seconds;
  // A short take holds its last frame. Only an explicit audio clock changes
  // playback rate; the physical end of the file just limits what can be read.
  return {start,limit,end:Math.min(a?.sourceDuration??Infinity,limit)};
}
const clock=t=>Math.round(t*1e6);
function windowBinding(shot,a){
  const {start,end,limit}=sourceWindow(shot,a);
  return JSON.stringify([shot.media,shot.raw??shot.media,shot.seconds,clock(start),clock(end),clock(limit)]);
}
export function sameReviewWindow(shot,report){
  const a=shot.audit;
  return !!a&&(!a.windowBinding||a.windowBinding===windowBinding(shot,a))&&
    windowBinding(shot,a)===windowBinding(shot,report);
}
function windowEntries(shot){
  const a=shot.audit;
  if(!a||!sameReviewWindow(shot,a)||!a.windowBinding&&shot.manualOffset)return [];
  if(Array.isArray(a.windowReviews))return a.windowReviews;
  // The previous format kept just the most recent localized report.
  const {windowStart:start,windowEnd:end,windowReview:review}=a;
  return review&&valid({start,end},shot.seconds)&&reviewedText(review)!=='clear'?[{start,end,review}]:[];
}
export function carryWindowReviews(shot,report){
  const a=shot.audit;
  if(!a?.windowReview||!sameReviewWindow(shot,report))return;
  Object.assign(report,{windowReview:a.windowReview,windowStart:a.windowStart,windowEnd:a.windowEnd,
    windowBinding:windowBinding(shot,report),windowReviews:windowEntries(shot)});
}
export function recordWindowReview(shot,{start,end},review){
  const a=shot.audit;
  const others=windowEntries(shot).filter(e=>clock(e.start)!==clock(start)||clock(e.end)!==clock(end));
  // Only a conclusive check of this exact interval retires its hold. A partial
  // response blocks new overlays but cannot supply coordinates for a repair.
  if(reviewedText(review)!=='clear')others.push({start,end,review});
  Object.assign(a,{windowReview:review,windowStart:start,windowEnd:end,
    windowBinding:windowBinding(shot,a),windowReviews:others});
}
function remainingBands(shot,{start:from,end:to,review:r}){
  const window={start:from,end:to};
  const {start,end,limit}=sourceWindow(shot);
  const at=t=>Math.round((t-start)*shot.seconds/(limit-start)*10000)/10000;
  // Missing or incomplete localization can hold a window for review. It can
  // never be used as a rectangle for inpainting.
  if(reviewedText(r)!=='present'||end<=start||to>at(end)||!r.regions?.length||r.duplicates&&r.regions.length<2)return [window];
  const bands=[];
  for(const b of r.regions){
    const band={...b,start:Math.max(window.start,at(b.start)),end:Math.min(window.end,at(b.end))};
    if(!validBand(band)||!valid(band,shot.seconds))return [window];
    bands.push(band);
  }
  return pendingWindows(shot,bands);
}

export function pendingWindowReviews(shot){
  if(shot.insert||shot.timingPlan)return [];
  return windowEntries(shot).filter(e=>remainingBands(shot,e).length);
}

export function reviewedWindows(shot){
  if(shot.insert||shot.timingPlan)return [];
  return windowEntries(shot).flatMap(e=>remainingBands(shot,e));
}

export function embeddedWindows(shot){
  const a=shot.audit,full=[{start:0,end:shot.seconds}];
  if(shot.useEmbedded===true)return full;
  if(shot.useEmbedded===false&&!shot.fixText)return [];
  const bands=a?.captionCandidates?.length?a.captionCandidates:a?.repairs;
  if(!bands?.length)return shot.suppressBurn||a?.burnIn||['suspect','present'].includes(a?.embeddedText)?full:reviewedWindows(shot);
  // The old time map is not evidence after a user retimed the picture.
  if(shot.manualOffset||shot.timingPlan||bands.some(b=>!valid(b,shot.seconds)))return full;
  return [...pendingWindows(shot,bands),...reviewedWindows(shot)];
}

function visible(shot,captions,windows){
  const seen=new Map(),result=[];
  for(const row of overlayRows(shot)){
    if(!row.enabled||row.kind==='dialogue'&&!captions)continue;
    const key=row.text.normalize('NFKC').replace(/\s/gu,'');
    const earlier=seen.get(key)??[];
    let parts=[row];
    for(const block of [...windows,...earlier])parts=exclude(parts,block);
    // Preserve short legacy ASR cues. Do not flash sub-frame fragments at a clipped edge.
    result.push(...parts.filter(p=>p===row||valid(p,shot.seconds)));
    seen.set(key,[...earlier,row]);
  }
  return result.sort(order);
}

// The SRT is independent of burning. Suppressed source lines remain available as a transcript.
export const sidecarOverlays=shot=>visible(shot,true,[]);
export const activeOverlays=(shot,captions)=>visible(shot,captions,embeddedWindows(shot));
export const hasOverlays=(shots,captions)=>shots.some(s=>activeOverlays(s,captions).length>0);

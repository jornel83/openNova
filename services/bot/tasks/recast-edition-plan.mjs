// Compile from a checked, completed edition. Browser edits identify shots,
// never paths, models, output directories or remote video receipts.
import {isAbsolute,normalize,relative} from 'node:path';
import {recastMedia} from '../aesthetic-video-models.mjs';

const invalid=()=>{throw Error('invalid_recast_edition');};
const changed=()=>{throw Error('recast_storyboard_changed');};
const missing=id=>{throw Error('film_edit_input_missing:'+id);};
const short=id=>{throw Error('recast_media_short:'+id);};
const fields=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&
  Object.keys(value).every(key=>keys.includes(key));
const name=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(value)&&!Object.hasOwn(Object.prototype,value);
const count=n=>Number.isSafeInteger(n)&&n>0;
const offset=n=>Number.isSafeInteger(n)&&n>=0;
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const localPath=path=>typeof path==='string'&&path.length>0&&path.length<=600&&!isAbsolute(path)&&
  path===normalize(path)&&!/[\\\p{Cc}]/u.test(path)&&!path.split('/').some(p=>!p||p==='.'||p==='..'||p==='.git'||p.startsWith('~'));

function asset(file,id,png=false){
  if(!file)missing(id);
  if(!localPath(file.path)||!digest(file.sha256)||(png&&!/\.png$/i.test(file.path)))changed();
  return {path:file.path,sha256:file.sha256};
}

// An origin is always in template coordinates, even after trimming, copying
// and moving a shot through multiple editions. Keep the last clean image
// separately from the visible (possibly composited) preview.
function originFor(shot,segment,assets,original,mode){
  const prior=Object.hasOwn(assets.origins??{},shot.id)?assets.origins[shot.id]:undefined;
  const {source,inFrame,outFrame}=segment;
  const originId=prior?.originId??shot.id;
  const startFrame=prior?.startFrame??(source.path===assets.template?.path?source.startFrame:undefined)??inFrame;
  const frames=prior?.frames??(outFrame-inFrame);
  if(!name(originId)||!offset(startFrame)||!count(frames)||!count(startFrame+frames))changed();
  const owner=shot.kind==='generate'?shot:original.get(source.shotId)?.shot;
  const firstFrame=owner?.firstFrame??prior?.firstFrame;
  const prompt=owner?.prompt??prior?.prompt;
  const result={originId,startFrame,frames};
  if(firstFrame)result.firstFrame=asset(firstFrame,shot.id,true);
  // A retake can explicitly release all previous exclusions. In that case
  // the empty list is authoritative. A new portrait starts its own history.
  if(firstFrame&&(mode==='keep'||mode==='motion')){
    const {exclusions={}}=assets;
    const exclude=Object.hasOwn(exclusions,shot.id)?exclusions[shot.id]:
      owner&&Object.hasOwn(exclusions,owner.id)?exclusions[owner.id]:prior?.exclude;
    if(exclude!==undefined){
      if(!Array.isArray(exclude)||exclude.length>32||
          exclude.some(term=>typeof term!=='string'||!term.trim()||term.length>100))changed();
      result.exclude=[...exclude];
    }
  }
  if(prompt!==undefined){
    if(typeof prompt!=='string'||!prompt.trim()||prompt.length>4000)changed();
    result.prompt=prompt.trim();
  }
  return result;
}

function validateEdit(edit,seen){
  if(!fields(edit,['id','from','mode','frames','caption','feedback','portrait','frameIndex','removeOverlay']))invalid();
  const {id,from,mode,frames,caption,feedback,portrait,frameIndex,removeOverlay}=edit;
  if(!name(id)||!name(from)||seen.has(id.toLowerCase())||!['keep','template','frame','motion'].includes(mode)||
      !count(frames)||(removeOverlay!==undefined&&typeof removeOverlay!=='boolean'))invalid();
  if(caption!==undefined&&(typeof caption!=='string'||caption.length>100||(caption&&!caption.trim())||
      /[{}\\\p{C}\p{Zl}\p{Zp}]/u.test(caption)))invalid();
  if(feedback!==undefined&&(!['frame','motion'].includes(mode)||typeof feedback!=='string'||
      feedback.length>1000||/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(feedback)))invalid();
  if(mode==='frame'?!['before','after'].includes(portrait):portrait!==undefined)invalid();
  if(frameIndex!==undefined&&(mode!=='frame'||!offset(frameIndex)))invalid();
  seen.add(id.toLowerCase());
}

export function validateEditionEdits(edits){
  if(!fields(edits,['shots','audio'])||!Array.isArray(edits.shots)||!edits.shots.length||edits.shots.length>50||
      !['keep','mute','source','replace'].includes(edits.audio))invalid();
  const seen=new Set();
  for(const edit of edits.shots)validateEdit(edit,seen);
}

// Freeze references to the *old* cut before assigning new generation IDs.
// A comparison panel must keep its original take even when the referenced
// shot is deleted, reordered, or regenerated under the same ID.
function bind(source,original,root,id,length,fps,localInputs){
  if(!fields(source,['path','shotId','sha256','startFrame'])||
      ('path' in source)===('shotId' in source)||!offset(source.startFrame??0))changed();
  if('path' in source){
    if(!localPath(source.path)||(source.sha256!==undefined&&!digest(source.sha256)))changed();
    // Legacy timelines recorded the SHA only on the task. Pin it in the new
    // timeline as well, so a file swap before the review click is rejected.
    const input=localInputs?.find(item=>item.path===source.path);
    if(input&&(!digest(input.sha256)||source.sha256&&input.sha256!==source.sha256))changed();
    if(!input&&!source.sha256&&localInputs)missing(id);
    return input?{...source,sha256:input.sha256}:{...source};
  }
  const take=original.get(source.shotId)?.take;
  if(take?.kind!=='generate'||take.status!=='succeeded'||take.following||
      take.fileStatus!=='available'||!take.artifact?.path)missing(source.shotId);
  const {path,sha256}=take.artifact;
  if(typeof path!=='string'||!isAbsolute(path)||normalize(path)!==path||!digest(sha256)||
      (source.sha256!==undefined&&source.sha256!==sha256))changed();
  const file=relative(root,path);
  if(!localPath(file)||(take.outputDir&&!file.startsWith(take.outputDir+'/')))changed();
  if(Number.isFinite(take.metadata?.duration)&&take.metadata.duration+1e-6<((source.startFrame??0)+length)/fps)short(id);
  return {path:file,sha256,...(source.startFrame!==undefined?{startFrame:source.startFrame}:{})};
}

export function buildEdition({manifest,timeline,production,root,version,edits,frames=new Map(),assets={}}){
  validateEditionEdits(edits);
  if(!name(version))invalid();
  if(manifest?.kind!=='recast_storyboard_v1'||timeline?.kind!=='film_edit_v1'||typeof root!=='string'||!isAbsolute(root)||
      typeof manifest.version!=='string'||manifest.version.toLowerCase()===version.toLowerCase()||
      timeline.version!==manifest.version||production?.version!==manifest.version||
      !Array.isArray(manifest.shots)||!manifest.shots.length||manifest.shots.length>50||
      ![timeline.segments,manifest.previews,production.shots].every(a=>Array.isArray(a)&&a.length===manifest.shots.length)||
      (production.taskStatus&&production.taskStatus!=='completed'&&
        !(production.taskStatus==='failed'&&production.restoredShot&&production.output?.takeSignature))||
      (production.outputStatus&&production.outputStatus!=='available'))changed();
  const fps=manifest.target?.fps;
  if(!Number.isFinite(fps)||fps<1||fps>60)changed();
  const original=new Map(),oldIds=new Set();
  let cursor=0;
  for(const [i,row] of manifest.shots.entries()){
    // normalizeFilmPlan treated an omitted kind as a generation request.
    const shot={...row,kind:row?.kind??'generate'};
    const segment=timeline.segments[i],take=production.shots[i],preview=manifest.previews.find(p=>p?.id===shot.id);
    if(!name(shot.id)||oldIds.has(shot.id.toLowerCase())||!['generate','local'].includes(shot.kind)||
        take?.id!==shot.id||take.kind!==shot.kind||segment?.shot!==shot.id||!segment.source||
        segment.inFrame!==cursor||!count(segment.outFrame)||segment.outFrame<=cursor||
        !localPath(preview?.path)||!preview.path.toLowerCase().endsWith('.png'))changed();
    if(shot.kind==='generate'){
      const approved=timeline.firstFrames?.[shot.id];
      if(!approved||approved.sha256!==shot.firstFrame?.sha256||approved.path!==shot.firstFrame?.path||
          segment.source.shotId!==shot.id)changed();
    }
    oldIds.add(shot.id.toLowerCase());
    original.set(shot.id,{shot,segment,take,preview});
    cursor=segment.outFrame;
  }
  if(cursor!==Math.round(manifest.target.duration*fps))changed();
  const shots=[],previews=[],segments=[],firstFrames={},origins={};
  cursor=0;
  for(const edit of edits.shots){
    const {id,from,mode,frames:length}=edit;
    if(!original.has(from)||(from!==id&&oldIds.has(id.toLowerCase()))||length>86400*fps)invalid();
    const {shot,segment,preview}=original.get(from);
    const origin=originFor(shot,segment,assets,original,mode);
    const freeze=source=>bind(source,original,root,id,length,fps,assets.localInputs);
    const outFrame=cursor+length;
    const next={id,kind:'local',...(shot.label?{label:shot.label}:{}),start:cursor/fps,end:outFrame/fps};
    const cut={shot:id,inFrame:cursor,outFrame};
    if(cursor&&segment.transitionFrames)cut.transitionFrames=Math.min(segment.transitionFrames,length);
    const caption=edit.caption??(mode==='template'?undefined:segment.caption);
    if(caption)cut.caption=caption;
    let image;
    if(mode==='template'){
      cut.source={...asset(assets.template,id),startFrame:origin.startFrame};
      image=asset(frames.get(id),id,true);
    }else{
      for(const field of ['leftWidth','topHeight','topCrop','bottomCrop']){
        if(segment[field]!==undefined)cut[field]=segment[field];
      }
      for(const field of ['right','bottom']){
        if(segment[field])cut[field]=freeze(segment[field]);
      }
      if(segment.overlay&&!edit.removeOverlay)cut.overlay=asset(segment.overlay,id,true);
      if(mode==='keep'){
        cut.source=freeze(segment.source);
        image=edit.removeOverlay&&segment.overlay&&origin.firstFrame?origin.firstFrame:preview;
      }else{
        const frame=mode==='frame'?frames.get(id):origin.firstFrame;
        if(mode==='motion'&&!frame)throw Error('recast_revision_unavailable');
        image=asset(frame,id,true);
        // The original label may still say “use template footage”.
        if(mode==='frame'&&typeof frame.label==='string'&&frame.label.trim()&&
            frame.label.length<=160&&!/\p{Cc}/u.test(frame.label))next.label=frame.label.trim();
        const prompt=mode==='frame'?frame.motionPrompt:edit.feedback?.trim()||origin.prompt;
        if(typeof prompt!=='string'||!prompt.trim()||prompt.length>4000)changed();
        const {model,minSeconds,maxSeconds}=recastMedia.motion;
        const duration=Math.max(minSeconds,Math.ceil(length/fps));
        if(duration>maxSeconds)short(id);
        cut.source={shotId:id};
        firstFrames[id]=image;
        Object.assign(next,{kind:'generate',model,firstFrame:image,outputDir:'exports/'+version+'/shots/'+id,
          duration,prompt:prompt.trim()});
        Object.assign(origin,{firstFrame:image,prompt:next.prompt});
      }
    }
    origins[id]=origin;
    previews.push({id,path:image.path,...(image.sha256?{sha256:image.sha256}:{})});
    shots.push(next);
    segments.push(cut);
    cursor=outFrame;
  }
  const audio=edits.audio==='replace'?asset(assets.audio,'audio'):
    edits.audio==='keep'?timeline.audio??'source':edits.audio;
  if(!['mute','source'].includes(audio)&&typeof audio!=='object')changed();
  return {
    manifest:{kind:manifest.kind,version,target:{...manifest.target,duration:cursor/fps},shots,previews,
      timelinePath:'analysis/'+version+'/timeline.json',exportPath:'exports/'+version+'/final.mp4'},
    timeline:{kind:timeline.kind,version,audio:typeof audio==='object'?asset(audio,'audio'):audio,segments,firstFrames},
    origins,
  };
}

/** Project asset IDs only in persisted plans. Resolve local paths immediately before composition. */
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {productionPrompt} from './short-video-script.mjs';
import {fileHash} from '../tasks/artifact-hash.mjs';
import {ensure,text,clearClip,isGeneratedShot,supportsKeyframe} from './short-video-model.mjs';

const run=promisify(execFile);
const bin=name=>process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,name):name;
const local=['-v','error','-protocol_whitelist','file','-format_whitelist','mov,matroska'];
const bounded=(x,lo,hi)=>Number.isFinite(x)&&x>=lo&&x<=hi;
const clip=(x,lo,hi)=>Math.min(hi,Math.max(lo,x));
export function selectedShot(w,i){
  ensure(Number.isInteger(i)&&i>=0&&w.board?.shots[i]);
  return w.board.shots[i];
}
export function changeFrame(s,image,source,request=''){
  const old=s.keyframe;
  ensure(!old?.locked&&(!s.media||!s.locked)&&supportsKeyframe(s));
  if(old?.image===image)return;
  clearClip(s);
  const history=old?[...(old.history||[]),{image:old.image,source:old.source,request:old.request}]:[];
  s.keyframe={image,source,request,history,locked:false};
}
export function normalizeInsert(s,data){
  ensure(!s.locked&&s.media&&isGeneratedShot(s));
  const at=data.at??0,duration=data.duration??Math.min(1.5,s.seconds*.4);
  const offset=data.offset??0;
  ensure(bounded(at,0,s.seconds-.1)&&bounded(duration,.1,s.seconds-at+.000001)&&bounded(offset,0,86400));
  return {at,duration,offset,request:text(data.request??'',900,true)};
}
export function preparePickups(w,rows){
  ensure(w.stage==='chat'&&Array.isArray(rows)&&rows.length&&rows.length<=w.board.shots.length);
  const seen=new Set();
  return rows.map(data=>{
    const i=data.index,s=selectedShot(w,i);
    ensure(!seen.has(i));seen.add(i);
    const item=normalizeInsert(s,data);
    ensure(item.request&&item.offset===0);
    return {...item,index:i,previous:data.previous!==false&&i>0};
  });
}
export async function durationOf(asset,signal){
  ensure(asset.type.startsWith('video/'));
  const {stdout}=await run(bin('ffprobe'),[...local,'-select_streams','v:0','-show_entries','stream=duration:format=duration','-of','json',asset.path],
    {signal,timeout:20000,maxBuffer:64000});
  const info=JSON.parse(stdout),duration=Number(info.streams?.[0]?.duration||info.format?.duration);
  ensure(info.streams?.length&&bounded(duration,0.04,86400),'short_video_cut_media');
  return duration;
}
export async function anchorFor(w,lib,item,signal){
  const s=selectedShot(w,item.previous?item.index-1:item.index);
  let id=s.raw||s.media,asset=lib.get(id);
  if(asset.type.startsWith('image/'))return id;
  const timeline=timelineShot(s,lib,w.fps??24);
  const segment=timeline.segments?.at(item.previous?-1:0);
  if(segment&&segment.path!==asset.path){
    id=s.insert?.raw||s.insert?.media;asset=lib.get(id);
    ensure(asset.path===segment.path);
  }
  const duration=await durationOf(asset,signal);
  const start=segment?.start??timeline.offset??0;
  const end=Math.min(duration,segment?.end??start+s.seconds);
  ensure(start<end,'short_video_cut_offset');
  // Accurate seek alone may land on the following keyframe for an MP4 with a nonzero start PTS.
  // Decode a bounded tail, exclude the next scene at the cut, and take the last selected picture.
  const at=item.previous?Math.max(start,end-.25):start,seek=Math.max(0,at-2);
  const trim='trim=start='+(at-seek)+':end='+(end-seek);
  const filter=trim+',scale=1024:1024:force_original_aspect_ratio=decrease'+(item.previous?',reverse':'');
  const image=randomUUID(),path=lib.newFile(image,'.png');
  await run(bin('ffmpeg'),['-nostdin','-n',...local,'-threads','2','-max_pixels','40000000','-ss',String(seek),'-i',asset.path,
    '-map','0:v:0','-an','-sn','-dn','-frames:v','1','-vf',filter,'-map_metadata','-1',path],
    {signal,timeout:30000,maxBuffer:64000});
  ensure(fileHash(lib.get(id).path)===asset.sha256,'project_asset_changed');
  return lib.record(path,'image/png',image);
}
export function pickupSpec(item,frozen=false){
  const seconds=Math.max(4,Math.min(15,Math.ceil(item.duration+.5)));
  const lead='沿用首帧的场景、色调、人物身份与道具。只拍这一段补充画面，动作立即开始，完整呈现变化过程。';
  const prompt=frozen?lead+item.request+'。保留自然环境声。无对白，无旁白，不加配乐、字幕、文字或水印。':
    productionPrompt(lead+'\n'+item.request+'\n保留自然环境声。无对白，无旁白，不加配乐。');
  return {references:[item.anchor],method:'h3',seconds,prompt};
}

// Time ranges are relative to the shot. No model may supply a filename, filter, or asset ID.
export function timingPlan(data,shot){
  ensure(data&&Array.isArray(data.ranges)&&data.ranges.length>=1&&data.ranges.length<=10);
  let total=0;
  const ranges=data.ranges.map(({start,end,seconds,source='main'})=>{
    ensure(source==='main'||source==='insert'&&shot.insert);
    const available=source==='insert'?shot.insert.sourceDuration:shot.audit?.sourceDuration;
    if(available)ensure(end<=available+.001);
    if(shot.insert){
      const {at,duration}=shot.insert;
      // A fine cut may only use the extra footage within the previously approved slot.
      ensure(source==='insert'?total>=at-.001&&total+seconds<=at+duration+.001:
        total+seconds<=at+.001||total>=at+duration-.001);
    }
    ensure(bounded(start,0,86400)&&bounded(end,start+.035,86400)&&bounded(seconds,.05,15));
    ensure((end-start)/seconds<=6&&(end-start)/seconds>=.2);
    total+=seconds;
    return {start,end,seconds,...(source==='insert'?{source}:{})};
  });
  ensure(Math.abs(total-shot.seconds)<.001);
  return {ranges};
}
function withRepairs(base,s){
  if(s.textRepair?.media===s.media&&s.textRepair?.regions?.length){
    const regions=[...(base.repairs??[])],keys=['x','y','w','h','start','end'];
    for(const region of s.textRepair.regions){
      if(!regions.some(r=>keys.every(k=>r[k]===region[k])))regions.push(region);
    }
    base.repairs=regions;
  }
  return base;
}
export function timelineShot(s,lib,fps){
  const {seconds}=s,asset=lib.get(s.raw||s.media);
  const base={...s,path:asset.path};
  if(s.pitchRatio!==undefined)base.pitchRatio=s.pitchRatio;
  if(!isGeneratedShot(s))return withRepairs(base,s);
  const audit=s.audit;
  if(audit&&!s.manualOffset&&s.subtitle==null&&audit.cues?.length)base.cues=audit.cues;
  if(audit?.burnIn||audit?.captionCandidates?.length){
    const regions=audit.repairs?.length?audit.repairs:audit.captionCandidates;
    base.suppressBurn=s.useEmbedded??audit.burnIn;
    if(s.fixText&&regions?.length&&!s.insert&&!s.manualOffset&&!s.timingPlan){
      base.repairs=regions;base.suppressBurn=false;
    }
  }
  const first=s.manualOffset?s.offset:(audit?.audioStart??audit?.offset??s.offset??0);
  const end=s.manualOffset?first+seconds:(audit?.audioEnd??first+seconds);
  base.offset=first;
  if(!s.manualOffset&&audit?.audioEnd>audit?.audioStart){
    base.audioStart=first;base.audioEnd=end;
    base.segments=[{path:asset.path,start:first,end,frames:fps*seconds}];
  }
  if(s.insert){
    const take=s.insert,source=lib.get(take.raw||take.media);
    const n=seconds*fps,from=clip(Math.round(take.at*fps),0,n-1);
    const count=clip(Math.round(take.duration*fps),1,n-from);
    const available=take.sourceDuration-take.offset;
    ensure(available>0,'short_video_cut_offset');
    const span=Math.min(available,take.span??count/fps);
    const start=take.offset;
    const segments=[];
    const main=(a,b)=>{
      if(b<=a)return;
      const l=first+(end-first)*a/n,r=first+(end-first)*b/n;
      const stop=audit?.sourceDuration?Math.min(audit.sourceDuration,r):r;
      ensure(stop>l,'short_video_cut_offset');
      segments.push({path:asset.path,start:l,end:stop,frames:b-a});
    };
    main(0,from);
    segments.push({path:source.path,start,end:start+span,frames:count});
    main(from+count,n);
    base.segments=segments;
    if(take.ambience)base.ambience=[{path:source.path,at:take.at,start,end:start+Math.min(span,take.duration),gainDb:-9}];
  }
  if(s.timingPlan){
    let cursor=0;
    base.segments=timingPlan(s.timingPlan,s).ranges.map(r=>{
      const begin=Math.round(cursor*fps);cursor+=r.seconds;
      const src=r.source==='insert'?lib.get(s.insert.raw||s.insert.media):asset;
      return {path:src.path,start:r.start,end:r.end,frames:Math.round(cursor*fps)-begin};
    });
  }
  return withRepairs(base,s);
}

export function timingRecord(job,kind,method,request,completed,receipt){
  const v=receipt?.video;
  const start=job.itemStartedAt;
  const seconds=ms=>Number.isFinite(ms)&&ms>=0?Math.round(ms)/1000:null;
  return {kind,method,index:job.queue?.[job.position],requested:request??null,startedAt:start,endedAt:completed,
    elapsed:seconds(completed-start),firstFrame:receipt?.image&&v?seconds(v.submissionAt-start):null,
    queueMin:seconds(v?.lastQueuedAt-v?.submissionAt),queueMax:seconds(v?.runningAt-v?.submissionAt),
    inference:v?.inference??null,masterTransfer:seconds(completed-v?.deliveredAt),noMaster:!!receipt?.noMaster};
}

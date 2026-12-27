/**
 * The shot clock is always in output frames. An insert can replace the picture,
 * never the voice. Paths must already have been resolved by the material library.
 */
import {normalizeOverlays} from './short-video-overlays.mjs';

const fail=reason=>{throw Error('short_video_cut_'+reason);};
const present=value=>value!=null;
const validTime=value=>Number.isFinite(value)&&value>=0&&value<=86400;
const interval=(a,b)=>validTime(a)&&validTime(b)&&a<b;
const dec=value=>value.toFixed(9);
const rate=48000;

export function validateTimeline(shot,fps,pathOK){
  const {seconds,offset=0,segments,audioStart=offset,audioEnd=audioStart+seconds,gainDb,cues,repairs}=shot;
  if(!validTime(offset)||!validTime(audioStart)||!Number.isFinite(audioEnd)||audioEnd<=audioStart||
     audioEnd-audioStart<seconds/16||audioEnd-audioStart>seconds*16)fail('offset');
  if(present(shot.pitchRatio)&&(!Number.isFinite(shot.pitchRatio)||shot.pitchRatio<.8||shot.pitchRatio>1.25))fail('invalid');
  if(present(shot.ambience)){
    if(!Array.isArray(shot.ambience)||shot.ambience.length>4)fail('invalid');
    for(const a of shot.ambience){
      if(!pathOK(a?.path)||!interval(a.start,a.end)||!validTime(a.at)||a.end-a.start<.01||
        a.end-a.start+a.at>seconds+1e-6||
        (a.gainDb!=null&&(!Number.isFinite(a.gainDb)||a.gainDb< -48||a.gainDb>12)))fail('invalid');
    }
  }
  if(present(gainDb)&&(!Number.isFinite(gainDb)||gainDb< -36||gainDb>18))fail('invalid');
  if(present(shot.suppressBurn)&&typeof shot.suppressBurn!=='boolean')fail('invalid');
  if(present(segments)){
    if(!Array.isArray(segments)||!segments.length||segments.length>12)fail('invalid');
    let total=0;
    for(const s of segments){
      if(!pathOK(s?.path)||!interval(s.start,s.end)||s.end-s.start<1e-5||s.end-s.start>300||
          !Number.isSafeInteger(s.frames)||s.frames<1)fail('invalid');
      total+=s.frames;
    }
    if(total!==fps*seconds)fail('duration');
  }
  if(present(shot.overlays)){
    try{normalizeOverlays(shot.overlays,seconds);}catch{fail('dialogue');}
  }
  if(present(cues)){
    if(!Array.isArray(cues)||cues.length>seconds*fps)fail('dialogue');
    let last=0;
    for(const c of cues){
      if(!c||!interval(c.start,c.end)||c.start<last||c.end>seconds||
         Math.round(c.start*100)>=Math.round(c.end*100)||
         typeof c.text!=='string'||!c.text.trim()||c.text.length>1000)fail('dialogue');
      last=c.end;
    }
  }
  if(present(repairs)){
    if(!Array.isArray(repairs)||repairs.length>24)fail('invalid');
    for(const r of repairs){
      if(!r||!interval(r.start,r.end)||r.end>seconds||![r.x,r.y,r.w,r.h].every(Number.isFinite)||
        r.x<0||r.y<0||r.w<.01||r.h<.01||r.x+r.w>1||r.y+r.h>1||r.h>.22)fail('invalid');
    }
  }
}

// Only apply a user-reviewed region to the output picture. Never apply inpainting
// as a side effect of disabling captions or to the stored source.
export function repairFilters(shot,{width,height,fps}){
  return (shot.repairs??[]).map(r=>{
    const x=Math.max(2,Math.floor(r.x*width)),y=Math.max(2,Math.floor(r.y*height));
    const w=Math.min(width-2,Math.ceil((r.x+r.w)*width))-x,h=Math.min(height-2,Math.ceil((r.y+r.h)*height))-y;
    const first=Math.floor(r.start*fps),last=Math.ceil(r.end*fps)-1;
    return "delogo=x="+x+":y="+y+":w="+w+":h="+h+":enable='between(n,"+first+","+last+")'";
  });
}

export function framing({width,height}){
  return [
    `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=lanczos:out_color_matrix=bt709:out_range=tv`,
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`,'setsar=1','format=yuv420p',
  ];
}

// Time-stretch each picture interval on the source timebase before resampling,
// then restore an integer frame clock across cuts. Audio from these inputs
// is deliberately never mapped.
export function splicePictures(shot,ctx,addInput){
  const {fps}=ctx,filters=[],labels=[];
  for(const [i,s] of shot.segments.entries()){
    const source=ctx.sources.get(s.path);
    if(!source.video||(!source.still&&(!Number.isFinite(source.duration)||s.start>=source.duration||
       s.end>source.duration+1/fps))||(source.still&&s.start!==0))fail('offset');
    const seek=source.still?0:Math.max(0,Math.floor(s.start)-1);
    const index=addInput(s.path,seek,s.end-seek+0.1);
    const speed=(s.frames/fps)/(s.end-s.start);
    // 1,440,000 ticks divide evenly at 24, 25, 30, 60 and NTSC rates.
    // Sample at each output frame's leading edge, including the first frame
    // of very fast inserts, rather than selecting its temporal midpoint.
    const fx=[
      'settb=1/1440000',`setpts=round((PTS-${dec(s.start-seek)}/TB)*${dec(speed)})`,
      `fps=${fps}:start_time=0:round=up`,`tpad=stop_mode=clone:stop_duration=${dec((s.frames+1)/fps)}`,
      `trim=end_frame=${s.frames}`,`settb=1/${fps}`,'setpts=N',...framing(ctx),
    ];
    labels.push('[piece'+i+']');
    filters.push(`[${index}:V:0]${fx.join(',')}[piece${i}]`);
  }
  return filters.join(';')+';'+labels.join('')+`concat=n=${labels.length}:v=1:a=0,settb=1/${fps},setpts=N`;
}

export function voiceWindow(shot,normalize){
  const start=shot.audioStart??shot.offset??0,seconds=shot.seconds;
  const length=(shot.audioEnd??(start+seconds))-start;
  const seek=Math.max(0,Math.floor(start)-1),sample=Math.round((start-seek)*rate);
  const filters=['aresample=48000:async=1:first_pts=0','aformat=sample_fmts=fltp:channel_layouts=stereo',
    'apad',`atrim=start_sample=${sample}:end_sample=${sample+Math.round(length*rate)}`,'asetpts=N/SR/TB'];
  let tempo=length/seconds;
  // Keep every atempo pass between 0.5 and 2, avoiding sample skipping.
  if(Math.abs(tempo-1)>1e-7){
    while(tempo>2){filters.push('atempo=2');tempo/=2;}
    while(tempo<.5){filters.push('atempo=0.5');tempo*=2;}
    filters.push('atempo='+dec(tempo),'apad','atrim=end_sample='+seconds*rate,'asetpts=N/SR/TB');
  }
  if(shot.pitchRatio!=null&&shot.pitchRatio!==1){
    filters.push('rubberband=pitch='+dec(shot.pitchRatio)+':formant=shifted:pitchq=quality',
      'apad','atrim=end_sample='+seconds*rate,'asetpts=N/SR/TB');
  }
  if(normalize)filters.push('afade=t=in:d=0.012',`afade=t=out:st=${dec(seconds-.028)}:d=0.028`);
  return {start,seek,duration:start-seek+length,filters};
}

// R128 integrated loudness of the actual cut, never the full rush. A fixed
// gain keeps pauses and dynamics intact. Do not amplify near-silent ambience.
export function finishVoice(shot,measurement){
  let gain=shot.gainDb??0;
  if(measurement){
    const data=JSON.parse(measurement.slice(measurement.lastIndexOf('{'),measurement.lastIndexOf('}')+1));
    const level=Number(data.input_i);
    if(Number.isFinite(level)&&level> -55)gain+=Math.max(-24,Math.min(24,-16.5-level));
  }
  return [
    'volume='+dec(gain)+'dB','alimiter=limit=0.82:level=0:attack=5:release=60:latency=1',
    'apad','atrim=end_sample='+shot.seconds*rate,'asetpts=N/SR/TB',
  ];
}

// Supplementary sound is explicitly selected. Even if the picture insert has
// its own soundtrack, do not adopt it implicitly or replace the main voice.
export function mixAmbience(shot,ctx,addInput,track,filters){
  const branches=[`[${track}:a:0]${filters.join(',')}[voice]`];
  const labels=['[voice]'];
  for(const [i,a] of shot.ambience.entries()){
    const source=ctx.sources.get(a.path);
    if(!source.audio)fail('media');
    const duration=Number(source.audio.duration??source.duration);
    if(!Number.isFinite(duration)||a.start>=duration||a.end>duration+1/ctx.fps)fail('offset');
    const seek=Math.max(0,Math.floor(a.start)-1);
    const index=addInput(a.path,seek,a.end-seek);
    const length=a.end-a.start,fade=Math.min(.06,length/5);
    const sample=Math.round((a.start-seek)*rate);
    const chain=['aresample=48000:async=1:first_pts=0','aformat=sample_fmts=fltp:channel_layouts=stereo',
      'apad',`atrim=start_sample=${sample}:end_sample=${sample+Math.round(length*rate)}`,'asetpts=N/SR/TB',
      'volume='+dec(a.gainDb??-12)+'dB','afade=t=in:d='+dec(fade),
      'afade=t=out:st='+dec(length-fade)+':d='+dec(fade),'adelay='+Math.round(rate*a.at)+'S:all=1'];
    labels.push('[fx'+i+']');
    branches.push(`[${index}:a:0]${chain.join(',')}[fx${i}]`);
  }
  branches.push(labels.join('')+`amix=inputs=${labels.length}:duration=first:normalize=0,`+
    'alimiter=limit=0.82:level=0:attack=5:release=60:latency=1,apad,atrim=end_sample='+shot.seconds*rate+'[sound]');
  return branches.join(';');
}

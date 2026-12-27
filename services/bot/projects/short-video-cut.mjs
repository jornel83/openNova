/** Non-destructive local export. Only use project-authorized inputs. */
import {fileURLToPath} from 'node:url';
import {execFile} from 'node:child_process';
import {chmod,link,lstat,mkdir,mkdtemp,rm,unlink,writeFile} from 'node:fs/promises';
import {dirname,isAbsolute,join} from 'node:path';
import {promisify} from 'node:util';
import {validateTimeline,splicePictures,framing,voiceWindow,finishVoice,mixAmbience,repairFilters} from './short-video-timeline.mjs';

import {activeOverlays,hasOverlays,sidecarOverlays} from './short-video-overlays.mjs';

const run=promisify(execFile);
const bin=name=>process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,name):name;

const local=['-protocol_whitelist','file','-format_whitelist','mov,matroska,png_pipe,jpeg_pipe,webp_pipe,wav,mp3,aac,flac,ogg'];
const fail=reason=>{throw Error('short_video_cut_'+reason);};
const pathOK=value=>typeof value==='string'&&isAbsolute(value)&&!value.includes('\0');

function validate({shots,output,ratio,quality,captions,musicPath,fps,normalizeAudio,dual,coverAt}){
  if(!pathOK(output)||!/\.mp4$/i.test(output)||!['9:16','16:9'].includes(ratio)||
     ![720,1080].includes(quality)||typeof captions!=='boolean'||(musicPath!=null&&!pathOK(musicPath))||
     ![24,30].includes(fps)||typeof normalizeAudio!=='boolean'||typeof dual!=='boolean'||
     !Array.isArray(shots)||!shots.length||shots.length>300)fail('invalid');
  let seconds=0;
  for(const shot of shots){
    if(!pathOK(shot?.path)||!Number.isInteger(shot.seconds)||shot.seconds<1||shot.seconds>15||
       (shot.dialogue!=null&&typeof shot.dialogue!=='string')||(shot.subtitle!=null&&typeof shot.subtitle!=='string'))fail('invalid');
    validateTimeline(shot,fps,pathOK);
    seconds+=shot.seconds;
  }
  if(seconds>300||(coverAt!=null&&(!Number.isFinite(coverAt)||coverAt<0||coverAt>=seconds)))fail('invalid');
  const long=quality*16/9;
  return ratio==='9:16'?{seconds,width:quality,height:long}:{seconds,width:long,height:quality};
}

function stamp(cs,ass=false){
  const two=n=>String(n).padStart(2,'0');
  return `${ass?'0':'00'}:${two(Math.floor(cs/6000))}:${two(Math.floor(cs/100)%60)}${ass?'.':','}${two(cs%100)}${ass?'':'0'}`;
}

// Lay out once for both ASS and SRT. Keep each cue within two lines.
function cuesFor(text,seconds,portrait,fps,base=0){
  const lines=[],span=portrait?15:27;
  const words=(text??'').replace(/\r\n?/g,'\n').replace(/[^\S\n]+/g,' ').replace(/[\x00-\x09\x0b-\x1f]/g,'').trim();
  for(const row of words.split('\n')){
    let line='',width=0;
    for(const symbol of row.trim()){
      const units=/^[\x20-\x7e]$/.test(symbol)?0.6:1;
      if(width+units>span||(width>span*.65&&/[。！？!?，,]$/u.test(line))){
        lines.push(line.trim());line='';width=0;
      }
      line+=symbol;width+=units;
    }
    if(line.trim())lines.push(line.trim());
  }
  const count=Math.ceil(lines.length/2);
  if(count>Math.ceil(seconds*fps))fail('dialogue');
  const time=i=>Math.round((base+i*seconds/count)*100);
  return Array.from({length:count},(_,i)=>({start:time(i),end:time(i+1),text:lines.slice(i*2,i*2+2).join('\n')}));
}

function shotCues(rows,portrait,fps){
  return rows.flatMap(row=>cuesFor(row.text,row.end-row.start,portrait,fps,row.start)
    .map(cue=>({...cue,position:row.position,kind:row.kind}))).sort((a,b)=>a.start-b.start||a.end-b.end);
}

// The sidecar is also an independent deliverable when all burns are off.
export function subtitleDocument(shots,ratio,fps){
  let elapsed=0;
  const srt=[];
  for(const shot of shots){
    for(const c of shotCues(sidecarOverlays(shot),ratio==='9:16',fps))
      srt.push(`${srt.length+1}\n${stamp(elapsed+c.start)} --> ${stamp(elapsed+c.end)}\n${c.text}\n`);
    elapsed+=shot.seconds*100;
  }
  return srt.join('\n');
}

function assScript(cues,portrait){
  // Never evaluate a model's ASS tags or filter syntax.
  const escape=s=>s.replaceAll('\\','＼').replaceAll('{','｛').replaceAll('}','｝').replaceAll('\n','\\N');
  // Keep layer and anchor names in a closed set, separate from user text.
  const styles=[],align={bottom:2,middle:5,top:8};
  const colors={dialogue:'&H00FFFFFF',teaching:'&H00B1EAFF',title:'&H00FFFFFF'};
  for(const [kind,color] of Object.entries(colors))for(const [position,anchor] of Object.entries(align)){
    const inset=position==='bottom'&&portrait?190:position==='top'&&portrait?114:68;
    styles.push(`Style: ${kind}_${position},Hiragino Sans GB,40,${color},&H00FFFFFF,&H00101620,&H70000000,-1,0,0,0,100,100,0,0,1,2,1,${anchor},40,40,${inset},1`);
  }
  const lines=cues.map(c=>`Dialogue: 0,${stamp(c.start,true)},${stamp(c.end,true)},${c.kind}_${c.position},,0,0,0,,${escape(c.text)}`);
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${portrait?720:1280}
PlayResY: ${portrait?1280:720}
ScaledBorderAndShadow: yes
WrapStyle: 2
[V4+ Styles]
Format: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding
${styles.join('\n')}
[Events]
Format: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text
${lines.join('\n')}
`;
}

// Force the single-image JPEG demuxer. Some JFIF encoders otherwise select
// image2, whose sequence expansion is deliberately excluded from local input.
const jpegFormat=path=>/\.jpe?g$/i.test(path)?['-f','jpeg_pipe']:[];
async function probe(path,signal){
  signal?.throwIfAborted();
  if(!(await lstat(path)).isFile())fail('media');
  const {stdout}=await run(bin('ffprobe'),['-v','error',...local,...jpegFormat(path),'-show_entries',
    'stream=codec_type,codec_name,width,height,duration,nb_frames,avg_frame_rate:stream_disposition=attached_pic:format=format_name,duration',
    '-of','json',path],{signal,timeout:30000,maxBuffer:1024*1024});
  const {streams,format}=JSON.parse(stdout);
  const video=streams.find(s=>s.codec_type==='video'&&!s.disposition?.attached_pic);
  const audio=streams.find(s=>s.codec_type==='audio');
  return {video,audio,still:format.format_name.endsWith('_pipe'),duration:Number(video?.duration??format.duration)};
}

async function encode(args,{cwd,signal}){
  signal?.throwIfAborted();
  await run(bin('ffmpeg'),['-nostdin','-v','error','-n','-xerror','-filter_threads','2',
    '-filter_complex_threads','2',...args],{cwd,signal,timeout:240000,killSignal:'SIGKILL'});
}

// A symmetric 5% crop per edge eases in and out. Unlike integer crop offsets,
// cubic subpixel sampling keeps the push smooth even on long still shots.
function pushIn(seconds,fps){
  const inset=`0.025*(1-cos(PI*on/${fps*seconds-1}))`;
  const left=`W*${inset}`,top=`H*${inset}`,right=`W-${left}`,bottom=`H-${top}`;
  return `perspective=x0=${left}:y0=${top}:x1=${right}:y1=${top}:x2=${left}:y2=${bottom}:x3=${right}:y3=${bottom}:eval=frame:interpolation=cubic`;
}

// Split before adding titles. Skip blank leaders, even if they carry a caption.
// Append the first frame to the selection so wholly dark clips still encode.
function videoOutputs(graph,burn,candidate,coverFrame,dual){
  const branches=[],overlay=burn?'ass=filename=overlay.ass':'null';
  const effect=dual?'split=2[title][clean];[title]'+overlay:overlay;
  if(!candidate)return {graph:graph+','+effect+'[movie]',images:[]};
  const first='trim=end_frame=1,setpts=PTS-STARTPTS';
  const jpeg='scale=in_color_matrix=bt709:out_color_matrix=bt601:out_range=full';
  if(coverFrame!=null){
    branches.push(graph+',split=2[base][scan]',
      `[scan]trim=start_frame=${coverFrame}:end_frame=${coverFrame+1},setpts=PTS-STARTPTS,${jpeg}[cover]`);
  }else{
    const black='blackframe=amount=0:threshold=32';
    const visible='metadata=mode=select:key=lavfi.blackframe.pblack:function=less:value=98';
    branches.push(graph+',split=3[base][scan][start]',
      `[scan]${black},${visible},${first},metadata=mode=print:key=lavfi.blackframe.pblack:file=visible.txt[found]`,
      `[start]${first}[fallback]`,
      `[found][fallback]concat=n=2:v=1:a=0,${first},${jpeg}[cover]`);
  }
  branches.push('[base]'+effect+'[movie]');
  const images=['-map','[cover]','-frames:v','1','-c:v','mjpeg','-threads','1','-q:v','2',
    '-pix_fmt','yuvj444p','-map_metadata','-1','-f','image2','-update','1',candidate];
  return {graph:branches.join(';'),images};
}

function input(path,seek,duration){
  return [...local,...jpegFormat(path),'-threads','2','-max_pixels','40000000',...(seek?['-ss',String(seek)]:[]),
    '-t',duration.toFixed(6),'-i',path];
}

async function measureVoice(path,voice,{signal,cwd}){
  const {stderr}=await run(bin('ffmpeg'),['-nostdin','-hide_banner','-nostats','-xerror',
    ...input(path,voice.seek,voice.duration),'-map','0:a:0','-vn','-af',
    [...voice.filters,'loudnorm=I=-16.5:TP=-1.7:LRA=9:print_format=json'].join(','),'-f','null','-'],
    {cwd,signal,timeout:90000,killSignal:'SIGKILL',maxBuffer:1024*1024});
  return stderr;
}

// The reviewed coordinates are on the output clock. For H3, align neighbouring
// clean frames in source space and feed a private video-only copy to the encoder.
async function repairedTake(ctx,shot,source){
  const {width,height,avg_frame_rate:rate}=source.video;
  const runtime=process.env.OPENNOVA_BIN_DIR;
  const python=process.env.OPENNOVA_PYTHON||(runtime&&join(runtime,'python3.11'));
  if(!python||!shot.repairs?.length||shot.method!=='h3'||shot.segments||
     !['576x1024','1024x576'].includes(width+'x'+height)||rate!=='24/1'||source.duration>16)return;
  const file=join(ctx.cwd,'repair.yuv');
  const ranges=shot.repairs.map(r=>{
    const offset=shot.offset??0;
    const x=Math.floor(r.x*width/2)*2,y=Math.floor(r.y*height/2)*2;
    const xmax=Math.min(width,Math.ceil((r.x+r.w)*width/2)*2),ymax=Math.min(height,Math.ceil((r.y+r.h)*height/2)*2);
    return [Math.floor((offset+r.start)*24),Math.min(Math.round(source.duration*24),Math.ceil((offset+r.end)*24)),[x,y,xmax,ymax]];
  });
  try{
    await encode([...input(shot.path,0,16),'-map','0:V:0','-an','-sn','-dn','-vf','fps=24',
      '-frames:v','384','-c:v','rawvideo','-pix_fmt','yuv420p','-f','rawvideo',file],ctx);
    await run(python,['-I','-B',fileURLToPath(new URL('./short-video-repair.py',import.meta.url)),file,
      String(width),String(height),JSON.stringify(ranges)],{cwd:ctx.cwd,signal:ctx.signal,timeout:90000,
      killSignal:'SIGKILL',maxBuffer:16384,env:{LANG:'en_US.UTF-8',OPENBLAS_NUM_THREADS:'1'}});
    return file;
  }catch{
    ctx.signal?.throwIfAborted();
    await rm(file,{force:true});
    return undefined;
  }
}

// One shot at a time bounds decoder memory even for a 300-shot timeline.
// A shared frame clock with 48 kHz PCM avoids AAC priming gaps at splices.
async function renderShot(ctx,shot,filename,cues,candidate,coverFrame){
  const {width,height,cwd,fps,dual}=ctx;
  const {path,seconds}=shot,offset=shot.offset??0;
  const source=ctx.sources.get(path),motion=shot.method==='motion';
  if(!source.video||(motion&&!source.still))fail('media');
  if(offset&&(source.still||offset>=source.duration))fail('offset');
  const burn=cues.length>0;
  if(burn)await writeFile(join(cwd,'overlay.ass'),assScript(cues,height>width));
  const inputs=[];
  const addInput=(...args)=>inputs.push(input(...args))-1;
  const repaired=await repairedTake(ctx,shot,source);
  let picture;
  if(shot.segments){
    picture=splicePictures(shot,ctx,addInput);
  }else{
    // Seek a little before the requested offset so a trim at the very end
    // still has the last displayed frame to hold.
    const seek=Math.max(0,Math.floor(offset)-1),trim=offset-seek;
    const frame=Math.floor(trim*fps);
    if(repaired)inputs.push(['-f','rawvideo','-pixel_format','yuv420p','-video_size',source.video.width+'x'+source.video.height,
      '-framerate','24','-ss',String(seek),'-t',String(trim+seconds),'-i',repaired]);
    else addInput(path,seek,trim+seconds);
    const video=[
      `fps=${fps}:start_time=0:round=up`,`tpad=stop_mode=clone:stop_duration=${seconds}`,
      `trim=start_frame=${frame}:end_frame=${frame+seconds*fps}`,`settb=1/${fps}`,'setpts=N',
      ...framing(ctx),...(motion?[pushIn(seconds,fps)]:[]),
    ];
    picture='[0:V:0]'+video.join(',');
  }
  const {graph,images}=videoOutputs([picture,...(repaired?[]:repairFilters(shot,ctx))].join(','),burn,candidate,coverFrame,dual);
  const voice=voiceWindow(shot,ctx.normalizeAudio);
  let inputLUFS=null;
  let track;
  if(!source.audio)track=inputs.push(['-f','lavfi','-i','anullsrc=r=48000:cl=stereo'])-1;
  else{
    if((voice.start&&voice.start>=source.duration)||
       (shot.audioEnd!=null&&shot.audioEnd>source.duration+1/fps))fail('offset');
    track=repaired||shot.segments||shot.audioStart!=null||shot.audioEnd!=null?addInput(path,voice.seek,voice.duration):0;
    if(ctx.normalizeAudio||shot.gainDb!=null){
      const level=ctx.normalizeAudio?await measureVoice(path,voice,ctx):null;
      voice.filters.push(...finishVoice(shot,level));
      const measured=Number(level?.match(/"input_i"\s*:\s*"([-0-9.]+)"/)?.[1]);
      if(Number.isFinite(measured))inputLUFS=measured;
    }
  }
  const mix=shot.ambience?.length?mixAmbience(shot,ctx,addInput,track,voice.filters):null;
  const audio=mix?['-map','[sound]']:['-map',track+':a:0','-af',voice.filters.join(',')];
  await encode([...inputs.flat(),'-filter_complex',mix?graph+';'+mix:graph,
    '-map','[movie]',...(dual?['-map','[clean]']:[]),...audio,'-map_metadata','-1','-map_chapters','-1',
    '-c:v','libx264','-threads','4','-preset','veryfast','-crf','17','-pix_fmt','yuv420p',
    '-r',String(fps),'-video_track_timescale','30000','-colorspace','bt709','-color_range','tv',
    '-c:a','pcm_s16le','-ar','48000','-ac','2',filename,...images],ctx);
  if(repaired)await rm(repaired,{force:true});
  return {inputLUFS,repair:repaired?'temporal':shot.repairs?.length?'spatial':null};
}

// Persist reproducible cut decisions with project asset IDs, never local paths.
// Ranges are half-open. Source times are authoritative for variable-frame-rate footage.
function cutDecision(ctx,shot,outputFrame,{inputLUFS,repair}){
  const {fps,sources}=ctx;
  const main=shot.raw||shot.media,extra=shot.insert?.raw||shot.insert?.media;
  let cursor=outputFrame;
  const start=Math.floor((shot.offset??0)*fps)/fps;
  const picture=(shot.segments??[{path:shot.path,start,end:start+shot.seconds,frames:shot.seconds*fps}]).map(s=>{
    const input=sources.get(s.path),[n,d]=(input.video?.avg_frame_rate??'').split('/').map(Number);
    const rate=Number.isFinite(n/d)&&n/d>0&&!input.still?n/d:null;
    const begin=cursor;cursor+=s.frames;
    return {asset:s.path===shot.path?main:extra,start:s.start,end:s.end,sourceFps:rate,
      sourceFrames:rate?[Math.round(s.start*rate),Math.round(s.end*rate)]:undefined,
      outputFrames:[begin,cursor],speed:input.still?null:(s.end-s.start)*fps/s.frames};
  });
  const voice={asset:sources.get(shot.path).audio?main:null,start:shot.audioStart??shot.offset??0,
    end:shot.audioEnd??(shot.offset??0)+shot.seconds,inputLUFS,pitch:shot.pitchRatio??1};
  const ambience=shot.ambience?.map(({start,end,at,gainDb})=>({asset:extra,start,end,at,gainDb}));
  return {picture,voice,ambience,repair,overlays:activeOverlays(shot,ctx.captions)};
}

async function checkOutput(ctx,name){
  const {fps,seconds}=ctx;
  const {video,audio}=await probe(join(ctx.cwd,name),ctx.signal);
  if(video?.codec_name!=='h264'||audio?.codec_name!=='aac'||video.width!==ctx.width||video.height!==ctx.height||
     Number(video.nb_frames)!==seconds*fps||![video,audio].every(s=>Math.abs(Number(s.duration)-seconds)<=1/fps))fail('duration');
}

async function mux(ctx,parts,musicPath){
  const {cwd,seconds}=ctx;
  await writeFile(join(cwd,'shots.ffconcat'),parts.map(name=>`file ${name}\n`).join(''));
  const timeline=['-protocol_whitelist','file','-f','concat','-safe','1','-i','shots.ffconcat'];
  const args=[...timeline];
  if(musicPath){
    const graph=`[1:a:0]atrim=duration=${seconds},asetpts=PTS-STARTPTS,volume=0.18,`+
      `afade=t=in:d=0.25,afade=t=out:st=${seconds-.5}:d=0.5[score];`+
      '[0:a:0][score]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.95:level=0:latency=1[mix]';
    args.push(...local,'-stream_loop','-1','-i',musicPath,'-filter_complex',graph);
  }
  await encode([...args,'-map','0:v:0','-map',musicPath?'[mix]':'0:a:0','-map_metadata','-1',
    '-c:v','copy','-c:a','aac','-b:a','192k','-t',String(seconds),'-movflags','+faststart','export.mp4'],ctx);
  await checkOutput(ctx,'export.mp4');
  if(ctx.dual){
    // Reuse the exact encoded audio, including any optional score and fades.
    await encode([...timeline,'-i','export.mp4','-map','0:v:1','-map','1:a:0',
      '-map_metadata','-1','-c','copy','-movflags','+faststart','clean.mp4'],ctx);
    await checkOutput(ctx,'clean.mp4');
  }
}

async function publish(ctx,files){
  // Publish the MP4 last as the completion marker. A failed exclusive link
  // rolls back only sidecars actually linked by this export.
  const placed=[];
  try{
    for(const [name,target] of files){
      ctx.signal?.throwIfAborted();
      const staged=join(ctx.cwd,name);
      await link(staged,target);
      placed.push([staged,target]);
    }
  }catch(error){
    for(const [staged,target] of placed.reverse()){
      const src=await lstat(staged),dst=await lstat(target).catch(()=>null);
      if(dst?.ino===src.ino&&dst.dev===src.dev)await unlink(target);
    }
    throw error;
  }
}

export async function composeShortVideo({output,shots,ratio,quality,captions=true,musicPath,signal,
  fps=30,normalizeAudio=false,dual=false,coverAt,recordDecisions=false,coverOnly=false}){
  signal?.throwIfAborted();
  const dimensions=validate({shots,output,ratio,quality,captions,musicPath,fps,normalizeAudio,dual,coverAt});
  const base=output.slice(0,-4),subtitlePath=base+'.srt',coverPath=base+'.jpg',parent=dirname(output);
  const cleanPath=dual&&(captions||hasOverlays(shots,captions))?base+'.clean.mp4':undefined;
  let cwd,stage='save';
  try{
    await mkdir(parent,{recursive:true,mode:0o700});
    for(const path of [output,subtitlePath,coverPath,cleanPath].filter(Boolean)){
      if(await lstat(path).catch(error=>{if(error.code!=='ENOENT')throw error;}))fail('exists');
    }
    cwd=await mkdtemp(join(parent,'.short-video-'));
    const sources=new Map(),parts=[],decisions=[];
    const ctx={cwd,signal,captions,fps,sources,normalizeAudio,dual:!!cleanPath,...dimensions};
    let elapsed=0,cover;
    stage='media';
    if(musicPath&&!(await probe(musicPath,signal)).audio)fail('media');
    for(const shot of shots){
      const frame=coverAt==null?null:Math.floor(coverAt*fps)-(elapsed/100)*fps;
      const include=frame==null||(frame>=0&&frame<shot.seconds*fps);
      if(coverOnly){
        if(cover)break;
        if(!include){elapsed+=shot.seconds*100;continue;}
      }
      stage='media';
      for(const {path} of [shot,...(shot.segments??[]),...(shot.ambience??[])]){
        if(!sources.has(path))sources.set(path,await probe(path,signal));
      }
      const cues=coverOnly?[]:shotCues(activeOverlays(shot,captions),ratio==='9:16',fps);
      const name=`part-${parts.length}.mov`;
      stage='encode';
      const candidate=!cover&&include?'frame-'+parts.length+'.jpg':null;
      const metrics=await renderShot(ctx,shot,name,cues,candidate,frame);
      if(recordDecisions)decisions.push(cutDecision(ctx,shot,elapsed/100*fps,metrics));
      if(candidate&&(frame!=null||(await lstat(join(cwd,'visible.txt'))).size))cover=candidate;
      parts.push(name);
      elapsed+=shot.seconds*100;
    }
    if(!coverOnly)await mux(ctx,parts,musicPath);
    const image=cover||'frame-0.jpg';
    const {video}=await probe(join(cwd,image),signal);
    if(video?.codec_name!=='mjpeg'||video.width!==ctx.width||video.height!==ctx.height)fail('encode');
    stage='save';
    await chmod(join(cwd,image),0o600);
    if(coverOnly){
      await publish(ctx,[[image,coverPath]]);
      return {coverPath};
    }
    await chmod(join(cwd,'export.mp4'),0o600);
    await writeFile(join(cwd,'export.srt'),subtitleDocument(shots,ratio,fps),{flag:'wx',mode:0o600});
    const files=[['export.srt',subtitlePath],[image,coverPath]];
    if(cleanPath){
      await chmod(join(cwd,'clean.mp4'),0o600);
      files.push(['clean.mp4',cleanPath]);
    }
    await publish(ctx,[...files,['export.mp4',output]]);
    return {path:output,subtitlePath,coverPath,...dimensions,...(cleanPath?{cleanPath}:{}),...(recordDecisions?{decisions}:{})};
  }catch(error){
    signal?.throwIfAborted();
    if(error.message.startsWith('short_video_cut_'))throw error;
    if(error.code==='EEXIST')fail('exists');
    if(error.code==='ENOENT'&&error.syscall?.startsWith('spawn'))fail('runtime');
    fail(stage);
  }finally{
    if(cwd)await rm(cwd,{recursive:true,force:true});
  }
}

/** Local-only, project-bound evidence. A visual change does not prove that a request was fulfilled. */
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,rm} from 'node:fs/promises';
import {snapshotAuditMedia} from './short-video-audit.mjs';
import {glyphRegions,sampledRegions} from './short-video-audit-vision.mjs';

const exec=promisify(execFile);
const bin=name=>process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,name):name;
const time=n=>Number.isFinite(n)&&n>=0&&n<=86400;
const round=n=>Math.round(n*1000)/1000;
const options=(signal,maxBuffer)=>({signal,maxBuffer,timeout:25000,killSignal:'SIGKILL',encoding:'buffer'});
function unsupported(){throw Error('unsupported');}
function checkFailure(error,signal){
  signal.throwIfAborted();
  if(error.message==='project_asset_changed')throw error;
}

async function source(asset,file,signal){
  const image=asset?.type?.startsWith('image/');
  if(!image&&!asset?.type?.startsWith('video/'))unsupported();
  if(!/^[0-9a-f]{64}$/.test(asset.sha256))unsupported();
  const check=await snapshotAuditMedia(asset.path,file,asset.sha256,signal,asset.signature);
  const flags=['-v','error','-protocol_whitelist','file,pipe','-format_whitelist',image?'png_pipe,jpeg_pipe,webp_pipe':'mov,matroska'];
  const {stdout}=await exec(bin('ffprobe'),[...flags,'-select_streams','V:0','-show_entries',
    'stream=width,height,duration,r_frame_rate:format=duration','-of','json',file],options(signal,65536));
  const {streams,format}=JSON.parse(stdout),video=streams?.[0];
  const {width,height}=video??{},duration=Number(video?.duration??format?.duration);
  if(!(width>=32&&height>=32&&width*height<=40000000)||(!image&&(!time(duration)||!duration)))unsupported();
  const [numerator,denominator]=String(video.r_frame_rate).split('/').map(Number);
  const w=width>height?480:288,h=Math.round(w*height/width);
  if(h<100||h>620)unsupported();
  const scale='scale='+w+':'+h+':flags=area';
  async function decode({seek=0,span,filter,format='gray',limit=1}){
    const {stdout}=await exec(bin('ffmpeg'),['-nostdin',...flags,'-xerror','-threads','2','-max_pixels','40000000',
      '-filter_threads','1',...(!image?['-ss',String(seek),'-t',String(span)]:[]),'-i',file,'-map','0:V:0',
      '-an','-sn','-dn','-vf',filter,'-frames:v',String(limit),'-pix_fmt',format,'-f','rawvideo','pipe:1'],
    options(signal,w*h*limit*(format==='gray'?1:3)));
    await check();
    return stdout;
  }
  return {image,check,w,h,duration,scale,decode,fps:numerator/denominator,frames:new Map()};
}

// Each time range is half open and in original media seconds. This does not
// run ASR, consult a remote model, or treat a printed label as a known caption.
export async function inspectVideoText({asset,start=0,end,signal=new AbortController().signal}){
  signal.throwIfAborted();
  const dir=await mkdtemp(join(tmpdir(),'opennova-text-probe-'));
  try{
    const {image,w,h,duration,scale,decode,check}=await source(asset,join(dir,'input'),signal);
    let regions,samples;
    if(image){
      const raw=await decode({filter:scale});
      if(raw.length!==w*h)unsupported();
      regions=glyphRegions(raw,w,h);
      samples=1;
    }else{
      end??=duration;
      if(!time(start)||!time(end)||end<=start||end>duration+.001||end-start>20)unsupported();
      const seconds=end-start,rate=12;
      const raw=await decode({seek:start,span:seconds,filter:'trim=duration='+seconds+',fps='+rate+':round=up,'+scale,
        limit:Math.ceil(seconds*rate)+1});
      samples=raw.length/(w*h);
      if(samples<Math.floor(seconds*rate))unsupported();
      regions=(await sampledRegions(raw,w,h,seconds,rate,signal)).map(r=>({...r,
        start:Math.max(start,round(start+r.start)),end:Math.min(end,round(start+r.end))}));
    }
    await check();
    return {status:regions.length?'suspect':'clear',regions,samples,warnings:regions.length?
      ['检测到疑似文字，请区分实物标记和画面叠字。']:[]};
  }catch(error){
    checkFailure(error,signal);
    return {status:'unknown',regions:[],samples:0,warnings:['无法可靠检测文字，请人工复核。']};
  }finally{await rm(dir,{recursive:true,force:true});}
}

// Retain the last frame at or before t, not the first after t. For example,
// 21.999s in a 24 fps export still belongs to the shot ending at 22.000s.
async function at(media,t){
  const {w,h,duration,scale,decode}=media;
  // The bounded reverse buffer holds half a second at up to 120 fps.
  if(!time(t)||t>=duration||media.image||!(media.fps>0&&media.fps<=120))unsupported();
  if(media.frames.has(t))return media.frames.get(t);
  // The composition timeline rounds seconds to four decimals. Accommodate
  // that rounding without crossing an integer-second shot boundary.
  const seek=Math.max(0,Math.floor(t*4)/4-.25);
  const epsilon=Math.min(.000051,(Math.floor(t)+1-t)/2);
  const filter="select='lte(t,"+(t-seek+epsilon)+")',trim=end_frame=64,"+scale+',format=yuv444p,reverse';
  const raw=await decode({seek,span:t-seek+.05,filter,format:'yuv444p'});
  if(raw.length!==w*h*3)unsupported();
  media.frames.set(t,raw);
  return raw;
}

function compare(a,b,w,h){
  const pixels=w*h;
  let sum=0,strong=0,peak=0;
  const stride=Math.ceil(w/8),tiles=new Uint8Array(stride*Math.ceil(h/8));
  for(let i=0;i<pixels;i++){
    const delta=Math.max(Math.abs(a[i]-b[i]),Math.abs(a[i+pixels]-b[i+pixels]),Math.abs(a[i+2*pixels]-b[i+2*pixels]));
    sum+=delta;
    if(delta>32){
      strong++;
      const tile=Math.floor(i/(w*8))*stride+Math.floor(i%w/8);
      peak=Math.max(peak,++tiles[tile]);
    }
  }
  // Large coherent local deltas catch a single altered word. Treat smaller
  // scattered differences as codec noise or ambiguous, never a proven fix.
  const difference=round(sum/pixels);
  const changed=difference>=7||strong>pixels*.015||(peak>=14&&strong>32)?true:
    difference<=2&&strong<=pixels*.001&&peak<8?false:null;
  return {changed,difference,beforeRegions:glyphRegions(a.subarray(0,pixels),w,h),
    afterRegions:glyphRegions(b.subarray(0,pixels),w,h)};
}

export async function compareVideoFrames({before,after,samples,signal=new AbortController().signal}){
  signal.throwIfAborted();
  const warning='部分画面无法可靠比较，请人工复核。';
  if(!Array.isArray(samples)||!samples.length||samples.length>24)return {results:[],warnings:[warning]};
  const results=samples.map(s=>({before:time(s?.before)?s.before:null,after:time(s?.after)?s.after:null,
    changed:null,difference:null,beforeRegions:[],afterRegions:[]}));
  const dir=await mkdtemp(join(tmpdir(),'opennova-frame-compare-'));
  const bounded=AbortSignal.any([signal,AbortSignal.timeout(45000)]);
  try{
    const a=await source(before,join(dir,'before'),bounded);
    const b=await source(after,join(dir,'after'),bounded);
    if(a.image||b.image||a.w!==b.w||a.h!==b.h)unsupported();
    for(const row of results){
      bounded.throwIfAborted();
      try{
        const first=await at(a,row.before),last=await at(b,row.after);
        Object.assign(row,compare(first,last,a.w,a.h));
      }catch(error){checkFailure(error,signal);}
    }
    await a.check();await b.check();
  }catch(error){checkFailure(error,signal);}
  finally{await rm(dir,{recursive:true,force:true});}
  return {results,warnings:results.some(r=>r.changed===null)?[warning]:[]};
}

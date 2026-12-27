/** Inspect a single project-bound video. No model is called without an explicit opt-in. */
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join,isAbsolute} from 'node:path';
import {tmpdir} from 'node:os';
import {constants} from 'node:fs';
import {open,lstat,mkdtemp,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {signature} from '../tasks/artifact-hash.mjs';
import {inspectSpeech} from './short-video-audit-audio.mjs';
import {inspectFrames} from './short-video-audit-vision.mjs';

const exec=promisify(execFile);
const bin=name=>process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,name):name;
const flags=['-v','error','-protocol_whitelist','file,pipe','-format_whitelist','mov,matroska'];
const changed=()=>{throw Error('project_asset_changed');};

// Never reopen a user-writable project path in a decoder. Verify the same copy
// that yields the PCM and sheet, and check the binding again before dispatch.
export async function snapshotAuditMedia(path,dest,sha256,signal,expectedSignature){
  if(typeof path!=='string'||!isAbsolute(path))changed();
  const input=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK).catch(changed);
  try{
    const initial=await input.stat();
    if(!initial.isFile()||(expectedSignature!==undefined&&signature(initial)!==expectedSignature))changed();
    if(!initial.size||initial.size>256*1024*1024)throw Error('unsupported');
    const hash=createHash('sha256'),out=await open(dest,'wx',0o600);
    try{
      const stream=input.createReadStream({autoClose:false,end:initial.size-1,signal});
      for await(const block of stream){hash.update(block);await out.writeFile(block,{signal});}
    }finally{await out.close();}
    if(sha256!==undefined&&hash.digest('hex')!==sha256)changed();
    const check=async()=>{
      signal.throwIfAborted();
      if(signature(await lstat(path).catch(changed))!==signature(initial))changed();
    };
    await check();
    return check;
  }finally{await input.close();}
}

async function inspect({file,shot,signal,check,readNative,providerRef,asr,transcribe}){
  const options={encoding:'buffer',timeout:30000,killSignal:'SIGKILL',signal};
  const probe=await exec(bin('ffprobe'),[...flags,'-show_entries',
    'stream=codec_type,width,height,duration:stream_disposition=attached_pic:format=duration','-of','json',file],{...options,maxBuffer:65536});
  const {streams,format}=JSON.parse(probe.stdout);
  const video=streams.find(s=>s.codec_type==='video'&&!s.disposition?.attached_pic);
  const duration=Number(video?.duration??format?.duration);
  if(!video||!Number.isFinite(duration)||duration<=0||duration>20||video.height*video.width>40000000)throw Error('unsupported');
  const decode=async(args,maxBuffer)=>{
    const {stdout}=await exec(bin('ffmpeg'),['-nostdin',...flags,'-threads','2','-max_pixels','40000000',
      '-filter_threads','1','-i',file,'-sn','-dn',...args,'pipe:1'],{...options,maxBuffer});
    return stdout;
  };
  const pcm=streams.some(s=>s.codec_type==='audio')?
    await decode(['-map','0:a:0','-vn','-af','aresample=16000:async=1:first_pts=0','-t',String(duration),'-ar','16000','-ac','1','-f','s16le'],650000):null;
  await check();
  const audio=await inspectSpeech({pcm,shot,duration,signal,asr,transcribe});
  await check();
  const visual=await inspectFrames({shot,signal,width:video.width,height:video.height,readNative,providerRef,audio,
    decode:([filter,...args],limit)=>decode(['-map','0:V:0','-an','-vf',filter,...args],limit)});
  await check();
  const warnings=[...audio.warnings,...visual.warnings];
  if(duration-audio.offset<shot.seconds-.045)warnings.push('可用画面短于计划时长，请检查末帧停留。');
  return {...audio,...visual,warnings,sourceDuration:duration};
}

export async function auditShortVideoShot({path,sha256,shot,signal=new AbortController().signal,
  readNative,providerRef,asr=false,transcribe}){
  signal.throwIfAborted();
  if(!shot||!Number.isInteger(shot.seconds)||shot.seconds<1||shot.seconds>15)throw Error('short_video_invalid');
  const work=await mkdtemp(join(tmpdir(),'opennova-shot-check-'));
  try{
    const file=join(work,'shot.mp4');
    const check=await snapshotAuditMedia(path,file,sha256,signal);
    return await inspect({file,shot,signal,check,readNative,providerRef,asr,transcribe});
  }catch(error){
    signal.throwIfAborted();
    if(error.message==='project_asset_changed')throw error;
    return {offset:shot.offset||0,cues:[],warnings:['素材未能完成自动检查，请回看原片。'],missing:[],burnIn:false,
      repairs:[],captionCandidates:[],embeddedText:'unknown',visualChecked:false,transcriptMatched:null,audioSource:'none',timingSource:'none'};
  }finally{await rm(work,{recursive:true,force:true});}
}

// Resolve template frame numbers from presentation times. Source frame indices
// can drift from the output clock on variable-frame-rate phone recordings.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {writeFileSync} from 'node:fs';
import {filmProjectPath} from './film-production.mjs';
import {bytes} from './recast-edition-source.mjs';
import {digest} from './recast-edition-records.mjs';

const run=promisify(execFile);
const bin=name=>process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,name):name;
const local=['-v','error','-protocol_whitelist','file,pipe','-format_whitelist','mov,matroska'];
const invalidFrame=()=>{throw Error('recast_edition_frame_invalid');};

export function projectAudio(task,path){
  try{
    if(typeof path==='string'&&/\.(wav|m4a|aac|flac|mp3|ogg|mp4)$/i.test(path))
      return {path,sha256:digest(bytes(task,path,200*1024*1024))};
  }catch{ /* Do not expose absolute paths from a rejected input. */ }
  throw Error('recast_edition_audio_invalid');
}

export async function representativeFrames(task,template,edits,origins,fps,signal){
  const chosen=edits.shots.filter(s=>['frame','template'].includes(s.mode));
  const indices=new Map();
  if(!chosen.length)return indices;
  let times;
  try{
    const {stdout}=await run(bin('ffprobe'),[...local,'-select_streams','v:0','-show_frames','-show_entries',
      'frame=best_effort_timestamp_time','-of','json',filmProjectPath(task,template.path)],
    {signal,maxBuffer:16*1024*1024,timeout:90000});
    times=JSON.parse(stdout).frames.map(f=>Number(f.best_effort_timestamp_time));
    if(!times.length||times.some((t,i)=>!Number.isFinite(t)||i&&t<times[i-1]))invalidFrame();
  }catch{signal?.throwIfAborted();throw Error('recast_reference_template_unavailable');}
  for(const edit of chosen){
    const {startFrame,frames}=origins[edit.id];
    const endFrame=startFrame+frames;
    const center=times[0]+(startFrame+(Math.min(frames,edit.frames)-1)/2)/fps;
    // Match the timeline's half-open interval after rounding the source PTS
    // to the output clock. The first frame of the next shot never qualifies.
    const outputFrame=i=>Math.round((times[i]-times[0])*fps);
    let index=edit.frameIndex;
    if(index===undefined){
      for(const [i,t] of times.entries()){
        const frame=outputFrame(i);
        if(frame>=endFrame)break;
        if(frame>=startFrame&&(index===undefined||Math.abs(t-center)<Math.abs(times[index]-center)))index=i;
      }
    }
    if(times[index]===undefined||outputFrame(index)<startFrame||outputFrame(index)>=endFrame)invalidFrame();
    indices.set(edit.id,index);
  }
  return indices;
}

export async function templatePreview(task,template,version,id,index,signal){
  const path='analysis/'+version+'/'+id+'.png';
  try{
    const {stdout}=await run(bin('ffmpeg'),['-nostdin',...local,'-i',filmProjectPath(task,template.path),
      '-map','0:v:0','-vf','select=eq(n\\,'+index+')','-frames:v','1','-c:v','png','-f','image2pipe','pipe:1'],
    {signal,timeout:90000,maxBuffer:30*1024*1024,encoding:'buffer'});
    if(!stdout.length)invalidFrame();
    writeFileSync(filmProjectPath(task,path),stdout,{flag:'wx',mode:0o600});
    return {path,sha256:digest(stdout)};
  }catch{signal?.throwIfAborted();throw Error('recast_reference_template_unavailable');}
}

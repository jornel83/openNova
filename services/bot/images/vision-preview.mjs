/** Decode a single bounded, metadata-free preview from verified media. */
import {spawn} from 'node:child_process';
import {join} from 'node:path';

const imageFormats=new Map([['image/png','png_pipe'],['image/jpeg','jpeg_pipe'],['image/webp','webp_pipe']]);
const maxSheet=2*1024*1024;

// Strip metadata, shrink large attachments and give the decoder only one
// bounded input (an image pipe or the already verified template descriptor).
export function visionJpeg(args,filter,signal,{bytes,fd}){
  signal?.throwIfAborted();
  const ffmpeg=process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,'ffmpeg'):'ffmpeg';
  return new Promise((resolve,reject)=>{
    const child=spawn(ffmpeg,['-nostdin','-v','error','-xerror','-threads','1','-max_pixels','40000000',
      ...args,'-map','0:v:0','-an','-map_metadata','-1','-vf',filter,'-frames:v','1','-threads','1',
      '-c:v','mjpeg','-q:v','3','-f','image2pipe','pipe:1'],
      {stdio:bytes?['pipe','pipe','ignore']:['ignore','pipe','ignore',fd],timeout:12000,signal,killSignal:'SIGKILL'});
    const chunks=[];
    let size=0;
    child.on('error',reject);
    child.stdout.on('data',chunk=>{
      size+=chunk.length;
      if(size>maxSheet)child.kill('SIGKILL');
      else chunks.push(chunk);
    });
    child.on('close',code=>{
      if(code!==0||!size||size>maxSheet)return reject(Error('invalid_reference'));
      resolve(Buffer.concat(chunks,size));
    });
    if(bytes){
      child.stdin.on('error',()=>{}); // The decoder may finish before all input is consumed.
      child.stdin.end(bytes);
    }
  });
}

export function imagePreview({contentType,bytes},signal){
  const format=imageFormats.get(contentType);
  if(!format||!bytes?.length)throw Error('invalid_reference');
  return visionJpeg(['-protocol_whitelist','pipe','-f',format,'-i','pipe:0'],
    "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease,setsar=1",signal,{bytes});
}

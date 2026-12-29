/** Decode a single bounded, metadata-free preview from verified media. */
import {execFile,spawn} from 'node:child_process';
import {join} from 'node:path';
import {imageRuntimeEnv,legacyImagePython} from './runtime.mjs';
import {ROOT} from '../../runtime/sources.mjs';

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

// The reference encoder uses Pillow's EXIF transform for all three
// formats. FFmpeg auto-rotation misses some PNG/WebP orientation tags.
// Transform once, composite before scaling and never copy source metadata.
const uprightPreview=String.raw`
import io, sys, warnings
from PIL import Image
sys.path.insert(0,sys.argv[2])
from tools.image.providers.spark_provider import check_reference_transparency, orient_reference, white_reference, OperationError
warnings.simplefilter("error", Image.DecompressionBombWarning)
data = sys.stdin.buffer.read()
try:
    check_reference_transparency(data)
except OperationError:
    sys.exit(65)
with Image.open(io.BytesIO(data), formats=[sys.argv[1]]) as source:
    orient_reference(source)
    preview = white_reference(source)
    preview.info.clear()
    preview.thumbnail((1280,1280), Image.Resampling.LANCZOS)
    for quality in (92, 85, 75):
        out = io.BytesIO()
        preview.save(out, "JPEG", quality=quality)
        if out.tell() <= ${maxSheet}:
            sys.stdout.buffer.write(out.getbuffer())
            break
`;

export function imagePreview({contentType,bytes},signal,{white=false}={}){
  const format=imageFormats.get(contentType);
  if(!format||!bytes?.length)throw Error('invalid_reference');
  if(white){
    signal?.throwIfAborted();
    if(bytes.length>30*1024*1024)throw Error('invalid_reference');
    return new Promise((resolve,reject)=>{
      const child=execFile(legacyImagePython(),['-I','-B','-c',uprightPreview,contentType.slice(6).toUpperCase(),ROOT],
        {signal,env:imageRuntimeEnv({credentials:false}),encoding:'buffer',maxBuffer:maxSheet,timeout:12000,killSignal:'SIGKILL'},
        (error,output)=>{
          if(signal?.aborted)return reject(signal.reason);
          if(error?.code===65)return reject(Error('unsupported_spark_reference_transparency'));
          if(error||!output?.length)return reject(Error('invalid_reference'));
          resolve(output);
        });
      child.stdin.on('error',()=>{});
      child.stdin.end(bytes);
    });
  }
  return visionJpeg(['-protocol_whitelist','pipe','-f',format,'-i','pipe:0'],
    "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease,setsar=1",signal,{bytes});
}

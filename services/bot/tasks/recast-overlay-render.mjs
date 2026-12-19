// Local overlays consume an immutable copy of the approved source. The encoder
// never receives an editable project path or the destination of a prior take.
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {linkSync,lstatSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,unlinkSync,writeFileSync} from 'node:fs';
import {delimiter,dirname,join,relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readPreviewBytes} from '../images/preview.mjs';
import {filmArtifactFileStatus,filmProjectPath} from './film-production.mjs';

const script=fileURLToPath(new URL('./recast-overlay.py',import.meta.url));
const renderError='recast_overlay_render_failed';
const sourceError='recast_overlay_source_invalid';
export function overlayError(error){
  return /^recast_overlay_(tracking_failed|invalid|source_invalid|render_failed|font_unavailable|mesh_unavailable)$/.test(error?.message)
    ?error.message:renderError;
}

function encode(args,signal){
  const abort=AbortSignal.any([signal,AbortSignal.timeout(300000)]);
  abort.throwIfAborted();
  const python=process.env.OPENNOVA_PORTRAIT_PYTHON||process.env.OPENNOVA_PYTHON||'python3';
  const env={PATH:[process.env.OPENNOVA_BIN_DIR,process.env.PATH].filter(Boolean).join(delimiter),
    HOME:process.env.HOME,TMPDIR:process.env.TMPDIR,LANG:'en_US.UTF-8'};
  return new Promise((resolve,reject)=>{
    const detached=process.platform!=='win32';
    const child=spawn(python,['-I','-B',script,...args],{stdio:['ignore','pipe','pipe'],detached,env});
    let out='',err='',overflow=false;
    const kill=()=>{
      try{if(detached&&child.pid)process.kill(-child.pid,'SIGKILL');else child.kill('SIGKILL');}catch{}
    };
    abort.addEventListener('abort',kill,{once:true});
    const read=(text,chunk)=>{
      if(overflow)return '';
      if(text.length+chunk.length>65536){overflow=true;kill();return '';}
      return text+chunk.toString('utf8');
    };
    child.stdout.on('data',chunk=>{out=read(out,chunk);});
    child.stderr.on('data',chunk=>{err=read(err,chunk);});
    child.on('error',()=>reject(Error(renderError)));
    child.on('close',code=>{
      abort.removeEventListener('abort',kill);
      if(abort.aborted||overflow)return reject(Error(renderError));
      try{
        if(code!==0)return reject(Error(overlayError(Error(JSON.parse(err.trim().split('\n').at(-1)).error))));
        const data=JSON.parse(out);
        if([data.frames,data.width,data.height].every(n=>Number.isSafeInteger(n)&&n>0)&&Number.isFinite(data.fps)&&data.fps>0)
          return resolve(data);
      }catch{}
      reject(Error(renderError));
    });
  });
}

async function snapshot(task,base){
  try{
    const path=filmProjectPath(task,relative(task.sourceWorkspace??task.cwd,base.path));
    if(path!==base.path)throw Error(sourceError);
    const size=base.size??lstatSync(path).size;
    const bytes=await readPreviewBytes({...base,size},sourceError);
    return {bytes,size};
  }catch{throw Error(sourceError);}
}

export async function renderRecastOverlay({task,outputDir,base,overlay,signal,guard,publish=info=>info}){
  signal.throwIfAborted();
  if(!base||!Array.isArray(overlay?.elements))throw Error('recast_overlay_invalid');
  const rel=relative(task.sourceWorkspace??task.cwd,outputDir);
  const target=join(outputDir,'video.mp4');
  const check=()=>{
    signal.throwIfAborted();
    guard();
    if(filmProjectPath(task,rel)!==outputDir||lstatSync(target,{throwIfNoEntry:false}))throw Error(renderError);
  };
  check();
  const {bytes,size}=await snapshot(task,base);
  check();
  const parent=dirname(outputDir);
  mkdirSync(parent,{recursive:true});
  if(realpathSync(parent)!==parent)throw Error(renderError);
  const tmp=mkdtempSync(join(parent,'.opennova-overlay-'));
  try{
    const source=join(tmp,base.still?'source.png':'source.mp4'),output=join(tmp,'candidate.mp4'),plan=join(tmp,'plan.json');
    writeFileSync(source,bytes,{flag:'wx',mode:0o400});
    const {elements,face,visibleSeconds,zoom}=overlay;
    const still=base.still?{still:true,duration:base.duration,fps:base.fps}:{};
    writeFileSync(plan,JSON.stringify({elements,face,visibleSeconds,zoom,...still}),{flag:'wx',mode:0o400});
    const {frames,width,height,fps,tracked,anchors,recoveries,clean,hasAudio,trackingMode,landmarkCount,meshFallback}=
      await encode(['--source',source,'--output',output,'--plan',plan],signal);
    check();
    if(filmArtifactFileStatus({...base,size})!=='available')throw Error(sourceError);
    const stat=lstatSync(output);
    if(!stat.isFile()||!stat.size||stat.size>64*1024*1024||realpathSync(output)!==output)throw Error(renderError);
    const sha256=createHash('sha256').update(readFileSync(output)).digest('hex');
    if(clean&&!base.still&&sha256!==base.sha256)throw Error(renderError);
    const artifact={name:'video.mp4',path:target,size:stat.size,sha256};
    // A competing process may have created the sample between checks. A hard
    // link is an atomic create-only publication, never a replacement.
    check();
    mkdirSync(outputDir,{recursive:true});
    check();
    linkSync(output,target);
    try{
      return publish({artifact,overlayBase:{path:base.path,sha256:base.sha256,size,...still},
        overlayStats:{frames,tracked,anchors,recoveries,clean,trackingMode,landmarkCount,meshFallback},
        metadata:{duration:frames/fps,width,height,fps,has_audio:!!hasAudio}});
    }catch(error){
      // A failed database transaction must not strand an occupied sample
      // path. Unlink only the exact candidate owned by this renderer.
      const file=lstatSync(target,{throwIfNoEntry:false});
      if(file?.dev===stat.dev&&file.ino===stat.ino&&realpathSync(outputDir)===outputDir)unlinkSync(target);
      throw error;
    }
  }finally{
    try{if(realpathSync(tmp)===tmp)rmSync(tmp,{recursive:true,force:true});}catch{}
  }
}

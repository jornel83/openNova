// A film run takes its ordered inputs from the confirmed edition. Older planning
// documents can attach a machine-readable recipe by the SHA of the original.
import {createHash} from 'node:crypto';
import {constants,closeSync,fstatSync,openSync,readFileSync,realpathSync,statSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {relative} from 'node:path';
import {filmArtifactFileStatus,filmProjectPath} from './film-production.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const hex=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
const keys=(obj,allowed)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&Object.keys(obj).every(k=>allowed.includes(k));
const frame=n=>Number.isSafeInteger(n)&&n>=0;
const validAudio=value=>['source','mute',undefined].includes(value)||
  keys(value,['path','sha256'])&&typeof value.path==='string'&&value.path.length>0&&hex(value.sha256);
const invalid=()=>{throw Error('film_edit_timeline_invalid');};
const unsupported=id=>{throw Error('film_edit_unsupported:'+id);};

function readSmall(path){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=fstatSync(fd);
    if(!stat.isFile()||!stat.size||stat.size>256*1024)invalid();
    return {bytes:readFileSync(fd),mtime:stat.mtimeMs};
  }finally{closeSync(fd);}
}
function timelineFiles(task){
  const path=task.filmProduction.timelinePath;
  const original=readSmall(filmProjectPath(task,path)),baseSha=sha(original.bytes);
  let supplement;
  try{supplement=readSmall(filmProjectPath(task,path+'.edit.json'));}
  catch(error){if(error.code!=='ENOENT')throw error;}
  return {base:original.bytes,baseSha,supplement:supplement?.bytes,
    mtime:Math.floor(Math.max(original.mtime,supplement?.mtime??0)),digest:supplement?sha(baseSha+':'+sha(supplement.bytes)):baseSha};
}
export function filmTimelineIdentity(task){
  try{const {digest,mtime}=timelineFiles(task);return {digest,mtime};}catch{return null;}
}

// For a full-production click the timeline hash also identifies the PNGs the
// user saw. A task cannot replace a reviewed still with another valid PNG.
export function confirmedFilmTimelineSha(task){
  try{
    const files=timelineFiles(task),recipe=JSON.parse(files.supplement??files.base);
    const {version,shots}=task.filmProduction;
    if(recipe.kind!=='film_edit_v1'||recipe.version!==version||!validAudio(recipe.audio)||!Array.isArray(recipe.segments)||
        recipe.segments.length!==shots.length||shots.some((shot,index)=>recipe.segments[index]?.shot!==shot.id)||
        (files.supplement&&recipe.basedOnSha256!==files.baseSha))return null;
    if(recipe.audio&&typeof recipe.audio==='object'){
      const path=filmProjectPath(task,recipe.audio.path);
      if(filmArtifactFileStatus({path,size:statSync(path).size,sha256:recipe.audio.sha256})!=='available')return null;
    }
    const frames=recipe.firstFrames??{},generated=shots.filter(shot=>shot.kind==='generate');
    if(!keys(frames,generated.map(shot=>shot.id))||generated.some(({id,firstFrame})=>!firstFrame||
        !Object.hasOwn(frames,id)||!keys(frames[id],['path','sha256'])||
        frames[id].path!==firstFrame.path||frames[id].sha256!==firstFrame.sha256))return null;
    return files.digest;
  }catch{return null;}
}

async function fingerprint(task,path,shotId,expected){
  let file;
  try{
    const absolute=filmProjectPath(task,path);
    file=await open(absolute,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    const stat=await file.stat();
    if(!stat.isFile()||!stat.size)throw Error();
    const hash=createHash('sha256');
    for await(const chunk of file.createReadStream({autoClose:false}))hash.update(chunk);
    const sha256=hash.digest('hex');
    if(expected&&sha256!==expected)throw Error('film_edit_input_changed:'+shotId);
    return {path,shotId,size:stat.size,sha256};
  }catch(error){
    if(error.message.startsWith('film_edit_input_changed:'))throw error;
    throw Error('film_edit_input_missing:'+shotId);
  }finally{await file?.close();}
}

// Sources in a generated shot are always the current take recorded by the host.
// A local layout may reference the same generated take in another panel.
export async function prepareFilmEdit(task,production,{beforeGeneration=false}={}){
  const files=timelineFiles(task);
  let base,recipe;
  try{
    base=JSON.parse(files.base);
    recipe=files.supplement?JSON.parse(files.supplement):base;
  }catch{invalid();}
  if(files.supplement&&recipe?.basedOnSha256!==files.baseSha)throw Error('film_edit_timeline_changed');
  const {version,shots,target,exportPath}=production;
  if(!target||!exportPath||!shots?.length)invalid();
  if(recipe?.kind!=='film_edit_v1'){
    const missing=shots.find(s=>s.kind==='local')??shots[0];
    unsupported(missing.id);
  }
  if(!keys(recipe,['kind','version','audio','segments','basedOnSha256','firstFrames'])||recipe.version!==version||
      !validAudio(recipe.audio)||!Array.isArray(recipe.segments)||recipe.segments.length!==shots.length)invalid();
  const inputs=new Map(),clips=[],fps=target.fps;
  const root=realpathSync(task.sourceWorkspace??task.cwd);
  async function bind(source,shotId){
    if(!keys(source,['path','shotId','startFrame','sha256'])||Boolean(source.path)===Boolean(source.shotId)||
        source.sha256!==undefined&&!hex(source.sha256)||!frame(source.startFrame??0))unsupported(shotId);
    let path=source.path,expected=source.sha256;
    if(source.shotId){
      const s=shots.find(s=>s.id===source.shotId);
      // Validate a new storyboard before requesting any generated clips. Its
      // local material is checked now; the editor only runs on real receipts.
      if(beforeGeneration&&s?.kind==='generate')return {shotId:s.id,start:(source.startFrame??0)/fps};
      if(s?.kind!=='generate'||s.fileStatus!=='available'||!s.artifact?.path||!hex(s.artifact.sha256))
        throw Error('film_edit_input_missing:'+shotId);
      if(expected&&expected!==s.artifact.sha256)throw Error('film_edit_input_changed:'+shotId);
      path=relative(root,s.artifact.path);expected=s.artifact.sha256;
    }
    if(!inputs.has(path))inputs.set(path,await fingerprint(task,path,shotId,expected));
    else if(expected&&inputs.get(path).sha256!==expected)throw Error('film_edit_input_changed:'+shotId);
    return {path,start:(source.startFrame??0)/fps};
  }
  let cursor=0;
  for(const [index,segment] of recipe.segments.entries()){
    const shot=shots[index],id=shot.id;
    if(!keys(segment,['shot','inFrame','outFrame','source','right','leftWidth','bottom','topHeight','topCrop','bottomCrop','overlay','caption','transitionFrames'])||segment.shot!==id)unsupported(id);
    const {inFrame,outFrame,source,right,leftWidth,bottom,topHeight,topCrop,bottomCrop,caption,transitionFrames=0}=segment;
    if(!frame(inFrame)||!frame(outFrame)||inFrame!==cursor||outFrame<=inFrame||
       (shot.start!==undefined&&(Math.round(shot.start*fps)!==inFrame||Math.round(shot.end*fps)!==outFrame)))invalid();
    if(files.supplement&&Array.isArray(base.segments)){
      const original=base.segments[index];
      if(base.segments.length!==shots.length||original?.shot!==id||original.inFrame!==inFrame||original.outFrame!==outFrame)invalid();
    }
    if(!frame(transitionFrames)||transitionFrames>outFrame-inFrame||index===0&&transitionFrames>0)unsupported(id);
    if(!source)throw Error('film_edit_input_missing:'+id);
    if(shot.kind==='generate'&&source.shotId!==id)unsupported(id);
    if(('right' in segment)!==('leftWidth' in segment)||
        'right' in segment&&(!right||'bottom' in segment||!Number.isSafeInteger(leftWidth)||
          leftWidth%2!==0||leftWidth<2||leftWidth>target.width-2))unsupported(id);
    if(Boolean(bottom)!==(topHeight!==undefined)||topCrop!==undefined&&(!bottom||topCrop!=='top')||bottomCrop!==undefined&&(!bottom||bottomCrop!=='bottom')||
        bottom&&(!Number.isSafeInteger(topHeight)||topHeight%2!==0||topHeight<2||topHeight>target.height-2)||
        caption!==undefined&&(typeof caption!=='string'||!caption.trim()||caption.length>100||/[{}\\\p{Cc}]/u.test(caption)))unsupported(id);
    const clip={...await bind(source,id),duration:(outFrame-inFrame)/fps};
    if(right)Object.assign(clip,{right:await bind(right,id),leftWidth});
    if(bottom)Object.assign(clip,{bottom:await bind(bottom,id),topHeight,...topCrop?{topCrop}:{},...bottomCrop?{bottomCrop}:{}});
    if('overlay' in segment){
      const {overlay}=segment;
      if(!keys(overlay,['path','sha256'])||typeof overlay.path!=='string'||!overlay.path.endsWith('.png')||!hex(overlay.sha256))
        unsupported(id);
      clip.overlay={path:(await bind(overlay,id)).path};
    }
    if(caption)clip.caption=caption;
    if(transitionFrames)clip.transitionFrames=transitionFrames;
    clips.push(clip);cursor=outFrame;
  }
  if(cursor!==Math.round(target.duration*fps))invalid();
  const soundtrack=typeof recipe.audio==='object'?(await bind(recipe.audio,'audio')).path:undefined;
  if(beforeGeneration)return {timelineSha256:files.digest,inputs:[...inputs.values()]};
  return {timelineSha256:files.digest,inputs:[...inputs.values()],config:{clips,width:target.width,height:target.height,fps,
    output:exportPath,mute:recipe.audio==='mute',...(soundtrack?{soundtrack}:{})}};
}

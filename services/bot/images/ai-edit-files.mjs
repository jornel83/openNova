/** Bind edits to verified local inputs. All paths come from upload or project receipts. */
import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {constants,accessSync,closeSync,fsyncSync,linkSync,lstatSync,openSync,readFileSync,realpathSync,unlinkSync,writeFileSync} from 'node:fs';
import {basename,extname,join} from 'node:path';
import {imageRuntimeEnv,legacyImagePython} from './runtime.mjs';
import {checkedMediaFile,projectPath} from './generator.mjs';
import {assertImageDirectory,bindImageDirectory,bindImageFiles} from './image-directory.mjs';
import {mapAiNumbers,missingAiNumbers} from './ai-edit-spec.mjs';
import {mergeConstraints} from '../tasks/recast-exclusions.mjs';

const MB=1024*1024;
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const changed=()=>{throw Error('image_edit_source_changed');};
const mirror=String.raw`
import io, sys, json, warnings
from PIL import Image
warnings.simplefilter("error", Image.DecompressionBombWarning)
with Image.open(io.BytesIO(sys.stdin.buffer.read()), formats=["JPEG","WEBP","PNG"]) as im:
    w,h = im.size
    if im.format not in ("JPEG","WEBP","PNG") or getattr(im,"is_animated",False) or w*h > 67108864 or max(w,h)>16384:
        raise ValueError("invalid")
    if im.getexif().get(274) in (5,6,7,8): w,h = h,w
    im.load()
    print(json.dumps({"width":w,"height":h,"mime":Image.MIME[im.format]}))
`;

// Decode exactly the bytes we hash and submit, without interpreting filenames as commands.
export async function inspectStill(bytes,signal){
  signal?.throwIfAborted();
  if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>30*MB)throw Error('ai_edit_image_invalid');
  return new Promise((resolve,reject)=>{
    const child=spawn(legacyImagePython(),['-I','-B','-c',mirror],{signal,timeout:30000,
      env:imageRuntimeEnv({credentials:false}),stdio:['pipe','pipe','ignore']});
    let output='';
    child.stdout.on('data',chunk=>{output+=chunk;});
    child.stdin.on('error',()=>{});
    child.on('error',()=>reject(Error('image_python_unavailable')));
    child.once('close',code=>{
      try{if(code===0)return resolve(JSON.parse(output));}catch{}
      reject(Error('ai_edit_image_invalid'));
    });
    child.stdin.end(bytes);
  });
}

export function newProjectBinding(projects,projectId) {
  return {...bindImageDirectory(projects,projectId),revision:0,rounds:[],final:null};
}

export function inputOf(file){
  const {path,name,sha256,width,height}=file;
  return {path,name,sha256,width,height};
}
const matches=(a,b)=>!!a?.sha256&&a.sha256===b?.sha256&&a.path===b.path;
function resolveAsset(projects,w,file,split){
  if(!file||typeof file.path!=='string'||!/^[a-f0-9]{64}$/.test(file.sha256))changed();
  if(file.path.startsWith('inputs/')&&file.path!=='inputs/ai-origin-'+file.sha256+'.png'){
    return inputOf(bindImageFiles(projects,w.projectId,[file]).groups[0]);
  }
  const owned=w.rounds.flatMap(round=>[...round.candidates.filter(p=>p.status==='ready'),round.base,...round.refs]);
  const saved=[...owned,...(split?.groups.flatMap(group=>group.pieces)??[])].find(p=>matches(p,file));
  if(!saved)changed();
  return inputOf(saved);
}

// Split files can subsequently be relabelled. Bind each branch to a stable copy
// of its original pixels, so a future label swap cannot change a past version.
function freezeSplit(w,file,bytes){
  const folder=join(w.directory,'inputs');
  if(realpathSync(folder)!==folder)changed();
  const relative='inputs/ai-origin-'+file.sha256+'.png';
  const path=projectPath(w.directory,relative);
  if(!lstatSync(path,{throwIfNoEntry:false})){
    const temp=join(folder,'.'+randomUUID()+'.tmp');
    const fd=openSync(temp,'wx',0o600);
    try{
      writeFileSync(fd,bytes);fsyncSync(fd);
      linkSync(temp,path);
    }finally{closeSync(fd);unlinkSync(temp);}
  }
  if(checkedMediaFile(path,30*MB).sha256!==file.sha256)changed();
  file.path=relative;
}

export function branchOf(w,source,base,split){
  if(source===undefined||source===null)return {};
  const {kind,index,piece,revision,version}=source;
  if(!Number.isSafeInteger(index)||index<0)throw Error('ai_edit_invalid');
  if(kind==='split'){
    const group=split?.groups[index];
    const item=piece===-1?group:group?.pieces[piece];
    if(!Number.isInteger(piece)||!group||split.revision!==revision||split.status!=='ready'||!matches(item,base))changed();
    return {source:{kind,index,piece,revision}};
  }
  const selected=w.rounds[version-1];
  const candidate=selected?.candidates[index];
  if(!selected||selected.version!==version||!candidate||!['continue','original','reset'].includes(kind)||
    (kind!=='reset'&&candidate.status!=='ready')||!matches(kind==='continue'?candidate:selected.original,base))
    throw Error('ai_edit_changed');
  return {source:{kind,index,version},parent:kind==='reset'?null:selected};
}

// Work on the already remapped picture numbers. Only expand a clear outfit
// transfer, never infer a garment source from unrelated pictures or history.
function outfitInstruction(current,refCount){
  const text=current.replace(/[^\S\n]+/gu,'');
  const keep=/(?:保持|保留)(?:原有|原来|原本|现有|原图|图1)?的?(?:衣服|服装|服饰|穿搭|款式)|(?:衣服|服装|服饰|穿搭|款式)(?:不变|保持|保留)/u;
  const partial=/(?:颜色|色调|配色|花纹|材质|面料|图案|领口|袖|上衣|裤|下装|外套|局部|风格)/u;
  const clauses=text.split(/[，。；,;！!\n]/u);
  if(keep.test(text)||clauses.some(s=>/(?:只|仅|保留|保持)/u.test(s)&&partial.test(s)))return '';
  const sources=new Set();
  for(const clause of clauses){
    if(!/(?:换|改成|改为|穿上|穿图|穿着|套用)/u.test(clause)||
       !/(?:衣服|服装|服饰|穿搭|换装|换衣)/u.test(clause))continue;
    if(/(?:不|别|勿|禁止|无需)/u.test(clause)||partial.test(clause))continue;
    if(/(?:换[成上为]|改成|改为|穿上)图1(?!\d)/u.test(clause))continue;
    const ids=[...clause.matchAll(/图(\d+)/gu)].map(m=>Number(m[1])).filter(n=>n>1);
    for(const id of ids)sources.add(id);
    if(refCount===1&&!/图\d/u.test(text)&&/(?:参考图|同款)/u.test(clause))sources.add(2);
  }
  if(sources.size!==1)return '';
  const [id]=sources;
  return `换装要求：将图 1 中指定人物的原服装完整替换为图 ${id} 中人物所穿的整套服装。未指定人物时只换前景主角的衣服。按图 ${id} 还原服装的剪裁、领口、袖型、颜色、面料和装饰，让衣服自然贴合图 1 人物的身形和动作。除用户另有要求外，保留图 1 的脸、发型、其他人物和背景。`;
}

// Reconstruct instructions from this branch only. A missing old style image can
// never silently become a reference to a different picture with the same number.
export function promptFor(w,{brief,provider,refs,source},parent){
  if(missingAiNumbers(brief,refs).length)throw Error('ai_edit_missing_reference');
  const constraints=mergeConstraints(parent?.constraints,[],brief);
  const history=[];
  let prior=parent;
  while(source?.kind==='original'&&prior){
    const priorRefs=prior.refs;
    const text=mapAiNumbers(prior.brief,id=>{
      if(id===1)return '图 1';
      const asset=priorRefs.find(item=>item.number===id);
      const now=refs.findIndex(item=>item.sha256===asset?.sha256);
      if(now<0)throw Error('ai_edit_history_reference');
      return '图 '+(now+2);
    });
    history.unshift(text);
    prior=['continue','original'].includes(prior.source?.kind)?w.rounds[prior.source.version-1]:null;
  }
  const current=mapAiNumbers(brief,id=>'图 '+(id===1?1:refs.findIndex(r=>r.number===id)+2));
  const multiSpark=provider==='spark'&&refs.length>0;
  const prompt=[
    multiSpark
      ? '图 1 是唯一的底图，默认保持图 1 中人物的身份、五官、表情、姿态、构图与背景。其余各图只参考用户指定的部分，不要带入无关的人物、姿势或背景。本次明确要求优先。'
      : '编辑图 1 的原图，只输出一张完整图片。保持主体身份、年龄感、神态与真实皮肤纹理，除用户明确要求外保留其他细节。',
    multiSpark?'只输出一张完整图片，避免拼图。'
      :refs.length?'其余图片仅按要求提供参考，保持图 1 的人物身份，避免拼图。':'',
    ...history.map((item,i)=>`所选分支第 ${i+1} 次修改：${item}`),
    (multiSpark?'本次要求：':'本次要求优先，覆盖之前的冲突要求。')+current,
    multiSpark?outfitInstruction(current,refs.length):'',
    constraints.length?'下列已移除的物品继续保持移除状态：'+constraints.join('、')+'。':'',
  ].filter(Boolean).join('\n');
  return {prompt,constraints};
}

export async function loadInputs(projects,w,round,split,signal){
  const images=[];
  const directory=assertImageDirectory(projects,w);
  try{accessSync(directory,constants.W_OK);}catch{throw Error('project_directory_unavailable');}
  let total=0;
  for(const [i,value] of [round.base,...round.refs].entries()){
    const file=resolveAsset(projects,w,value,split);
    const path=projectPath(directory,file.path);
    const limit=i?8*MB:file.path.startsWith('inputs/')&&!file.path.startsWith('inputs/ai-origin-')?20*MB:30*MB;
    const actual=checkedMediaFile(path,limit);
    if(actual.sha256!==file.sha256)changed();
    total+=actual.version.size;
    if(total>64*MB)throw Error('minimax_request_too_large');
    const bytes=readFileSync(path,{flag:constants.O_RDONLY|constants.O_NOFOLLOW});
    if(bytes.length!==actual.version.size||sha(bytes)!==file.sha256)changed();
    const meta=await inspectStill(bytes,signal);
    if(!({'image/png':['.png'],'image/jpeg':['.jpg','.jpeg'],'image/webp':['.webp']})[meta.mime]?.includes(extname(path).toLowerCase()))
      throw Error('ai_edit_image_invalid');
    if(split?.groups.some(group=>group.pieces.some(piece=>matches(piece,file)))){
      assertImageDirectory(projects,w);
      freezeSplit(w,file,bytes);
    }
    Object.assign(value,file,{width:meta.width,height:meta.height});
    images.push({...meta,bytes,name:'image-'+(i+1)+extname(path).toLowerCase()});
  }
  assertImageDirectory(projects,w);
  return images;
}

export function allocateCandidate(w,round,index){
  const original=round.original.name;
  const stem=Array.from(basename(original,extname(original)).normalize('NFC').replace(/[\\/:\x00-\x1f]/g,'_').replace(/^[.\s]+/,'')).slice(0,40).join('')||'图片';
  const suffix=round.plan||round.provider==='cloud'?'.jpg':'.png';
  const label=round.plan?'_角色美化_AI演绎_v':'_AI改图_v';
  let target;
  for(let i=0;i<10000;i++){
    target=stem+label+round.version+'_'+(index+1)+(i?'_'+(i+1):'')+suffix;
    if(!lstatSync(join(w.directory,target),{throwIfNoEntry:false}))
      return {index,status:'pending',operationId:'ai-'+randomUUID(),target};
  }
  throw Error('image_edit_name_taken');
}

export function readArtifact(w,piece){
  const path=projectPath(w.directory,piece.path);
  const actual=checkedMediaFile(path,30*MB);
  if(actual.sha256!==piece.sha256)changed();
  return {path,...actual};
}

// Checkpoint the content hash before publishing. A restart may only recover
// these exact bytes, never replace an existing project file or repeat a POST.
export async function publishJpeg(projects,w,c,bytes,persist,signal){
  const {width,height,mime}=await inspectStill(bytes,signal);
  const expectedW=w.beauty?.base.width??c.remoteWidth,expectedH=w.beauty?.base.height??c.remoteHeight;
  if(mime!=='image/jpeg'||(expectedW&&expectedW!==width)||(expectedH&&expectedH!==height))
    throw Error('ai_edit_output_invalid');
  const hash=sha(bytes);
  if(c.digest&&c.digest!==hash)changed();
  Object.assign(c,{digest:hash,width,height});
  c.stage??='.'+randomUUID()+'.part';
  persist();
  const dir=assertImageDirectory(projects,w);
  const path=projectPath(dir,c.target),temp=projectPath(dir,c.stage);
  if(!lstatSync(path,{throwIfNoEntry:false})){
    if(!lstatSync(temp,{throwIfNoEntry:false})){
      const fd=openSync(temp,'wx',0o600);
      try{writeFileSync(fd,bytes);fsyncSync(fd);}finally{closeSync(fd);}
    }
    if(checkedMediaFile(temp,30*MB).sha256!==hash)changed();
    linkSync(temp,path);
  }
  const info=readArtifact(w,{path:c.target,sha256:hash});
  if(lstatSync(temp,{throwIfNoEntry:false})?.ino===info.version.ino)unlinkSync(temp);
  return {path:c.target,name:c.target,sha256:hash,width,height};
}

export function recoverCloudBytes(w,c){
  if(!c.digest)return;
  for(const name of [c.target,c.stage].filter(Boolean)){
    const path=projectPath(w.directory,name);
    if(!lstatSync(path,{throwIfNoEntry:false}))continue;
    try{if(checkedMediaFile(path,30*MB).sha256!==c.digest)changed();}
    catch(error){
      if(name!==c.stage)throw error;
      // Leave unverified bytes untouched. A fresh download gets its own exclusive name.
      delete c.stage;return;
    }
    const bytes=readFileSync(path,{flag:constants.O_RDONLY|constants.O_NOFOLLOW});
    if(sha(bytes)!==c.digest)changed();
    return bytes;
  }
}

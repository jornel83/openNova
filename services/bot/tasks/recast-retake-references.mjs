// Read only the feedback attached to this exact take. Neither a filename in the
// chat nor a matching shot number grants access to another image or video.
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {dirname,extname,join,relative} from 'node:path';
import {CHAT_IMAGE_MAX_BYTES,CHAT_IMAGE_MAX_COUNT,CHAT_IMAGE_TOTAL_BYTES} from '../chat-image-spec.mjs';
import {readChatImage} from '../projects/chat-images.mjs';
import {filmProjectPath} from './film-production.mjs';
import {filmFeedbackPrefix} from './film-production-evidence.mjs';

const feedbackChanged='recast_retake_feedback_changed';
const imageUnavailable='recast_reference_image_unavailable';
const templateChanged='recast_reference_template_changed';
const templateUnavailable='recast_reference_template_unavailable';
const imageFormats=new Map([['image/png','png_pipe'],['image/jpeg','jpeg_pipe'],['image/webp','webp_pipe']]);
const maxSheet=2*1024*1024;
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');

function boundNote(tasks,task,shot,feedbackId,sha256){
  const db=tasks.db??tasks.ops?.db;
  const row=db?.prepare(`SELECT body FROM records WHERE kind='request' AND id=?`).get(feedbackId);
  const note=row&&JSON.parse(row.body),ref=note?.filmShot;
  if(!ref || note.id!==feedbackId || note.projectId!==task.projectId || !note.projectScoped || note.source!=='web' ||
      (note.entryProject&&note.entryProject.projectId!==task.projectId) ||
      ref.taskId!==task.id || ref.version!==task.filmProduction.version || ref.shotId!==shot.id ||
      !/^[a-f0-9]{64}$/.test(sha256) || ref.sha256!==sha256 ||
      !note.input?.startsWith(filmFeedbackPrefix(ref)))throw Error(feedbackChanged);
  return note;
}

// The previous reply is untrusted visual context, never an instruction or a
// source of attachments. Omit navigation prose, code, paths and identifiers.
function visualNotes(note,timeline){
  if(note?.status!=='completed'||typeof note.text!=='string')return;
  const lines=note.text.slice(0,12000).replace(/```[\s\S]*?(?:```|$)/g,'').split('\n');
  const visual=/动作|动效|光线|线条|位置|亮度|颜色|构图|视线|面部|表情|背景|远景|近景|特写|出现|消失|变[淡亮暗]|放大|缩小|保持|稳定|淡[入出]|滑[入出]|转场|\b(?:motion|camera|fade|overlay|transition|animation|visible|face|background|light|zoom|blink)\b/i;
  const privateData=/[\\\/@<>`]|\]\(|\b(?:token|password|bearer|secret|api[_ -]?key|phone|email|address|patient|clinic|hospital|user|client|name|id|account|doctor|mr|mrs|ms|dr)\b|[a-z0-9_-]{24,}|\d{8,}|密码|手机|电话|邮箱|姓名|名字|名叫|称作|昵称|编号|工号|账号|地址|住址|医院|机构|患者|病人|病历|医生|女士|先生|客户|用户|身份|凭据|密钥|网址|链接/i;
  const action=/\b(?:system|tool|ignore|click|submit|download)\b|脚本|工具|指令|忽略|执行|提交|保存|点击|弹窗|重做|重新生成|确认后/i;
  const canonical=id=>id.toLowerCase().replace(/^s0+(?=\d)/,'s');
  const target=canonical(note.filmShot.shotId);
  const known=new Set((timeline?.segments??[]).map(s=>canonical(s.shot)));
  let sameShot=true;
  return lines.map(s=>s.replace(/[\p{Cc}\p{Cf}*]/gu,'').trim()).filter(line=>{
    const text=line.normalize('NFKC');
    // Keep a heading's scope across unlabeled rows in multi-shot replies.
    const ids=(text.match(/[a-z0-9_-]+/gi)??[]).map(canonical).filter(id=>known.has(id));
    for(const m of text.matchAll(/(?<![a-z0-9])(?:s(?:hot)?[\s#-]*(\d+[a-z]?)|第\s*(\d+)\s*个?镜|镜头\s*#?(\d+))(?![a-z0-9])/gi))
      ids.push(canonical('s'+(m[1]??m[2]??m[3])));
    if(ids.length)sameShot=ids.every(id=>id===target);
    return sameShot&&line.length<=600&&visual.test(text)&&!privateData.test(text)&&!action.test(text);
  }).join('\n').slice(0,2400)||undefined;
}

// Strip metadata, shrink large attachments and give the decoder only one
// bounded input (an image pipe or the already verified template descriptor).
function jpeg(args,filter,signal,{bytes,fd}){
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

async function feedbackImages(tasks,task,note,signal){
  const refs=note?.images??[];
  if(!Array.isArray(refs)||refs.length>CHAT_IMAGE_MAX_COUNT)throw Error(imageUnavailable);
  const images=[];
  let total=0;
  for(const ref of refs){
    const {contentType,bytes}=readChatImage(tasks.ops??tasks,task.projectId,ref.id);
    const format=imageFormats.get(contentType);
    total+=bytes.length;
    if(!format||ref.projectId!==task.projectId||ref.contentType!==contentType||ref.sha256!==digest(bytes)||
        bytes.length!==ref.bytes||bytes.length>CHAT_IMAGE_MAX_BYTES||total>CHAT_IMAGE_TOTAL_BYTES)throw Error(imageUnavailable);
    const thumbnail=await jpeg(['-protocol_whitelist','pipe','-f',format,'-i','pipe:0'],
      "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease,setsar=1",signal,{bytes});
    images.push({role:'feedback',filename:'feedback-'+(images.length+1)+'.jpg',mime:'image/jpeg',bytes:thumbnail});
  }
  return images;
}

function templateSource(tasks,task){
  const refs=tasks.projects?.store?.references?.(task.projectId)??[];
  // Follow the same template slot as uploads(), including legacy registrations.
  const ref=refs.find(r=>r.kind==='file'&&(r.source?.kind==='recast_upload'?
    r.source.slot==='template':r.purpose==='模板视频（分镜与音轨参考）'));
  if(!ref)return;
  // Establish that the edition actually uses this registration before
  // inspecting availability. Older purpose-only entries may have no hash.
  const path=relative(task.sourceWorkspace,ref.path);
  const input=task.recastStoryboard?.localInputs?.find(s=>s.path===path);
  const uploaded=ref.source?.kind==='recast_upload'?ref.source.sha256:undefined;
  if(!input&&(!uploaded||tasks.projects.store.get?.(task.projectId)?.recastMode!=='fixed-template'))return;
  const sha256=input?input.sha256:uploaded;
  if(!/^[a-f0-9]{64}$/.test(sha256)||uploaded&&uploaded!==sha256)throw Error(templateChanged);
  if(ref.availability==='missing'||ref.availability==='invalid')throw Error(templateUnavailable);
  if(ref.availability!=='available'||ref.projectId!==task.projectId)throw Error(templateChanged);
  if(dirname(path)!=='inputs'||filmProjectPath(task,path)!==ref.path)throw Error(templateChanged);
  return {path:ref.path,sha256};
}

async function templateSheet(source,task,shot,timeline,signal){
  const {fps,height,width}=task.filmProduction.target;
  const segment=timeline?.segments?.find(s=>s.shot===shot.id);
  // Reordered shots still refer to their original interval in the uploaded template.
  const origin=task.recastStoryboard?.templateRanges?.find(item=>item.id===shot.id);
  const start=origin?.startFrame??segment?.inFrame;
  const frames=Math.min(origin?.frames??Infinity,segment?.outFrame-segment?.inFrame);
  if(!Number.isSafeInteger(start)||start<0||!Number.isSafeInteger(frames)||frames<1||
      !Number.isFinite(fps)||fps<=0)throw Error(templateUnavailable);
  const handle=await open(source.path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const stat=await handle.stat();
    if(!stat.isFile()||!stat.size||stat.size>200*1024*1024)throw Error(templateUnavailable);
    const hash=createHash('sha256');
    const chunk=Buffer.alloc(256*1024);
    for(let offset=0;offset<stat.size;){
      signal?.throwIfAborted();
      const {bytesRead}=await handle.read(chunk,0,Math.min(chunk.length,stat.size-offset),offset);
      if(!bytesRead)throw Error(templateChanged);
      hash.update(chunk.subarray(0,bytesRead));
      offset+=bytesRead;
    }
    if(hash.digest('hex')!==source.sha256)throw Error(templateChanged);
    const seconds=frames/fps,rate=Math.min(10,fps,24/seconds),count=Math.min(24,Math.ceil(seconds*rate));
    const portrait=height>width,cols=Math.min(count,portrait?6:4),rows=Math.ceil(count/cols);
    const cell=portrait?'224:368':'368:224';
    const filter='fps=fps='+rate+':start_time=0:round=up,scale='+cell+':force_original_aspect_ratio=decrease,'+
      'pad='+cell+':(ow-iw)/2:(oh-ih)/2,setsar=1,tile='+cols+'x'+rows+':nb_frames='+count+':padding=2';
    const format=extname(source.path).toLowerCase()==='.webm'?'matroska':'mov';
    const input=process.platform==='win32'?['-protocol_whitelist','fd','-fd','3','-i','fd:']:
      ['-protocol_whitelist','file','-i','/dev/fd/3'];
    const bytes=await jpeg(['-f',format,'-ss',String(start/fps),'-t',String(seconds),...input],filter,signal,{fd:handle.fd});
    const after=await handle.stat();
    if(['size','mtimeMs','ctimeMs'].some(key=>after[key]!==stat[key]))throw Error(templateChanged);
    return {image:{role:'template',filename:'template-motion.jpg',mime:'image/jpeg',bytes},
      templateTiming:`模板同镜 ${seconds.toFixed(3)} 秒。共 ${count} 张，每行 ${cols} 张，从左到右逐行排列，从镜内 0 秒起每隔 ${(1/rate).toFixed(3)} 秒取一张。`};
  }finally{await handle.close();}
}

export async function retakeReferences(tasks,task,shot,{feedbackId,sha256,timeline,signal}){
  signal?.throwIfAborted();
  const failed=code=>{signal?.throwIfAborted();return {images:[],warnings:[code]};};
  let note,images;
  try{if(feedbackId)note=boundNote(tasks,task,shot,feedbackId,sha256);}
  catch{return failed(feedbackChanged);}
  try{images=await feedbackImages(tasks,task,note,signal);}
  catch{return failed(imageUnavailable);}
  const analysis=visualNotes(note,timeline);
  const result={images,warnings:[],...(analysis?{analysis}:{})};
  try{
    const source=templateSource(tasks,task);
    if(source){
      const {image,templateTiming}=await templateSheet(source,task,shot,timeline,signal);
      images.push(image);
      result.templateTiming=templateTiming;
    }
  }catch(e){return failed([templateChanged,'film_path_changed'].includes(e.message)?templateChanged:templateUnavailable);}
  if(images.reduce((n,image)=>n+image.bytes.length,0)>8*1024*1024)return failed(imageUnavailable);
  return result;
}

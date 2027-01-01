/** Direct, interactive-only prompt submission for activated Funnel guests. */
import {createHash,randomUUID} from 'node:crypto';
import {closeSync,constants,fstatSync,fsyncSync,lstatSync,mkdirSync,mkdtempSync,openSync,readFileSync,
  realpathSync,renameSync,rmdirSync,unlinkSync,writeFileSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {sparkVeda} from './aesthetic-video-models.mjs';
import {h3Advertised} from './images/h3-native.mjs';
import {sparkImageModel} from './images/providers.mjs';
import {assertSparkGrant,exchangeSpark,sparkConnection,sparkMusicModel} from './images/spark-api.mjs';
import {sparkErrors} from './spark-messages.mjs';
import {sparkFunnelHost} from './spark-invite.mjs';
import {verifySparkWaveHeader} from './projects/music-spark.mjs';

const imageSize='2048x2048';
const kinds={
  image:{prefix:'h3-image-',ext:'png',mime:'image/png',max:20,model:sparkImageModel,params:{mode:'create',references:[]}},
  video:{prefix:'veda_',ext:'mp4',mime:'video/mp4',max:512,model:sparkVeda.id,params:{seconds:4,seed:1101,references:[]}},
  music:{prefix:'music_',ext:'wav',mime:'audio/wav',max:64,model:sparkMusicModel,params:{seconds:30,seed:12679,lyrics:''}},
};
const terminal=['failed','cancelled','saved','expired','restricted'];
const statuses=['queued','running','succeeded','failed','cancelled'];
const busy=new Set();
const hash=value=>createHash('sha256').update(value).digest('hex');
const uuid=()=>randomUUID().replaceAll('-','');
const validPrompt=p=>typeof p==='string'&&p.trim()&&p.length<=2000&&!p.includes('\0')&&p.isWellFormed();
const exact=(value,...keys)=>value&&typeof value==='object'&&Object.keys(value).length===keys.length&&keys.every(k=>Object.hasOwn(value,k));
function check(ok,error='spark_api_invalid_response'){if(!ok)throw Error(error);}

function directory(path,privateDir){
  mkdirSync(path,{recursive:true,mode:0o700});
  const info=lstatSync(path);
  check(info.isDirectory()&&info.uid===process.getuid()&&!(info.mode&(privateDir?0o077:0o022))&&
    realpathSync(path)===path,'spark_quick_save');
  return path;
}
function save(path,job){
  const temp=path+'.'+uuid();
  const fd=openSync(temp,'wx',0o600);
  try{
    try{writeFileSync(fd,JSON.stringify(job));fsyncSync(fd);}finally{closeSync(fd);}
    renameSync(temp,path);
  }catch(error){try{unlinkSync(temp);}catch{}throw error;}
}
function load(path,identity){
  if(!lstatSync(path,{throwIfNoEntry:false}))return null;
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{
    const f=fstatSync(fd);
    check(f.isFile()&&f.nlink===1&&f.size<32000&&!(f.mode&0o077)&&f.uid===process.getuid(),'spark_quick_save');
    const job=JSON.parse(readFileSync(fd,'utf8'));
    check(job?.identity===identity&&Object.hasOwn(kinds,job.kind)&&typeof job.id==='string'&&
      job.id.startsWith(kinds[job.kind].prefix)&&/^[a-f0-9]{32}$/.test(job.id.slice(kinds[job.kind].prefix.length))&&
      (!Object.hasOwn(job,'size')||job.kind==='image'&&job.size===imageSize)&&
      validPrompt(job.prompt)&&[...statuses,...terminal,'uncertain','missing'].includes(job.status),'spark_quick_changed');
    return job;
  }finally{closeSync(fd);}
}

function verify(job,data){
  const {model,params,max}=kinds[job.kind];
  check(data?.id===job.id&&data.promptSha256===hash(job.prompt));
  if(job.kind==='image'){
    check(data.mode==='create'&&data.referenceSha256===null&&!Object.hasOwn(data,'count')&&!Object.hasOwn(data,'outputs'));
    // Old reservations predate explicit sizes. Never change their fingerprint,
    // but reject inconsistent fields if a newer gateway sends them.
    if(job.size||Object.hasOwn(data,'size'))check(data.size===imageSize,'spark_image_size_mismatch');
    if((job.size&&data.status==='succeeded')||Object.hasOwn(data,'samplingSize'))
      check(data.samplingSize===imageSize,'spark_image_size_mismatch');
  }
  else{
    check(data.model===model&&data.seconds===params.seconds&&data.seed===params.seed);
    if(job.kind==='music')check(data.lyricsSha256===hash(''));
    else check(data.memory_limit_gib===64&&!data.first_frame_sha256);
  }
  let status=data.status;
  if(job.kind==='video'){
    if(status==='completed')status='succeeded';
    if(status==='in_progress')status='running';
  }
  check(statuses.includes(status));
  const result={...job,status};
  if(status==='succeeded'){
    const {bytes,sha256}=data;
    check(Number.isSafeInteger(bytes)&&bytes>=12&&bytes<=max*1024**2&&typeof sha256==='string'&&/^[a-f0-9]{64}$/.test(sha256));
    if(job.kind==='music')check(Number.isSafeInteger(data.frames)&&data.frames>0&&bytes===44+data.frames*6,'spark_music_output_invalid');
    if(job.sha256)check(bytes===job.bytes&&sha256===job.sha256);
    Object.assign(result,{bytes,sha256});
  }
  return result;
}

async function download(job,downloads,call,current){
  const {mime,ext}=kinds[job.kind];
  const dir=mkdtempSync(join(directory(downloads,false),'OpenNova-'));
  const path=join(dir,job.id+'.'+ext),temp=join(dir,'.download');
  try{
    let head=Buffer.alloc(0);
    const headerBytes=job.kind==='music'?44:24;
    await call('/outputs/0',{accept:mime,consume:async response=>{
      const headers=response.headers;
      check(headers['content-type']===mime&&headers['content-length']===String(job.bytes)&&
        headers['x-content-sha256']===job.sha256&&!headers['content-encoding']);
      const file=await open(temp,'wx',0o600),sha=createHash('sha256');
      let length=0;
      try{
        for await(const chunk of response){
          length+=chunk.length;
          check(length<=job.bytes);
          if(head.length<headerBytes)head=Buffer.concat([head,chunk.subarray(0,headerBytes-head.length)]);
          sha.update(chunk);
          await file.writeFile(chunk);
        }
        check(length===job.bytes&&sha.digest('hex')===job.sha256);
        if(job.kind==='video')check(head.toString('latin1',4,8)==='ftyp');
        if(job.kind==='image')check(head.toString('hex',0,8)==='89504e470d0a1a0a');
        if(job.kind==='music')verifySparkWaveHeader(head,job.bytes);
        await file.sync();
      }finally{await file.close();}
    }});
    current();
    if(job.kind==='image')check(head.length===24&&head.readUInt32BE(8)===13&&head.toString('latin1',12,16)==='IHDR'&&
      head.readUInt32BE(16)+'x'+head.readUInt32BE(20)===imageSize,'spark_image_size_mismatch');
    renameSync(temp,path);
    return path;
  }catch(error){
    try{unlinkSync(temp);}catch{}
    try{rmdirSync(dir);}catch{}
    throw error;
  }
}

export async function sparkQuickControl(body,home,{request,crypt,downloads=join(homedir(),'Downloads')}={}){
  let lock;
  try{
    const connection=sparkConnection(home,crypt);
    check(sparkFunnelHost.test(connection?.endpoint)&&/^guest_[0-9a-f]{32}$/.test(connection.userId),'spark_api_forbidden');
    const {endpoint,instanceId,userId}=connection;
    const identity=hash(JSON.stringify([endpoint,instanceId,userId]));
    const dir=directory(join(realpathSync(home),'spark-quick'),true);
    const path=join(dir,identity+'.json');
    const {action}=body??{};
    if(action!=='state'){
      check(!busy.has(path),'spark_quick_busy');
      busy.add(path);lock=path;
    }
    const previous=load(path,identity);
    let job=previous;
    const binding=()=>hash(JSON.stringify([identity,job?.id,job?.status]));
    const view=()=>({binding:binding(),job:job?{id:job.id,kind:job.kind,status:job.status,
      ...(job.status==='saved'?{path:job.path}:{})}:null});
    if(action==='state'&&exact(body,'action'))return view();
    const current=()=>{
      const active=sparkConnection(home,crypt);
      check(active?.endpoint===endpoint&&active.userId===userId&&active.instanceId===instanceId&&active.token===connection.token,
        'spark_api_settings_changed');
    };
    const put=action==='start'||action==='retry';
    if(action==='start'){
      check(exact(body,'action','kind','prompt','binding')&&typeof body.kind==='string'&&Object.hasOwn(kinds,body.kind)&&
        validPrompt(body.prompt),'spark_quick_invalid');
      check(body.binding===binding(),'spark_quick_changed');
      check(!job||terminal.includes(job.status),'spark_quick_busy');
      job={identity,id:kinds[body.kind].prefix+uuid(),kind:body.kind,prompt:body.prompt.trim(),
        ...(body.kind==='image'?{size:imageSize}:{})};
    }else{
      check(['retry','refresh','download'].includes(action)&&exact(body,'action','id',...(put?['confirmed']:[])),
        'spark_quick_invalid');
      check(job&&body.id===job.id,'spark_quick_changed');
      if(put)check(body.confirmed===true&&job.status==='missing','spark_quick_changed');
      if(action==='download')check(job.status==='succeeded','spark_quick_changed');
      if(action==='refresh'&&terminal.includes(job.status))return view();
    }
    const call=(suffix='',options={})=>exchangeSpark(connection,'/v1/jobs/'+job.id+suffix,{
      request,signal:AbortSignal.timeout(options.consume?15*60*1000:20000),...options});
    async function allowed(){
      const info=await exchangeSpark(connection,'/v1/capabilities',{request,signal:AbortSignal.timeout(15000)});
      current();
      const {model}=kinds[job.kind];
      // A malformed or empty profile cannot release an existing reservation.
      // Keep the quick gateway's historical forbidden response for a lost grant.
      check(info?.models?.length);
      try{assertSparkGrant(info,connection,model);}
      catch(error){
        if(error.message==='spark_api_'+job.kind+'_not_granted')return false;
        throw error;
      }
      if(put&&job.kind==='image'){
        const profile=h3Advertised(info);
        check(profile,'spark_image_capabilities_unavailable');
        check(profile.create.includes(imageSize),'unsupported_spark_image_size');
      }
      return true;
    }
    if(put){
      check(await allowed(),'spark_api_forbidden');
      current();
      if(action==='start'&&previous)save(join(dir,previous.id+'.json'),previous);
      // Reserve locally before the only mutating request. A missing reply must
      // be reconciled by GET and an explicit same-id retry, never a fresh PUT.
      job.status='uncertain';
      save(path,job);
    }
    const {model,params}=kinds[job.kind];
    try{
      const receipt=await call('',{payload:put?{model,...params,prompt:job.prompt,...(job.size?{size:job.size}:{})}:undefined});
      current();
      job=verify(job,receipt);
      if(action==='download'){
        check(job.status==='succeeded');
        job.path=await download(job,downloads,call,current);
        job.status='saved';
      }
    }catch(error){
      current();
      const code=error.message;
      // The gateway hides even a completed receipt when access to its model
      // is removed. Only a fresh, matching guest profile can free this slot.
      if(!put&&code==='spark_api_forbidden'&&!await allowed())job.status='restricted';
      else if(!put&&code==='spark_api_expired')job.status='expired';
      else if(action==='refresh'&&code==='spark_api_missing'&&['uncertain','missing'].includes(job.status))job.status='missing';
      else{
        if(put&&['unsupported_spark_image_size','spark_api_unauthorized','spark_api_forbidden','spark_api_quota_daily','spark_api_quota_video_daily',
          'spark_api_duration_limit','spark_api_queue_full','spark_api_storage_full','spark_api_rate_limited'].includes(code))
          save(path,{...job,status:'failed'});
        throw error;
      }
    }
    save(path,job);
    return view();
  }catch(error){
    throw Error(Object.hasOwn(sparkErrors,error?.message)?error.message:'spark_quick_save');
  }finally{if(lock)busy.delete(lock);}
}

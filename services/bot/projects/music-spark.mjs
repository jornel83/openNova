/** Private Spark music transport. Only the workbench can authorize a PUT. */
import {createHash} from 'node:crypto';
import {constants,lstatSync,mkdirSync,realpathSync,unlinkSync} from 'node:fs';
import {open} from 'node:fs/promises';
import {join} from 'node:path';
import {exchangeSpark,sparkConnection,sparkMusicModel} from '../images/spark-api.mjs';

export const digest=value=>createHash('sha256').update(value).digest('hex');
const identity=({endpoint,instanceId,userId})=>digest(JSON.stringify([endpoint,instanceId,userId]));
const invalid=()=>{throw Error('spark_api_invalid_response');};
const invalidAudio=()=>{throw Error('spark_music_output_invalid');};
const musicErrors=new Set(['spark_music_preflight_failed','spark_music_generation_failed',
  'spark_music_output_invalid','spark_music_deployment_unavailable']);

export function musicProfile(home){
  const profile=sparkConnection(home);
  if(!profile)throw Error('spark_api_disconnected');
  return identity(profile);
}

function verifyReceipt(job,receipt){
  if(receipt?.id!==job.id||receipt.model!==sparkMusicModel||receipt.promptSha256!==digest(job.prompt)||
      receipt.lyricsSha256!==digest(job.lyrics)||receipt.seconds!==job.seconds||receipt.seed!==job.seed||
      !['queued','running','succeeded','failed','cancelled'].includes(receipt.status))invalid();
  if(receipt.phase==='manual_check')throw Error('spark_submit_unconfirmed');
  if(receipt.status==='failed'||receipt.status==='cancelled')
    return {status:'failed',phase:'failed',error:musicErrors.has(receipt.error_code)?receipt.error_code:'spark_music_generation_failed'};
  if(receipt.status==='succeeded'){
    const {bytes,frames,sha256}=receipt;
    if(!Number.isSafeInteger(frames)||frames<=0||frames>600*48000||bytes!==44+frames*6||
        typeof sha256!=='string'||!/^[0-9a-f]{64}$/.test(sha256))invalidAudio();
    if(job.output&&(job.output.sha256!==sha256||job.output.bytes!==bytes))invalidAudio();
    return {status:'running',phase:'downloading',output:{bytes,frames,sha256}};
  }
  return {status:receipt.status,phase:receipt.status==='queued'?'queued':receipt.phase==='song'?'song':'check'};
}

export function verifySparkWaveHeader(header,bytes){
  if(header.length<44||bytes<=44||(bytes-44)%6!==0||
    header.toString('latin1',0,4)!=='RIFF'||header.readUInt32LE(4)!==bytes-8||
    header.toString('latin1',8,16)!=='WAVEfmt '||header.readUInt32LE(16)!==16||
    header.readUInt16LE(20)!==1||header.readUInt16LE(22)!==2||header.readUInt32LE(24)!==48000||
    header.readUInt32LE(28)!==288000||header.readUInt16LE(32)!==6||header.readUInt16LE(34)!==24||
    header.toString('latin1',36,40)!=='data'||header.readUInt32LE(40)!==bytes-44)invalidAudio();
}

// Retain partial downloads only in the private bot profile. The project folder
// may be shared with other apps or users, so never append to a file there.
async function download(home,job,get){
  const root=join(realpathSync(home),'music-downloads');
  mkdirSync(root,{recursive:true,mode:0o700});
  const dir=lstatSync(root);
  if(!dir.isDirectory()||dir.mode&0o077||dir.uid!==process.getuid())invalidAudio();
  const path=join(root,job.id+'.part'),{bytes,sha256}=job.output;
  const file=await open(path,constants.O_NOFOLLOW|constants.O_NONBLOCK|constants.O_APPEND|constants.O_CREAT|constants.O_RDWR,0o600);
  try{
    const stat=await file.stat();
    if(!stat.isFile()||stat.nlink!==1||stat.mode&0o077||stat.uid!==process.getuid()||stat.size>bytes)invalidAudio();
    const offset=stat.size;
    if(offset<bytes)await get({offset,consume:async response=>{
      const h=response.headers;
      if(h['content-type']!=='audio/wav'||h['x-content-sha256']!==sha256||
         h['content-length']!==String(bytes-offset)||
         (offset&&h['content-range']!=='bytes '+offset+'-'+(bytes-1)+'/'+bytes))invalidAudio();
      let received=offset;
      for await(const chunk of response){
        received+=chunk.length;
        if(received>bytes)invalidAudio();
        await file.writeFile(chunk);
      }
      if(received!==bytes)throw Error('spark_api_unavailable');
      await file.sync();
    }});
    const header=Buffer.alloc(44);
    if((await file.read(header,0,44,0)).bytesRead!==44)invalidAudio();
    verifySparkWaveHeader(header,bytes);
    const hash=createHash('sha256'),buffer=Buffer.allocUnsafe(256*1024);
    for(let pos=0;pos<bytes;){
      const {bytesRead}=await file.read(buffer,0,Math.min(bytes-pos,buffer.length),pos);
      if(!bytesRead)invalidAudio();
      hash.update(buffer.subarray(0,bytesRead));pos+=bytesRead;
    }
    if(hash.digest('hex')!==sha256||(await file.stat()).size!==bytes)invalidAudio();
    return path;
  }catch(error){
    // A bad prefix or format cannot be resumed. Never discard the job receipt.
    if(error.message==='spark_music_output_invalid')try{unlinkSync(path);}catch{}
    throw error;
  }finally{await file.close();}
}

export function musicTransport({home,request,signal}){
  function profile(job){
    const value=sparkConnection(home);
    if(!value)throw Error('spark_api_disconnected');
    if(identity(value)!==job.identity)throw Error('spark_api_identity_changed');
    if(!/^music_[a-f0-9]{32}$/.test(job.id))invalid();
    return value;
  }
  async function call(job,path,options={}){
    signal.throwIfAborted();
    const timeout=AbortSignal.timeout(options.consume?15*60*1000:20000);
    return exchangeSpark(profile(job),'/v1/'+path,{request,signal:AbortSignal.any([signal,timeout]),...options});
  }
  return {
    async check(job){
      const info=await call(job,'capabilities');
      if(info?.version!==1||!Array.isArray(info.models))invalid();
      const current=profile(job);
      if(info.instanceId!==current.instanceId||info.userId!==current.userId)throw Error('spark_api_identity_changed');
      if(!info.models.includes(sparkMusicModel))throw Error(info.role==='guest'?'spark_api_forbidden':'spark_api_model_unsupported');
    },
    async query(job,submit){
      const {prompt,lyrics,seconds,seed}=job;
      const payload=submit?{model:sparkMusicModel,prompt,lyrics,seconds,seed}:undefined;
      let receipt;
      try{receipt=await call(job,'jobs/'+job.id,{payload});}
      catch(error){
        // Only explicit server refusals establish that nothing was queued.
        // A timeout or malformed acknowledgement still requires an ID lookup.
        if(submit&&['spark_api_unauthorized','spark_api_forbidden','spark_api_rate_limited','spark_api_storage_full',
          'spark_api_queue_full','spark_api_quota_daily','spark_api_duration_limit','spark_api_upload_limit','spark_api_upload_rate'].includes(error.message))
          return {status:'failed',phase:'failed',error:error.message};
        throw error;
      }
      profile(job);
      return verifyReceipt(job,receipt);
    },
    async download(job){
      const source=await download(home,job,options=>call(job,'jobs/'+job.id+'/outputs/0',options));
      profile(job);
      return source;
    },
  };
}

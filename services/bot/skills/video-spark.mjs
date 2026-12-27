import {createHash} from 'node:crypto';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {sparkVeda} from '../aesthetic-video-models.mjs';
import {sparkConnection,sparkGuestOnly} from '../images/spark-api.mjs';
import {sparkApiPaused} from '../images/providers.mjs';
import {readFilmReceipt} from '../tasks/film-production.mjs';
import {supportsSparkVideoApi} from './bundle.mjs';
import {vedaMemoryGiB} from './veda.mjs';

// Persist only a fingerprint of the original identity, independent of token
// rotation. A project-side task.json cannot switch a saved API job to SSH.
function identityDigest({endpoint,instanceId,userId}){
  return createHash('sha256').update(JSON.stringify([endpoint,instanceId,userId])).digest('hex');
}

export function checkVedaMemory(home,uploadRecord){
  if(uploadRecord&&!uploadRecord.sparkApiDigest){
    if(sparkGuestOnly(home))throw Error('spark_api_legacy_denied');
    return vedaMemoryGiB();
  }
  if(home&&sparkConnection(home))return 64;
  if(uploadRecord?.sparkApiDigest)throw Error('spark_api_disconnected');
  return vedaMemoryGiB();
}

function readOriginal(provider,args,record,uploadResume){
  let value;
  try{value=readFilmReceipt(join(args.output_dir,'task.json')).value;}
  catch{throw Error('video_receipt_invalid');}
  if(value?.id!==args.task_id||value.provider!==provider)throw Error('video_receipt_invalid');
  if(!record?.sparkApiDigest&&typeof value.host==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9@._-]{0,250}$/.test(value.host)&&
      !Object.hasOwn(value,'sparkApi')&&[undefined,'ssh'].includes(value.transport))return null;
  if(provider!==sparkVeda.id||value.transport!=='api'||value.sparkApi?.version!==1||Object.hasOwn(value,'host')||
      record&&record.sparkApiDigest!==identityDigest(value.sparkApi))throw Error('video_receipt_invalid');
  if(uploadResume&&value.error_code!=='spark_upload_interrupted')throw Error('spark_upload_conflict');
  return value.sparkApi;
}

export function videoSparkConnection({home,toolRoot,provider,args,record,uploadResume,localReplay}){
  let original;
  if(args.task_id&&(home||record||args.output_dir&&existsSync(join(args.output_dir,'task.json')))){
    original=readOriginal(provider,args,record,uploadResume);
    if(!original&&sparkGuestOnly(home))throw Error('spark_api_legacy_denied');
    if(!original||localReplay)return null;
  }
  if(record&&!home)throw Error('spark_api_config_invalid');
  const api=home&&sparkConnection(home);
  if(!api){
    if(original||record?.sparkApiDigest)throw Error('spark_api_disconnected');
    return null;
  }
  if(provider!==sparkVeda.id)throw Error('spark_api_model_unsupported');
  if(!supportsSparkVideoApi(toolRoot))throw Error('spark_api_upgrade_required');
  const digest=identityDigest(api);
  if(original&&identityDigest(original)!==digest)throw Error('spark_api_identity_changed');
  return {api,digest};
}

export function sparkVideoPause(record,code){
  if(!record?.sparkApiDigest)return;
  if(sparkApiPaused(code)||['video_receipt_invalid','spark_upload_interrupted','spark_upload_conflict'].includes(code))
    return code;
}

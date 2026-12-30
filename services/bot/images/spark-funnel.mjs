/** One-use activation. No saved owner token, SSH credential or Tailscale identity is used here. */
import {spawnSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {ROOT} from '../../runtime/sources.mjs';
import {parseSparkInvite,sparkFunnelHost,sparkBetaConsentVersion} from '../spark-invite.mjs';
import {friendsBeta} from '../friends-beta.mjs';

const sha=value=>createHash('sha256').update(value).digest('hex');
// Seal the accepted privacy notice version with both pending and activated
// credentials. The wire credential itself must still have exactly four fields.
const purpose=friendsBeta?'OpenNova.Spark.FriendsBeta.Consent.v'+sparkBetaConsentVersion:'OpenNova.Spark.Funnel.v1';
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const guest=value=>typeof value==='string'&&/^guest_[0-9a-f]{32}$/.test(value);

// Use the same bundled, noninteractive macOS Keychain-backed envelope helper as the
// workbench. Bind origin, identity and token together. No plaintext fallback.
function keychain(operation,input){
  const {error,status,stdout}=spawnSync(join(ROOT,'output/bin/siwc-keychain'),[operation],{
    input,stdio:['pipe','pipe','ignore'],timeout:5000,maxBuffer:4096,env:{},
  });
  if(error||status!==0||!stdout?.length)throw Error('spark_api_keychain');
  return stdout;
}

function protect(connection,crypt=keychain){
  try{
    const sealed=crypt('encrypt',Buffer.from(JSON.stringify([purpose,connection])));
    if(!Buffer.isBuffer(sealed)||!sealed.length||sealed.length>2048)throw Error();
    return {sealedGuest:sealed.toString('base64')};
  }catch{throw Error('spark_api_keychain');}
}

export function unsealGuest(value,crypt=keychain){
  try{
    const sealed=Buffer.from(value.sealedGuest,'base64');
    if(Object.keys(value).length!==1||!sealed.length||sealed.toString('base64')!==value.sealedGuest)throw Error();
    const [context,connection]=JSON.parse(crypt('decrypt',sealed));
    const {endpoint,instanceId,token,userId,pending}=connection;
    if(context!==purpose||Object.keys(connection).length!==4||typeof endpoint!=='string'||!sparkFunnelHost.test(endpoint)||
       typeof instanceId!=='string'||!/^[a-f0-9]{32}$/.test(instanceId)||!digest(token)||
       (pending===undefined?!guest(userId):!digest(pending)))throw Error();
    return connection;
  }catch{throw Error('spark_api_keychain');}
}

export async function activateGuest(inviteCode,{read,save,crypt,activate,probe}){
  const invite=parseSparkInvite(inviteCode);
  if(!invite)throw Error('spark_api_invite_invalid');
  const prior=read();
  if(prior&&!prior.disabled&&!prior.pending)throw Error('spark_api_invite_disconnect');
  const {endpoint,instanceId,code}=invite;
  const pending=sha(inviteCode.trim());
  if(prior?.pending&&prior.pending!==pending)throw Error('spark_api_invite_disconnect');
  // Persist a sealed, non-dispatchable key before the POST. On a lost reply a new
  // paste of THIS invite probes the original device first, never creates a new one.
  const token=prior?.pending?prior.token:randomBytes(32).toString('hex');
  const staged={endpoint,instanceId,token,pending};
  if(!prior?.pending)save(protect(staged,crypt));
  function current(){
    if(JSON.stringify(read())!==JSON.stringify(staged))throw Error('spark_api_settings_changed');
  }
  current();
  async function verify(userId){
    const data=await probe({endpoint,instanceId,token});
    if(!guest(data?.userId)||data.role!=='guest'||data.instanceId!==instanceId||
       userId!==undefined&&data.userId!==userId)throw Error('spark_api_identity_changed');
    const connection={endpoint,instanceId,token,userId:data.userId};
    current();
    save(protect(connection,crypt));
    return data;
  }
  try{
    if(prior?.pending){
      try{return await verify();}
      catch(error){if(error.message!=='spark_api_unauthorized')throw error;}
      current();
    }
    const result=await activate(endpoint,{code,instanceId,tokenSha256:sha(token)});
    if(result?.instanceId!==instanceId||!guest(result.userId))throw Error('spark_api_identity_changed');
    current();
    return await verify(result.userId);
  }catch(error){
    current();
    if(error.message==='spark_api_invite_invalid'){
      save({disabled:true,guest:true});
      throw error;
    }
    if(['spark_api_settings_changed','spark_api_keychain','spark_api_rate_limited','spark_api_certificate_error',
      'spark_api_identity_changed','spark_api_beta_image_missing','spark_api_beta_video_missing',
      'spark_api_beta_music_missing'].includes(error.message))throw error;
    throw Error('spark_api_invite_uncertain');
  }
}

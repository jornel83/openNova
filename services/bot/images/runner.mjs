/** A trusted local tool process. Only its structured receipt crosses the bridge. */
import {observeSpark} from '../spark-connection.mjs';
import {spawn} from 'node:child_process';
import {accessSync,constants,readFileSync,realpathSync,statSync} from 'node:fs';
import {join,isAbsolute} from 'node:path';
import {ROOT} from '../../runtime/sources.mjs';
import {archiveBundle,captureBundle} from '../skills/bundle.mjs';
import {sameRatio} from './h3-native.mjs';
import {usesSparkImage} from './providers.mjs';
import {verifyDownloadJournal} from './chat-image-download.mjs';
import {sparkGuestOnly,sparkImageConnection} from './spark-api.mjs';
import {imageRuntimeEnv,legacyImagePython,pinImageRuntime} from './runtime.mjs';

export {pinImageRuntime} from './runtime.mjs';

// A series follower may have no journal of its own yet. Only a previously
// accepted SSH job can use the legacy channel after switching to the API.
function sparkJournal({stateDir,operationId,sparkSeries}={}){
  const id=sparkSeries?.leaderOperationId??operationId;
  if(typeof id!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(id))return false;
  try{
    const file=join(stateDir,id,'operation.json');
    if(realpathSync(file)!==file||statSync(file).size>1024*1024)return false;
    const saved=JSON.parse(readFileSync(file,'utf8'));
    return saved.operationId===id&&saved.tool==='image_generate'&&saved.generation?.provider==='spark'?saved:null;
  }catch{return false;}
}

export function runImageGenerator(envelope,{home,signal,recoverOnly=false,snapshot,onSparkProgress,downloadTaskId,automaticDownload}={}){
  signal?.throwIfAborted();
  const spark=envelope.tool==='image_generate'&&usesSparkImage(envelope.arguments);
  const credentials=envelope.tool!=='media_export'&&!spark;
  let pin=snapshot?pinImageRuntime(snapshot,{credentials,spark}):undefined;
  const saved=spark&&recoverOnly&&sparkJournal(envelope.context);
  if(downloadTaskId!==undefined)verifyDownloadJournal(saved,envelope,downloadTaskId,automaticDownload);
  const legacy=saved&&saved.generation.transport!=='api'&&!saved.sparkApi&&!!saved.sparkHost&&!!saved.generation.taskId;
  if(spark&&!recoverOnly&&pin&&!pin.native)throw Error('spark_api_upgrade_required');
  if(legacy&&sparkGuestOnly(home))throw Error('spark_api_legacy_denied');
  const api=spark&&!legacy&&sparkImageConnection(home);
  if(envelope.tool==='image_generate'&&envelope.arguments.mode==='reference'&&
     (!api||!pin?.reference||envelope.context?.sparkReference!==true))throw Error('spark_api_upgrade_required');
  if(envelope.context?.sparkWhite&&(!api||!pin?.reference||envelope.arguments?.mode!=='edit'))
    throw Error('spark_api_upgrade_required');
  if(api&&!pin?.api)throw Error('spark_api_upgrade_required');
  if(spark&&recoverOnly&&pin&&!pin.native){
    // Old API executors could finish uploading and perform a first PUT even
    // in recovery mode. Never authorize that after the protocol change.
    if(saved?.sparkApi&&saved.stage==='submitting_spark')throw Error('image_recovery_not_submitted');
    const {width,height,size}=envelope.arguments;
    if(width&&!sameRatio(width,height,size??saved?.generation?.size)){
      // A frozen pre-upgrade executor would crop this pending artifact.
      // Verify the original archive above, then use the bundled read-only
      // recovery path with the unmodified fingerprint. It keeps the native
      // PNG and rejects the incompatible delivery. Completed files stay valid.
      const reader=archiveBundle(home,captureBundle(join(ROOT,'skills/image-production'),{root:ROOT,source:'bundled'}));
      pin=pinImageRuntime(reader,{credentials:false,spark:true});
      if(!pin.native)throw Error('spark_api_upgrade_required');
    }
  }
  const python=pin?.python??legacyImagePython();
  try{
    if(!isAbsolute(python))throw Error();
    accessSync(python,constants.X_OK);
  }catch{throw Error('image_python_unavailable');}
  const env=legacy?imageRuntimeEnv({credentials:false,spark:true,legacySSH:true}):
    pin?.env??imageRuntimeEnv({credentials,spark});
  const root=pin?.archiveRoot??ROOT;
  if(api){
    delete env.OPENNOVA_SPARK_SSH_HOST;
    delete env.SSH_AUTH_SOCK;
    env.OPENNOVA_SPARK_API_FD='3';
    env.OPENNOVA_SPARK_API_ONLY='1';
  }
  const complete=result=>pin?{...result,runtime:{...result.runtime,...pin.runtime}}:result;
  return new Promise((resolve,reject)=>{
    const args=['-I','-B',join(root,'tools/image/tool.py'),'--request','-',...(recoverOnly?['--recover-only']:[])];
    const child=spawn(python,args,{cwd:root,env:spark?{...env,OPENNOVA_SPARK_BRIDGE:'1'}:env,
      stdio:['pipe','pipe',spark?'pipe':'ignore',...(api?['pipe']:[])]});
    if(api){
      // A separate, one-use pipe keeps the token out of argv, env, stdin and the operation journal.
      child.stdio[3].on('error',()=>{});
      child.stdio[3].end(JSON.stringify(api));
    }
    if(spark)observeSpark(child.stderr,onSparkProgress);
    let bytes=0,buffers=[],stopReason;
    const stop=reason=>{stopReason??=reason;child.kill('SIGKILL');};
    const abort=()=>stop('image_executor_interrupted');
    const timer=setTimeout(()=>stop('image_executor_timeout'),envelope.tool==='gif_generate'?270000:180000);
    signal?.addEventListener('abort',abort,{once:true});
    if(signal?.aborted)abort();
    const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);};
    child.stdout.on('data',data=>{
      bytes+=data.length;
      if(bytes>1024*1024)stop('image_receipt_too_large');else buffers.push(data);
    });
    child.stdin.on('error',()=>{}); // A startup failure can close stdin before the payload is consumed.
    child.once('error',()=>{cleanup();reject(Error('image_executor_unavailable'));});
    child.once('close',code=>{
      cleanup();
      if(stopReason)return reject(Error(stopReason));
      let reply;
      try{reply=JSON.parse(Buffer.concat(buffers).toString('utf8'));}catch{return reject(Error('image_executor_receipt_missing'));}
      if(code===0&&reply.ok===true&&reply.result?.status==='completed')return resolve(complete(reply.result));
      if(code===1&&reply.ok===false){
        if(['failed','cancelled','unknown','pending','partial'].includes(reply.result?.status))return resolve(complete(reply.result));
        if(/^[a-z][a-z0-9_]{1,120}$/.test(reply.error?.code))return reject(Error(reply.error.code));
      }
      reject(Error('invalid_image_executor_receipt'));
    });
    child.stdin.end(JSON.stringify(envelope));
  });
}

/** One persisted social-image candidate. The caller owns ordering, authorizations and project records. */
import {staticModels} from './static-image-spec.mjs';
import {h3NativeSizes,h3TwoKSizes,h3ReceiptMatches,sameRatio} from './h3-native.mjs';
import {lstatSync,realpathSync,statSync} from 'node:fs';
import {dirname,extname,join,relative} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {checkedMediaFile,complete,projectPath} from './generator.mjs';
import {hasSparkImageJob,sparkApiPaused,sparkImageModel,sparkTransferFault} from './providers.mjs';
import {runImageGenerator} from './runner.mjs';

const MB=1024*1024;
const formats=['.png','.jpg','.jpeg','.webp'];
const startupErrors=new Set(['image_executor_unavailable','image_python_unavailable','image_runtime_incompatible',
  'invalid_image_executor_snapshot','image_snapshot_model_unavailable','skill_snapshot_changed']);
const invalid='invalid_image_executor_receipt';
const unavailable='project_directory_unavailable';
const entry=path=>lstatSync(path,{throwIfNoEntry:false});
function check(condition,code=invalid){if(!condition)throw Error(code);}
function errorCode(code,fallback='image_generation_failed'){
  return typeof code==='string'&&/^[a-z][a-z0-9_]{1,120}$/.test(code)?code:fallback;
}
function localPath(directory,file){
  const path=projectPath(directory,file);
  check(relative(directory,path)===file&&formats.includes(extname(path).toLowerCase()),'invalid_project_media_path');
  return path;
}

function bindDirectory(projects,project,directory,parent,assertCurrent,signal){
  const projectId=project.id;
  const identity=path=>{
    try{
      const stat=statSync(path);
      check(stat.isDirectory()&&realpathSync(path)===path,unavailable);
      return [stat.dev,stat.ino,stat.birthtimeMs];
    }catch{throw Error(unavailable);}
  };
  const root=identity(directory),output=parent===directory?root:identity(parent);
  function current(){
    signal?.throwIfAborted();
    check(assertCurrent?.()!==false,unavailable);
    const active=projects.store.active(projectId);
    check(project.id===projectId&&project.sceneId==='social'&&project.workspace===directory&&active?.id===projectId&&
      active.sceneId==='social'&&active.workspace===directory&&projects.availability(active)==='available',unavailable);
    check(identity(directory).every((v,i)=>v===root[i])&&
      (parent===directory||identity(parent).every((v,i)=>v===output[i])),unavailable);
  }
  current();
  return current;
}

function inputs(directory,projectId,refs,recovery){
  const expectedReferenceHashes={};
  const references=refs.map(({path,sha256,projectId:owner},i)=>{
    check(owner===undefined||owner===projectId,'image_reference_project_mismatch');
    const file=localPath(directory,path);
    check(typeof sha256==='string'&&/^[a-f0-9]{64}$/.test(sha256)&&
      (!expectedReferenceHashes[file]||expectedReferenceHashes[file]===sha256),'image_reference_changed');
    // On recovery the executor checks the saved hashes and uses its own frozen inputs.
    if(!recovery){
      let actual;
      try{actual=checkedMediaFile(file,(i?8:20)*MB);}catch{throw Error('image_reference_changed');}
      check(actual.sha256===sha256,'image_reference_changed');
    }
    expectedReferenceHashes[file]=sha256;
    return file;
  });
  return {references,expectedReferenceHashes};
}

function bound(result,tool,{operationId,binding}){
  check(result?.operationId===operationId&&result.tool===tool&&
    result.binding?.projectId===binding.projectId&&result.binding.requestId===binding.requestId);
}

export function createSocialImageRunner({home,projects,getRuntime,runner=runImageGenerator,pollMs=3000,timeoutMs=1800000}){
  const stateDir=join(realpathSync(home),'image-generations');
  return async function execute({project,directory,operationId,requestId,prompt,refs=[],provider='spark',size='2048x2048',
    width,height,seed,outputPath,recoverOnly=false,nativeVersion=1,taskId,skillVersion,signal,onProgress,assertCurrent,imageMode}){
    let recovery=recoverOnly||taskId!==undefined;
    let definitive=!recovery,remoteReceipt;
    try{
      const projectId=project.id,ark=provider==='ark';
      check(ark||provider==='spark','image_model_invalid');
      if(ark)check(taskId===undefined&&nativeVersion===1);
      check(typeof operationId==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(operationId)&&
        [projectId,requestId].every(v=>typeof v==='string'&&v.length>0&&v.length<=200),'invalid_operation_id');
      check(taskId===undefined||hasSparkImageJob({provider:'spark',model:sparkImageModel,taskId}));
      check(typeof prompt==='string'&&prompt.trim()&&!prompt.includes('\0')&&prompt.isWellFormed()&&
        [...prompt].length<=32000,'invalid_image_prompt');
      check(Array.isArray(refs)&&refs.length<=4,'invalid_image_references');
      const edit=refs.length>0,mode=imageMode??(edit?'edit':'create');
      check(imageMode===undefined||edit&&!ark&&nativeVersion===1&&['edit','reference'].includes(imageMode),
        'invalid_image_arguments');
      check(edit&&!ark?Number.isInteger(seed)&&seed>=1&&seed<=2147483644:seed===undefined,'invalid_spark_image_seed');
      const legacy=recovery&&nativeVersion===0;
      const mismatch=ark?'seedream_image_size_mismatch':'spark_image_size_mismatch';
      if(ark)check(h3TwoKSizes.includes(size),'unsupported_seedream_size');
      check(h3NativeSizes.includes(size),'unsupported_spark_image_size');
      const [nativeWidth,nativeHeight]=size.split('x').map(Number);
      check(Number.isSafeInteger(width)&&width>0&&width<=nativeWidth&&
        Number.isSafeInteger(height)&&height>0&&height<=nativeHeight&&
        (legacy||sameRatio(width,height,size))&&
        (mode!=='reference'||width===nativeWidth&&height===nativeHeight),'unsupported_spark_image_size');
      const target=localPath(directory,outputPath);
      const current=bindDirectory(projects,project,directory,dirname(target),assertCurrent,signal);
      // Older non-square creations stored the actual PNG at a different
      // path. Resume that exact operation and expose its uncropped source.
      const original=legacy&&!edit&&width!==height&&size==='2048x2048';
      const source=original?join(dirname(target),'.social-native-'+operationId+'.png'):target;
      if(!recovery)check(!entry(target),'media_target_exists');
      const {references,expectedReferenceHashes}=inputs(directory,projectId,refs,recovery);
      const context={workspace:directory,stateDir,operationId,binding:{projectId,requestId},expectedReferenceHashes,
        ...(ark?{staticImage:true}:edit?{sparkEditFrame:true,sparkSeed:seed}:{}),
        ...mode==='reference'&&{sparkReference:true},...imageMode==='edit'&&{sparkWhite:true}};
      const envelope={tool:'image_generate',arguments:{mode,provider,model:staticModels[provider],
        size,...(original?{}:{width,height}),references,prompt,outputPath:source},context};
      const options={home,signal,snapshot:getRuntime?.(skillVersion)};
      if(skillVersion!==undefined)check(options.snapshot?.version===skillVersion,'invalid_image_executor_snapshot');
      const deadline=Date.now()+timeoutMs;
      let offline=0,phase;
      for(;;){
        current();
        definitive=false;
        let result;
        try{result=await runner(envelope,{...options,recoverOnly:recovery});}
        catch(error){
          if(!taskId&&(error.message==='image_recovery_not_submitted'||(!recovery&&
            (sparkApiPaused(error.message)||startupErrors.has(error.message)))))
            definitive=true;
          throw error;
        }
        bound(result,'image_generate',context);
        const g=result.generation,code=result.error?.code;
        check(g?.provider===provider&&g.model===staticModels[provider]&&g.mode===mode&&
          g.seed===seed&&g.seriesCount===undefined&&g.seriesIndex===undefined);
        if(ark)check(g.taskId===undefined&&result.status!=='pending');
        else if(taskId||g.taskId!==undefined||['completed','pending'].includes(result.status)){
          check(hasSparkImageJob(g)&&(!taskId||taskId===g.taskId));
          taskId=g.taskId;
        }
        check(g.size===size,mismatch);
        current();
        if(['failed','cancelled'].includes(result.status)){
          // A synchronous rejection or a response that could not be
          // delivered is terminal. Preserve it separately from no admission
          // and from genuinely unknown outcomes (lookup only).
          if(ark&&g.remoteCalls===1&&['rejected','responded','succeeded'].includes(g.status)){
            remoteReceipt={provider,model:g.model,size,status:g.status,remoteCalls:1,
              ...typeof g.requestId==='string'&&/^[\w.-]{1,160}$/.test(g.requestId)&&{requestId:g.requestId},
              ...Number.isSafeInteger(g.httpStatus)&&{httpStatus:g.httpStatus}};
          }
          definitive=(g.status==='not_submitted'&&g.remoteCalls===0)||
            !!remoteReceipt||
            (!!taskId&&['failed','cancelled'].includes(g.status)&&g.remoteCalls===1);
          throw Error(errorCode(code));
        }
        check((ark||taskId)&&g.remoteCalls===1);
        if(result.status==='completed'){
          const submitted=result.inputs??[];
          check(g.status==='succeeded'&&submitted.length===references.length&&
            references.every((path,i)=>submitted[i]?.originalPath===path&&submitted[i].sha256===expectedReferenceHashes[path]));
        }
        if(!ark&&phase!==g.status&&onProgress){
          phase=g.status;
          await onProgress({status:'running',taskId,phase});
          current();
        }
        if(result.status==='completed'){
          const record={id:operationId,projectId,requestId,workspace:directory,targetPath:source};
          if(g.frameIntegrity==='empty'){
            definitive=true;
            throw Error('spark_image_output_empty');
          }
          if(ark)check(g.sourceArtifact?.width===nativeWidth&&g.sourceArtifact.height===nativeHeight,mismatch);
          else if(!legacy||g.samplingSize!==undefined)
            check(h3ReceiptMatches(result,size),'spark_image_size_mismatch');
          if(original){width=nativeWidth;height=nativeHeight;}
          const receipt=complete(record,result);
          const {artifact,file,generation}=receipt;
          check(artifact.width===width&&artifact.height===height,mismatch);
          if(edit&&!ark)generation.seed=seed;
          return {...receipt,path:relative(directory,source),name:file.name,sha256:artifact.sha256,bytes:artifact.bytes,
            width,height,format:artifact.format,taskId,operationId,requestId};
        }
        if(result.status!=='pending')throw Error(errorCode(code,'spark_image_submit_unconfirmed'));
        if(sparkApiPaused(code))throw Error(code);
        offline=sparkTransferFault(code)?offline+1:0;
        if(offline>=3)throw Error(code);
        if(Date.now()>=deadline)throw Error('spark_image_pending');
        recovery=true;
        await delay(pollMs,undefined,{signal});
      }
    }catch(error){
      const code=signal?.aborted?'image_executor_interrupted':errorCode(error.message);
      throw Object.assign(Error(code),{code,taskId,definitive,canRecover:!definitive,...remoteReceipt&&{remoteReceipt}});
    }
  };
}

/** One persisted social-image candidate. The caller owns ordering, authorizations and project records. */
import {createHash} from 'node:crypto';
import {constants,lstatSync,readFileSync,realpathSync,statSync} from 'node:fs';
import {dirname,extname,join,relative} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {checkedMediaFile,complete,projectPath} from './generator.mjs';
import {hasSparkImageJob,sparkApiPaused,sparkImageModel} from './providers.mjs';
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
  return {current,outputIdentity:output.slice(0,2)};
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

// media_export replays a terminal failure verbatim. Only a new recovery action
// may advance past a failed local publication. Interrupted and successful
// publications always reuse the existing journal, including after app restart.
function cropOperation({operationId,stateDir,binding},recovery,args){
  const prefix='social-fit-'+createHash('sha256').update(operationId).digest('hex').slice(0,40);
  for(let attempt=1;;attempt++){
    const id=prefix+'-'+attempt;
    const path=join(stateDir,id,'operation.json');
    if(!recovery)return id;
    const stat=entry(path);
    if(!stat)return id;
    check(stat.isFile()&&stat.size<=MB&&realpathSync(path)===path);
    const saved=JSON.parse(readFileSync(path,{flag:constants.O_RDONLY|constants.O_NOFOLLOW,encoding:'utf8'}));
    bound(saved,'media_export',{operationId:id,binding});
    check(Object.entries(args).every(([key,value])=>saved.request?.[key]===value),'operation_id_conflict');
    if(!['failed','cancelled'].includes(saved.status)||saved.stage==='committed')return id;
  }
}

// Spark create is square-only. Use a separate local transaction to crop it
// without stretching or letterboxing. Its receipt must never report a remote call.
async function crop(runner,options,context,native,target,width,height,identity,recovery){
  const args={action:'resize',fit:'cover',sourcePath:native.path,outputPath:target,width,height};
  const local={...context,operationId:cropOperation(context,recovery,args),
    expectedOutputParentIdentity:identity,expectedReferenceHashes:{[native.path]:native.sha256}};
  const result=await runner({tool:'media_export',context:local,arguments:args},options);
  bound(result,'media_export',local);
  check(result.generation?.remoteCalls===0);
  check(result.status==='completed',errorCode(result.error?.code,'media_export_failed'));
  return {artifact:result.artifact,fileValidation:result.fileValidation};
}

export function createSocialImageRunner({home,projects,getRuntime,runner=runImageGenerator,pollMs=3000,timeoutMs=1800000}){
  const stateDir=join(realpathSync(home),'image-generations');
  return async function execute({project,directory,operationId,requestId,prompt,refs=[],size='2048x2048',
    width,height,seed,outputPath,recoverOnly=false,taskId,skillVersion,signal,onProgress,assertCurrent}){
    let recovery=recoverOnly||taskId!==undefined;
    let definitive=!recovery;
    try{
      const projectId=project.id;
      check(typeof operationId==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(operationId)&&
        [projectId,requestId].every(v=>typeof v==='string'&&v.length>0&&v.length<=200),'invalid_operation_id');
      check(taskId===undefined||hasSparkImageJob({provider:'spark',model:sparkImageModel,taskId}));
      check(typeof prompt==='string'&&prompt.trim()&&!prompt.includes('\0')&&prompt.isWellFormed()&&
        [...prompt].length<=32000,'invalid_image_prompt');
      check(Array.isArray(refs)&&refs.length<=4,'invalid_image_references');
      const edit=refs.length>0,mode=edit?'edit':'create';
      check(edit?Number.isInteger(seed)&&seed>=1&&seed<=2147483644:seed===undefined,'invalid_spark_image_seed');
      check(size==='2048x2048'||(edit&&size==='864x1536'),'unsupported_spark_image_size');
      const [nativeWidth,nativeHeight]=size.split('x').map(Number);
      check(Number.isSafeInteger(width)&&width>0&&width<=nativeWidth&&
        Number.isSafeInteger(height)&&height>0&&height<=nativeHeight,'unsupported_spark_image_size');
      const target=localPath(directory,outputPath);
      const {current,outputIdentity}=bindDirectory(projects,project,directory,dirname(target),assertCurrent,signal);
      const needsCrop=!edit&&width!==height;
      const source=needsCrop?join(dirname(target),'.social-native-'+operationId+'.png'):target;
      if(needsCrop)check(source!==target,'invalid_project_media_path');
      if(!recovery)check(!entry(target)&&(!needsCrop||!entry(source)),'media_target_exists');
      const {references,expectedReferenceHashes}=inputs(directory,projectId,refs,recovery);
      const context={workspace:directory,stateDir,operationId,binding:{projectId,requestId},expectedReferenceHashes,
        ...(edit?{sparkEditFrame:true,sparkSeed:seed}:{})};
      const envelope={tool:'image_generate',arguments:{mode,provider:'spark',model:sparkImageModel,
        size,...(needsCrop?{}:{width,height}),references,prompt,outputPath:source},context};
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
        check(g?.provider==='spark'&&g.model===sparkImageModel&&g.mode===mode&&g.size===size&&
          g.seed===seed&&g.seriesCount===undefined&&g.seriesIndex===undefined);
        if(taskId||g.taskId!==undefined||['completed','pending'].includes(result.status)){
          check(hasSparkImageJob(g)&&(!taskId||taskId===g.taskId));
          taskId=g.taskId;
        }
        current();
        if(['failed','cancelled'].includes(result.status)){
          definitive=(g.status==='not_submitted'&&g.remoteCalls===0)||
            (!!taskId&&['failed','cancelled'].includes(g.status)&&g.remoteCalls===1);
          throw Error(errorCode(code));
        }
        check(taskId&&g.remoteCalls===1);
        if(result.status==='completed'){
          const submitted=result.inputs??[];
          check(g.status==='succeeded'&&submitted.length===references.length&&
            references.every((path,i)=>submitted[i]?.originalPath===path&&submitted[i].sha256===expectedReferenceHashes[path]));
        }
        if(phase!==g.status&&onProgress){
          phase=g.status;
          await onProgress({status:'running',taskId,phase});
          current();
        }
        if(result.status==='completed'){
          const record={id:operationId,projectId,requestId,workspace:directory,targetPath:target};
          if(g.frameIntegrity==='empty'){
            definitive=true;
            throw Error('spark_image_output_empty');
          }
          if(needsCrop){
            const {artifact:native}=complete({...record,targetPath:source},result);
            check(native.width===nativeWidth&&native.height===nativeHeight);
            const local=await crop(runner,options,context,native,target,width,height,outputIdentity,recovery);
            current();
            result={...result,...local};
          }
          const receipt=complete(record,result);
          const {artifact,file,generation}=receipt;
          check(artifact.width===width&&artifact.height===height);
          if(edit)generation.seed=seed;
          return {...receipt,path:outputPath,name:file.name,sha256:artifact.sha256,bytes:artifact.bytes,
            width,height,format:artifact.format,taskId,operationId,requestId};
        }
        if(result.status!=='pending')throw Error(errorCode(code,'spark_image_submit_unconfirmed'));
        if(sparkApiPaused(code))throw Error(code);
        offline=code==='spark_api_unavailable'?offline+1:0;
        if(offline>=3)throw Error(code);
        if(Date.now()>=deadline)throw Error('spark_image_pending');
        recovery=true;
        await delay(pollMs,undefined,{signal});
      }
    }catch(error){
      const code=signal?.aborted?'image_executor_interrupted':errorCode(error.message);
      throw Object.assign(Error(code),{code,taskId,definitive,canRecover:!definitive});
    }
  };
}

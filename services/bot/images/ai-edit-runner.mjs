/** One dispatch per accepted batch. Recovery only reads saved files and existing jobs. */
import {join} from 'node:path';
import {constants,readFileSync,realpathSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {complete as completeImage,projectPath} from './generator.mjs';
import {runImageGenerator} from './runner.mjs';
import {hasSparkImageJob,sparkImageModel,sparkApiPaused,sparkTransferFault} from './providers.mjs';
import {canSubmitSparkFrame} from './ai-edit-spec.mjs';
import {h3ReceiptMatches} from './h3-native.mjs';
import {sparkH3Image} from './spark-api.mjs';
import {sparkErrors} from '../spark-messages.mjs';
import {publishJpeg,recoverCloudBytes,readArtifact} from './ai-edit-files.mjs';
import {assertImageDirectory} from './image-directory.mjs';
import {runMinimaxEdit,downloadMinimaxImage} from './minimax-edit.mjs';
import {beautyJpeg} from './beauty-size.mjs';

const reasons={
  ...sparkErrors,
  ai_edit_spark_unsupported:'当前 Spark 无法按原图比例处理本轮图片。请核对图片和服务支持的尺寸。',
  ai_edit_spark_result:'返回尺寸或采样画布不符。已保留原任务，请核对回执。',
  beauty_output_invalid:'返回的图片格式或尺寸与本轮要求不符，未保存为美化结果。',
  minimax_auth_failed:'请检查 MiniMax API Key 和账户权限。',
  minimax_quota_exceeded:'MiniMax 额度不足，请检查账户后再试。',
  minimax_rate_limited:'MiniMax 请求过于频繁，请稍后再试。',
  minimax_content_rejected:'请检查上传的图片和修改要求。',
  minimax_download_failed:'结果未能下载。可尝试取回原结果，不会重新生成。',
  spark_image_gpu_reserved:'Spark 正在处理其他任务，请稍后再试。',
  image_edit_source_changed:'原文件已变化，请核对后再试。',
  project_directory_unavailable:'项目目录不可用，请恢复目录后再试。',
};

export function failCandidate(c,definitive,code) {
  if(c.status==='ready')return;
  const recoverable=Boolean(c.asset||c.digest||c.taskId||(c.spark&&(!definitive||c.sparkSeries)));
  c.status=definitive&&!recoverable?'failed':'unknown';
  c.canRecover=recoverable;
  c.reason=reasons[code]||(recoverable?'暂未核实结果。可尝试取回原结果，不会重复提交。':
    definitive?'本张生成失败，可以单独重试。':'提交状态未确认，未自动重发。重新生成可能重复计费。');
}

export function createAiEditRunner({home,ops,projects,getRuntime,runner=runImageGenerator,readH3Image=sparkH3Image,
  cloud=runMinimaxEdit,download=downloadMinimaxImage,pollMs=3000}) {
  const stateDir=join(realpathSync(home),'image-generations');

  function record(w,round,c,result,persist){
    assertImageDirectory(projects,w);
    const row={id:c.operationId,operationId:c.operationId,requestId:c.requestId,kind:'tool',tool:'image_generate',
      operation:'image_generate',imageEdit:true,workspace:w.directory,projectId:w.projectId,
      description:(round.plan?'角色美化 · AI 演绎':'AI 改图')+' · 第 '+round.version+' 版 · 图 '+(c.index+1),
      targetPath:projectPath(w.directory,c.target),createdAt:c.createdAt,skillVersion:c.skillVersion??round.skillVersion};
    const receipt=completeImage(row,result);
    if(c.sparkSeries){
      const {seriesIndex,seriesCount,seed}=result.generation;
      Object.assign(receipt.generation,{seriesIndex,seriesCount,seed});
    }else if(round.sparkSeed!==undefined)receipt.generation.seed=result.generation.seed;
    const {width,height,sha256}=receipt.artifact;
    ops.put({...receipt.file,kind:'file',createdAt:row.createdAt,requestId:c.requestId});
    ops.put({...row,...receipt});
    Object.assign(c,{status:'ready',path:c.target,name:c.target,sha256,width,height});
    delete c.asset;delete c.reason;delete c.canRecover;
    persist();
  }
  async function save(w,r,c,bytes,persist,signal,{local=false,native}={}){
    if(r.plan&&!local){
      const [width,height]=r.size.split('x').map(Number);
      if((c.remoteWidth!==undefined&&c.remoteWidth!==width)||(c.remoteHeight!==undefined&&c.remoteHeight!==height))
        throw Error('beauty_output_invalid');
      bytes=await beautyJpeg(bytes,r.base,r.size,r.provider,signal);
    }
    const img=await publishJpeg(projects,w,c,bytes,persist,signal);
    record(w,r,c,{...native,operationId:c.operationId,tool:'image_generate',binding:{projectId:w.projectId,requestId:c.requestId},
      artifact:{...img,path:projectPath(w.directory,img.path),bytes:bytes.length,format:'jpeg'},
      fileValidation:{status:'passed'},generation:native?.generation??{status:'succeeded',provider:'minimax-cloud',model:'MiniMax-H3-Image',
        mode:'edit',size:r.size??img.width+'x'+img.height}},persist);
  }

  async function cloudBatch(w,r,items,{images,apiKey},persist,signal){
    const candidate=index=>{
      const c=items[index];
      if(!Number.isInteger(index)||!c||c.status!=='running')throw Error('ai_edit_invalid_receipt');
      return c;
    };
    for(const c of items)c.status='running';
    persist();
    const receipt=await cloud({apiKey,images,prompt:r.prompt,...(r.size?{size:r.size}:{ratio:r.ratio,quality:r.quality}),count:items.length,signal,
      async onAsset({index,url,width,height}){
        signal.throwIfAborted();
        Object.assign(candidate(index),{asset:url,remoteWidth:width,remoteHeight:height});
        persist();
      },
      async onImage({index,bytes,width,height}){
        signal.throwIfAborted();
        const c=candidate(index);
        c.remoteWidth??=width;c.remoteHeight??=height;
        await save(w,r,c,bytes,persist,signal);
      },
      async onFailure({index,code,definitive}){
        signal.throwIfAborted();
        failCandidate(candidate(index),definitive===true,code);persist();
      }});
    r.receipts.push({requestId:receipt?.requestId,usage:receipt?.usage,indices:items.map(c=>c.index)});
    for(const c of items)if(c.status==='running')failCandidate(c,false);
  }

  async function spark(w,r,c,recovery,persist,signal){
    // This is also the order used by promptFor when compacting sparse picture
    // numbers. Keep repeated assets in the list, even when their hashes coincide.
    const inputs=[r.base,...r.refs];
    const references=inputs.map(file=>projectPath(w.directory,file.path));
    const expectedReferenceHashes=Object.fromEntries(references.map((path,i)=>[path,inputs[i].sha256]));
    // Keep Spark's native receipt and PNG intact. The delivered JPEG has the original dimensions.
    const target=projectPath(w.directory,r.plan?'inputs/.beauty-'+c.operationId+'.png':c.target);
    const snapshot=getRuntime?.(c.skillVersion??r.skillVersion);
    // Legacy edits and beauty plans without a frame retain their original envelopes.
    // A resumed task is bound to the exact arguments of its first dispatch.
    const frame=r.sparkFrame,series=c.sparkSeries,sparkSeed=c.sparkSeed??r.sparkSeed;
    if(series&&(!frame||series.index!==c.index||series.count!==r.count||
        (!recovery&&series.leaderOperationId!==c.operationId)))throw Error('invalid_image_executor_receipt');
    const envelope={tool:'image_generate',arguments:{mode:'edit',provider:'spark',model:sparkImageModel,
      ...(frame??{size:r.shape==='1:1'?'2048x2048':'864x1536'}),
      references,prompt:frame?r.sparkPrompts[series?0:c.index]:r.prompt,outputPath:target},
      context:{workspace:w.directory,stateDir,operationId:c.operationId,binding:{projectId:w.projectId,requestId:c.requestId},
        ...(frame&&{sparkEditFrame:true}),
        ...(sparkSeed!==undefined&&{sparkSeed}),
        ...(series&&{sparkSeries:{...series}}),
        expectedReferenceHashes}};
    // Recovery (including series followers) is bound to the leader's snapshots.
    if(!recovery){
      if(!canSubmitSparkFrame(r,await readH3Image(home,{signal})))throw Error('ai_edit_spark_unsupported');
      signal.throwIfAborted();
      assertImageDirectory(projects,w);
      for(const file of inputs)readArtifact(w,file);
    }
    // Followers stay visibly queued, but the worker may already own all of
    // them even if the host stops before receiving the leader's first reply.
    if(series&&!recovery)for(const item of r.candidates)item.spark=true;
    c.status='running';c.spark=true;persist();
    const deadline=Date.now()+1800000;
    let recoverOnly=recovery,offline=0;
    for(;;){
      signal.throwIfAborted();
      assertImageDirectory(projects,w);
      const result=await runner(envelope,{home,snapshot,signal,recoverOnly});
      signal.throwIfAborted();
      if(result?.operationId!==c.operationId||result?.tool!=='image_generate'||
         result.binding?.projectId!==w.projectId||result.binding.requestId!==c.requestId||
         ((c.taskId||result.generation?.taskId||['pending','completed'].includes(result.status))&&!hasSparkImageJob(result.generation))||
         (c.taskId&&c.taskId!==result.generation?.taskId))throw Error('invalid_image_executor_receipt');
      const g=result.generation;
      if(series){
        if(!g||g.taskId!==series.taskId||g.seriesIndex!==c.index||g.seriesCount!==r.count||
           g.seed!==(sparkSeed??42)+c.index)throw Error('invalid_image_executor_receipt');
        if(c.index===0&&!c.taskId&&result.status==='failed'&&g.status==='not_submitted'&&
           g.remoteCalls===0)throw Error('image_recovery_not_submitted');
        if(g.remoteCalls!==(c.index===0?1:0))throw Error('invalid_image_executor_receipt');
      }else if(sparkSeed!==undefined&&g&&(g.seed!==sparkSeed||g.seriesIndex!==undefined||g.seriesCount!==undefined))
        throw Error('invalid_image_executor_receipt');
      if(hasSparkImageJob(result.generation))c.taskId=result.generation.taskId;
      if(result.status==='completed'){
        if(!c.taskId)throw Error('invalid_image_executor_receipt');
        if(c.nativeH3&&!h3ReceiptMatches(result,frame?.size))throw Error('ai_edit_spark_result');
        if(frame&&(result.artifact?.width!==frame.width||result.artifact?.height!==frame.height))
          throw Error('invalid_image_executor_receipt');
        if(r.plan){
          const {artifact}=completeImage({id:c.operationId,projectId:w.projectId,requestId:c.requestId,
            workspace:w.directory,targetPath:target},result);
          const bytes=readFileSync(target,{flag:constants.O_RDONLY|constants.O_NOFOLLOW});
          if(createHash('sha256').update(bytes).digest('hex')!==artifact.sha256)throw Error('generated_image_changed');
          Object.assign(c,{remoteWidth:artifact.width,remoteHeight:artifact.height});
          return save(w,r,c,bytes,persist,signal,{native:result});
        }
        return record(w,r,c,result,persist);
      }
      if(['failed','cancelled'].includes(result.status)){
        if(c.taskId&&(series?result.generation.status!=='failed':result.generation.status==='succeeded'))
          return failCandidate(c,false);
        c.status='failed';
        c.reason=reasons[result.error?.code]||'Spark 未完成这张图，可以单独重试。';
        c.canRecover=false;return;
      }
      if(sparkApiPaused(result.error?.code))throw Error(result.error.code);
      offline=sparkTransferFault(result.error?.code)?offline+1:0;
      if(offline>=3)throw Error(result.error.code);
      if(result.status!=='pending'||!c.taskId||Date.now()>=deadline)throw Error('spark_image_pending');
      persist();
      recoverOnly=true;
      await delay(pollMs,undefined,{signal});
    }
  }

  return async function execute(w,params,persist,signal){
    const {version,indices}=w.batch,r=w.rounds[version-1];
    const items=indices.map(i=>r.candidates[i]);
    assertImageDirectory(projects,w);
    signal.throwIfAborted();
    if(params&&r.provider==='cloud')return cloudBatch(w,r,items,params,persist,signal);
    for(const c of items){
      if(!['pending','running'].includes(c.status))continue;
      const follower=c.sparkSeries?.index>0;
      signal.throwIfAborted();
      try{
        assertImageDirectory(projects,w);
        if(!params&&c.status==='pending'&&!c.spark){
          c.status='failed';c.reason='上次在提交前中断，可单独重试。';
        }else if(r.provider==='spark')await spark(w,r,c,!params||follower,persist,signal);
        else{
          const local=recoverCloudBytes(w,c);
          if(!local&&!c.asset)throw Error('ai_edit_unconfirmed');
          await save(w,r,c,local??await download({url:c.asset,signal}),persist,signal,{local:!!local});
        }
      }catch(error){
        signal.throwIfAborted();
        if(!follower&&!c.taskId&&c.spark&&(error.message==='image_recovery_not_submitted'||
           (params&&(['image_executor_unavailable','image_python_unavailable'].includes(error.message)||
             sparkApiPaused(error.message))))){
          delete c.spark;c.status='pending';
        }
        failCandidate(c,c.status==='pending',error.message);
        if(c.sparkSeries?.index===0&&!c.spark){
          for(const item of items)if(item.status==='pending'){
            delete item.spark;
            failCandidate(item,true,error.message);
          }
        }
      }
      persist();
    }
  };
}

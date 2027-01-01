/** Project-owned image rounds. Only the interactive workbench can authorize a new operation. */
import {createHash,randomInt,randomUUID} from 'node:crypto';
import {closeSync,constants,copyFileSync,linkSync,openSync,realpathSync,statSync,unlinkSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {analyzeImageRound,directImagePlan,interruptedAnalysis} from './social-image-analysis.mjs';
import {imageAnalysisProgress} from './social-image-timing.mjs';
import {imagePreview} from '../images/vision-preview.mjs';
import {validSparkSource} from '../images/ai-edit-spec.mjs';
import {checkedMediaFile,projectPath} from '../images/generator.mjs';
import {createStaticImagePipeline} from '../images/static-image-pipeline.mjs';
import {repairText,staticModels} from '../images/static-image-spec.mjs';
import {uncertainReview} from '../images/static-image-review.mjs';
import {sparkH3Image,sparkImageConnection} from '../images/spark-api.mjs';
import {createSocialImageRunner} from '../images/social-image-runner.mjs';
import {sensitiveBrief,socialConfig,socialMentions,socialLooks,socialScenes} from '../images/social-image-spec.mjs';
import {ambiguousSocialSources,socialEditRequest,socialFreshRequest,suggestSocialTarget} from '../images/social-image-target.mjs';
import {socialDirectionCount} from './social-image-plan.mjs';
import {h3Guide} from './social-image-h3.mjs';
import {readProjectMediaPreview,verifySocialImageUpload} from './assets.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const identifier=value=>typeof value==='string'&&/^[\w-]{1,128}$/.test(value);
const invalid=()=>{throw Error('social_image_invalid');};
const changed=()=>{throw Error('social_image_changed');};
const unavailable=()=>{throw Error('social_image_project_unavailable');};
const actions={
  generate:['prompt','scene','refs','ratio','quality','count','camera','tone','style'],
  repair:['roundId','index','confirmed'],reanalyze:['roundId'],confirmPlan:['roundId'],direct:['roundId','confirmed'],
  review:['roundId','index','fileId','confirmed','analysisKey','allowReview'],
  stop:['roundId'],select:['roundId','index'],retry:['roundId','index'],recover:['roundId','index'],
};
const reviewOf=c=>c.manualReview??c.visualReview;
const busy=c=>c.status==='pending'||c.status==='running'||reviewOf(c)?.status==='pending';
function reviewable(c){
  const check=reviewOf(c);
  return c.status==='ready'&&(!check||check.status==='not_checked'||check.status==='uncertain'&&!check.suggestion);
}
function repairable(c){
  return c.status==='ready'&&['failed','uncertain'].includes(reviewOf(c)?.status)&&(!c.manualReview||!!c.manualReview.suggestion);
}
const errorCode=e=>/^(?:unsupported_spark_|unsupported_seedream_|seedream_|ark_|social_image_|image_|spark_|project_|ai_edit_)[a-z0-9_]{1,80}$/.test(e?.message)?
  e.message:'social_image_unconfirmed';

function profile(home){
  const connection=sparkImageConnection(home);
  if(!connection)throw Error('spark_api_disconnected');
  const {endpoint,instanceId,userId}=connection;
  return hash([endpoint,instanceId,userId]);
}

function directoryOf(projects,projectId,prior){
  const project=projects.store.active(projectId);
  try{
    const directory=realpathSync(project.workspace),info=statSync(directory);
    const expected=project.managedWorkspace?join(realpathSync(projects.store.home),'projects',projectId,'workspace'):project.workspace;
    if(project.sceneId!=='social'||project.socialBrief||directory!==expected||!info.isDirectory()||
        prior&&(prior.directory!==directory||prior.ino!==info.ino||prior.birthtimeMs!==info.birthtimeMs))unavailable();
    return {directory,ino:info.ino,birthtimeMs:info.birthtimeMs};
  }catch{unavailable();}
}

const publicFile=({id,name,width,height})=>({id,name,width,height});
function candidateView({index,status,error,file,prompt,taskId,visualReview,remoteReceipt,generationTiming}){
  const dispatch=taskId||remoteReceipt||status==='ready'?'submitted':status==='pending'?'pending':
    ['running','unknown'].includes(status)?'unconfirmed':'not_sent';
  return {index,status,error,...file&&{file:publicFile(file)},dispatch,
    ...generationTiming&&{generationTiming:{...generationTiming}},
    ...visualReview&&{visualReview:structuredClone(visualReview)},
    ...typeof prompt==='string'&&!sensitiveBrief.test(prompt)&&{prompt}};
}

function view(w){
  if(!w)return {workflow:null};
  const {projectId,revision,status}=w;
  const repaired=new Set(w.rounds.map(r=>r.repairOf).filter(Boolean));
  const rounds=w.rounds.map(r=>{
    const {id,scene,prompt,ratio,quality,count,camera,tone,style,width,height,frame,selected,createdAt}=r;
    const candidates=r.candidates.map(c=>({...candidateView(c.manualReview?{...c,visualReview:c.manualReview}:c),
      ...c.manualReview&&{manualReview:true},
      ...reviewOf(c)&&{canRepair:repairable(c)&&!repaired.has(c.operationId)}}));
    return {id,scene,prompt,ratio,quality,count,camera,tone,style,width,height,frame,selected,createdAt,order:r.order,
      ...r.generationId&&{generationId:r.generationId},
      ...Number.isInteger(r.retryIndex)&&{retryIndex:r.retryIndex},
      provider:r.provider??'spark',model:r.model??staticModels[r.provider??'spark'],allowReview:r.allowReview===true,
      ...r.referenceMode&&{referenceMode:r.referenceMode},...r.imageMode&&{imageMode:r.imageMode},
      ...r.repairOf&&{repairOf:r.repairOf},
      ...r.report&&{report:structuredClone(r.report)},
      ...(r.intent&&{intent:r.intent,textMode:r.textMode}),...(r.analysis&&{analysis:r.analysis}),refs:r.refs.map(publicFile),candidates};
  });
  return {workflow:{projectId,revision,status,rounds}};
}

function validate({prompt,scene,refs,ratio,quality,count,camera,tone,style}){
  if(typeof prompt!=='string'||!prompt.isWellFormed()||!prompt.trim()||prompt.includes('\0')||Array.from(prompt).length>socialConfig.maxPrompt||
     !Number.isInteger(scene)||scene< -1||scene>=socialScenes.length||
     !Array.isArray(refs)||refs.length>socialConfig.maxRefs||refs.some(id=>!identifier(id))||new Set(refs).size!==refs.length||
     !socialConfig.ratios.includes(ratio)||!socialConfig.qualities.includes(quality)||
     !Number.isInteger(count)||count<1||count>socialConfig.maxCount)invalid();
  for(const [key,n] of Object.entries({camera,tone,style})){
    if(!Number.isInteger(n)||n<0||n>=socialLooks[key].length)invalid();
  }
}

// Limit context to the relevant rounds in this project. Never send filenames,
// project paths, generated prompts, images or task receipts to the text model.
function historyFor(rounds,refs){
  // Follow only the selected input's lineage. A sibling output or an
  // attachment that was present in the draft never grants access to pixels.
  const ids=new Set(refs.map(f=>f.id)),related=[];
  for(let i=rounds.length-1;i>=0&&related.length<(refs.length?4:2);i--){
    const r=rounds[i];
    if(!r.candidates.some(c=>c.status==='ready'&&(!refs.length||ids.has(c.file?.id))))continue;
    related.unshift(r);
    if(refs.length&&r.intent==='edit')for(const slot of r.order??[]){
      const id=r.refs[slot]?.id;
      if(id)ids.add(id);
    }
  }
  return related.map(r=>({
    group:rounds.indexOf(r)+1,selected:r.selected==null?null:r.selected+1,
    indices:r.candidates.filter(c=>c.status==='ready').map(c=>c.index+1),
    prompt:sensitiveBrief.test(r.prompt)?'[内容省略]':r.prompt.slice(0,360).toWellFormed(),
  }));
}

function usedSeeds(w){
  const taken=new Set();
  for(const round of w.rounds)for(const item of round.candidates){
    taken.add(item.seed);
    for(const attempt of item.attempts??[])taken.add(attempt.seed);
  }
  return taken;
}
function allocate(r,index,prompt,taken){
  const key=randomUUID();
  let seed;
  if(r.order.length&&r.provider!=='ark'){
    do{seed=randomInt(1,2147483645);}while(taken.has(seed));
    taken.add(seed);
  }
  return {index,prompt,operationId:'social-'+key,requestId:'social-request-'+key,
    outputPath:'图片创作-'+key+'.png',createdAt:Date.now(),status:'pending',
    ...(seed&&{seed})};
}

// Allocation covers the entire queue. Only the executor interval for this
// candidate counts, and a later receipt lookup cannot establish its end time.
function finishGeneration(c,at=Date.now()){
  const timing=c.generationTiming;
  if(timing&&!timing.lookupOnly)timing.finishedAt??=at;
}

export function createSocialImageService({home,ops,projects,getRuntime,events,models,clientFactory,readNative,
  pipeline,plan,analyze=analyzeImageRound,identity=()=>profile(home),
  readH3Image=signal=>sparkH3Image(home,{signal}),
  execute=createSocialImageRunner({home,ops,projects,getRuntime})}){
  pipeline??=createStaticImagePipeline({home,ops,models,readNative,clientFactory,plan,analyze,
    sparkIdentity:identity,arkIdentity:()=>null,readH3Image});
  const active=new Map(),planning=new Map();
  let closed=false;
  const lookup=ops.db.prepare('SELECT body FROM records WHERE id=? AND kind=?');
  const read=(id,kind)=>JSON.parse(lookup.get(id,kind)?.body??'null');
  const load=projectId=>active.get(projectId)?.workflow??read('social-images-'+projectId,'social_image');
  function save(w){
    w.status=w.rounds.some(r=>r.candidates.some(busy))?'running':'ready';
    w.revision++;
    w.updatedAt=Date.now();
    ops.put(w);
  }
  function state(body){
    if(!identifier(body?.projectId)||Object.keys(body).some(k=>k!=='projectId'))invalid();
    if(projects.store.get(body.projectId).sceneId!=='social')unavailable();
    const {projectId}=body,job=planning.get(projectId);
    const current=view(load(projectId));
    if(job)current.planning={id:job.id,projectId,...job.retryRoundId&&{retryRoundId:job.retryRoundId},...job.progress.snapshot()};
    return current;
  }
  async function config(){
    return {...socialConfig,...await pipeline.config(),analysisTarget:pipeline.analysisTarget()};
  }
  function assertAccount(r){
    const provider=r.provider??'spark';
    if(pipeline.identity(provider)!==r.identity)
      throw Error(provider==='spark'?'spark_api_identity_changed':'image_model_changed');
  }
  function routeFor(r,body){
    // Records from before provider selection are Spark-only, even when the
    // current default changed or the historical brief names another model.
    const frozen=body.action!=='generate';
    const provider=frozen?(r.provider??'spark'):body.provider;
    if(frozen)assertAccount(r);
    if(frozen&&body.provider&&body.provider!==provider)throw Error('image_model_changed');
    const route=pipeline.bind({text:r.prompt,provider,modelRevision:body.modelRevision,modelChoice:body.modelChoice,frozen});
    // A pre-upgrade client only ever offered Spark. Never infer permission
    // to dispatch to a different provider, including after a settings change.
    if((body.provider===undefined||body.modelRevision===undefined)&&
       (route.provider!=='spark'||route.modelRevision!=='initial'||body.allowReview))throw Error('image_model_consent');
    return route;
  }
  async function checkFrame(r,signal){
    const refs=r.order.map(i=>r.refs[i]);
    if(r.size)return pipeline.verify(r,refs,signal);
    return pipeline.resolve({...r,frozen:true,refs,signal});
  }
  function fileFor(w,id){
    if(!identifier(id))invalid();
    if(!id.startsWith('file-'))return verifySocialImageUpload(projects,projects.store.active(w.projectId),id);
    for(const r of w.rounds){
      const file=r.candidates.find(c=>c.file?.id===id&&c.status==='ready')?.file;
      if(!file)continue;
      try{
        const actual=checkedMediaFile(projectPath(w.directory,file.path),30*1024*1024);
        if(actual.sha256===file.sha256&&actual.version.ino===file.ino)return file;
      }catch{/* Preserve the historical receipt, even after a file is moved. */}
      break;
    }
    throw Error('social_image_file_changed');
  }
  async function mediaBytes(body){
    const {projectId,id}=body??{};
    if(!identifier(projectId)||!identifier(id)||Object.keys(body).some(k=>!['projectId','id'].includes(k)))invalid();
    const w=load(projectId);
    if(!w)unavailable();
    directoryOf(projects,projectId,w);
    const file=fileFor(w,id);
    const {bytes,contentType}=await readProjectMediaPreview({projects,socialImage:true},{projectId,path:file.path,expectedSha256:file.sha256});
    directoryOf(projects,projectId,w);
    if(fileFor(w,id).sha256!==file.sha256)changed();
    return {bytes,contentType,name:file.name};
  }
  async function media(body){
    const {bytes,contentType,name}=await mediaBytes(body);
    return {url:'data:'+contentType+';base64,'+bytes.toString('base64'),name};
  }

  // The native workbench rejects data: navigation. Only its authenticated folder
  // picker may choose a destination. Never accept a path or image bytes from the page.
  async function saveCopy(body,pickDirectory){
    const {projectId,id,actionId}=body??{};
    if(!identifier(projectId)||!identifier(actionId)||!identifier(id)||!id.startsWith('file-')||
       Object.keys(body).some(k=>!['projectId','id','actionId'].includes(k)))invalid();
    if(!pickDirectory)throw Error('directory_picker_unavailable');
    const w=load(projectId);
    if(!w||closed)unavailable();
    directoryOf(projects,projectId,w);
    fileFor(w,id);
    const receipt={id:'social-save-'+hash(actionId),kind:'social_image_save',projectId,fileId:id};
    const prior=read(receipt.id,receipt.kind);
    if(prior){
      if(prior.projectId!==projectId||prior.fileId!==id)changed();
      if(!prior.result)throw Error('social_image_save_pending');
      return prior.result;
    }
    const selection=projects.state();
    ops.put(receipt);
    try{
      const picked=await pickDirectory('选择图片另存目录');
      let result={cancelled:true};
      if(!picked?.cancelled){
        if(closed)unavailable();
        const {bytes,name}=await mediaBytes({projectId,id});
        if(closed)unavailable();
        projects.validateExpected(selection);
        const directory=realpathSync(picked.directory);
        const temp=join(directory,'.opennova-'+randomUUID()+'.tmp');
        // A completed copy becomes visible atomically, without replacing a user file.
        const fd=openSync(temp,'wx',0o600);
        try{
          try{writeFileSync(fd,bytes);}finally{closeSync(fd);}
          for(let n=0;n<100;n++){
            const label=n?name.slice(0,-4)+' ('+n+').png':name;
            const path=join(directory,label);
            try{
              try{linkSync(temp,path);}catch(error){
                // Some removable drives do not implement hard links.
                if(!['ENOTSUP','EOPNOTSUPP','EPERM'].includes(error.code))throw error;
                copyFileSync(temp,path,constants.COPYFILE_EXCL);
              }
              result={saved:{name:label,path}};
              break;
            }catch(error){if(error.code!=='EEXIST')throw error;}
          }
        }finally{unlinkSync(temp);}
        if(!result.saved)throw Error('social_image_save_failed');
      }
      if(!closed)ops.put({...receipt,result});
      return result;
    }catch(error){
      if(!closed)ops.put({...receipt,result:{cancelled:true}});
      if(['social_image_file_changed','project_state_changed','social_image_project_unavailable'].includes(error.message))throw error;
      throw Error('social_image_save_failed');
    }
  }
  function inputs(w,r){
    return r.order.map((i,n)=>{
      const ref=r.refs[i],actual=fileFor(w,ref.id);
      if(actual.path!==ref.path||actual.sha256!==ref.sha256)throw Error('project_asset_changed');
      if(!validSparkSource(actual)||actual.bytes>(n?8:20)*1024*1024)throw Error('social_image_input_size');
      return {path:actual.path,sha256:actual.sha256};
    });
  }
  function briefFor(r,text,rounds){
    const {scene,camera,tone,style,frame,count,hint,direction}=r;
    const actual=r.order.map(i=>r.refs[i]);
    const bindings=actual.map(({id},i)=>{
      const source=rounds.find(r=>r.candidates.some(c=>c.status==='ready'&&c.file?.id===id));
      if(!source)return {picture:i+1,source:'upload'};
      const c=source.candidates.find(c=>c.file?.id===id);
      return {picture:i+1,source:'history',group:rounds.indexOf(source)+1,index:c.index+1,selected:source.selected===c.index};
    });
    return {text,scene,camera,tone,style,frame,count,hint,direction,bindings,refCount:actual.length,
      history:hint==='create'?[]:historyFor(rounds,actual)};
  }

  function prepareRound(w,body){
    validate(body);
    const {prompt,scene,ratio,quality,count,camera,tone,style,detached,referenceMode}=body;
    if(sensitiveBrief.test(prompt))invalid();
    let ids=body.refs;
    const fresh=socialFreshRequest(prompt);
    const hint=socialEditRequest(prompt)?'edit':!ids.length&&(fresh||detached)?'create':undefined;
    if(!ids.length){
      socialMentions(prompt,ids);
      const result=suggestSocialTarget(prompt,w.rounds);
      if(result&&(!detached||hint==='edit')){
        if(detached||!result.target&&!result.targets)return {needsReference:true,choices:detached?[]:result.choices};
        ids=(result.targets??[result.target]).map(item=>item.file.id);
      }
    }
    const {order,text}=socialMentions(prompt,ids,w.rounds);
    const refs=ids.map(id=>fileFor(w,id));
    if(referenceMode!==undefined&&(!order.length||!['auto','edit','reference'].includes(referenceMode)))invalid();
    const r={prompt,scene,ratio,quality,count,camera,tone,style,refs,order,hint,...referenceMode&&{referenceMode}};
    inputs(w,r);
    return {r,brief:briefFor(r,text,w.rounds)};
  }

  function prepareRepair(w,body){
    const from=w.rounds.find(item=>item.id===body.roundId);
    const item=Number.isInteger(body.index)&&from?.candidates[body.index];
    if(body.confirmed!==true||body.allowVision!==true||!item||!repairable(item)||!item.operationId||
       w.rounds.some(r=>r.repairOf===item.operationId))throw Error('image_repair_unavailable');
    assertAccount(from);
    const originalPrompt=from.originalPrompt??from.boundText??from.prompt;
    const originalCopy=from.originalCopy??from.report?.copy;
    const prompt=repairText(originalPrompt+(originalCopy?'\n指定文案：'+originalCopy:''),reviewOf(item));
    const r={prompt,originalPrompt,originalCopy,scene:-1,ratio:from.frame,quality:from.quality,
      count:1,camera:0,tone:0,style:0,refs:[fileFor(w,item.file.id)],order:[0],hint:'edit',
      repairOf:item.operationId,provider:from.provider??'spark',identity:from.identity};
    inputs(w,r);
    return {r,brief:briefFor(r,prompt,w.rounds)};
  }
  function proposalHash(r){
    return hash([r.id,r.prompt,r.refs,r.order,r.frame,r.width,r.height,r.size,r.identity,r.count,r.hint,
      r.skillVersion,r.report,r.promptGuide,...r.modelRevision?[r.provider,r.model,r.modelRevision,r.analysisBinding,
        r.allowVision,r.allowReview,r.repairOf,r.boundText,r.originalPrompt,r.originalCopy]:[],
        ...r.referenceMode?[r.referenceMode,r.imageMode]:[]]);
  }
  // Only the most recent, unexecuted analysis can authorize work. Never take
  // prompts, geometry, source IDs or a model from a confirmation request.
  function pendingRound(w,body){
    const r=w.rounds.at(-1);
    const planned=body.action==='confirmPlan';
    if(!r||r.id!==body.roundId||r.report?.state!==(planned?'planned':'failed')||r.candidates.length||
      !r.proposal||r.proposal!==proposalHash(r))changed();
    assertAccount(r);
    const rounds=w.rounds.slice(0,-1);
    inputs(w,r);
    const {order,text}=r.repairOf?{order:[0],text:r.prompt}:socialMentions(r.prompt,r.refs,rounds);
    if(hash(order)!==hash(r.order))changed();
    if(body.allowVision&&!r.refs.length)invalid();
    return {r,brief:briefFor(r,text,rounds)};
  }

  function acceptPlan(w,r,direct=false){
    const report=r.report;
    assertAccount(r);
    pipeline.assert(r);
    if(report.prompts.length!==r.count||r.candidates.length)changed();
    if(r.referenceMode&&(!['edit','reference'].includes(r.imageMode)||r.imageMode!==report.intent||
       r.imageMode!==report.imageMode||!r.allowVision||r.provider!=='spark'||
       r.referenceMode!=='auto'&&r.referenceMode!==r.imageMode))changed();
    if(w.rounds.some(round=>round.candidates.some(c=>c.status==='unknown')))throw Error('social_image_unconfirmed');
    inputs(w,r);
    const seeds=usedSeeds(w);
    r.candidates=report.prompts.map((prompt,i)=>allocate(r,i,prompt,seeds));
    Object.assign(r,{intent:report.intent,textMode:report.textMode});
    if(report.state==='planned')report.reason='';
    report.state='submitted';
    report.direct=direct;
    report.canDirect=false;
    if(direct)r.promptGuide.input='direct';
    delete r.proposal;
  }

  function recordPlan(w,{r,brief},report,retry,waitForApproval){
    if(!retry){
      Object.assign(r,{id:'round-'+randomUUID(),createdAt:Date.now(),lookVersion:2,
        selected:null,skillVersion:getRuntime().version,candidates:[]});
      w.rounds.push(r);
    }
    // A newly analysed draft has no provider receipt. An old executor
    // that framed by cropping must not start the new plan.
    if(retry&&!r.nativeVersion)r.skillVersion=getRuntime().version;
    r.direction=brief.direction;
    r.nativeVersion=1;
    // Retain bounded facts about earlier failures, never the previous prompts
    // or raw provider output in the diagnostics.
    if(retry&&r.report?.timing){
      const {code,reason,stage,timing,model}=r.report;
      report.priorFailures=[...(r.report.priorFailures??[]),{code,reason,stage,timing,model}].slice(-5);
    }
    r.report=report;
    if(r.referenceMode){
      if(report.state==='planned')r.imageMode=report.imageMode;
      else if(r.referenceMode==='auto')report.canDirect=false;
    }
    r.promptGuide={...r.provider==='ark'?{model:r.model}:h3Guide,input:report.state==='planned'?report.channel:'none'};
    if(report.state==='failed'&&report.canDirect){
      // A direct run requires a separate confirmation. If the original
      // request cannot be submitted safely, retain the analysis diagnostic.
      try{
        Object.assign(report,directImagePlan(brief));
        if(r.referenceMode){
          r.imageMode=report.imageMode=report.intent=r.referenceMode;
        }
      }
      catch{report.canDirect=false;}
    }
    if(report.state==='planned'&&!retry&&!waitForApproval)acceptPlan(w,r);
    else r.proposal=proposalHash(r);
    return r;
  }

  function commit(w,r,c,result,recoverOnly){
    const original=!r.nativeVersion&&!r.order.length&&r.width!==r.height&&r.size==='2048x2048';
    const output=original?join(dirname(c.outputPath),'.social-native-'+c.operationId+'.png'):c.outputPath;
    const width=original?2048:r.width,height=original?2048:r.height;
    const row={id:c.operationId,operationId:c.operationId,requestId:c.requestId,kind:'tool',tool:'image_generate',
      operation:'image_generate',socialImage:true,imageEdit:true,workspace:w.directory,projectId:w.projectId,
      description:'图片创作 · 第 '+(w.rounds.indexOf(r)+1)+' 轮 · 图 '+(c.index+1),
      targetPath:projectPath(w.directory,output),createdAt:c.createdAt,skillVersion:r.skillVersion};
    if(result.operationId!==c.operationId||result.requestId!==c.requestId||result.width!==width||result.height!==height||
       c.taskId&&result.taskId!==c.taskId||result.format!=='png')throw Error('social_image_invalid_receipt');
    const {artifact,file,status,phase,generation,inputs,runtime,fileValidation,visualReview,finishedAt}=result;
    if(status!=='completed'||file.path!==row.targetPath||file.projectId!==w.projectId||artifact.requestId!==c.requestId||
       artifact.sha256!==file.sha256||generation.taskId!==result.taskId||generation.provider!==(r.provider??'spark')||
       generation.model!==staticModels[r.provider??'spark']||
       r.imageMode&&generation.mode!==r.imageMode)throw Error('social_image_invalid_receipt');
    const receipt={artifact,file,status,phase,generation,inputs,runtime,fileValidation,visualReview,finishedAt,contextSelected:false};
    // Commit an unreviewed result in one step. A receipt lookup never
    // authorizes a new review or supplies evidence for a paid repair.
    if(recoverOnly)
      c.visualReview=receipt.visualReview={status:'not_checked',reason:'已取回原图，未重新发送审阅预览，请人工核对。'};
    else if(r.allowReview===true)
      c.visualReview=receipt.visualReview={status:'pending',issues:[],reason:'成图已保存，正在核对画面。'};
    const {id,name,sha256,ino}=file;
    projects.store.transaction(()=>{
      ops.put({...receipt.file,kind:'file',createdAt:c.createdAt,requestId:c.requestId});
      ops.put({...row,...receipt});
      c.file={id,name,sha256,ino,path:output,width,height,bytes:result.bytes};
      c.taskId=result.taskId;
      finishGeneration(c,finishedAt);
      c.status='ready';
      delete c.error;
      save(w);
    });
  }

  function storeReview(w,c,visualReview){
    const receipt=read(c.operationId,'tool');
    if(receipt?.projectId!==w.projectId||receipt.file?.sha256!==c.file.sha256||
        receipt.requestId!==c.requestId)throw Error('image_review_changed');
    projects.store.transaction(()=>{
      c.visualReview=visualReview;
      ops.put({...receipt,visualReview});
      save(w);
    });
  }
  function checkReviewSource(w,r,c){
    const receipt=read(c.operationId,'tool');
    if(receipt?.projectId!==w.projectId||receipt.requestId!==c.requestId||
       receipt.file?.id!==c.file.id||receipt.file.sha256!==c.file.sha256||
       receipt.file.path!==projectPath(w.directory,c.file.path)||receipt.file.ino!==c.file.ino||
       !Array.isArray(r.order)||new Set(r.order).size!==r.order.length||
       r.order.some(i=>!Number.isInteger(i)||!r.refs[i]))changed();
    // Only include the ordered sources that produced this particular image.
    // A different valid project file is not covered by this authorization.
    const sources=inputs(w,r),submitted=receipt.inputs??[];
    if(!Array.isArray(submitted)||submitted.length!==sources.length||
       sources.some(({path,sha256},i)=>submitted[i]?.path!==projectPath(w.directory,path)||
         submitted[i].sha256!==sha256))changed();
    fileFor(w,c.file.id);
  }
  async function review(job,c){
    const {workflow:w,round:r,expectedProject,controller:{signal},manual}=job;
    const verify=()=>{
      signal.throwIfAborted();
      projects.validateExpected(expectedProject);
      directoryOf(projects,w.projectId,w);
      if(manual)checkReviewSource(w,r,c);
      else{
        inputs(w,r);
        fileFor(w,c.file.id);
      }
    };
    const absolute=f=>({...f,path:projectPath(w.directory,f.path)});
    const options={route:r,signal,verify,text:r.originalPrompt??r.boundText??r.prompt,
      copy:r.originalCopy??r.report?.copy,keep:r.report?.keep,allowReview:manual?true:r.allowReview,
      allowVision:manual?manual.allowVision:r.allowVision,refs:r.order.map(i=>absolute(r.refs[i])),result:absolute(c.file)};
    return manual?pipeline.reviewOnce(options,manual.key):pipeline.review(options);
  }
  async function runReview(job){
    const {workflow:w,items:[c],controller:{signal}}=job;
    const result=await review(job,c).catch(()=>null);
    if(closed)return;
    // Preserve the original image receipt, including its historical review.
    c.manualReview=signal.aborted||!result?{status:'not_checked',reason:signal.aborted?
      '审阅已停止，已保留成图。':'项目、素材或分析模型已变化，请核对后重新审阅。'}:result;
    save(w);
    events?.publish('delivery.updated',{projectId:w.projectId});
  }
  async function run(job){
    const {workflow:w,round:r,items,controller:{signal}}=job;
    const assertCurrent=()=>{
      signal.throwIfAborted();
      directoryOf(projects,w.projectId,w);
      assertAccount(r);
    };
    for(const c of items){
      if(signal.aborted)break;
      let started=false;
      const recoverOnly=c.status==='running';
      try{
        assertCurrent();
        if(!recoverOnly){
          if(c!==items[0])await checkFrame(r,signal);
          assertCurrent();
          pipeline.assert(r);
          projects.validateExpected(job.expectedProject);
        }
        const refs=inputs(w,r);
        if(!recoverOnly)c.generationTiming={startedAt:Date.now()};
        c.status='running';
        delete c.error;
        save(w); // A crash beyond this point can only resume the same operation.
        started=true;
        const result=await execute({project:projects.store.active(w.projectId),directory:w.directory,
          operationId:c.operationId,requestId:c.requestId,taskId:c.taskId,prompt:c.prompt,refs,provider:r.provider,
          imageMode:r.imageMode,
          size:r.size,width:r.width,height:r.height,seed:c.seed,outputPath:c.outputPath,
          recoverOnly,signal,nativeVersion:r.nativeVersion??0,skillVersion:r.skillVersion,assertCurrent,
          onProgress:({taskId})=>{
            if(signal.aborted||!taskId||taskId===c.taskId)return;
            if(c.taskId)throw Error('social_image_invalid_receipt');
            c.taskId=taskId;
            save(w);
          }});
        assertCurrent();
        commit(w,r,c,result,recoverOnly);
      }catch(error){
        if(closed)return; // Leave in-flight operations for receipt-only recovery.
        finishGeneration(c);
        delete c.file;
        c.taskId??=error?.taskId;
        if(error?.remoteReceipt)c.remoteReceipt=error.remoteReceipt;
        c.status=!started&&!recoverOnly||error?.definitive===true?'failed':'unknown';
        c.error=signal.aborted?'social_image_wait_stopped':errorCode(error);
        save(w);
        // Never dispatch further operations after an uncertain submission or a lost permission.
        if(c.status==='unknown'||!started||r.provider==='ark'||c.error.startsWith('spark_api_'))break;
        continue;
      }
      // The published receipt is final. Review failure, cancellation or loss
      // of access must never turn it back into a generation retry.
      events?.publish('delivery.updated',{projectId:w.projectId});
      if(c.visualReview?.status!=='pending')continue;
      const verdict=await review(job,c).catch(()=>uncertainReview());
      if(closed)return;
      storeReview(w,c,signal.aborted?uncertainReview('审阅已停止，已保留成图，请人工核对。'):verdict);
    }
    if(!closed){
      for(const c of items){
        if(!busy(c))continue;
        c.status=c.status==='pending'?'cancelled':'unknown';
        if(c.status==='unknown')c.error='social_image_wait_stopped';
      }
      save(w);
      events?.publish('delivery.updated',{projectId:w.projectId});
    }
  }
  function launch(w,r,items,expectedProject,manual){
    const job={workflow:w,round:r,items,manual,expectedProject:structuredClone(expectedProject),controller:new AbortController()};
    active.set(w.projectId,job);
    job.done=Promise.resolve().then(()=>manual?runReview(job):run(job)).finally(()=>active.delete(w.projectId));
    // On a database write failure the last committed operation is still the recovery key.
    job.done.catch(()=>{});
  }
  // Do not reserve generation work until the plan is ready and all original guards
  // have been checked again. Duplicate clicks share only the exact same request.
  function activeModel(){
    try{return models?.activeRef()??null;}catch{return null;}
  }
  function sourceKey(r,brief){
    return hash([r.order.map(i=>r.refs[i]),brief.text,brief.bindings,brief.history]);
  }
  // Stored proposals or failed candidates may predate a deployment change.
  // Re-enter the normal revision and identity checks after the capability read.
  function authorize(body,w,receipt,r){
    const {projectId}=w,controller=new AbortController(),progress=imageAnalysisProgress();
    const route=routeFor(r,body);
    const guard={id:body.actionId,receipt,controller,progress,route};
    const request=structuredClone(body);
    progress.update('正在核对原生画幅');
    guard.done=Promise.resolve().then(async()=>{
      await checkFrame({...r,...route},controller.signal);
      controller.signal.throwIfAborted();
      if(!r.nativeVersion)throw Error('social_image_legacy_size');
      return action(request,{guard});
    }).finally(()=>planning.delete(projectId));
    planning.set(projectId,guard);
    return guard.done;
  }
  function planRound(body,w,receipt,{r,brief}){
    const {projectId}=w,controller=new AbortController();
    const route=routeFor(r,body);
    Object.assign(r,route);
    const providerRef=activeModel();
    const progress=imageAnalysisProgress();
    const guard={receipt,controller,progress,id:body.actionId,route,directory:w.directory,ino:w.ino,birthtimeMs:w.birthtimeMs,
      retryRoundId:body.action==='reanalyze'?r.id:undefined,
      sources:sourceKey(r,brief),provider:hash(providerRef)};
    const request=structuredClone(body);
    brief.direction??=((w.rounds.at(-1)?.direction??randomInt(socialDirectionCount))+2)%socialDirectionCount;
    const verify=()=>{
      if(closed||!guard.cancelled)controller.signal.throwIfAborted();
      projects.validateExpected(request.expectedProject);
      directoryOf(projects,projectId,w);
      inputs(w,r);
      assertAccount(r);
      pipeline.assert(route,r.order.length>0||request.allowReview===true);
      if(hash(activeModel())!==guard.provider)changed();
    };
    const previews=async signal=>{
      const images=[];
      for(const i of r.order){
        signal.throwIfAborted();
        const file=r.refs[i];
        const source=await readProjectMediaPreview({projects,socialImage:true},
          {projectId,path:file.path,expectedSha256:file.sha256});
        signal.throwIfAborted();
        try{
          images.push({bytes:await imagePreview(source,signal,{white:!!r.referenceMode}),mime:'image/jpeg'});
        }catch(error){
          signal.throwIfAborted();
          if(error.message==='unsupported_spark_reference_transparency')throw error;
          return;
        }
      }
      return images;
    };
    guard.done=Promise.resolve().then(async()=>{
      verify();
      progress.update('正在核对原生画幅');
      const geometry=await checkFrame(r,controller.signal);
      verify();
      Object.assign(brief,{frame:geometry.frame,executionModel:route.model,provider:route.provider});
      let report;
      try{
        report=await pipeline.plan({text:brief.text,brief,route:geometry,repair:!!r.repairOf,signal:controller.signal,progress,verify,
          refs:r.order.map(i=>r.refs[i]),allowVision:request.allowVision===true,previews});
      }catch(error){
        if(closed||!guard.cancelled&&error?.name!=='TimeoutError')throw error;
        if(!guard.cancelled)report=interruptedAnalysis(brief,providerRef,'timeout',progress);
      }
      if(!guard.cancelled&&report.state==='planned'&&body.action!=='reanalyze'){
        verify();
        progress.update('正在复核原生画幅');
        try{await checkFrame({...r,...geometry,imageMode:report.imageMode},controller.signal);}
        catch{
          // Never rerun a completed analysis or substitute another canvas.
          report.reason='当前无法使用已选画幅，尚未生成。请恢复服务后确认方案，或重新编辑并选择其他画幅。';
          guard.waitForApproval=true;
        }
      }
      if(guard.cancelled)report=interruptedAnalysis(brief,providerRef,'cancelled',progress);
      verify();
      return action(request,{guard,report,geometry,direction:brief.direction});
    }).finally(()=>planning.delete(projectId));
    planning.set(projectId,guard);
    return guard.done;
  }
  function action(body,planned){
    if(closed)unavailable();
    const {action,actionId,expectedProject,revision,roundId,index}=body??{};
    if(action==='cancelAnalysis'){
      const {planningId,projectId}=body;
      if(!identifier(planningId)||!identifier(projectId)||
        Object.keys(body).some(k=>!['action','planningId','projectId'].includes(k)))invalid();
      const job=planning.get(projectId);
      if(!job||job.id!==planningId)changed();
      job.cancelled=true;
      job.controller.abort();
      return {cancelled:true};
    }
    const scoped=['generate','repair','reanalyze','retry','confirmPlan','direct'].includes(action);
    const authorization=['provider','modelRevision','allowReview'];
    if(scoped)authorization.push('analysisKey');
    // Keep this optional field out of older fingerprints and all frozen actions.
    if(action==='generate')authorization.push('modelChoice');
    if((body?.provider!==undefined&&!['spark','ark'].includes(body.provider))||
       (body?.modelChoice!==undefined&&!['spark','ark'].includes(body.modelChoice))||
       (body?.modelRevision!==undefined&&!identifier(body.modelRevision))||
       (body?.analysisKey!==undefined&&(typeof body.analysisKey!=='string'||!/^[a-f0-9]{64}$/.test(body.analysisKey)))||
       (body?.allowReview!==undefined&&typeof body.allowReview!=='boolean'))invalid();
    if(!Object.hasOwn(actions,action)||!identifier(actionId)||!identifier(expectedProject?.projectId)||
       !Number.isSafeInteger(revision)||revision<0||
       Object.keys(body).some(k=>!(action==='generate'&&k==='detached'&&body.detached===true)&&
         !(scoped&&authorization.includes(k))&&!(action==='generate'&&k==='referenceMode')&&
         !(k==='allowVision'&&body.allowVision===true&&(action==='review'||action==='repair'||action==='reanalyze'||action==='generate'&&body.refs?.length))&&
         !['action','actionId','expectedProject','revision',...actions[action]].includes(k)))invalid();
    const {projectId,focus}=projects.validateExpected(expectedProject);
    if(focus!=='work')throw Error('project_state_changed');
    const current=load(projectId),binding=directoryOf(projects,projectId,current);
    const receipt={id:'social-action-'+hash(actionId),kind:'social_image_action',projectId,
      // Keep old request fingerprints valid across upgrades.
      fingerprint:hash([projectId,action,revision,...actions[action].map(key=>body[key]),...(body.detached?[true]:[]),
        ...(body.allowVision?['vision']:[]),...authorization.filter(k=>Object.hasOwn(body,k)).map(k=>[k,body[k]]),
        ...body.referenceMode!==undefined?[['referenceMode',body.referenceMode]]:[]])};
    const prior=read(receipt.id,receipt.kind);
    if(prior){
      if(receipt.fingerprint!==prior.fingerprint||!current)changed();
      return view(current);
    }
    const w=current??{id:'social-images-'+projectId,kind:'social_image',projectId,...binding,revision:0,rounds:[]};
    if(w.revision!==revision)changed();
    const job=active.get(projectId);
    if(job&&!['stop','select'].includes(action))throw Error('social_image_busy');
    const waiting=planning.get(projectId);
    if(waiting&&!planned){
      if(receipt.id!==waiting.receipt.id)throw Error('social_image_planning');
      if(receipt.fingerprint!==waiting.receipt.fingerprint)changed();
      return waiting.done;
    }
    if(scoped&&(body.analysisKey!==undefined||body.allowVision||body.allowReview)){
      const target=pipeline.analysisTarget();
      // The older composer could not grant Flash access to images. Do not
      // upgrade an unbound permission when resuming an old client or draft.
      if((body.analysisKey!==undefined||target.vision&&target.provider==='deepseek')&&
         body.analysisKey!==target.key)throw Error('image_model_changed');
    }
    let items,r,manual;
    if(action==='generate'||action==='reanalyze'||action==='repair'){
      const retry=action==='reanalyze';
      const prepared=retry?pendingRound(w,body):action==='repair'?prepareRepair(w,body):prepareRound(w,body);
      if(prepared.needsReference)return {...view(current),...prepared};
      if(!planned)return planRound(body,w,receipt,prepared);
      const {guard,report,direction}=planned;
      if(guard!==waiting||guard.directory!==binding.directory||guard.ino!==binding.ino||
        guard.birthtimeMs!==binding.birthtimeMs||sourceKey(prepared.r,prepared.brief)!==guard.sources)changed();
      assertAccount(guard.route);
      pipeline.assert(guard.route);
      if(report.needsReference){
        const choices=suggestSocialTarget(prepared.brief.text,w.rounds,true)?.choices??[];
        return {...view(current),needsReference:true,choices};
      }
      Object.assign(prepared.r,planned.geometry,{boundText:prepared.brief.text,allowReview:body.allowReview===true,allowVision:body.allowVision===true});
      prepared.brief.frame=planned.geometry.frame;
      prepared.brief.direction=direction;
      r=recordPlan(w,prepared,report,retry,guard.waitForApproval);
      if(r.candidates.length)items=r.candidates;
    }else if(action==='confirmPlan'||action==='direct'){
      const pending=pendingRound(w,body);
      r=pending.r;
      if(action==='direct'&&(body.confirmed!==true||!r.report.canDirect))invalid();
      if(!r.repairOf&&ambiguousSocialSources(pending.brief.text,r.order.length))invalid();
      if(!planned)return authorize(body,w,receipt,r);
      if(planned.guard!==waiting)changed();
      Object.assign(r,planned.guard.route,{allowReview:body.allowReview===true});
      acceptPlan(w,r,action==='direct');
      items=r.candidates;
    }else{
      r=w.rounds.find(item=>item.id===roundId);
      if(!r)invalid();
      const c=Number.isInteger(index)&&index>=0?r.candidates[index]:undefined;
      if(action==='review'){
        if(!c||!reviewable(c)||c.index!==index||!c.file||c.file.id!==body.fileId||
           body.confirmed!==true||body.allowReview!==true||!body.analysisKey||
           (r.order?.length>0)!==(body.allowVision===true))invalid();
        const target=pipeline.analysisTarget();
        if(!target.vision||target.key!==body.analysisKey)throw Error('image_model_changed');
        checkReviewSource(w,r,c);
        manual={key:target.key,allowVision:body.allowVision===true};
        c.manualReview={status:'pending',model:target.model,reason:'正在核对这张成图。'};
        items=[c];
      }else if(action==='stop'){
        if(!job||job.round!==r)changed();
        for(const item of job.items){
          if(item.status==='pending')item.status='cancelled';
          if(item.status==='running'){
            finishGeneration(item);
            item.generationTiming={...item.generationTiming,stopped:true};
          }
        }
      }else if(action==='select'){
        if(index!==null){
          if(c?.status!=='ready')invalid();
          fileFor(w,c.file.id);
        }
        r.selected=index;
      }else{
        if(!c||(action==='retry'?!['failed','cancelled'].includes(c.status):c.status!=='unknown'))invalid();
        assertAccount(r);
        inputs(w,r);
        if(action==='retry'){
          if(!planned)return authorize(body,w,receipt,r);
          if(planned.guard!==waiting)changed();
          pipeline.assert(planned.guard.route);
          Object.assign(r,planned.guard.route,{allowReview:body.allowReview===true});
          const {attempts=[],...old}=c;
          const next=allocate(r,index,c.prompt,usedSeeds(w));
          next.attempts=[...attempts,old];
          r.candidates[index]=next;
          r.retryIndex=index;
          items=[next];
        }else{
          c.generationTiming={lookupOnly:true};
          c.status='running';
          items=[c];
        }
      }
    }
    // Join the client's send and receive timestamps even when a poll beats
    // the action response. A lookup never starts another generation.
    if(items&&!manual&&action!=='recover'){
      if(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(actionId))r.generationId=actionId;
      else delete r.generationId;
    }
    projects.store.transaction(()=>{save(w);ops.put(receipt);});
    if(action==='stop')job.controller.abort();
    if(items)launch(w,r,items,expectedProject,manual);
    return view(w);
  }
  function recover(){
    const rows=ops.db.prepare("SELECT body FROM records WHERE kind='social_image' AND json_extract(body,'$.status')='running'").all();
    for(const row of rows){
      const w=JSON.parse(row.body);
      if(active.has(w.projectId))continue;
      for(const r of w.rounds){
        for(const c of r.candidates){
          if(c.status==='pending')c.status='cancelled';
          if(c.status==='running')c.generationTiming={lookupOnly:true};
          if(c.manualReview?.status==='pending')
            c.manualReview={status:'not_checked',reason:'上次审阅中断，已保留成图，未重新发送预览。'};
          if(c.status==='ready'&&c.visualReview?.status==='pending')
            storeReview(w,c,uncertainReview('上次审阅中断，已保留成图，请人工核对。'));
        }
      }
      save(w);
      const r=w.rounds.find(r=>r.candidates.some(busy));
      if(r)launch(w,r,r.candidates.filter(busy));
    }
  }
  const idle=async()=>{
    await Promise.allSettled([...planning.values()].map(job=>job.done));
    await Promise.all([...active.values()].map(job=>job.done));
  };
  return {action:body=>action(body),state,media,saveCopy,config,recover,idle,async close(){
    closed=true;
    for(const job of planning.values())job.controller.abort();
    for(const job of active.values())job.controller.abort();
    await Promise.allSettled([...planning.values()].map(job=>job.done));
    await Promise.allSettled([...active.values()].map(job=>job.done));
  }};
}

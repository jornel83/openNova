/** Project-owned image rounds. Only the interactive workbench can authorize a new operation. */
import {createHash,randomInt,randomUUID} from 'node:crypto';
import {closeSync,constants,copyFileSync,linkSync,openSync,realpathSync,statSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {validSparkSource} from '../images/ai-edit-spec.mjs';
import {checkedMediaFile,projectPath} from '../images/generator.mjs';
import {sparkImageConnection} from '../images/spark-api.mjs';
import {createSocialImageRunner} from '../images/social-image-runner.mjs';
import {socialConfig,socialFrame,socialMentions,socialLooks,socialScenes} from '../images/social-image-spec.mjs';
import {readProjectMediaPreview,verifySocialImageUpload} from './assets.mjs';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const identifier=value=>typeof value==='string'&&/^[\w-]{1,128}$/.test(value);
const invalid=()=>{throw Error('social_image_invalid');};
const changed=()=>{throw Error('social_image_changed');};
const unavailable=()=>{throw Error('social_image_project_unavailable');};
const actions={
  generate:['prompt','scene','refs','ratio','quality','count','camera','tone','style'],
  stop:['roundId'],select:['roundId','index'],retry:['roundId','index'],recover:['roundId','index'],
};
const busy=c=>c.status==='pending'||c.status==='running';
const errorCode=e=>/^(?:social_image_|image_|spark_|project_|ai_edit_)[a-z0-9_]{1,80}$/.test(e?.message)?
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
function view(w){
  if(!w)return {workflow:null};
  const {projectId,revision,status}=w;
  const rounds=w.rounds.map(r=>{
    const {id,scene,prompt,ratio,quality,count,camera,tone,style,width,height,frame,selected,createdAt}=r;
    const candidates=r.candidates.map(({index,status,error,file})=>({
      index,status,error,...file&&{file:publicFile(file)},
    }));
    return {id,scene,prompt,ratio,quality,count,camera,tone,style,width,height,frame,selected,createdAt,
      refs:r.refs.map(publicFile),candidates};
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

// The create endpoint has no seed parameter. Pin a distinct art direction per candidate
// while keeping the user text intact. For edits, also pin a separate Spark seed.
const directions=['均衡构图，突出主体轮廓','前后景分层，留出呼吸感','以自然光影引导视线','以线条或透视组织画面',
  '突出材质和局部细节','运用疏密对比与留白','以丰富的明暗层次表现空间','强调主体和背景的色彩对比'];
function instructions(r,text,direction){
  const looks=[r.camera&&socialLooks.camera[r.camera],r.tone&&socialLooks.tone[r.tone],r.style&&socialLooks.style[r.style]].filter(Boolean);
  return [
    text,
    r.scene>=0&&'创作用途为'+socialScenes[r.scene]+'。',
    looks.length&&'画面风格为'+looks.join('、')+'。',
    '在符合以上要求的前提下，'+direction+'。只呈现用户要求的画面文字，逐字保留指定文案。',
    '成品比例为 '+r.frame+'。主体、文字和重要细节放在画面中央的成品安全区内，四周留出可裁切的背景。',
  ].filter(Boolean).join('\n');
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
  if(r.order.length){
    do{seed=randomInt(1,2147483645);}while(taken.has(seed));
    taken.add(seed);
  }
  return {index,prompt,operationId:'social-'+key,requestId:'social-request-'+key,
    outputPath:'图片创作-'+key+'.png',createdAt:Date.now(),status:'pending',
    ...(seed&&{seed})};
}

export function createSocialImageService({home,ops,projects,getRuntime,events,identity=()=>profile(home),
  execute=createSocialImageRunner({home,ops,projects,getRuntime})}){
  const active=new Map();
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
    return view(load(body.projectId));
  }
  function config(){
    let configured=false;
    try{configured=!!identity();}catch{/* The editor and previous results are usable offline. */}
    return {...socialConfig,configured};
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
  function newRound(w,body){
    validate(body);
    const {prompt,scene,ratio,quality,count,camera,tone,style}=body;
    const {order,text}=socialMentions(prompt,body.refs);
    const refs=body.refs.map(id=>fileFor(w,id));
    const r={id:'round-'+randomUUID(),createdAt:Date.now(),prompt,scene,ratio,quality,count,camera,tone,style,
      refs,order,...socialFrame(body,refs[order[0]]),lookVersion:1,provider:'spark',selected:null};
    inputs(w,r);
    r.identity=identity();
    r.skillVersion=getRuntime().version;
    r.direction=((w.rounds.at(-1)?.direction??randomInt(directions.length))+2)%directions.length;
    const seeds=usedSeeds(w);
    r.candidates=Array.from({length:count},(_,i)=>allocate(r,i,instructions(r,text,directions[(r.direction+i)%directions.length]),seeds));
    return r;
  }
  function commit(w,r,c,result){
    const row={id:c.operationId,operationId:c.operationId,requestId:c.requestId,kind:'tool',tool:'image_generate',
      operation:'image_generate',socialImage:true,workspace:w.directory,projectId:w.projectId,
      description:'图片创作 · 第 '+(w.rounds.indexOf(r)+1)+' 轮 · 图 '+(c.index+1),
      targetPath:projectPath(w.directory,c.outputPath),createdAt:c.createdAt,skillVersion:r.skillVersion};
    if(result.operationId!==c.operationId||result.requestId!==c.requestId||result.width!==r.width||result.height!==r.height||
       c.taskId&&result.taskId!==c.taskId||result.format!=='png')throw Error('social_image_invalid_receipt');
    const {artifact,file,status,phase,generation,inputs,runtime,fileValidation,visualReview,finishedAt}=result;
    if(status!=='completed'||file.path!==row.targetPath||file.projectId!==w.projectId||artifact.requestId!==c.requestId||
       artifact.sha256!==file.sha256||generation.taskId!==result.taskId)throw Error('social_image_invalid_receipt');
    const receipt={artifact,file,status,phase,generation,inputs,runtime,fileValidation,visualReview,finishedAt,contextSelected:false};
    const {id,name,sha256,ino}=file;
    projects.store.transaction(()=>{
      ops.put({...receipt.file,kind:'file',createdAt:c.createdAt,requestId:c.requestId});
      ops.put({...row,...receipt});
      c.file={id,name,sha256,ino,path:c.outputPath,width:r.width,height:r.height,bytes:result.bytes};
      c.taskId=result.taskId;
      c.status='ready';
      delete c.error;
      save(w);
    });
  }

  async function run(job){
    const {workflow:w,round:r,items,controller:{signal}}=job;
    const assertCurrent=()=>{
      signal.throwIfAborted();
      directoryOf(projects,w.projectId,w);
      if(identity()!==r.identity)throw Error('spark_api_identity_changed');
    };
    for(const c of items){
      if(signal.aborted)break;
      let started=false;
      const recoverOnly=c.status==='running';
      try{
        assertCurrent();
        const refs=inputs(w,r);
        c.status='running';
        delete c.error;
        save(w); // A crash beyond this point can only resume the same operation.
        started=true;
        const result=await execute({project:projects.store.active(w.projectId),directory:w.directory,
          operationId:c.operationId,requestId:c.requestId,taskId:c.taskId,prompt:c.prompt,refs,
          size:r.size,width:r.width,height:r.height,seed:c.seed,outputPath:c.outputPath,
          recoverOnly,signal,skillVersion:r.skillVersion,assertCurrent,
          onProgress:({taskId})=>{
            if(signal.aborted||!taskId||taskId===c.taskId)return;
            if(c.taskId)throw Error('social_image_invalid_receipt');
            c.taskId=taskId;
            save(w);
          }});
        assertCurrent();
        commit(w,r,c,result);
      }catch(error){
        if(closed)return; // Leave in-flight operations for receipt-only recovery.
        delete c.file;
        c.taskId??=error?.taskId;
        c.status=!started&&!recoverOnly||error?.definitive===true?'failed':'unknown';
        c.error=signal.aborted?'social_image_wait_stopped':errorCode(error);
        save(w);
        // Never dispatch further operations after an uncertain submission or a lost permission.
        if(c.status==='unknown'||!started||c.error.startsWith('spark_api_'))break;
      }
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
  function launch(w,r,items){
    const job={workflow:w,round:r,items,controller:new AbortController()};
    active.set(w.projectId,job);
    job.done=Promise.resolve().then(()=>run(job)).finally(()=>active.delete(w.projectId));
    // On a database write failure the last committed operation is still the recovery key.
    job.done.catch(()=>{});
  }
  function action(body){
    if(closed)unavailable();
    const {action,actionId,expectedProject,revision,roundId,index}=body??{};
    if(!Object.hasOwn(actions,action)||!identifier(actionId)||!identifier(expectedProject?.projectId)||
       !Number.isSafeInteger(revision)||revision<0||
       Object.keys(body).some(k=>!['action','actionId','expectedProject','revision',...actions[action]].includes(k)))invalid();
    const {projectId,focus}=projects.validateExpected(expectedProject);
    if(focus!=='work')throw Error('project_state_changed');
    const current=load(projectId),binding=directoryOf(projects,projectId,current);
    const receipt={id:'social-action-'+hash(actionId),kind:'social_image_action',projectId,
      fingerprint:hash([projectId,action,revision,...actions[action].map(key=>body[key])])};
    const prior=read(receipt.id,receipt.kind);
    if(prior){
      if(receipt.fingerprint!==prior.fingerprint||!current)changed();
      return view(current);
    }
    const w=current??{id:'social-images-'+projectId,kind:'social_image',projectId,...binding,revision:0,rounds:[]};
    if(w.revision!==revision)changed();
    const job=active.get(projectId);
    if(job&&!['stop','select'].includes(action))throw Error('social_image_busy');
    let items,r;
    if(action==='generate'){
      r=newRound(w,body);
      w.rounds.push(r);
      items=r.candidates;
    }else{
      r=w.rounds.find(item=>item.id===roundId);
      if(!r)invalid();
      const c=Number.isInteger(index)&&index>=0?r.candidates[index]:undefined;
      if(action==='stop'){
        if(!job||job.round!==r)changed();
        for(const item of job.items)if(item.status==='pending')item.status='cancelled';
      }else if(action==='select'){
        if(index!==null){
          if(c?.status!=='ready')invalid();
          fileFor(w,c.file.id);
        }
        r.selected=index;
      }else{
        if(!c||(action==='retry'?!['failed','cancelled'].includes(c.status):c.status!=='unknown'))invalid();
        if(r.identity!==identity())throw Error('spark_api_identity_changed');
        inputs(w,r);
        if(action==='retry'){
          const {attempts=[],...old}=c;
          const next=allocate(r,index,c.prompt,usedSeeds(w));
          next.attempts=[...attempts,old];
          r.candidates[index]=next;
          items=[next];
        }else{
          c.status='running';
          items=[c];
        }
      }
    }
    projects.store.transaction(()=>{save(w);ops.put(receipt);});
    if(action==='stop')job.controller.abort();
    if(items)launch(w,r,items);
    return view(w);
  }
  function recover(){
    const rows=ops.db.prepare("SELECT body FROM records WHERE kind='social_image' AND json_extract(body,'$.status')='running'").all();
    for(const row of rows){
      const w=JSON.parse(row.body);
      if(active.has(w.projectId))continue;
      for(const r of w.rounds){
        for(const c of r.candidates)if(c.status==='pending')c.status='cancelled';
      }
      save(w);
      const r=w.rounds.find(r=>r.candidates.some(busy));
      if(r)launch(w,r,r.candidates.filter(busy));
    }
  }
  const idle=()=>Promise.all([...active.values()].map(job=>job.done));
  return {action,state,media,saveCopy,config,recover,idle,async close(){
    closed=true;
    for(const job of active.values())job.controller.abort();
    await Promise.allSettled([...active.values()].map(job=>job.done));
  }};
}

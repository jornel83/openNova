/** Versioned photo edits in ordinary film projects. No generation in state reads. */
import {createHash,randomInt,randomUUID} from 'node:crypto';
import {allocateCandidate,branchOf,inputOf,loadInputs,newProjectBinding,promptFor,readArtifact} from '../images/ai-edit-files.mjs';
import {createAiEditRunner,failCandidate} from '../images/ai-edit-runner.mjs';
import {aiRatios,aiQualities,sparkSpec,canSubmitSparkFrame} from '../images/ai-edit-spec.mjs';
import {sparkH3Image} from '../images/spark-api.mjs';
import {assertImageDirectory,restoreImageDirectory} from '../images/image-directory.mjs';
import {preflightMinimaxEdit} from '../images/minimax-edit.mjs';
import {minimaxCredentials} from '../images/ark-credentials.mjs';
import {beautyActions,beautyRound,readPortrait,startReading} from './beauty.mjs';
import {beautyCapabilities,beautySize} from '../images/beauty-size.mjs';

const invalid=()=>{throw Error('ai_edit_invalid');};
const changed=()=>{throw Error('ai_edit_changed');};
const id=value=>typeof value==='string'&&/^[a-zA-Z0-9_-]{1,160}$/.test(value);
const digest=body=>createHash('sha256').update(JSON.stringify(body)).digest('hex');
const allowed={
  generate:['base','refs','source','brief','ratio','quality','count','provider','allowGeneration'],
  finalize:['version','index'],open:['version','index'],retry:['version','index','allowGeneration'],recover:['version','index'],
};
const portraitActions={...allowed,...beautyActions};

function view(w){
  if(!w)return {workflow:null};
  const {projectId,directory,revision,status,final}=w;
  const rounds=w.rounds.map(r=>{
    const {version,brief,ratio,quality,count,provider,source,createdAt,original,base,refs}=r;
    const candidates=r.candidates.map(c=>({
      index:c.index,status:c.status,reason:c.reason,canRecover:c.canRecover,
      ...(c.status==='ready'?inputOf(c):{}),
    }));
    return {version,brief,ratio,quality,count,provider,source,createdAt,original,base,refs,candidates,
      ...(r.plan&&{plan:r.plan,fromVersion:r.fromVersion})};
  });
  return {workflow:{projectId,directory,revision,status,final,rounds,...w.beauty,
    ...(w.beauty && beautyCapabilities(w.beauty.base))}};
}

function newRound(w,body,split){
  const {provider='spark',ratio,quality,count,refs}=body;
  const brief=typeof body.brief==='string'&&body.brief.trim();
  if(!brief||Array.from(brief).length>1000||!['cloud','spark'].includes(provider)||
    !aiRatios.includes(ratio)||!aiQualities.includes(quality)||!Number.isInteger(count)||count<1||count>4||
    !Array.isArray(refs)||refs.length>15||new Set(refs.map(r=>r?.number)).size!==refs.length||
    refs.some(ref=>!Number.isSafeInteger(ref?.number)||ref.number<2||ref.number>16))invalid();
  const {source,parent}=branchOf(w,body.source,body.base,split);
  // Never persist arbitrary fields supplied by the browser.
  const base=inputOf(body.base??{});
  const round={provider,ratio,quality,count,version:w.rounds.length+1,brief,base,source,
    original:parent?.original??base,refs:refs.map(ref=>({...inputOf(ref),number:ref.number})),
    createdAt:Date.now(),receipts:[],candidates:[]};
  return Object.assign(round,promptFor(w,round,parent));
}

// Reserve a contiguous range before dispatch. Older tasks used 42 through 45.
// Failed attempts still own their seeds, even after a slot has been replaced.
function freshSparkSeed(w,count){
  const used=new Set([42,43,44,45]);
  for(const r of w.rounds){
    if(r.sparkSeed===undefined)continue;
    for(const c of r.candidates){
      used.add(r.sparkSeed+c.index);
      if(c.sparkSeed!==undefined)used.add(c.sparkSeed);
      for(const attempt of c.attempts??[])used.add(attempt.seed);
    }
  }
  for(;;){
    const seed=randomInt(1,2147483645); // Exclusive upper bound leaves room for three more slots.
    if(!Array.from({length:count},(_,i)=>seed+i).some(value=>used.has(value)))return seed;
  }
}

// Store the exact request instructions in the round. Reconnecting to an
// existing operation must never rebuild a prompt from newer defaults.
function frameSparkEdit(r,frame){
  const prompt=[
    'The person in <Picture 1> is <Subject 1>.',
    r.prompt,
    r.plan?'保持原照中人物的大小、位置与五官对齐。':'保留底图画幅和完整构图，保持人物比例自然。',
  ].join('\n');
  // A series varies only the seed. Keep per-slot prompts for standalone retries.
  const alternatives=r.plan
    ? ['','严格遵守已确认的方案和程度。','各部位均按确认的程度处理。','保持各项调整的既定程度。']
    : ['','采用自然柔和的过渡处理细节。','让细节与环境光线自然融合。','以细腻的真实材质呈现细节。'];
  r.sparkFrame=frame;
  r.sparkPrompts=alternatives.slice(0,r.count).map(note=>note?prompt+'\n'+note:prompt);
  if(r.sparkPrompts.some(text=>text.length>32000))throw Error('ai_edit_spark_unsupported');
}

export function createAiEditService(deps){
  const {ops,projects,events,imageEdit,home,getRuntime}=deps;
  const readH3Image=deps.readH3Image??sparkH3Image;
  const credentials=deps.credentials??minimaxCredentials(home);
  const db=ops.db,active=new Map(),busy=new Set(),controller=new AbortController(),{signal}=controller;
  const execute=createAiEditRunner(deps);
  db.exec(`CREATE TABLE IF NOT EXISTS opennova_ai_edit(project_id TEXT PRIMARY KEY,body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS opennova_ai_edit_action(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,fingerprint TEXT NOT NULL)`);
  const loadStmt=db.prepare('SELECT body FROM opennova_ai_edit WHERE project_id=?');
  const set=db.prepare('INSERT INTO opennova_ai_edit VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET body=excluded.body');
  const prior=db.prepare('SELECT * FROM opennova_ai_edit_action WHERE id=?');
  const register=db.prepare('INSERT INTO opennova_ai_edit_action VALUES (?,?,?)');
  const load=projectId=>JSON.parse(loadStmt.get(projectId)?.body||'null');
  function persist(w){
    w.revision++;
    set.run(w.projectId,JSON.stringify(w));
  }
  function state({projectId},beauty=false){
    if(!id(projectId))invalid();
    const w=load(projectId);
    if(Boolean(w?.beauty)!==beauty)return view(null);
    if(w&&projects.store.get(projectId).workspace!==w.directory)changed();
    return view(w);
  }
  function schedule(w,params){
    const run=Promise.resolve().then(async()=>{
      const reading=w.batch.kind==='analyze';
      try{
        if(!params&&!reading)restoreImageDirectory(projects,w);
        if(reading)await readPortrait(deps,w,params,signal);
        else await execute(w,params,()=>persist(w),signal);
      }
      catch(error){
        if(signal.aborted)return;
        if(reading)Object.assign(w.beauty,{analysis:'failed',reason:error.message==='image_edit_source_changed'
          ?'原照已变化，请更换原照。':'原照读取失败，请检查图片和项目目录后重试。'});
        else for(const c of w.rounds[w.batch.version-1].candidates){
          if(['pending','running'].includes(c.status))failCandidate(c,c.status==='pending'||error.definitive===true,error.message);
        }
      }
      if(signal.aborted)return;
      delete w.batch;
      w.status='ready';persist(w);
      events?.publish('delivery.updated',{projectId:w.projectId});
    }).finally(()=>active.delete(w.projectId));
    active.set(w.projectId,run);
  }
  function recover(){
    const rows=db.prepare("SELECT body FROM opennova_ai_edit WHERE json_extract(body,'$.status')='running'").all();
    for(const {body} of rows){
      const w=JSON.parse(body);
      if(!active.has(w.projectId))schedule(w,null);
    }
  }
  async function prepare(w,r,split,count){
    const apiKey=r.provider==='cloud'?credentials.read():null;
    if(r.provider==='cloud'&&!apiKey)throw Error('ai_edit_key_required');
    const images=await loadInputs(projects,w,r,split,signal);
    const capabilities=r.provider==='spark'?await readH3Image(home,{signal}):null;
    if(r.plan){
      const size=beautySize(r.base,r.provider,capabilities);
      if(!r.candidates.length||r.provider==='cloud')r.size=size;
      else if(!size||!r.sparkFrame)throw Error('beauty_size_unsupported');
      if(!r.size)throw Error('beauty_size_unsupported');
    }
    if(r.provider==='cloud'){
      try{preflightMinimaxEdit({images,prompt:r.prompt,ratio:r.ratio,quality:r.quality,size:r.size,count});}
      catch(error){
        if(Number.isInteger(error.index))throw Error('ai_edit_dimensions_'+(error.index?r.refs[error.index-1].number:1));
        throw error;
      }
      if(credentials.read()!==apiKey)throw Error('ai_edit_changed');
    }else{
      if(images[0].bytes.length>20*1024*1024||Math.min(r.base.width,r.base.height)<=14||
         r.base.width*r.base.height>36000000||r.prompt.length>32000)throw Error('ai_edit_spark_unsupported');
      if(!r.candidates.length){
        const [width,height]=r.plan?r.size.split('x').map(Number):[];
        const frame=r.plan?{size:r.size,width,height}:sparkSpec(r,capabilities);
        if(!frame)throw Error('ai_edit_spark_unsupported');
        frameSparkEdit(r,frame);
      }
      // Existing tasks use their original request for lookup only. A retry is
      // a new dispatch and requires an exact, still-supported frozen envelope.
      if(!canSubmitSparkFrame(r,capabilities))throw Error('ai_edit_spark_unsupported');
      r.skillVersion??=getRuntime?.()?.version;
    }
    return r.provider==='cloud'?{images,apiKey}:{};
  }
  async function action(body,documents,beauty=false){
    const {expectedProject,actionId,action,index,version}=body;
    const commands=beauty?portraitActions:allowed;
    if(!id(actionId)||!expectedProject||typeof action!=='string'||!Object.hasOwn(commands,action)||
       Object.keys(body).some(k=>!['actionId','action','expectedProject','revision',...commands[action]].includes(k)))invalid();
    const selected=projects.validateExpected(expectedProject);
    if(selected.focus!=='work')throw Error('project_state_changed');
    const {projectId}=selected;
    const signature=digest({...body,expectedProject:projectId,...(beauty&&{workflow:'beauty'})});
    const old=prior.get(actionId);
    if(old){
      if(old.project_id!==projectId||old.fingerprint!==signature)changed();
      return state({projectId},beauty);
    }
    if(active.has(projectId)||busy.has(projectId))throw Error('ai_edit_busy');
    const saved=load(projectId);
    const w=saved??newProjectBinding(projects,projectId);
    if(action==='analyze'){
      if(w.revision!==0)changed();
    }else if(Boolean(w.beauty)!==beauty)changed();
    if(w.revision!==body.revision||w.status==='running')changed();
    if(saved)restoreImageDirectory(projects,w);
    const isGenerate=action==='generate',isRetry=action==='retry';
    if((isGenerate||isRetry)&&body.allowGeneration!==true)throw Error('ai_edit_consent');
    busy.add(projectId);
    try{
      const split=imageEdit?.state({projectId},{forEdit:isGenerate||isRetry}).workflow;
      let r,indices,params;
      if(beauty&&split)changed();
      if(action==='analyze'||action==='reanalyze'){
        params=startReading(deps,w,body);
      }else if(isGenerate){
        r=beauty?beautyRound(w,body):newRound(w,body,split);
        params=await prepare(w,r,split,r.count);
        r.candidates=Array.from({length:r.count},(_,i)=>allocateCandidate(w,r,i));
        if(!beauty&&r.provider==='spark')r.sparkSeed=freshSparkSeed(w,r.count);
        if(r.provider==='spark'&&r.sparkFrame&&r.count>1){
          // Persist the shared reservation in the same transaction as the user action.
          // A later retry may replace even the first candidate with a new operation.
          const taskId='h3-image-'+randomUUID().replaceAll('-','');
          const leaderOperationId=r.candidates[0].operationId;
          for(const c of r.candidates)c.sparkSeries={taskId,leaderOperationId,count:r.count,index:c.index};
        }
        indices=r.candidates.map(c=>c.index);
        w.rounds.push(r);
      }else{
        if(!Number.isInteger(version)||!Number.isInteger(index)||index<0)invalid();
        r=w.rounds[version-1];
        const c=r?.candidates[index];
        if(!c)invalid();
        if(action==='open'||action==='finalize'){
          if(c.status!=='ready')invalid();
          if(beauty&&action==='finalize')readArtifact(w,w.beauty.base);
          const file=readArtifact(w,c);
          if(action==='open'){
            const result=await documents.open({id:'ai-open-'+digest(actionId),path:file.path},{
              selectContext:false,reveal:true,deliveryVersion:JSON.stringify([projectId,c.operationId,c.sha256])});
            if(result.status!=='dispatched')throw Error(result.error||'open_failed');
            return {ok:true};
          }
          w.final={version,index};
        }else if(isRetry){
          if(c.status!=='failed')invalid();
          params=await prepare(w,r,split,1);
          const replacement=allocateCandidate(w,r,index);
          const attempt={operationId:c.operationId,requestId:c.requestId,reason:c.reason};
          // Only an explicit retry creates a new request. Use today's verified
          // executor for this slot, never change old siblings' recovery snapshots.
          if(r.provider==='spark'&&getRuntime)replacement.skillVersion=getRuntime().version;
          if(r.sparkSeed!==undefined){
            attempt.seed=c.sparkSeed??r.sparkSeed+index;
            replacement.sparkSeed=freshSparkSeed(w,1);
          }
          replacement.attempts=[...(c.attempts??[]),attempt];
          r.candidates[index]=replacement;
          indices=[index];
        }else{
          if(!c.canRecover||c.status!=='unknown')invalid();
          c.status='running';delete c.reason;
          indices=[index];
        }
      }
      signal.throwIfAborted();
      projects.validateExpected(expectedProject);
      assertImageDirectory(projects,w);
      if(split&&imageEdit.state({projectId}).workflow.revision!==split.revision)changed();
      if(indices){
        w.status='running';
        w.batch={version:r.version,indices};
        if(params){
          const requestId='ai-'+randomUUID();
          for(const i of indices)Object.assign(r.candidates[i],{requestId,createdAt:Date.now(),...(r.provider==='spark'&&{nativeH3:true})});
        }
      }
      projects.store.transaction(()=>{
        register.run(actionId,projectId,signature);
        persist(w);
      });
      if(w.batch)schedule(w,params);
      return view(w);
    }finally{busy.delete(projectId);}
  }
  return {state,action,beautyState:body=>state(body,true),beautyAction:(body,docs)=>action(body,docs,true),
    recover,async config(body){
      if(body?.action!=='h3')return credentials.control(body);
      if(Object.keys(body).length!==1)invalid();
      return {h3Image:await readH3Image(home,{signal})};
    },async idle(){await Promise.all(active.values());},
    async close(){controller.abort();await Promise.allSettled(active.values());}};
}

import React,{useEffect,useMemo,useRef,useState,useSyncExternalStore} from 'react';
import {api,useWorkbenchRead} from './workbench-data.mjs';
import {Icon} from './icons.jsx';
import {SocialBack} from './social-back.jsx';
import {formStore} from './ai-edit-studio.jsx';
import {validSparkSource} from '../images/ai-edit-spec.mjs';
import {localAsset} from './ai-edit-draft.mjs';
import {composerCanvas,historySuggestion,imageSession,insertImageMention,invalidDraft,maxRefs,imageRoute,nativeSelection,newDraft,suggestedPrompt,restoredDraft,reviewing,running,
  submitImageAction,useExample,withHistoryImage} from './social-image-draft.mjs';
import {Composer,Inspiration} from './social-image-composer.jsx';
import {AnalysisProgress,Generating,GenerationSummary} from './social-image-analysis.jsx';
import {imageDelivery,startDelivery} from './social-image-delivery.mjs';
import {ImagePreview,ImageRound,message} from './social-image-results.jsx';

const initial=(mode,projectId)=>({form:newDraft(mode),session:imageSession(projectId),status:'',error:'',notice:'',screen:null,choices:null,planning:null,sending:null,settled:null});
const homes={write:formStore(initial('write')),cover:formStore(initial('cover'))};
// Keep only the dispatch coordinates while the newly created project opens.
let opening;

export function SocialImageStudio({mode='write',selectProject,onCreated}){
  return <Studio key={mode} mode={mode} store={homes[mode]} selectProject={selectProject} onCreated={onCreated}/>;
}

export function SocialImageProject({projectId,drafts,read,selectProject,onChange,onBack}){
  const key=JSON.stringify([projectId,'social-image']);
  const store=useMemo(()=>drafts?.get(key)||formStore(initial(null,projectId)),[drafts,key,projectId]);
  useEffect(()=>{drafts?.set(key,store);},[drafts,key,store]);
  const handoff=opening?.projectId===projectId?opening:null;
  useEffect(()=>{
    if(handoff&&(!read.loading||read.value)&&opening===handoff)opening=null;
  },[handoff,read.loading,read.value]);
  if(read.loading&&!read.value)return <p role="status" className="wb-page">
    {handoff?<Generating startedAt={handoff.startedAt}/>:'正在读取图片创作记录…'}
  </p>;
  if((read.error&&!read.value)||(read.value?.workflow&&read.value.workflow.projectId!==projectId)){
    return <div className="wb-page" role="alert">暂时无法读取当前项目的图片记录。
      <button className="wb-btn-secondary" onClick={read.reload}>重新读取</button>
    </div>;
  }
  return <Studio key={projectId} {...{projectId,read,store,selectProject,onChange,onBack}}/>;
}

function Studio({mode,store,projectId,read,selectProject,onCreated,onChange,onBack}){
  const {update,get}=store;
  const {form:draft,session,status,error,notice,screen,choices,planning:pending,sending,settled}=useSyncExternalStore(store.subscribe,get);
  const [receipt,setReceipt]=useState(null),[preview,setPreview]=useState(null),[drag,setDrag]=useState(false);
  const [samples,setSamples]=useState(null),[sampleFailure,setSampleFailure]=useState(false),[retrySamples,reloadSamples]=useState(0);
  const mounted=useRef(false),idea=useRef(null),flow=useRef(null);
  const config=useWorkbenchRead('social-image-config',{},30000);
  const previous=useRef(null);
  const routeFor=(prompt,frozen,choice)=>{
    const current=imageRoute(config.value,prompt,frozen,choice);
    // On transport failure the read hook retains settings for display.
    // Never let the retained capabilities enable a new request.
    return config.error||config.loading?{...current,caps:null,error:'image_model_unavailable',
      connection:config.loading?'loading':'unknown'}:current;
  };
  const route=routeFor(draft.prompt,null,draft.modelChoice);
  const settings=config.value;
  const choicesForModel=['spark','ark'].map(provider=>{
    const item=routeFor('',provider);
    const configured=settings?.providersConfigured?.[provider]??(settings?.available?.[provider]===true||
      provider==='spark'&&!!settings?.sparkError&&settings.sparkError!=='spark_api_disconnected');
    return {...item,configured};
  });
  useEffect(()=>{
    if(route.caps)previous.current=route;
    else if(previous.current?.modelRevision!==route.modelRevision)previous.current=null;
  },[config.value,config.error,route.provider]);
  // Existing projects already poll the workbench. A new creation has no
  // project page until its first request finishes, so follow it here.
  const creation=useWorkbenchRead(!projectId&&pending?'social-image-state':null,{projectId:pending?.projectId},2000);
  const progress=read||creation;
  const remote=progress.value?.planning;
  const polled=read?.value?.workflow;
  const workflow=receipt&&(!polled||receipt.revision>polled.revision)?receipt:polled;
  const rounds=(workflow?.rounds||[]).map(round=>round.candidates?round:{...round,candidates:[]});
  const activeId=pending?.id??sending?.id;
  const stage=remote?.id&&remote.projectId===session.projectId&&remote.id!==settled&&(!activeId||activeId===remote.id)
    ?remote:pending;
  const delivery=sending??imageDelivery(session.projectId,stage?.id);
  const accepted=delivery&&rounds.some(r=>r.generationId===delivery.id);
  // The existing state read can overtake the action, including on the
  // creation page before the project view takes over fetching result files.
  const creating=!projectId&&sending&&creation.value?.workflow?.projectId===session.projectId&&
    creation.value.workflow.rounds.find(r=>r.generationId===sending.id);
  const planning=accepted||creating?null:stage;
  const revision=workflow?.revision||0;
  const suggestion=historySuggestion(draft,rounds,choices);
  const target=suggestion?.target||suggestion?.targets?.[0];
  const bound=target?withHistoryImage(draft,target.file):draft;
  const resolved=suggestion?.targets?.length?{...bound,refs:suggestion.targets.map(item=>item.file),originalId:undefined}:bound;
  const canvas=composerCanvas(resolved,route,rounds,previous.current);
  const needsReference=!!suggestion&&!target;
  const live=rounds.find(r=>r.candidates.some(running));
  const uncertain=rounds.some(r=>r.candidates.some(c=>c.status==='unknown'));
  const busy=!!status||!!planning;
  const intro=screen==='intro'&&!accepted||!rounds.length;
  const enlarged=preview&&rounds.find(r=>r.id===preview.id);
  const active=()=>mounted.current;
  const focus=()=>requestAnimationFrame(()=>idea.current?.focus());
  const change=form=>update({form,error:'',notice:'',
    choices:form.prompt===draft.prompt&&!form.refs.length&&form.detached===draft.detached?choices:null});
  const choose=index=>{change(useExample(draft,index));focus();};
  const history=()=>update({screen:'history'});
  const fresh=()=>{change({...newDraft(),detached:true});update({screen:'intro'});focus();};
  const open=(id,index)=>setPreview({id,index});
  useEffect(()=>{
    mounted.current=true;
    window.addEventListener('opennova.image-settings.changed',config.reload);
    return ()=>{mounted.current=false;window.removeEventListener('opennova.image-settings.changed',config.reload);};
  },[]);
  useEffect(()=>{
    let ignore=false;
    setSampleFailure(false);
    import('./social-image-thumbnails.mjs').then(data=>{
      if(!ignore)setSamples(data.default);
    },()=>{if(!ignore)setSampleFailure(true);});
    return ()=>{ignore=true;};
  },[retrySamples]);
  useEffect(()=>{
    if(!flow.current)return;
    if(intro)flow.current.scrollTop=0;
    else if(rounds.length>1)flow.current.querySelector('.si-round:last-child')?.scrollIntoView?.({block:'start'});
  },[intro,rounds.length]);

  async function addFiles(files,at=null){
    if(!files.length||get().status||planning)return;
    if(files.length+resolved.refs.length>maxRefs){update({error:'最多可添加 4 张参考图，请减少图片后再试。'});return;}
    update({status:'正在读取参考图…',error:'',notice:''});
    try{
      const additions=[];
      for(const file of files){
        // Use the browser's decoded, EXIF-oriented dimensions, never the
        // thumbnail's layout box or the JPEG header before rotation.
        const image=await localAsset(file,true);
        if(!active())return;
        if(!validSparkSource(image))throw Error(message('social_image_input_size'));
        additions.push(image);
      }
      const refs=[...resolved.refs,...additions];
      const prompt=at!==null?insertImageMention(resolved,at,resolved.refs.length+1).prompt:
        resolved.prompt.trim()?resolved.prompt:suggestedPrompt({...resolved,refs},route.caps,rounds);
      change({...resolved,prompt,refs});
      if(active())focus();
    }catch(e){update({error:e.message});}
    finally{update({status:''});}
  }

  function useReference(round,file){
    setPreview(null);
    const chosen=route.caps?.reference?.length?draft.chosen:{quality:draft.chosen?.quality,count:draft.chosen?.count,
      sparkQuality:draft.chosen?.sparkQuality,arkQuality:draft.chosen?.arkQuality};
    const source=suggestion?draft:{...newDraft(),chosen,modelChoice:draft.modelChoice,
      ...chosen?.count&&{count:draft.count},
      ...chosen?.ratio&&{ratio:chosen.ratio},...chosen?.quality&&{quality:chosen.quality},
      ...chosen?.referenceMode&&{referenceMode:chosen.referenceMode}};
    const next=withHistoryImage(source,file);
    change(suggestion?next:{...next,prompt:suggestedPrompt(next,route.caps,rounds)});
    if(!suggestion)update({notice:'已放入参考图，可直接修改描述。'});
    focus();
  }

  async function run(fields=null,repeat=null){
    if(get().status||planning||read?.error)return;
    if(!fields&&!repeat&&(needsReference||!canvas.supported))return;
    const generation=fields?null:repeat?restoredDraft(repeat):resolved;
    if(generation&&(invalidDraft(generation,rounds)||live||uncertain))return;
    const source=fields&&rounds.find(r=>r.id===fields.roundId);
    const selectedRoute=source?routeFor('',source.provider||'spark'):repeat?routeFor(generation.prompt,null,generation.modelChoice):route;
    if(!selectedRoute.caps&&!['select','stop','recover','review'].includes(fields?.action)){
      update({error:message(selectedRoute.error)});return;
    }
    const requested=generation&&(repeat?nativeSelection(generation,selectedRoute.caps,rounds):canvas).size;
    if(generation&&!requested){
      if(repeat)update({error:'这组图片的原尺寸当前不可用，请点「重新编辑」选择原生画幅。'});
      return;
    }
    if(['reanalyze','confirmPlan','direct'].includes(fields?.action)){
      if(fields.roundId!==rounds.at(-1)?.id||live||uncertain&&fields.action!=='reanalyze')return;
    }
    if(fields?.action==='retry'&&live)return;
    if(fields?.action==='review'&&(live||config.error||!settings?.analysisTarget?.vision||
      fields.analysisKey!==settings.analysisTarget.key))return;
    if(fields?.action==='repair'&&(live||uncertain))return;
    // Freeze the exact target before sending. If the reply is lost, a new
    // result arriving through polling must not change the retry payload.
    if(!fields&&!repeat&&target)change(generation);
    update({status:'正在核对项目…',error:'',notice:''});
    try{
      const next=await submitImageAction({api,session,revision,draft:generation,fields,active,rounds,requested,route:selectedRoute,
        planning:planning=>update({planning}),
        sending:(id,actionId)=>update({sending:startDelivery(id,actionId)}),
        selectProject:(id,state)=>selectProject(id,state,onChange),progress:status=>update({status})});
      if(!next)return;
      if(get().planning||get().sending)update({settled:(get().planning??get().sending).id});
      if(next.needsReference){
        if(fields?.action==='reanalyze')update({notice:'需要明确图片来源。请重新编辑本轮要求并添加图片。'});
        else if(repeat)update({notice:'请先用这组图片中的一张作为参考，再提交修改要求。'});
        else update({choices:next.choices});
        return;
      }
      if(!projectId){
        const current=get().sending;
        if(active())opening=current&&next.rounds.some(r=>r.generationId===current.id)?current:null;
        update(initial(mode));
        if(active())onCreated(next.projectId);
        return;
      }
      if(generation)update({screen:'history',...(get().form===generation?{form:newDraft(),choices:null}:{})});
      if(!active())return;
      setReceipt(next);
      if(fields?.action==='stop'){
        const round=next.rounds.find(r=>r.id===fields.roundId);
        update({notice:live?.candidates.some(c=>c.manualReview&&reviewing(c))?'已请求停止审阅，成图保留。':
          live?.candidates.some(reviewing)?'已请求停止审阅，本轮未提交的图片将取消，已出图保留。':
          round?.candidates.some(c=>c.status==='unknown'||c.status==='running')
          ?'已停止等待，任务仍可能在运行。请按原任务取回结果。':'已取消排队，已完成的图片仍可查看。'});
      }
      read.reload();
      onChange?.();
    }catch(e){
      const code=e.code||e.message;
      const changed=code==='social_image_changed'||code==='project_state_changed';
      if(active()&&['unsupported_spark_image_size','spark_image_capabilities_unavailable','spark_api_disconnected',
          'spark_api_image_not_granted','spark_api_identity_changed','spark_api_unauthorized','spark_api_forbidden',
          'image_model_changed','image_model_unavailable','unsupported_seedream_size'].includes(code))config.reload();
      if(code==='social_image_recheck'||projectId&&get().sending)update({screen:'history'});
      update({error:code==='image_model_changed'&&fields?.action==='review'?'分析模型或设置已更改，请重新核对审阅授权。':
        code==='social_image_recheck'?'上次操作后记录已更新，本次未重复提交。请先核对结果。':changed?'项目已更新，请刷新后核对当前结果，再决定是否继续。':
        message(e,'操作未收到确认，请核对项目记录。再次提交相同请求会沿用原操作编号。')});
      if(active())read?.reload();
    }finally{update({status:'',planning:null,sending:null});}
  }

  const context={projectId,revision,busy:busy||!!read?.error,offline:!!read?.error,routeFor,composerProvider:route.provider,live,uncertain,open,run,useReference,
    analysisTarget:config.error?null:settings?.analysisTarget,
    retryRoundId:planning?.retryRoundId??pending?.retryRoundId,
    edit:round=>{change(restoredDraft(round));focus();}};
  const hasFiles=e=>Array.from(e.dataTransfer.types).includes('Files');
  return <section className={'si-studio'+(drag?' si-drag':'')} aria-label="图片创作"
    onPaste={e=>{
      if(!preview&&e.clipboardData.files.length){e.preventDefault();void addFiles([...e.clipboardData.files]);}
    }}
    onDragOver={e=>{if(hasFiles(e)){e.preventDefault();if(!preview)setDrag(true);}}}
    onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget))setDrag(false);}}
    onDrop={e=>{
      e.preventDefault();setDrag(false);
      if(!preview)void addFiles([...e.dataTransfer.files]);
    }}>
    {!projectId&&<div className="si-wrap si-back"><SocialBack busy={busy}/></div>}
    <div className="si-flow" ref={flow}>
      {intro?<Inspiration {...{draft,samples,choose,history,busy,onBack}} count={rounds.length}/>:
        <div className="si-results si-wrap">
          <div className="si-links">
            <button className="si-small" onClick={()=>update({screen:'intro'})}><Icon name="back"/>创作灵感</button>
            {onBack&&<button className="si-small" onClick={onBack}>项目对话</button>}
            <button className="si-small" disabled={busy} onClick={fresh}><Icon name="plus"/>新建图片</button>
          </div>
          <div>{rounds.map((round,i)=><ImageRound key={round.id} round={round} group={i+1} latest={i===rounds.length-1} context={context}/>)}</div>
        </div>}
    </div>
    {sampleFailure&&<div className="si-info" role="alert">示例图读取失败。
      <button onClick={()=>reloadSamples(n=>n+1)}>重新载入</button></div>}
    {planning&&<AnalysisProgress key={planning.id} planning={planning} delivery={delivery} reload={progress.reload} offline={!!progress.error}/>}
    {sending&&!planning&&!accepted&&<div className="si-info si-progress" role="status">
      {creating?<GenerationSummary items={creating.candidates} offline={!!progress.error} delivery={sending}/>:
        <Generating startedAt={sending.startedAt}/>}
    </div>}
    {read?.error?<div role="alert" className="si-info si-error">记录未同步，暂时显示上次读取的内容。
      <button onClick={read.reload}>刷新</button></div>:
      error?<div role="alert" className="si-info si-error">{error}
        {read&&<button onClick={()=>{update({error:''});read.reload();}}>刷新</button>}
        {!projectId&&session.projectId&&<button onClick={()=>onCreated(session.projectId)}>查看项目</button>}
      </div>:
      !planning&&!sending&&(status||notice||uncertain)&&<div className="si-info" role="status">
        {status||notice||'有图片尚未收到确认，请先取回原任务结果。'}
        {!status&&intro&&rounds.length>0&&<button onClick={history}>查看结果</button>}
        {!status&&notice&&<button aria-label="关闭提示" onClick={()=>update({notice:''})}><Icon name="close"/></button>}
      </div>}
    <Composer {...{projectId,draft,resolved,suggestion,rounds,change,choose,addFiles,samples,idea,busy,canvas,route}}
      models={choicesForModel} defaultModel={settings?.provider}
      reload={config.loading?null:config.reload} submit={()=>run()}
      pick={({group,file})=>useReference(rounds[group-1],file)}
      reconnect={()=>{update({form:{...draft,detached:false},choices:null});focus();}}
      stop={live&&!read?.error?()=>run({action:'stop',roundId:live.id}):null}
      stopLabel={live?.candidates.some(reviewing)?'停止本轮审阅':live?.candidates.some(c=>c.status==='running')?'停止等待':'取消排队'}
      blocked={uncertain||!!read?.error||needsReference||!canvas.supported}/>
    {enlarged&&<ImagePreview round={enlarged} index={preview.index} context={context} error={read?.error||error}
      close={()=>setPreview(null)} jump={index=>open(preview.id,index)}/>}
  </section>;
}

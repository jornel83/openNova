import React,{useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {api} from './workbench-data.mjs';
import {sparkErrors} from '../spark-messages.mjs';
import {videoEditScope} from './short-video-discussion.mjs';
import {Btn,Dialog,Steps,explain,upload,Media,MediaSource,ResearchImageNotice} from './short-video-shared.jsx';
import {VisualBadge,VisualResult} from './short-video-visual.jsx';
import {ShortVideoStudio} from './short-video-brief.jsx';
import {Research,ResearchTasks,Directions,Board} from './short-video-planning.jsx';
import {Looks} from './short-video-looks.jsx';
import {Timings,estimate,videoApproval} from './short-video-production.jsx';
import './short-video-studio.css';

export {ShortVideoStudio};
const labels={visualReview:'AI 视觉审阅',inspect:'复核对白与画面',insertFile:'载入补充素材',pickups:'补拍画面',frames:'生成分镜首帧',research:'调研选题与素材',directions:'生成三个创意方向',storyboard:'编写剧本与分镜',looks:'生成参考图',
  candidate:'生成新图预览',shots:'制作镜头',edit:'分析剪辑要求',compose:'合成审阅版'};
const views={research:Research,directions:Directions,board:Board,looks:Looks,shots:Board};

function HeldReference({w,act,hold}){
  const {image,index,visualReview}=hold;
  const [loaded,mark]=useState(false);
  return <div className="sv-stack">
    <div className="sv-row"><strong>第 {index+1} 镜 · 参考画面</strong><VisualBadge review={visualReview}/></div>
    <MediaSource w={w} id={image}>{({url,fail})=>
      <div className="sv-full"><img src={url} alt={'第 '+(index+1)+' 镜参考画面'} onLoad={()=>mark(true)}
        onError={()=>{mark(false);fail();}}/></div>}</MediaSource>
    <VisualResult review={visualReview}/>
    <p>请核对参考画面，确认后仍需单独点击继续制作。本次确认不会提交生成。</p>
    <div className="sv-row">
      <Btn onClick={()=>act('dismiss')}>放弃本次处理</Btn>
      <Btn primary disabled={!loaded} onClick={()=>act('releaseFrame',{image,confirmed:true})}>我已核对，确认可用</Btn>
    </div>
  </div>;
}

export function Progress({w,act}){
  const {job:j,status}=w;
  const [now,clock]=useState(Date.now());
  const live=status==='running';
  const refreshing=j.kind==='research'&&!!j.refreshResearch;
  const plan=j.kind==='research'?j.researchPlan:null;
  const hasTasks=!!plan?.tasks?.length;
  const title=refreshing?'重新调研':labels[j.kind];
  useEffect(()=>{
    if(!live)return;
    const timer=setInterval(()=>clock(Date.now()),1000);
    return()=>clearInterval(timer);
  },[live]);
  const elapsed=Math.max(0,Math.floor(((live?now:w.updatedAt)-j.startedAt)/1000));
  const locked=(status==='unconfirmed'||j.reason==='seedance_submit_unconfirmed')&&!j.hasReceipt;
  const reason={
    bailian_credentials_unavailable:'请先配置阿里云百炼密钥。',happywan_credentials:'请核对百炼账户和原任务凭据。',
    video_credentials_unavailable:'请先配置火山方舟的 Seedance 视频生成密钥。',
    seedance_credentials:'请核对火山方舟账户和原任务凭据。',
    seedance_first_frame:'首帧方向或画幅与项目不一致。请返回修改，换用与项目画幅一致的首帧。',
    seedance_reference_rejected:'火山方舟未接受这份参考素材。请返回修改并替换参考图或首帧。',
    seedance_submit_unconfirmed:'无法确认 Seedance 任务是否已提交。请先核对火山方舟的任务记录，避免重复计费。',
    spark_frame_size:'当前 Spark 不支持该画幅或参考图尺寸。请使用与项目比例相同的首图，并核对参考图。',
    spark_frame_result:'Spark 返回尺寸或采样画布不符。已保留原任务，未裁切或重新提交。',
    spark_image_capabilities_unavailable:'无法核对 Spark 图片生成能力，请检查连接和服务版本。',
    spark_veda_oom:'Spark 可用显存不足，请释放显存后重试。',spark_image_output_empty:'本次出图为空，请检查图片模型。',
  }[j.reason]??(Object.hasOwn(sparkErrors,j.reason)?sparkErrors[j.reason]:undefined);
  const failedModel=j.seedance&&!j.cloud?'Seedance 生成失败，请检查火山方舟配置和服务状态。':
    j.cloud&&!j.seedance?'HappyWan 生成失败，请检查百炼配置和服务状态。':'';
  const paid=['looks','candidate','shots','compose','frames','pickups'].includes(j.kind);
  const inspect=j.kind==='inspect';
  const needsVision=inspect&&j.visual;
  const blocked=needsVision&&(!w.visualModel||!w.visualModelKey);
  const resume=inspect?{allowAnalysis:true,visual:j.visual}:j.researchImages&&w.visualModel?{allowAnalysis:true}:
    j.kind==='research'?{}:{allowGeneration:true,...videoApproval(j)};
  const checkFrame=['short_video_frame_text','short_video_frame_unknown'].includes(w.error)&&!j.hasReceipt;
  const hold=status==='failed'&&!j.hasReceipt&&j.frameHold;
  return <div className="sv-card sv-stack sv-progress" role="status">
    <div className="sv-row"><h2 className="sv-grow">{title}</h2>
      <span className="sv-tag">{{running:'进行中',paused:'已暂停',failed:'未完成',unconfirmed:'待核对'}[status]}</span></div>
    {!j.cloud&&!j.seedance&&['shots','pickups'].includes(j.kind)&&j.total>j.position&&estimate(w,j.total-j.position)&&<small>剩余 {j.total-j.position} 项{estimate(w,j.total-j.position)}</small>}
    {j.label&&j.label!==title&&j.label!==labels[j.kind]&&<p>{j.label}</p>}
    {j.kind==='visualReview'&&<small>{live?'审阅中，正在检查选定素材。':'请返回后重新选择需要审阅的素材。'}只审阅，不生成素材。</small>}
    {live&&refreshing&&<small>如已分析参考视频，将沿用结果，无需重新取帧。</small>}
    {live&&j.kind==='research'&&!refreshing&&j.canSkipVideo&&<div className="sv-tip sv-row">
      <span className="sv-grow">请保持 Chrome 的视频标签页可见。如需登录或验证，请在该页完成。也可以跳过视频，继续文字调研。</span>
      <Btn onClick={()=>act('skipVideo')}>跳过视频观察</Btn>
    </div>}
    <ResearchTasks plan={plan} status={status}/>
    {['shots','pickups','frames'].includes(j.kind)&&w.board?.shots&&<div className="sv-clips">
      {w.board.shots.map((s,i)=>{
        const id=j.kind==='frames'?s.keyframe?.image:j.kind==='pickups'?s.insert?.media:s.media;
        return id&&w.assets?.[id]?<div key={id+'-'+i}><Media w={w} id={id} alt={s.title}/><small>{i+1} · {s.title}</small></div>:null;
      })}
    </div>}
    {j.kind==='shots'&&w.board?.shots&&<details><summary>镜头进度</summary>
      {w.board.shots.map((s,i)=><div className="sv-row" key={i}>
        <span className="sv-grow">{i+1} · {s.title}</span><small>{s.seconds} 秒</small>
        <small>{s.media?'已完成':i===j.current?live?'进行中':'待继续':'等待中'}</small>
      </div>)}</details>}
    {['frames','shots','pickups'].includes(j.kind)&&<Timings w={w}/>}
    {!hasTasks&&(live||j.total>0)&&<progress max={j.total||1} value={j.total?j.position:undefined}/>}
    <small>{!hasTasks&&j.total>0?'已完成 '+j.position+' / '+j.total+' · ':''}已用 {Math.floor(elapsed/60)} 分 {elapsed%60} 秒
      {j.hasReceipt?' · 已记录生成回执':''}</small>
    {!hold&&(w.error||reason)&&<div className="sv-warning">{reason||(failedModel&&w.error==='short_video_media_failed'?failedModel:explain(w.error))}</div>}
    {hold?<HeldReference key={hold.image} w={w} act={act} hold={hold}/>:
      live?<div className="sv-row"><small className="sv-grow">进度随项目保存，可离开此页。</small>
      {j.kind==='visualReview'&&<Btn disabled={j.stop} onClick={()=>act('pause')}>{j.stop?'正在停止审阅':'停止审阅'}</Btn>}
      {['looks','shots','frames','pickups','inspect'].includes(j.kind)&&<Btn disabled={j.stop} onClick={()=>act('pause')}>{j.stop?'等待当前项完成':'完成当前项后暂停'}</Btn>}</div>:
      <div className="sv-stack">
        {j.researchImages&&<ResearchImageNotice model={w.visualModel}/>}
        {needsVision&&<small>{blocked?'当前模型不支持视觉审阅。请切换到支持看图的模型后再继续。':
          <>继续后将把未完成镜头的抽帧拼图和分镜说明发给 {w.visualModel}，可能使用云端服务并计费。</>}</small>}
        {inspect&&j.asr&&!blocked&&<small>继续后将把未完成镜头的音频发给已配置的豆包语音识别服务，可能计费。</small>}
        {!locked&&j.cloud&&<small>继续时，如有未提交的 HappyWan 镜头，将向阿里云百炼发送参考图和提示词，可能计费。</small>}
        {!locked&&j.seedance&&<small>继续时，如有未提交的 Seedance 2.5 镜头，将向火山方舟发送参考图和提示词，可能计费。</small>}
        <small>{checkFrame?'当前首帧已保留。返回后点选首帧，可重新审阅或人工确认，已锁定的图片无需解锁。':refreshing?'原调研结果已保留，可返回查看或重新尝试。':locked?'请核对生成任务和回执，系统已阻止重复提交。':j.hasReceipt?'先续取原任务，不会重新提交已完成的镜头。':
          paid?'继续将执行剩余任务。失败镜头可能需要重新生成首帧。':'输入已保存，可以重试或返回修改。'}</small>
        <div className="sv-row">{!locked&&(status==='failed'||status==='paused'&&j.canDismiss)&&<Btn primary={checkFrame} onClick={()=>act('dismiss')}>{checkFrame?'返回复核首帧':refreshing?'返回原调研结果':'返回修改'}</Btn>}
          {!locked&&j.kind!=='visualReview'&&w.error!=='short_video_repair_receipt'&&!checkFrame&&<Btn primary disabled={blocked} onClick={()=>act('resume',resume)}>
            {j.hasReceipt||w.error==='short_video_music_paused'?'续取原任务':paid?'确认继续':'重新尝试'}</Btn>}</div>
      </div>}
  </div>;
}

// The full-screen planning pages and inline project conversation share one
// action contract. Ignore stale polls while a newer revision is already known.
export function useShortVideoActions({read,selectProject,onChange}){
  const incoming=read.value?.workflow;
  const [saved,remember]=useState(null);
  const w=saved?.projectId===incoming?.projectId&&saved?.revision>incoming?.revision?saved:incoming;
  const [error,warn]=useState(''),[waiting,wait]=useState(false);
  const active=useRef(null);
  const {reload}=read;
  // A selection is a write. Invalidate the previous page synchronously, even
  // if another project is mounted while the projects request is in flight.
  useLayoutEffect(()=>{
    active.current={projectId:w?.projectId,busy:false};
    wait(false);
    return ()=>{active.current=null;};
  },[w?.projectId]);
  async function act(action,fields={},file){
    const page=active.current;
    if(!w||page?.projectId!==w.projectId||page.busy)return;
    page.busy=true;wait(true);warn('');
    try{
      const asset=file?await upload(w.projectId,file):undefined;
      if(active.current!==page)return;
      const {state}=await api.call('projects',{});
      if(active.current!==page)return;
      const expectedProject=await selectProject(w.projectId,state,onChange);
      if(active.current!==page)return;
      if(fields.shots)fields={...fields,shots:fields.shots.map(({title,seconds,method,prompt,dialogue,locked,offset,cast,actions,lines,generationSeconds,
        visual,camera,narration,sound,overlays})=>({title,seconds,method,prompt,dialogue,locked,offset,cast,actions,lines,generationSeconds,
          visual,camera,narration,sound,overlays}))};
      const visualPermission=fields.allowAnalysis&&fields.visual!==false&&w.visualModelKey;
      const result=await api.call('short-video-action',{action,actionId:crypto.randomUUID(),revision:w.revision,expectedProject,...fields,asset,
        ...(visualPermission?{expectedVisualModel:w.visualModelKey}:{})});
      if(active.current===page&&result.workflow?.projectId===w.projectId){remember(result.workflow);return true;}
    }catch(e){
      if(active.current===page)warn(explain(e));
    }finally{
      page.busy=false;
      if(active.current===page){wait(false);reload();}
    }
  }
  const editScope=useMemo(()=>videoEditScope(w),[w]);
  return {w,error,warn,waiting,act,editScope};
}

export function ShortVideoProject({read,selectProject,onChange,onChat,initialPage}){
  const {w,error,warn,waiting,act:submit,editScope}=useShortVideoActions({read,selectProject,onChange});
  const [local,navigate]=useState(initialPage),[menu,show]=useState(false),scroll=useRef(null);
  const page=local?.scope===editScope?local.page:w.stage;
  const go=p=>{navigate({page:p,scope:editScope});show(false);warn('');};
  const ready=w.status==='ready',disabled=!ready||!!w.candidate||!!w.proposal||waiting;
  const {reload}=read;
  useEffect(()=>{if(scroll.current)scroll.current.scrollTop=0;},[page,w.status]);
  useEffect(()=>{if(page==='chat')onChat();},[page,onChat]);
  async function act(...args){
    if(await submit(...args)){
      const keep=['visualAuto','acceptVisual','visualReview'].includes(args[0])||w.job?.kind==='visualReview';
      navigate(keep?{page,scope:editScope}:null);show(false);
    }
  }
  if(page==='chat')return null;
  if(ready&&page==='brief')return <ShortVideoStudio w={w} selectProject={selectProject}
    onCreated={()=>{navigate(null);reload();}} back={w.research?()=>go('research'):onChat}/>;
  const Page=views[page];
  const titles={research:'选题调研',directions:'创意方向',board:'剧本与分镜',
    looks:w.board?.looks.scene?'角色与场景定妆':'关键帧确认',shots:'生成镜头',chat:'项目对话'};
  const enabled={research:w.research,directions:w.groups.length,board:w.board,
    looks:w.board&&['looks','shots','chat'].includes(w.stage),shots:['shots','chat'].includes(w.stage),chat:w.stage==='chat'};
  return <section className="sv" ref={scroll}><main className="sv-wrap">
    <Steps page={page} open={disabled?null:i=>go(['research','directions','looks'][i])}/>
    <header className="sv-title"><h1>{titles[page]||'短视频创作'}</h1>
      <div className="sv-row"><Btn onClick={onChat}>{w.stage==='chat'?'返回项目对话':'普通对话'}</Btn><Btn disabled={disabled} onClick={()=>show(true)}>全部步骤</Btn></div></header>
    {(error||read.error)&&<div role="alert" className="sv-warning sv-row"><span className="sv-grow">{error||read.error}</span>
      <Btn onClick={()=>{warn('');reload();}}>刷新状态</Btn></div>}
    <fieldset disabled={waiting} className="sv-stack">
      {(ready||w.job?.kind==='visualReview')&&<React.Activity mode={ready?'visible':'hidden'}>
        <Page key={page+'-'+(Page===Board?editScope:w.revision)} w={w} act={act} go={go} shoot={page==='shots'}/>
      </React.Activity>}
      {!ready&&<Progress w={w} act={act}/>}
    </fieldset>
    {menu&&<Dialog title="全部步骤" close={()=>show(false)}>
      <div className="sv-stack">{Object.entries(titles).map(([id,title])=>
        <Btn key={id} disabled={!enabled[id]} soft={id===page} onClick={()=>go(id)}>{title}</Btn>)}</div>
      <p className="sv-hint">切换步骤前，请先保存正在编辑的内容。</p>
    </Dialog>}
  </main></section>;
}

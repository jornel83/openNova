import React,{useEffect,useRef,useState} from 'react';
import {api} from './workbench-data.mjs';
import {previewNotice,referenceLabels,referenceNote,referenceOrder} from './social-image-draft.mjs';
import {imageModelName} from '../images/static-image-spec.mjs';

const dispatchNames={submitted:'已发送',unconfirmed:'发送待核对',pending:'排队中，尚未发送',not_sent:'未发送'};
const localTime=ms=>Number.isFinite(ms)?new Date(ms).toLocaleString('zh-CN',{hour12:false}):'';
const duration=ms=>Number.isFinite(ms)&&ms>=0?(ms/1000).toFixed(2)+' 秒':'';

// Bound to a single project and action by the parent's React key. A late
// cancel result cannot change the caller's report or start another request.
export function AnalysisProgress({planning,delivery,reload,offline}){
  const {projectId,id,stage,startedAt,elapsedMs}=planning;
  const mounted=useRef(false),cancelling=useRef(false);
  const [state,setState]=useState('');
  useEffect(()=>{
    mounted.current=true;
    return ()=>{mounted.current=false;};
  },[]);
  async function cancel(){
    if(cancelling.current||!mounted.current)return;
    cancelling.current=true;
    setState('waiting');
    try{
      await api.call('social-image-action',{action:'cancelAnalysis',projectId,planningId:id});
    }catch{
      if(!mounted.current)return;
      cancelling.current=false;
      setState('uncertain');
    }
    if(mounted.current)reload?.();
  }
  return <div className="si-info si-progress" role="group" aria-label="图片分析进度">
    <span className="si-loader" aria-hidden="true"/>
    <span role="status">{state==='waiting'?'正在取消分析':offline?'等待同步分析进度':stage}</span>
    {state!=='waiting'&&!offline&&(delivery?<Generating startedAt={delivery.startedAt}/>:
      <Elapsed startedAt={startedAt} elapsedMs={elapsedMs}/>)}
    <button type="button" className="si-small" disabled={state==='waiting'} onClick={cancel}>取消分析</button>
    {state==='uncertain'&&<span role="alert" className="si-error">取消尚未确认，请核对进度或重试。</span>}
  </div>;
}

function Prompts({report,items}){
  // A generated plan alone is not evidence that Spark received an image job.
  const prompts=report?.state==='failed'||report?.state==='planned'?
    (report.prompts||[]).map((prompt,index)=>({index,prompt,proposed:true})):items;
  if(!prompts.length)return <div className="si-plan-note">没有可用的提示词，尚未提交生成。</div>;
  return prompts.map(({index,prompt,dispatch,proposed})=>
    <div className="si-plan-prompt" key={index}>
      <strong>图 {index+1} · {proposed?'拟用提示词，未发送':dispatchNames[dispatch]||'发送状态未记录'}</strong>
      <div>{prompt||'该版本未保存提示词。'}</div>
    </div>);
}

function PlanDetails({report,items,order}){
  const {timing}=report;
  const entries=[
    [timing?'分析开始':'分析流程',timing?localTime(timing.startedAt):report.attempted?'已发起':'未发起'],
    ['分析耗时',duration(timing?.elapsedMs)],
    ['分析模型',report.model||'未记录'],
    ['模型调用',timing?localTime(timing.requestStartedAt)||'未确认调用':'旧版未记录调用时间'],
    ['调用耗时',duration(timing?.requestElapsedMs)],
    ['处理阶段',report.stage],
    ['引用顺序',order&&order+'（方案按此顺序重新编号）'],
    ['生成方式',referenceLabels[report.imageMode]],
    ['需求理解',report.summary],
    ['画面内容',report.visible],
    ['图片用途',report.roles?.join('\n')],
    ['修改方式',report.changes],
    ['保留内容',report.keep],
    ['创意排版',report.creative],
    ['画面文案',report.copy],
    ['生成模型',report.executionModel],
    ...(report.priorFailures??[]).map(({timing,reason})=>['此前分析',[
      localTime(timing?.startedAt),duration(timing?.elapsedMs),reason,
    ].filter(Boolean).join(' · ')]),
  ];
  return <>
    <dl>{entries.filter(([,value])=>value).map(([label,value],i)=>
      <div key={label+i}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    <Prompts {...{report,items}}/>
  </>;
}

function Elapsed({startedAt,elapsedMs=0}){
  const [now,setNow]=useState(Date.now);
  useEffect(()=>{
    const update=()=>setNow(Date.now());
    const timer=setInterval(update,1000);
    document.addEventListener('visibilitychange',update);
    window.addEventListener('pageshow',update);
    return ()=>{
      clearInterval(timer);
      document.removeEventListener('visibilitychange',update);
      window.removeEventListener('pageshow',update);
    };
  },[]);
  return <span role="timer">已用 {Math.floor(Math.max(0,now-startedAt,elapsedMs)/1000)} 秒</span>;
}

export function Generating({startedAt}){
  return <span>生成中 · <Elapsed key={startedAt} startedAt={startedAt}/></span>;
}

// Only the client that observed both ends can show a total. Executor times,
// analysis telemetry and the time a round was created are not substitutes.
export function GenerationSummary({items,retryIndex,offline,delivery}){
  const lookup=items.find(c=>c.status==='running'&&c.generationTiming?.lookupOnly);
  if(lookup)return lookup.generationTiming.stopped?'已停止等待':offline?'等待同步':'正在取回原图';
  const retry=items.find(c=>c.index===retryIndex);
  const batch=retry?[retry]:items;
  const has=status=>batch.some(c=>c.status===status);
  function summary(){
    if(batch.some(c=>c.generationTiming?.stopped||c.error==='social_image_wait_stopped'))return '已停止等待';
    if(has('unknown'))return '待核对';
    const active=has('pending')||has('running');
    if(!active){
      if(has('failed'))return has('ready')?'部分生成失败':'生成失败';
      if(has('cancelled'))return has('ready')?'部分已取消':'已取消';
      if(!batch.every(c=>c.status==='ready'&&c.file?.id))return '结果待核对';
      if(batch.some(c=>c.generationTiming?.lookupOnly))return '已取回原图';
    }
    if(!delivery){
      if(!active)return '生成完成';
      if(offline)return '等待同步';
      return has('running')?'生成中':'等待生成';
    }
    const files=batch.map(c=>delivery.files[c.index]);
    if(files.some((file,i)=>file&&file.id!==batch[i].file?.id))return '结果待核对';
    if(files.some(file=>file?.failed))return '图片读取失败';
    if(!active&&files.every(file=>file?.at!==undefined)){
      const elapsed=Math.max(...files.map(f=>f.at))-delivery.startedAt;
      return elapsed<0?'生成完成':'生成完成 · 用时 '+Math.floor(elapsed/1000)+' 秒';
    }
    return offline?'等待同步':<Generating startedAt={delivery.startedAt}/>;
  }
  return <>{retry&&'第 '+(retry.index+1)+' 张重试 · '}{summary()}</>;
}

export function ImageAnalysis({round,items,context,latest,delivery}){
  const {report,refs,id:roundId}=round;
  const {busy,live,uncertain,run,provider}=context;
  const [confirming,confirm]=useState(false);
  const generation=items.length?<GenerationSummary items={items} retryIndex={round.retryIndex} offline={context.offline} delivery={delivery}/>:'本轮分析与提示词';
  if(!report)return <details className="si-plan si-plan-history">
    <summary>{generation}</summary>
    <div className="si-plan-note">{round.analysis==='fallback'?'旧版记录仅标注了降级，未保存原因。':'旧版记录未保存完整分析过程。'}</div>
    <Prompts items={items}/>
  </details>;
  const failed=report.state==='failed',planned=report.state==='planned';
  const legacyCheck=failed&&['conflict','unchanged'].includes(report.code);
  const retrying=failed&&context.retryRoundId===roundId;
  const waiting=failed||planned;
  const order=round.order?.length&&refs.length>1?referenceOrder(round):'';
  const blocked=busy||!!live||uncertain||!context.canGenerate;
  const canDirect=failed&&round.referenceMode!=='auto'&&report.canDirect&&report.prompts?.length===round.count;
  const confirmDirect=latest&&canDirect&&confirming;
  return <section className={'si-plan'+(waiting?' si-plan-waiting':'')} aria-label="本轮分析">
    {waiting&&<strong className={failed&&!retrying?'si-error':''}>{retrying?'正在重新分析':report.code==='cancelled'?'分析已取消':failed?'分析未通过':'方案已就绪'} · 尚未提交生成</strong>}
    {report.direct&&<strong>已确认跳过分析，直接生成</strong>}
    {(report.reason||legacyCheck)&&<div className="si-plan-note">
      {legacyCheck?'上次分析未通过旧版校验。':retrying&&'上次结果 · '}{report.reason}
    </div>}
    {waiting&&!round.imageMode&&['auto','reference'].includes(round.referenceMode)&&
      <div className="si-plan-note">图片用途 · {referenceLabels[round.referenceMode]}。{referenceNote}</div>}
    {confirmDirect?<div className="si-plan-check" role="group" aria-label="核对直接生成">
      <div>将以下提示词{refs.length?'和引用图片':''}直接提交给 {imageModelName(provider)} 生成 {round.count} 张图片，可能产生费用。跳过分析后，画面和文字可能与预期不符。</div>
      {order&&<div className="si-plan-note">本轮按顺序引用{order}。</div>}
      <Prompts {...{report,items}}/>
      <div className="si-plan-actions">
        <button className="wb-btn-secondary" disabled={busy} onClick={()=>confirm(false)}>取消</button>
        <button className="wb-btn-primary" disabled={blocked} onClick={()=>{
          confirm(false);run({action:'direct',roundId,confirmed:true});
        }}>确认直接生成</button>
      </div>
    </div>:<>
      <details open={planned}>
        <summary>{retrying?'上次分析与提示词':generation}</summary>
        <PlanDetails {...{report,items,order}}/>
      </details>
      {waiting&&latest&&<>
        {failed&&<div className="si-plan-note">重试只分析本轮要求，不会自动生成图片。{order&&'本轮按顺序引用'+order+'。'}{refs.length?previewNotice(context.analysisTarget):''}</div>}
        <div className="si-plan-actions">
          {failed&&<button className="wb-btn-primary" disabled={busy||!!live||!context.canGenerate}
            onClick={()=>run({action:'reanalyze',roundId,...refs.length&&{allowVision:true}})}>重试分析</button>}
          {canDirect&&<button className="wb-btn-secondary" disabled={blocked} onClick={()=>confirm(true)}>直接生成</button>}
          {planned&&<button className="wb-btn-primary" disabled={blocked}
            onClick={()=>run({action:'confirmPlan',roundId})}>确认方案并生成</button>}
        </div>
      </>}
    </>}
  </section>;
}

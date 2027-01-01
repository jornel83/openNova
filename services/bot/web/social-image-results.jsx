import React,{useEffect,useRef,useState,useSyncExternalStore} from 'react';
import {api} from './workbench-data.mjs';
import {labels} from './api.mjs';
import {ImageAnalysis} from './social-image-analysis.jsx';
import {imageDelivery,recordDelivery,subscribeDeliveries} from './social-image-delivery.mjs';
import {ImageReview,ImageRoute} from './image-review.jsx';
import {imageModelName} from '../images/static-image-spec.mjs';
import {Icon} from './icons.jsx';
import {previewNotice,looks,ratioLabel,referenceLabels,referenceNote,scenes,selectedLooks,reviewing,running} from './social-image-draft.mjs';

const statusText={pending:'等待生成',running:'正在生成',failed:'生成失败',unknown:'等待核对原任务',cancelled:'已取消'};
const ready=item=>item.status==='ready' && !!item.file?.id;
const pixels=file=>file?.width && file?.height ? file.width+' × '+file.height+' px' : '';
export const message=(error,fallback='请刷新图片记录后再试。')=>{
  const code=error?.code||error?.message||error;
  if(['project_asset_changed','social_image_file_changed'].includes(code))return '文件不可用，可能已被移动或更改。';
  if(code==='unsupported_spark_image_size')return '当前服务不支持这个尺寸。请重新编辑并选择可用的原生画幅。';
  if(code==='spark_image_capabilities_unavailable')return '上次操作未能核对画幅，请确认图片服务连接后重试。';
  return Object.hasOwn(labels,code)?labels[code]:fallback;
};

async function verifiedMedia(projectId,id){
  if(!projectId||!id)throw Error('social_image_file_changed');
  const media=await api.call('social-image-media',{projectId,id});
  if(!/^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/]/i.test(media?.url))throw Error('social_image_file_changed');
  return media;
}

// Load only nearby rounds. A changed project, file or retry invalidates any
// pending response and the previous preview is never used as a download.
export function Photo({projectId,item,alt='',lazy=false,allowRetry=true,generationId,slot}){
  const host=useRef(null);
  const [inside,show]=useState(!lazy||typeof IntersectionObserver==='undefined');
  const [result,setResult]=useState(null),[version,retry]=useState(0);
  const key=item.file||JSON.stringify([projectId,item.id]);
  useEffect(()=>{
    if(!lazy||typeof IntersectionObserver==='undefined')return;
    const observer=new IntersectionObserver(([entry])=>show(entry.isIntersecting),{rootMargin:'320px'});
    observer.observe(host.current);
    return ()=>observer.disconnect();
  },[lazy]);
  useEffect(()=>{
    if(!inside){setResult(null);return;}
    if(item.file){
      const url=URL.createObjectURL(item.file);
      setResult({key,url});
      return ()=>URL.revokeObjectURL(url);
    }
    let ignore=false;
    verifiedMedia(projectId,item.id).then(({url})=>{
      // The bytes reached this client even if the user left the project.
      // Credit the request that initiated the read, never the current page.
      const receipt=generationId&&recordDelivery(projectId,generationId,slot,item.id);
      if(!ignore)setResult({key,url,receipt});
    },error=>{
      if(ignore)return;
      if(generationId)recordDelivery(projectId,generationId,slot,item.id,true);
      setResult({key,error:message(error,'暂时无法读取图片。')});
    });
    return ()=>{ignore=true;};
    // Attribution is captured at read start. Retrying a sibling changes
    // the round's generationId but must not reload this same file.
  },[key,projectId,item.file,item.id,inside,version]);
  const image=result?.key===key?result:null;
  return <span className="si-photo" ref={host}>
    {image?.url?<img src={image.url} alt={alt} onError={()=>{
      if(image.receipt)recordDelivery(projectId,generationId,slot,item.id,true,image.receipt);
      setResult({key,error:'图片无法显示。'});
    }}/>:
      image?.error?<span title={image.error} className="si-photo-error">图片不可用</span>:
        <span className="si-loader" aria-label="正在读取图片"/>}
    {allowRetry&&image?.error&&<button className="si-reload" aria-label="重新读取图片" title={image.error} onClick={()=>{
      setResult(null);retry(v=>v+1);
    }}><Icon name="refresh"/></button>}
  </span>;
}

function Download({projectId,file,children,label}){
  const [waiting,setWaiting]=useState(false),[error,setError]=useState('');
  const [saved,setSaved]=useState(null);
  const active=useRef(false);
  useEffect(()=>{
    if(!saved)return;
    const timer=setTimeout(()=>setSaved(null),3500);
    return ()=>clearTimeout(timer);
  },[saved]);
  useEffect(()=>{active.current=true;return ()=>{active.current=false;};},[]);
  async function download(){
    if(waiting)return;
    setWaiting(true);setError('');setSaved(null);
    try{
      if(window.webkit?.messageHandlers?.openNovaWindow){
        const response=await api.call('social-image-save',{projectId,id:file.id,actionId:crypto.randomUUID()});
        if(response?.cancelled||!active.current)return;
        if(!response?.saved?.name)throw Error('save_failed');
        setSaved(response.saved);
        return;
      }
      const {url,name}=await verifiedMedia(projectId,file.id);
      if(!active.current)return;
      const link=document.createElement('a');
      link.href=url;link.download=name||file.name||'图片';
      document.body.append(link);
      link.click();link.remove();
    }catch(e){
      if(active.current)setError(message(e,'下载未完成，请重试。'));
    }finally{
      if(active.current)setWaiting(false);
    }
  }
  return <>
    <button type="button" className="si-download" aria-label={label} title={label} onClick={download} disabled={waiting}>
      <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7">
        <path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/>
      </svg>{children}
    </button>
    {saved&&<span role="status" className="si-saved" title={saved.path}>已保存 {saved.name}</span>}
    {error&&<span role="alert" className="si-download-error">{error}</span>}
  </>;
}

function CandidateActions({round,item,preview,context}){
  const {projectId,busy,run,useReference}=context;
  const selected=round.selected===item.index;
  const label=selected?'取消选定':'选定';
  return <>
    <button className="si-mark" aria-pressed={selected} title={label}
      aria-label={preview?label:label+'第 '+(item.index+1)+' 张'} disabled={busy}
      onClick={()=>run({action:'select',roundId:round.id,index:selected?null:item.index})}>
      <Icon name="check"/>{preview&&(selected?'已选定':'选定')}
    </button>
    <button className="si-reuse" aria-label="用作参考" title="用作参考" disabled={busy}
      onClick={()=>useReference(round,item.file)}>
      <Icon name="image"/>{preview&&'用作参考'}
    </button>
    <Download key={item.file.id} projectId={projectId} file={item.file} label={preview?'下载':'下载图片'}>
      {preview&&'下载'}
    </Download>
  </>;
}

export function ImagePreview({round,index,context,close,jump,error}){
  const dialog=useRef(null);
  const options=round.candidates.filter(ready).sort((a,b)=>a.index-b.index);
  const cursor=options.findIndex(item=>item.index===index);
  const item=options[cursor];
  const move=offset=>jump(options[(cursor+offset+options.length)%options.length].index);
  useEffect(()=>{
    const el=dialog.current;
    if(!el)return;
    if(el.showModal)el.showModal();else el.open=true;
    return ()=>el.close?.();
  },[]);
  if(!item)return null;
  return <dialog ref={dialog} className="si-preview" aria-label="图片预览" onCancel={close}
    onClick={e=>{if(e.target===e.currentTarget)close();}}
    onKeyDown={e=>{
      if(e.key==='Escape')close();
      if(e.key==='ArrowLeft')move(-1);
      if(e.key==='ArrowRight')move(1);
    }}>
    <header><strong>{index+1} / {round.candidates.length}</strong><span>{pixels(item.file)}</span>
      <button aria-label="关闭" onClick={close}><Icon name="close"/></button>
    </header>
    <div className="si-enlarged">
      <Photo key={item.file.id} projectId={context.projectId} item={item.file} alt={'第 '+(index+1)+' 张'}/>
      {options.length>1&&<>
        <button aria-label="上一张" onClick={()=>move(-1)}><Icon name="chevron"/></button>
        <button aria-label="下一张" onClick={()=>move(1)}><Icon name="chevron"/></button>
      </>}
    </div>
    <footer><CandidateActions round={round} item={item} preview context={context}/></footer>
    {error&&<p role="alert" className="wb-error">{error}</p>}
  </dialog>;
}

function CandidateStatus({round,item,context}){
  const recover=item.status==='unknown';
  const retry=item.status==='failed'||item.status==='cancelled';
  const timing=item.status==='running'&&item.generationTiming;
  const label=timing?.stopped?'已停止等待':timing?.lookupOnly?'正在取回原图':statusText[item.status];
  return <div className={'si-state'+(running(item)?' si-wait':'')}>
    <strong>第 {item.index+1} 张 · {label||'结果暂不可用'}</strong>
    {item.error&&<small>{message(item.error)}</small>}
    {retry&&round.provider==='ark'&&item.dispatch==='submitted'&&<small>已向方舟发送请求，未能交付图片。重试会发起新请求，可能产生费用。</small>}
    {recover&&<small>仅查询原任务，不会重复生成。</small>}
    {(recover||retry)&&<button className="wb-btn-secondary"
      disabled={context.busy||!!context.live||(!recover&&!context.canGenerate)}
      onClick={()=>context.run({action:recover?'recover':'retry',roundId:round.id,index:item.index})}>
      {recover?'取回结果':'重试第 '+(item.index+1)+' 张'}
    </button>}
  </div>;
}

const intentNames={create:'全新创作',reference:'参考创作',edit:'修改原图'};
const textModes={none:'无文字',preserve:'保留文字',add:'添加文字',remove:'去除文字'};

function ReviewOnce({context,round,item}){
  const [open,show]=useState(false);
  const {analysisTarget:target,run,busy,live}=context;
  const review=item.visualReview;
  if(!target||review&&review.status!=='not_checked'&&!(review.status==='uncertain'&&!review.suggestion))return null;
  const number=item.index+1;
  const refs=round.order?.length??round.refs.length;
  if(!target.vision)return <div className="si-pixels">当前分析模型不支持审图</div>;
  if(!open)return <button type="button" className="si-small si-check-image" aria-label={'审阅第 '+number+' 张'}
    disabled={busy||!!live} onClick={()=>show(true)}>审图</button>;
  return <div className="wb-image-review wb-image-confirm" role="group" aria-label={'确认审阅第 '+number+' 张'}>
    <strong>审阅图 {number} · {target.model}{target.thinking?' · 深度思考':''}</strong>
    <div>仅本次将创作要求、此图{refs?'和本轮 '+refs+' 张引用图':''}的压缩预览发送至
      {target.provider==='deepseek'?' DeepSeek 云端':'当前分析服务（可能在云端）'}。可能产生分析费用，不会重新生成。</div>
    <div className="wb-image-buttons">
      <button type="button" className="wb-btn-secondary" onClick={()=>show(false)}>取消</button>
      <button type="button" className="wb-btn-primary" disabled={busy||!!live} onClick={()=>{
        show(false);
        run({action:'review',analysisKey:target.key,roundId:round.id,index:item.index,fileId:item.file.id,
          confirmed:true,allowReview:true,...refs>0&&{allowVision:true}});
      }}>确认审图</button>
    </div>
  </div>;
}

export function ImageRound({round,group,context,latest}){
  const {projectId,open,busy,run,edit,live,uncertain}=context;
  const {scene,refs,ratio,quality,prompt,count,id}=round;
  const delivery=useSyncExternalStore(subscribeDeliveries,()=>imageDelivery(projectId,round.generationId));
  const belongs=item=>delivery&&!item.generationTiming?.lookupOnly&&
    (round.retryIndex==null||round.retryIndex===item.index);
  const provider=round.provider||'spark';
  const route=context.routeFor('',provider);
  context={...context,canGenerate:!!route.caps,provider};
  const items=[...round.candidates].sort((a,b)=>a.index-b.index);
  const chosen=items.find(item=>item.index===round.selected && ready(item));
  const auditing=items.some(reviewing);
  const aspects=round.width && round.height ? round.width/round.height : 0.75;
  const styles=selectedLooks(round).map(key=>looks[key][round[key]]);
  const slots=round.order??refs.map((_,i)=>i);
  const textLabel=round.textMode==='remove'&&items.some(ready)?'去字效果请核对':textModes[round.textMode];
  const analysis=round.report?'':round.analysis==='vision'?'已分析参考图':round.analysis==='fallback'?'旧版降级记录':'';
  const mode=referenceLabels[round.imageMode]||intentNames[round.intent];
  const meta=['第 '+group+' 组',mode,scenes[scene]?.title,textLabel,analysis,imageModelName(provider),
    ratioLabel(round.frame||ratio),quality,pixels(round),count+' 张',...styles].filter(Boolean).join(' · ');
  return <article className="si-round" data-round-id={id}>
    <p>{prompt}</p>
    <div className="si-meta">
      {slots.map(i=>refs[i]&&<span className="si-reference" key={i} title={'图'+(i+1)+' · '+refs[i].name}>
        <Photo projectId={projectId} item={refs[i]} lazy alt={'图'+(i+1)}/>
      </span>)}
      <span>{meta}</span>
    </div>
    {!!refs.length&&round.imageMode==='reference'&&<div className="si-analysis-note">{referenceNote}</div>}
    {!!items.length&&<div className="si-grid" style={{'--cols':Math.min(2,items.length),'--crop':aspects}}>
      {items.map(item=><div key={item.index} className={'si-tile'+(round.selected===item.index?' si-chosen':'')}>
        {ready(item)?<>
          <div className="si-result">
            <Photo projectId={projectId} item={item.file} alt={'候选图 '+(item.index+1)}
              generationId={belongs(item)?delivery.id:undefined} slot={item.index}
              lazy={!belongs(item)||!!delivery.files[item.index]}/>
            <button className="si-zoom" aria-label={'放大第 '+(item.index+1)+' 张'} onClick={()=>open(id,item.index)}/>
            <div className="si-actions">
              <CandidateActions round={round} item={item} context={context}/>
            </div>
          </div>
          <span className="si-pixels">图 {item.index+1} · {pixels(item.file)}</span>
          <ReviewOnce key={JSON.stringify([item.file.id,context.analysisTarget?.key,context.revision])} {...{context,round,item}}/>
          <ImageReview key={JSON.stringify([item.file.id,item.visualReview,context.analysisTarget?.key])}
            model={context.analysisTarget?.model} review={item.visualReview} provider={provider}
            offerReview={false} disabled={busy||!!live||uncertain||!context.canGenerate}
            onRepair={item.repairId||item.canRepair===false?null:()=>run({action:'repair',roundId:id,index:item.index,
              confirmed:true,allowVision:true})}/>
        </>:<CandidateStatus round={round} item={item} context={context}/>}
      </div>)}
    </div>}
    <ImageAnalysis key={items.length?'results':context.revision} {...{round,items,context,latest,delivery}}/>
    {(!items.length&&latest||items.some(item=>['cancelled','failed'].includes(item.status)))&&<div className="si-model">
      <ImageRoute provider={provider} refs={!!refs.length}/>
    </div>}
    {route.error&&latest&&provider!==context.composerProvider&&<div className="si-analysis-note">{message(route.error)}</div>}
    <div className="si-round-actions">
      <button className="si-small" disabled={busy} onClick={()=>edit(round)}><Icon name="compose"/>重新编辑</button>
      {!!items.length&&<button className="si-small" disabled={busy||!!live||uncertain||!route.caps} title={refs.length?previewNotice(context.analysisTarget):undefined} onClick={()=>run(null,round)}>
        <Icon name="refresh"/>再来一组
      </button>}
      {!!items.length&&provider!==context.composerProvider&&<span className="si-analysis-note">再生成将使用{imageModelName(provider)}</span>}
      {auditing&&!items.some(c=>c.manualReview&&reviewing(c))&&
        <span className="si-meta">停止审阅会取消本轮未提交的图片，保留已出图。</span>}
      {items.some(running)&&<button className="si-small" disabled={busy}
        aria-label={auditing?'停止审阅':items.some(i=>i.status==='running')?'停止等待本轮生成':'取消本轮排队'}
        onClick={()=>run({action:'stop',roundId:id})}>
        <Icon name="stop"/>{auditing?'停止审阅':items.some(i=>i.status==='running')?'停止等待':'取消排队'}
      </button>}
      {chosen&&<Download key={chosen.file.id} projectId={projectId} file={chosen.file} label="下载已选图">下载已选图</Download>}
    </div>
  </article>;
}

import React,{useCallback,useEffect,useRef,useState} from 'react';
import {api} from './workbench-data.mjs';
import {errorText} from './api.mjs';
import {Icon} from './icons.jsx';

const messages={
  short_video_inspection_required:'请先复核提示的片内文字，确认哪些镜头可以加字幕。',
  short_video_frame_text:'首帧审阅有待处理的问题，视频提交已暂停。请查看审阅结果，更换首帧或人工确认可用。',
  short_video_frame_unknown:'未能可靠判断首帧，视频提交已暂停。请重新审阅或人工确认可用。',
  short_video_analysis_permission:'请确认允许将所选素材的预览发送到当前视觉模型。',
  short_video_stale:'审阅对象已更新，请刷新后核对当前素材。',
  short_video_no_change:'没有影响成片的修改。请检查目标时段、字幕开关和修复方式，未启动合成。',
  short_video_repair_scope:'当前操作超出了已确认的镜头范围。请先完成或撤回本次修复。',
  short_video_repair_receipt:'未核实新的生成回执或素材与原片相同。已停止合成，请核对本次任务。',
  short_video_invalid:'请检查内容、时长和来源图片。',
  short_video_changed:'项目已更新，请刷新后核对最新内容。',
  short_video_busy:'已有任务进行中，请先查看进度。',
  short_video_confirmation:'请确认本次生成范围。',
  short_video_cloud_confirmation:'请确认将参考图和提示词发送至阿里云百炼。',
  short_video_seedance_confirmation:'请确认将 Seedance 镜头的参考图和提示词发送至火山方舟。',
  short_video_cut_invalid:'请核对镜头时长、素材和输出规格。',
  short_video_cut_save:'无法保存审阅版，请检查项目目录和磁盘空间。',
  short_video_export_unavailable:'无法打开导出文件夹，请检查此版本的成片是否仍在项目目录中。',
  short_video_cut_dialogue:'字幕过长，请精简台词或延长镜头。',
  short_video_interrupted:'工作台曾中断。可从当前进度继续。',
  short_video_plan_invalid:'请检查简报、图片编号和镜头时长。',
  short_video_plan_model:'无法访问当前模型，请检查模型配置后重试。',
  short_video_plan_response:'模型返回的方案不完整，请重新生成。',
  short_video_plan_unreadable:'未能提取素材内容。请换用可读取的文稿或粘贴正文。',
  short_video_plan_vision:'当前模型无法读取画面，请切换支持视觉的模型。',
  short_video_plan_url:'未能读取网页正文。请检查公开链接，补充选题文字，或改用本地素材。',
  short_video_plan_web:'联网调研不可用，请检查网络和搜索设置。',
  short_video_plan_web_disabled:'网页读取已关闭。请返回选题启用网页读取，或移除链接后使用正文或本地素材。',
  short_video_plan_web_search:'主题搜索请求失败，没有可用的网络资料。请检查搜索服务和网络后重试。',
  short_video_plan_web_empty:'没有找到可用的网络资料。请补充具体的选题关键词或换用公开链接。',
  short_video_plan_timeout:'分析超时，已保留输入。',
  short_video_media_pending:'等待取回原任务结果。续取时会核对原回执。',
  short_video_media_unconfirmed:'提交结果待核对。为避免重复计费，已停止新提交。',
  short_video_media_failed:'本次生成未成功，请检查模型配置和服务连接。',
  short_video_media_invalid:'素材或模型参数不受支持，请核对图片格式与大小。',
  short_video_media_changed:'生成文件或回执已改变。请核对项目目录。',
  short_video_music_paused:'配乐已暂停。续取时会使用原任务回执。',
  short_video_music_failed:'配乐生成失败，可以关闭配乐重新合成。',
  short_video_cut_offset:'素材起点超出片长，请调整起点。',
  short_video_cut_media:'有素材无法解码，请检查镜头。',
  short_video_cut_duration:'镜头总时长超出范围，请调整为 1 至 300 秒。',
  short_video_cut_runtime:'剪辑工具不可用，请检查正式版的媒体环境。',
  short_video_cut_encode:'合成失败，请核对镜头、字幕和可用磁盘空间。',
  short_video_error:'任务未完成，请检查输入和本机服务状态。',
};
export const explain=e=>messages[e?.code||e?.message||e]||errorText(typeof e==='string'?Error(e):e);
export const total=shots=>shots.reduce((n,s)=>n+Number(s.seconds),0);
export const pixels=(r,q)=>r==='9:16'?q+' × '+q*16/9:q*16/9+' × '+q;
export function ResearchImageNotice({model}){
  if(model===undefined)return null;
  return <small>{model?'继续调研即同意将本次所需图片或抽帧拼图发送给 '+model+' 分析，可能使用云端服务并计费。':
    '当前模型不支持看图，不会发送图片。需要分析画面时，请先切换到支持看图的模型。'}</small>;
}
export function Btn({icon,primary,soft,children,...props}){
  return <button type="button" className={'sv-btn '+(primary?'sv-primary':soft?'sv-soft':'')} {...props}>
    {icon&&<Icon name={icon} width="15" height="15"/>}{children}</button>;
}
export function PairVideoBrowser(){
  const [pair,show]=useState(null),[busy,wait]=useState(false),[error,warn]=useState('');
  useEffect(()=>{
    if(!pair)return;
    const clear=()=>show(null);
    const timer=setTimeout(clear,Math.max(0,pair.expiresAt-Date.now()));
    return ()=>clearTimeout(timer);
  },[pair]);
  async function request(){
    if(busy||pair)return;
    wait(true);warn('');
    try{
      const {code,expiresAt}=await api.call('short-video-state',{pairVideo:true});
      if(!code||!Number.isFinite(expiresAt)||expiresAt<=Date.now())throw Error();
      show({code,expiresAt:Math.min(Date.now()+60000,expiresAt)});
    }catch{warn('获取配对码失败，请检查本机服务后重试。');}
    finally{wait(false);}
  }
  return <>
    {pair?<div className="sv-pair">
      <small>一次性配对码，60 秒内有效。请勿分享。</small>
      <code>{pair.code}</code>
      <Btn onClick={()=>show(null)}>隐藏配对码</Btn>
    </div>:<Btn onClick={request} disabled={busy}>{busy?'正在获取…':'获取配对码'}</Btn>}
    {error&&<small role="alert">{error}</small>}
  </>;
}
export function Segment({value,choices,onChange,label}){
  return <div className="sv-segment" role="group" aria-label={label}>{choices.map(([k,name])=>
    <button key={String(k)} type="button" aria-pressed={k===value} onClick={()=>onChange(k)}>{name}</button>)}</div>;
}
export function Dialog({title,children,footer,close}){
  const ref=useRef(null);
  useEffect(()=>{const d=ref.current;d.showModal();return()=>d.close();},[]);
  return <dialog className="sv-dialog" aria-label={title} ref={ref} onCancel={e=>{e.preventDefault();close();}}>
    <header><h3>{title}</h3><button aria-label="关闭" onClick={close}>×</button></header>
    <div className="sv-dialog-body">{children}</div>
    {footer&&<footer className="sv-row">{footer}</footer>}
  </dialog>;
}
export function MediaSource({w,id,children}){
  const asset=w.assets[id],projectId=w.projectId;
  const fail=useCallback(()=>setItem({id,failed:true}),[id]);
  const [attempt,retry]=useState(0),[item,setItem]=useState(null);
  useEffect(()=>{
    let alive=true;
    if(id)api.call('short-video-media',{projectId,id}).then(({url})=>{
      if(alive)setItem({id,url});
    },()=>{if(alive)setItem({id,failed:true});});
    return()=>{alive=false;};
  },[projectId,id,attempt]);
  if(!asset&&id)return <span role="alert">项目中找不到该文件。</span>;
  if(!id||item?.id!==id)return <span className="sv-placeholder">{id?'载入中…':'待生成'}</span>;
  if(item.failed)return <Btn onClick={()=>{setItem(null);retry(n=>n+1);}}>重新载入</Btn>;
  return children({asset,url:item.url,fail});
}
export function Media({w,id,alt=''}){
  return <MediaSource w={w} id={id}>{({asset,url,fail})=>asset.type.startsWith('video/')?
    <video aria-label={alt} controls playsInline preload="metadata" src={url} onError={fail}/>:
    <img src={url} alt={alt} onError={fail}/>}</MediaSource>;
}
export function FileButton({accept,multiple=false,choose,children,disabled=false}){
  const input=useRef(null);
  return <><Btn icon="image" disabled={disabled} onClick={()=>input.current.click()}>{children}</Btn>
    <input ref={input} type="file" hidden multiple={multiple} accept={accept} onChange={e=>{
      const files=Array.from(e.target.files||[]);e.target.value='';if(files.length)choose(files);
    }}/></>;
}
export const images='image/jpeg,image/png,image/webp';
export function SourceTag({w,look}){
  const uploaded=w.assets[look.image]?.upload;
  return <span className={'sv-tag'+(uploaded?' sv-upload':'')}>{!look.image?'待生成':uploaded?'用户上传'+(look.number?' · 图'+look.number:''):'AI 生成'}</span>;
}
export function Steps({page,open}){
  const current=['brief','research'].includes(page)?0:['directions','board'].includes(page)?1:2;
  return <nav className="sv-steps" aria-label="短视频制作阶段">{['选题调研','创意分镜','定妆生成'].map((title,i)=>
    <button type="button" key={title} disabled={!open||i>current} onClick={()=>open(i)} aria-current={i===current?'step':undefined}>
      <span>{i<current?'✓':i+1}</span>{title}</button>)}</nav>;
}
export const upload=async(projectId,file,actionId=crypto.randomUUID())=>
  (await api.uploadProjectAsset({projectId,slot:'short-video',file,actionId,purpose:'短视频创作素材'})).reference.id;

import React,{useState,useEffect,useRef} from 'react';
import {api,useWorkbenchRead} from './workbench-data.mjs';
import {ProjectDirectoryField} from './ai-edit-studio.jsx';
import {SocialBack} from './social-back.jsx';
import {LinkAccess,useLinkAccess} from './short-video-access.jsx';
import {extraLink,ideaTitle,linkedIdea} from './short-video-reference.mjs';
import {Btn,FileButton,Media,ResearchImageNotice,Segment,Steps,explain,images,pixels,upload} from './short-video-shared.jsx';

const presets=[15,30,60,90,180,300];
const formats=images+',.mp4,.mov,.m4v,.webm,.doc,.docx,.pdf,.txt,.md,.markdown';
function Thumb({w,entry,alt='图'+entry.number}){
  const [url,setUrl]=useState('');
  useEffect(()=>{
    if(!entry.file)return;
    const url=URL.createObjectURL(entry.file);setUrl(url);
    return()=>URL.revokeObjectURL(url);
  },[entry.file]);
  return entry.file?url&&<img src={url} alt={alt}/>:<Media w={w} id={entry.id} alt={alt}/>;
}
export function ShortVideoStudio(props){
  return <VideoBrief key={props.w?.projectId??'new'} {...props}/>;
}
function VideoBrief({onCreated,selectProject,w,back}){
  const b=w?.brief||{};
  const [topic,setTopic]=useState(b.topic||''),[url,setUrl]=useState(b.url||'');

  const link=!url.trim()&&linkedIdea(topic);
  const source=link||{url,topic};
  const hasLink=!!source.url.trim();
  const [main,setMain]=useState(b.files?.find(f=>f.number===null));
  const [observations,setObservations]=useState(()=>b.files?.filter(f=>f.observation)||[]);
  const local=!!observations.length||!!(main?.type||main?.file?.type)?.startsWith('video/');
  const extra=extraLink(source.topic);
  const access=useLinkAccess(w?.projectId,extra?'':source.url,{local});
  const [refs,setRefs]=useState(()=>b.files?.filter(f=>f.number)||[]);
  const visual=!!(access.site||refs.length||observations.length||/^(image|video)\//.test(main?.type||main?.file?.type));
  const general=useWorkbenchRead(!visual&&(hasLink||extra)?null:'short-video-state',{researchOnly:true},60000);
  const analysis=visual&&general.value?.visualModel&&general.value.visualModelKey;
  const web=hasLink?access:general.value?.webAccess;
  function clearLink(){if(link)setTopic(link.topic);setUrl('');}
  const network=web?.search?'已启用主题搜索，选题文字将用于检索。':web?.read?'可读取公开链接，未启用主题搜索。':
    '仅根据想法和本地素材策划。';
  function promote(source){setUrl(source.url);setTopic(source.topic);}
  function pasted(event){
    if(url.trim()&&event.currentTarget.type!=='url')return;
    const text=event.clipboardData?.getData('text/plain');
    const candidate=text&&linkedIdea(text);
    if(!candidate)return;
    const el=event.currentTarget;
    const rest=el.type==='url'?[topic,candidate.topic].filter(Boolean).join('\n'):
      topic.slice(0,el.selectionStart)+candidate.topic+topic.slice(el.selectionEnd);
    if(rest.length>6000)return;
    event.preventDefault();promote({...candidate,topic:rest});
  }
  const nextNumber=useRef(Math.max(0,...refs.map(r=>r.number))+1);
  const [mode,select]=useState(main?2:url?1:0);
  const [ratio,orient]=useState(b.ratio||'9:16'),[quality,resolution]=useState(b.quality||720);
  const [duration,chooseTime]=useState(b.seconds?presets.includes(b.seconds)?String(b.seconds):'custom':'auto');
  const [custom,setCustom]=useState(b.seconds||45);
  const [draft,updateDraft]=useState({directory:'',status:'',error:''});
  const update=patch=>updateDraft(d=>({...d,...patch}));
  const attempt=useRef({id:w?.projectId,uploads:new WeakMap()});
  const cursor=useRef(null),active=useRef(true);
  useEffect(()=>{active.current=true;return()=>{active.current=false;};},[]);
  const seconds=duration==='auto'?null:Number(duration==='custom'?custom:duration);
  const valid=(seconds===null||Number.isInteger(seconds)&&seconds>=1&&seconds<=300)&&
    (topic.trim()||hasLink||main||refs.length||observations.length)&&!extra&&(!hasLink||access.ready)&&
    (!visual||!!general.value&&!general.error);
  async function start(){
    const op=attempt.current;
    if(op.busy||!valid)return;
    op.busy=true;update({status:'正在准备项目…',error:''});
    try{
      if(hasLink){
        update({status:'正在核对链接…'});
        if(!await access.request('status')||!active.current)return;
      }
      if(!op.id){
        op.creation??={action:'create',sceneId:'social',actionId:crypto.randomUUID(),
          name:'短视频 · '+Array.from(ideaTitle(source.topic).split('\n')[0]||main?.name||'网页选题').slice(0,25).join(''),
          ...(draft.directory.trim()?{directory:draft.directory.trim()}:{})};
        op.id=(await api.call('project-action',op.creation)).result.id;
      }
      const id=op.id;
      const saved=(await api.call('short-video-state',{projectId:id})).workflow;
      if(!active.current)return;
      if(saved&&(!w||saved.revision!==w.revision)){onCreated(id);return;}
      async function material(entry){
        if(!entry?.file)return entry?.id;
        const previous=op.uploads.get(entry.file)||{actionId:crypto.randomUUID()};
        op.uploads.set(entry.file,previous);
        update({status:'正在导入 '+entry.file.name});
        previous.id??=await upload(id,entry.file,previous.actionId);
        return previous.id;
      }
      const brief={topic:source.topic,url:source.url,ratio,quality,seconds,main:await material(main),refs:[]};
      for(const ref of refs)brief.refs.push({number:ref.number,id:await material(ref)});
      if(observations.length)brief.observations=observations.map(sheet=>sheet.id);
      if(!active.current)return;
      const {state}=await api.call('projects',{});
      if(!active.current)return;
      const expectedProject=await selectProject(id,state);
      if(!active.current)return;
      update({status:'正在启动调研…'});
      await api.call('short-video-action',{expectedProject,action:'research',revision:w?.revision||0,actionId:crypto.randomUUID(),brief,
        ...(analysis?{allowAnalysis:true,expectedVisualModel:analysis}:{})});
      if(active.current)onCreated(id);
    }catch(error){if(active.current){
      if(visual)general.reload();
      update({error:explain(error)});
    }}
    finally{op.busy=false;if(active.current)update({status:''});}
  }
  function insert(n){
    const el=cursor.current,key='图'+n,start=el.selectionStart;
    setTopic(topic.slice(0,start)+key+topic.slice(el.selectionEnd));
    requestAnimationFrame(()=>{el.focus();el.setSelectionRange(start+key.length,start+key.length);});
  }
  function add(files){
    if(files.length+refs.length>12)return update({error:'最多添加 12 张参考图。'});
    if(files.some(f=>!images.split(',').includes(f.type)||f.size>8*1024*1024))return update({error:'请使用 8 MB 以内的 JPG、PNG 或 WebP 参考图。'});
    setRefs([...refs,...files.map(file=>({file,number:nextNumber.current++}))]);update({error:''});
  }
  return <section className="sv">
    <main className="sv-wrap">
    {!w&&!back&&<SocialBack busy={!!draft.status}/>}
    <Steps page="brief"/>
    <header className="sv-title"><div><h1>短视频创作</h1><p>输入想法、粘贴文章或视频链接，也可以从本地素材开始。</p></div>
      {back&&<Btn onClick={back} disabled={!!draft.status}>返回项目</Btn>}</header>
    <fieldset className="sv-entry" disabled={!!draft.status}>
      <div className="sv-row sv-tabs"><Segment value={mode} onChange={select} label="选题来源" choices={[[0,'输入想法'],[1,'网页链接'],[2,'本地素材']]}/>
        <span className="sv-grow"/><FileButton accept={images} multiple choose={add}>添加参考图</FileButton></div>
      {(mode===1||url)&&<input type="url" aria-label="网页链接" placeholder="粘贴文章或视频链接" onPaste={pasted} value={url} onChange={e=>setUrl(e.target.value)} maxLength={2048}/>}
      {hasLink&&!extra&&<LinkAccess access={access} clear={clearLink} edit={link&&(()=>promote(link))}/>}
      {(mode===2||main)&&<div className="sv-row"><FileButton accept={formats} choose={([file])=>setMain({file,name:file.name})}>{main?'更换素材':'选择文件'}</FileButton>
        {main?<><span className="sv-grow">{main.name}</span><Btn onClick={()=>setMain(null)}>移除素材</Btn></>:<small>支持 Word、PDF、TXT、Markdown、图片和视频</small>}</div>}
      <textarea ref={cursor} className="sv-idea" aria-label="输入想法" placeholder="说说你的想法，或直接粘贴文章、视频链接…" rows="4" value={topic} maxLength={6000} onPaste={pasted} onChange={e=>setTopic(e.target.value)}/>
      {extra&&<div role="alert" className="sv-warning">请只保留一个有效的网页链接，并从想法中移除多余的链接或访问参数。</div>}
      {observations.length>0&&<details className="sv-tip" open>
        <summary>项目已保存的参考画面 · {observations.length} 页</summary>
        <div className="sv-stack">
          {observations.map((sheet,i)=><div key={i} className="sv-row">
            <div style={{width:72}}><div style={{display:'grid',overflow:'hidden',borderRadius:6}} className="sv-observation">
              <Thumb w={w} entry={sheet} alt={'视频观察图 '+(i+1)}/></div></div>
            <span className="sv-grow">{i+1} · {sheet.name}</span>
            <Btn onClick={()=>setObservations(observations.filter((_,j)=>j!==i))}>移除第 {i+1} 页</Btn>
          </div>)}
          <small>这些画面会继续用于视觉分析，不作为角色参考图。</small>
        </div>
      </details>}
      {!!refs.length&&<><div className="sv-row sv-refs">{refs.map(r=><div key={r.number}>
        <button type="button" onClick={()=>insert(r.number)} aria-label={'插入图'+r.number}><Thumb w={w} entry={r}/><span>图{r.number}</span></button>
        <button type="button" className="sv-remove" aria-label={'移除图'+r.number} onClick={()=>setRefs(refs.filter(x=>x!==r))}>×</button>
      </div>)}</div><small>点击图号插入想法。可以写“图1是角色，图2是场景”。</small></>}
      <div className="sv-spec">
        <label>画面<select value={ratio} onChange={e=>orient(e.target.value)}><option value="9:16">竖屏 9:16</option><option value="16:9">横屏 16:9</option></select></label>
        <div><div className="sv-row">分辨率<span className="sv-grow"/><small>{pixels(ratio,quality)}</small></div>
          <Segment value={quality} label="分辨率" choices={[[720,'720p'],[1080,'1080p']]} onChange={resolution}/></div>
        <label>时长<select value={duration} onChange={e=>chooseTime(e.target.value)}><option value="auto">自动</option>
          {presets.map(n=><option value={n} key={n}>{n} 秒</option>)}<option value="custom">自定义</option></select></label>
        {duration==='custom'&&<label>秒数（1–300）<input type="number" min="1" max="300" step="1" value={custom} onChange={e=>setCustom(e.target.value)}/></label>}
      </div>
      {visual&&(general.error?<small role="alert">无法核对分析模型。<Btn onClick={general.reload}>重新核对</Btn></small>:
        <ResearchImageNotice model={general.value?.visualModel}/>)}
      <div className="sv-row"><small className="sv-grow">{duration==='auto'?'AI 规划时长，最长 5 分钟。':'最长 5 分钟。'}按目标分辨率直接缩放。</small>
        <Btn primary icon="spark" disabled={!valid} onClick={start}>{draft.status||'开始调研'}</Btn></div>
    </fieldset>
    {draft.error&&<div role="alert" className="sv-warning">{draft.error}</div>}
    <div className="sv-hint" role="status">
      {web?.search!==undefined?network:!hasLink&&!extra&&(general.loading?'正在检查联网调研状态…':
        <>暂时无法确认联网调研状态。<Btn onClick={general.reload}>重新检查</Btn></>)}
      请仅上传有权使用的素材。</div>
    {!w&&!attempt.current.id&&<details className="sv-location"><summary>项目保存位置</summary><ProjectDirectoryField draft={draft} update={update}/></details>}
    </main>
  </section>;
}

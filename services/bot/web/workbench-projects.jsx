import React,{useEffect,useRef,useState} from 'react';
import {projectScenes} from '../projects/scenes.mjs';
import {Icon} from './icons.jsx';
import {errorText} from './api.mjs';
import {api,useWorkbenchRead} from './workbench-data.mjs';

const scenes=Object.entries(projectScenes);
const sceneNotes={film:'参考片换角色、关键帧与成片',social:'选题策划、图文与发布排期'};
const projectLink=id=>'#/work/project/'+id;

export function ReadState({read}){
  if(read.error)return <div className="wb-alert" role="alert">{read.error}<button onClick={read.reload}>重试</button></div>;
  return read.loading?<p className="wb-muted" role="status">正在读取…</p>:null;
}

function ProjectLink({project,active}){
  return <a className="wb-project-link" href={projectLink(project.id)} title={project.name} aria-current={active?'page':undefined}>
    <Icon name="folder"/><span>{project.name}</span>
  </a>;
}

export function ProjectNav({route,projects,pins,query}){
  const [expanded,setExpanded]=useState({film:true,social:true});
  const selected=projects.find(p=>p.id===route.id);
  const currentScene=route.scene||selected?.sceneId;
  useEffect(()=>{if(currentScene)setExpanded(old=>({...old,[currentScene]:true}));},[currentScene,route.id]);
  const row=p=><ProjectLink key={p.id} project={p} active={route.id===p.id}/>;
  if(query.trim()){
    const matches=projects.filter(p=>p.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
    return <><p className="wb-nav-label">搜索结果</p>{matches.length?matches.map(row):<p className="wb-nav-note">没有匹配的项目</p>}</>;
  }
  const pinned=pins.map(id=>projects.find(p=>p.id===id)).filter(Boolean);
  return <>
    {!!pinned.length&&<><p className="wb-nav-label">置顶</p>{pinned.map(row)}</>}
    <p className="wb-nav-label">场景</p>
    {scenes.map(([id,label])=><div className="wb-scene" key={id}>
      <div className="wb-scene-head">
        <button className="wb-disclosure" aria-expanded={expanded[id]} aria-controls={'projects-'+id} onClick={()=>setExpanded(old=>({...old,[id]:!old[id]}))}><Icon name="chevron"/>{label}</button>
        <a className="wb-icon-button" href={'#/work/new/'+id} title={'新建'+label+'项目'} aria-label={'新建'+label+'项目'}><Icon name="plus"/></a>
      </div>
      <div id={'projects-'+id} className="wb-projects" hidden={!expanded[id]}>{projects.filter(p=>p.sceneId===id).map(row)}</div>
    </div>)}
  </>;
}

function SceneChoices({projects}){
  return <div className="wb-scene-grid">{scenes.map(([id,label])=><a className="wb-scene-card" href={'#/work/new/'+id} key={id}>
    <span className="wb-card-top"><Icon name={id} width="22" height="22"/><Icon name="plus"/></span>
    <strong>{label}</strong><span className="wb-muted">{sceneNotes[id]}</span>
    {projects&&<small>{projects.filter(p=>p.sceneId===id).length} 个项目</small>}
  </a>)}</div>;
}

export function ProjectHome({projects}){
  return <><h1>工作台</h1><h2 className="wb-section-title">工作场景</h2><SceneChoices projects={projects}/>
    {projects&&<><h2 className="wb-section-title">项目列表</h2>{projects.length?<div className="wb-list">{projects.map(p=><a href={projectLink(p.id)} key={p.id}>
      <Icon name="folder"/><span>{p.name}</span><small>{projectScenes[p.sceneId]||'未分类'}</small><Icon name="chevron"/>
    </a>)}</div>:<p className="wb-muted">还没有项目。选择一个场景即可创建。</p>}</>}
  </>;
}

export function NewProject({scene,onCreated}){
  const [name,setName]=useState(''),[goal,setGoal]=useState(''),[pending,setPending]=useState(false),[error,setError]=useState('');
  const submission=useRef(null),mounted=useRef(true);
  useEffect(()=>{mounted.current=true;return ()=>{mounted.current=false;};},[]);
  async function create(event){
    event.preventDefault();if(pending||!name.trim())return;
    submission.current??={action:'create',actionId:crypto.randomUUID(),sceneId:scene,name:name.trim(),goal:goal.trim()};
    setPending(true);setError('');
    try{
      const response=await api.call('project-action',submission.current);
      if(mounted.current)onCreated(response.result.id);
    }catch(failure){
      if(mounted.current){setError(errorText(failure));if(failure.code!=='network')submission.current=null;}
    }finally{if(mounted.current)setPending(false);}
  }
  if(!scene)return <><h1>新项目</h1><h2 className="wb-section-title">选择工作场景</h2><SceneChoices/></>;
  return <><a className="wb-back" href="#/work/new">‹ 返回</a><h1>新建{projectScenes[scene]}项目</h1>
    <form className="wb-form" onSubmit={create}>
      <label>项目名称<input autoFocus required maxLength={160} value={name} disabled={!!submission.current} onChange={e=>setName(e.target.value)} placeholder="给这个项目起个名字"/></label>
      <label>项目目标（选填）<textarea rows={3} maxLength={2000} value={goal} disabled={!!submission.current} onChange={e=>setGoal(e.target.value)}/></label>
      {error&&<p className="error" role="alert">{error}</p>}
      <button className="wb-primary" disabled={pending||!name.trim()}>{pending?'正在创建…':submission.current?'重试创建':'创建项目'}</button>
    </form></>;
}

export function ProjectPage({id,pinned,onPin,onChange,onTask}){
  const detail=useWorkbenchRead('project-detail',{projectId:id}),project=detail.value?.project;
  const [saving,setSaving]=useState(false),[error,setError]=useState('');
  async function classify(sceneId){
    if(!sceneId||saving)return;
    setSaving(true);setError('');
    try{await api.call('project-action',{action:'update',actionId:crypto.randomUUID(),projectId:id,revision:project.revision,sceneId});onChange();}
    catch(e){setError(errorText(e));}
    finally{setSaving(false);detail.reload();}
  }
  return <><ReadState read={detail}/>{project&&<>
    <div className="wb-heading"><h1>{project.name}</h1><button onClick={onPin} aria-pressed={pinned}>{pinned?'取消置顶':'置顶项目'}</button></div>
    <dl className="wb-meta"><dt>所属场景</dt><dd>{projectScenes[project.sceneId]||(project.status==='active'?<select aria-label="将项目归入场景" value="" disabled={saving} onChange={e=>void classify(e.target.value)}><option value="">未分类 · 选择场景</option>{scenes.map(([k,v])=><option key={k} value={k}>{v}</option>)}</select>:'未分类')}</dd>
      {project.goal&&<><dt>项目目标</dt><dd>{project.goal}</dd></>}<dt>工作目录</dt><dd>{project.workspace}</dd></dl>
    {error&&<p className="error" role="alert">{error}</p>}
    <h2 className="wb-section-title">项目任务</h2>{detail.value.tasks.length?<div className="wb-list">{detail.value.tasks.map(t=><button key={t.id} onClick={()=>onTask(t.id)}><Icon name="tasks"/><span>{t.title}</span><Icon name="chevron"/></button>)}</div>:<p className="wb-muted">这个项目还没有任务。</p>}
  </>}</>;
}

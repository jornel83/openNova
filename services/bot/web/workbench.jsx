import React,{useEffect,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {projectScenes} from '../projects/scenes.mjs';
import {Icon} from './icons.jsx';
import {menus,staffViews,taskViews,workbenchRoute} from './workbench-navigation.mjs';
import {api,useWorkbenchRead} from './workbench-data.mjs';
import {errorText} from './api.mjs';
import {NewProject,ProjectHome,ProjectNav,ProjectPage,ReadState} from './workbench-projects.jsx';
import {TeamPanel} from './team.jsx';
import {TeamWatch} from './team-overview.jsx';
import {SkillLibrary} from './skills.jsx';
import {TaskPanel} from './tasks.jsx';
import './workbench.css';

const defaults={work:'#/work',staff:'#/staff/roster',tasks:'#/tasks/all'};
const railIcons={work:'home',staff:'staff',tasks:'tasks'};
const narrow=window.matchMedia('(max-width: 720px)');
function preference(key,fallback){
  try{return JSON.parse(localStorage.getItem('opennova.workbench.'+key))??fallback;}catch{return fallback;}
}
function storePreference(key,value){try{localStorage.setItem('opennova.workbench.'+key,JSON.stringify(value));}catch{}}
function savedSections(){
  const saved=preference('sections',{}),links={...defaults};
  for(const menu of Object.keys(menus)){
    const url=saved?.[menu];
    if(typeof url==='string'&&url.startsWith('#/')&&workbenchRoute(url).menu===menu)links[menu]=url;
  }
  return links;
}
function openingHash(){
  if(location.hash)return location.hash;
  let saved=preference('lastRoute',defaults.work);
  try{
    saved=sessionStorage.getItem('opennova.workbench.route')||saved;
  }catch{}
  return typeof saved==='string'&&saved.startsWith('#/')?saved:defaults.work;
}

function StaffArea({view,onTask}){
  const team=useWorkbenchRead(view==='roster'?'team':null),watch=useWorkbenchRead(view==='watch'?'team-watch':null);
  return <><h1>{staffViews[view]}</h1>
    {view==='roster'&&<><ReadState read={team}/><TeamPanel api={api} team={team.value} disabled={!!team.error} onSelect={onTask} onRefresh={team.reload}/></>}
    {view==='skills'&&<SkillLibrary api={api} initiallyOpen/>}
    {view==='watch'&&<><ReadState read={watch}/><TeamWatch api={api} watch={watch.value} onSelect={onTask} disabled={!!watch.error} onRefresh={watch.reload} initiallyOpen/></>}
  </>;
}
function TasksArea({route,snapshot}){
  const data=snapshot.value;
  const select=id=>{location.hash='#/tasks/'+route.view+(id?'/'+id:'');};
  return <>{!route.id&&<h1>{taskViews[route.view]}</h1>}<ReadState read={snapshot}/>
    {data&&<TaskPanel key={route.view+':'+data.projects?.state?.projectId} api={api} summary={data.tasks} projects={data.projects} team={data.team} selectedId={route.id} onSelect={select} online={!snapshot.error} busy={data.busy} workbenchSection={route.view}/>}
  </>;
}

function ProjectScope({catalog}){
  const [pending,setPending]=useState(false),[error,setError]=useState('');
  const {projects=[],state}=catalog.value||{};
  async function select(projectId){
    if(!state||pending)return;
    setPending(true);setError('');
    try{await api.call('project-action',{action:'select',actionId:crypto.randomUUID(),projectId,revision:state.revision,focus:'work'});}
    catch(e){setError(errorText(e));}
    finally{setPending(false);catalog.reload();}
  }
  return <div className="wb-scope"><label>当前项目<select value={state?.focus==='work'?state.projectId:''} disabled={!state||pending||!!catalog.error} onChange={e=>void select(e.target.value)}>
    {state?.focus!=='work'&&<option value="">选择工作项目</option>}
    {projects.filter(p=>p.status==='active').map(p=><option value={p.id} key={p.id}>{p.name}</option>)}
  </select></label>{error&&<p className="error" role="alert">{error}</p>}</div>;
}

function Workbench(){
  const [hash,setHash]=useState(openingHash),route=workbenchRoute(hash);
  const [compact,setCompact]=useState(narrow.matches),[drawer,setDrawer]=useState(false),[collapsed,setCollapsed]=useState(()=>preference('collapsed',false)===true);
  const [searching,setSearching]=useState(false),[query,setQuery]=useState('');
  const [pins,setPins]=useState(()=>{const ids=preference('pins',[]);return Array.isArray(ids)?ids.filter(id=>typeof id==='string'):[];});
  const links=useRef(null),main=useRef(null),navToggle=useRef(null);
  if(!links.current)links.current=savedSections();
  const data=useWorkbenchRead(route.menu==='tasks'?'snapshot':'projects',route.menu==='tasks'?{limit:20}:{});
  const catalog=route.menu==='tasks'?{...data,value:data.value?.projects}:data;
  const projects=catalog.value?.projects.filter(p=>p.status==='active'),project=projects?.find(p=>p.id===route.id);
  const sidebar=compact?drawer:!collapsed;
  const sectionLinks=route.menu==='staff'?staffViews:taskViews;
  let crumbs=[menus[route.menu]];
  if(route.menu==='work'){
    if(route.view==='new')crumbs=[...(route.scene?[projectScenes[route.scene]]:['工作台']),'新建项目'];
    if(route.view==='project')crumbs=[projectScenes[project?.sceneId]||'工作台',project?.name||'项目'];
  }else{crumbs.push(sectionLinks[route.view]);if(route.id)crumbs.push('任务详情');}
  useEffect(()=>{
    const changed=()=>{setHash(location.hash||defaults.work);setDrawer(false);setSearching(false);setQuery('');};
    const resize=()=>{setCompact(narrow.matches);setDrawer(false);};
    if(!location.hash)history.replaceState(null,'',openingHash());
    window.addEventListener('hashchange',changed);narrow.addEventListener('change',resize);
    return ()=>{window.removeEventListener('hashchange',changed);narrow.removeEventListener('change',resize);};
  },[]);
  useEffect(()=>{
    links.current[route.menu]=hash;
    try{sessionStorage.setItem('opennova.workbench.route',hash);}catch{}
    storePreference('lastRoute',hash);storePreference('sections',{...savedSections(),[route.menu]:hash});
    if(main.current)main.current.scrollTop=0;
  },[hash,route.menu]);
  useEffect(()=>{document.title=crumbs.at(-1)+' · OpenNova';},[crumbs.at(-1)]);
  useEffect(()=>{
    if(!drawer)return;
    const escape=event=>{if(event.key==='Escape'){setDrawer(false);navToggle.current?.focus();}};
    window.addEventListener('keydown',escape);return ()=>window.removeEventListener('keydown',escape);
  },[drawer]);
  function toggleNav(){
    if(compact){setDrawer(!drawer);return;}
    setCollapsed(!collapsed);storePreference('collapsed',!collapsed);
  }
  function togglePin(){
    const next=pins.includes(route.id)?pins.filter(id=>id!==route.id):[route.id,...pins];
    setPins(next);storePreference('pins',next);
  }
  const onTask=id=>{location.hash='#/tasks/all/'+id;};
  return <div className="wb-shell" data-sidebar={sidebar?'open':'closed'}>
    <nav className="wb-rail" aria-label="一级菜单">
      <button className="wb-icon-button wb-toggle" title={sidebar?'收起侧栏':'展开侧栏'} aria-label={sidebar?'收起侧栏':'展开侧栏'} aria-expanded={sidebar} aria-controls="wb-sidebar" ref={navToggle} onClick={toggleNav}><Icon name="panel"/></button>
      {Object.entries(menus).map(([key,label])=><a key={key} href={route.menu===key?hash:links.current[key]} aria-current={route.menu===key?'page':undefined} onClick={()=>setDrawer(false)}><Icon name={railIcons[key]} width="20" height="20"/><span>{label}</span></a>)}
    </nav>
    <aside id="wb-sidebar" className="wb-sidebar" hidden={!sidebar} aria-label={menus[route.menu]+'导航'}>
      <div className="wb-brand"><a href="#/work" onClick={()=>setDrawer(false)}>OpenNova</a>{route.menu==='work'&&<button className="wb-icon-button" title="搜索项目" aria-label="搜索项目" aria-expanded={searching} onClick={()=>{setSearching(!searching);setQuery('');}}><Icon name="search"/></button>}</div>
      <nav className="wb-secondary" aria-label="二级菜单" onClick={e=>{if(e.target.closest('a'))setDrawer(false);}}>
        {route.menu==='work'?<>
          <a className="wb-new" href="#/work/new" aria-current={route.view==='new'?'page':undefined}><Icon name="compose"/>新项目</a>
          {searching&&<input className="wb-search" autoFocus type="search" aria-label="按项目名搜索" placeholder="搜索项目" value={query} onChange={e=>setQuery(e.target.value)} onKeyDown={e=>{if(e.key==='Escape'){setSearching(false);setQuery('');}}}/>}
          <ProjectNav route={route} projects={projects||[]} query={query} pins={pins}/>
        </>:<><p className="wb-nav-label">{menus[route.menu]}</p>{Object.entries(sectionLinks).map(([key,label])=><a key={key} className="wb-section-link" href={'#/'+route.menu+'/'+key} aria-current={route.view===key?'page':undefined}>{label}</a>)}</>}
      </nav>
      {route.menu!=='work'&&<ProjectScope catalog={catalog}/>}
    </aside>
    <div className="wb-workspace" hidden={compact&&drawer}>
      <header className="wb-topbar"><nav aria-label="当前位置">{crumbs.map((label,index)=><React.Fragment key={index}>{index>0&&<span className="wb-slash" aria-hidden="true">/</span>}{index===crumbs.length-1?<span aria-current="page">{label}</span>:<a href={index===0?(route.menu==='work'&&route.view==='new'&&route.scene?'#/work/new':defaults[route.menu]):'#/tasks/'+route.view}>{label}</a>}</React.Fragment>)}</nav></header>
      <main className="wb-main" ref={main}><div className="wb-content">
        {route.menu==='work'&&<><ReadState read={catalog}/>
          {route.view==='home'&&<ProjectHome projects={projects}/>}
          {route.view==='new'&&<NewProject key={route.scene||'choose'} scene={route.scene} onCreated={id=>{catalog.reload();location.hash='#/work/project/'+id;}}/>}
          {route.view==='project'&&<ProjectPage key={route.id} id={route.id} pinned={pins.includes(route.id)} onPin={togglePin} onChange={catalog.reload} onTask={onTask}/>}
        </>}
        {route.menu==='staff'&&<><ReadState read={catalog}/><StaffArea view={route.view} onTask={onTask}/></>}
        {route.menu==='tasks'&&<TasksArea route={route} snapshot={data}/>}
      </div></main>
    </div>
  </div>;
}

createRoot(document.getElementById('root')).render(<Workbench/>);

import React,{useState} from 'react';
import {useWorkbenchRead} from './workbench-data.mjs';
import {BoardAvatar} from './team-board-icons.jsx';
import {ReadState} from './workbench-projects.jsx';
import {Glyph} from './staff-controls.jsx';
import {StaffSkills} from './staff-skills.jsx';
import {TaskViewBoundary} from './task-view-boundary.jsx';
import {StaffWatch} from './staff-watch.jsx';

export function useStaffHub(view){
  const skills=view==='skills', active=skills||view==='watch';
  const team=useWorkbenchRead(active?'team':null);
  const library=useWorkbenchRead(skills?'skills':null,{includeDisabled:true,management:true},5000);
  const dashboard=useWorkbenchRead(view==='watch'?'team-overview':null,{dashboard:true},5000);
  const badge=useWorkbenchRead(view&&view!=='watch'?'team-watch':null,{limit:1});
  const read=skills?library:dashboard;
  const [query,set]=useState({});
  const filters=query.view===view?query.filters:{},tab=query.view===view?query.tab:0;
  const members=(team.value?.members??[]).map((m,avatarIndex)=>({...m,avatarIndex}));
  const byId=new Map(members.map(m=>[m.id,m]));
  const watch=dashboard.value?.watch;
  return {active,skills,team,read,members,byId,filters,tab,unseen:(watch??badge.value)?.unacknowledged,
    ownerField:['owner','员工',members.map(m=>[m.id,m.name])],
    setTab:tab=>set({view,tab,filters:{}}),
    setFilters:filters=>set({view,tab,filters}),
    select:owner=>set({view,tab:skills&&tab===1?1:0,filters:{owner:owner===filters.owner?'':owner}}),
    reload:()=>{read.reload();team.reload();},
    disabled:!!(read.error||team.error)||!team.value};
}

export function StaffDirectory({hub,onSelect}){
  const {skills,members,tab,read,select,filters}=hub;
  function count(id){
    if(!read.value)return '–';
    if(!skills)return read.value.watch.alerts.filter(a=>a.ownerId===id&&a.acknowledgedAt==null).length;
    return tab===1?read.value.candidates.filter(c=>c.ownerId===id).length:
      read.value.skills.filter(s=>s.assignedBotIds.includes(id)).length;
  }
  return <div className="staff-directory"><p className="wb-nav-label">{skills?tab===1?'按员工查看候选':'按员工查看技能':'按员工查看待知晓提醒'}</p>
    {members.map(m=><button className="wb-section-link" key={m.id} aria-pressed={filters.owner===m.id}
      onClick={()=>{select(m.id);onSelect();}}><BoardAvatar member={m}/><span className="title">{m.name}</span><small>{count(m.id)}</small></button>)}
  </div>;
}

export function StaffHub({hub,projects,onTask}){
  const {read,skills,team,unseen}=hub;
  return <div className="staff-hub"><div className="panel">
    <div className="mobile-nav">{['skills','watch'].map((key,i)=><a className="wb-section-link" href={'#/staff/'+key}
      key={key} aria-current={skills===(i===0)?'page':undefined}><Glyph name={i?'bell':'library'}/>{i?'总管值守':'技能库'}
      {!!i&&unseen>0&&<span className="staff-count">{unseen}</span>}</a>)}</div>
    {team.error&&<ReadState read={team}/>}
    {read.loading?<div className="loader" role="status"><h1>{skills?'技能库':'总管值守'}</h1>正在读取…
      {[1,2,3,4].map(i=><i key={i}/>)}</div>:<ReadState read={read}/>}
    {read.value&&(skills?<StaffSkills hub={hub} onTask={onTask}/>:
      <TaskViewBoundary title="总管值守" reload={hub.reload}>
        <StaffWatch hub={hub} projects={projects} onTask={onTask}/>
      </TaskViewBoundary>)}
  </div></div>;
}

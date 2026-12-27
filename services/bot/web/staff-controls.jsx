import React, { useEffect, useRef, useState } from 'react';
import { api } from './workbench-data.mjs';
import { errorText } from './api.mjs';
import { Icon } from './icons.jsx';
import { BoardAvatar } from './team-board-icons.jsx';

export function Glyph({name,size=16}) {
  return <Icon className="ico" name={name} width={size} height={size} />;
}
export function Person({member}) {
  return member ? <span className="person"><BoardAvatar member={member}/><span title={member.name}>{member.name}</span></span> : '员工不可用';
}
export function Pair({label,children}) {
  return <div className="pair"><span>{label}</span><div>{children}</div></div>;
}
export function Hint({children}) {
  return <div className="hint"><Glyph name="boardInfo"/><span>{children}</span></div>;
}
export function Switch({title,note,checked,disabled,onChange}) {
  return <div className="setting"><div><strong>{title}</strong><p>{note}</p></div>
    <label className="switch"><input type="checkbox" role="switch" aria-label={title} checked={checked}
      disabled={disabled} onChange={e=>onChange(e.target.checked)}/><i/></label></div>;
}
export function Empty({title,children,action,label='清除筛选'}) {
  return <div className="empty"><Glyph name="box" size={32}/><h3>{title}</h3><p>{children}</p>
    {action&&<button className="wb-btn-secondary" onClick={action}>{label}</button>}</div>;
}

// A network retry replays the original id and preconditions even if a poll
// has already seen the write. Never mint a second operation on retry.
export function useStaffWrite(reload) {
  const [pending,setPending]=useState(false), [error,setError]=useState('');
  const [notice,setNotice]=useState(null),retry=useRef(null),busy=useRef(false);
  useEffect(()=>{
    if(!notice)return;
    const timer=setTimeout(()=>setNotice(null),notice.undo?7000:2400);
    return ()=>clearTimeout(timer);
  },[notice]);
  async function send(endpoint,body,message,done) {
    if(busy.current)return;
    const job=retry.current??{endpoint,body:{...body,actionId:crypto.randomUUID()},message,done};
    busy.current=true;setPending(true);setError('');setNotice(null);
    try{
      const value=await api.call(job.endpoint,job.body);
      retry.current=null;
      const {action,name,actionId}=job.body;
      let undo;
      if(action==='delete')undo=()=>send('skill-action',{action:'restore',name,deletionId:actionId,revision:value.result.revision},'已恢复技能和分配');
      if(job.endpoint==='team-watch-ack'&&!job.body.undoOf){
        const {id,taskId,runId,assignmentVersion}=job.body;
        undo=()=>send('team-watch-ack',{id,taskId,runId,assignmentVersion,undoOf:actionId},'已撤销知晓');
      }
      const syncing=value?.sync?.pending||value?.sync?.blocked;
      setNotice({text:syncing?job.message+'，员工分配仍待同步':job.message,undo});
      job.done?.(value);
    }catch(e){
      retry.current=e.code==='network'?job:null;
      setError(errorText(e));
    }finally{
      busy.current=false;setPending(false);reload();
    }
  }
  const feedback=error?<div className="error" role="alert">{error}
    {retry.current&&<button type="button" className="text-btn" disabled={pending} onClick={()=>send()}>重试上次操作</button>}</div>:null;
  const toast=notice&&<div className="staff-notice show" role="status"><Glyph name="checkcircle"/><span>{notice.text}</span>
    {notice.undo&&<button onClick={notice.undo}>撤销</button>}</div>;
  return {pending,blocked:pending||!!retry.current,send,feedback,toast,clear:()=>{if(!retry.current)setError('');}};
}

export function Dialog({title,children,close,side=false,footer,submit,save,write,disabled=false,reset}) {
  const ref=useRef(null);
  useEffect(()=>{
    const dialog=ref.current;
    dialog.showModal();
    if(dialog.querySelector('.delete-summary'))dialog.querySelector('.df button')?.focus();
    return ()=>dialog.close();
  },[]);
  const body=<>
    <header className="dh"><h2>{title}</h2><button type="button" className="wb-icon-btn" aria-label="关闭" onClick={close} disabled={write?.pending}><Glyph name="close"/></button></header>
    <div className={'inside'+(side?'':' content')}>{children}</div>
    {(footer||submit||write?.feedback)&&<footer className="df">{write?.feedback}
      {reset&&<button className="text-btn push" type="button" onClick={reset}>重置</button>}
      {submit&&<><button type="button" className="wb-btn-secondary" onClick={close} disabled={write?.pending}>取消</button>
        <button type="submit" className="wb-btn-primary" disabled={disabled||write?.blocked}>{write?.pending?'正在提交…':save}</button></>}{footer}</footer>}
  </>;
  return <dialog ref={ref} className={side?'staff-side':'staff-modal'} aria-label={title}
    onCancel={e=>{e.preventDefault();if(!write?.pending)close();}}
    onClick={e=>{
      if(e.target!==ref.current||write?.pending)return;
      const r=ref.current.getBoundingClientRect();
      if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)close();
    }}>
    {submit?<form onSubmit={e=>{e.preventDefault();if(!disabled&&!write?.blocked)submit(new window.FormData(e.currentTarget));}}>{body}</form>:body}
  </dialog>;
}
export const matches=(query='',...parts)=>parts.join(' ').toLowerCase().includes(query.trim().toLowerCase());

export function Toolbar({tabs,tab,setTab,filters,setFilters,fields,placeholder}){
  const [open,setOpen]=useState(false);
  const chips=fields.filter(([key])=>filters[key]);
  return <>
    <div className="bar">
      <div className="tabs">{tabs.map(([label,count],i)=><button key={label} className="tab" aria-pressed={i===tab}
        onClick={()=>{setFilters({});setTab(i);}}>{label}{count!=null&&<b>{count}</b>}</button>)}</div>
      <div className="tools"><label className="query"><Glyph name="search"/><input type="search" aria-label={placeholder}
        placeholder={placeholder} value={filters.q??''} onChange={e=>setFilters({...filters,q:e.target.value})}/></label>
        {!!fields.length&&<button className={'soft'+(chips.length?' chosen':'')} onClick={()=>setOpen(true)}><Glyph name="boardFilter"/>筛选</button>}</div>
    </div>
    {!!chips.length&&<div className="chips">{chips.map(([key,label,options])=><button key={key} className="chip"
      onClick={()=>setFilters({...filters,[key]:''})}>{options.find(([v])=>v===filters[key])?.[1]??label}<Glyph name="close" size={13}/></button>)}
      <button className="text-btn" onClick={()=>setFilters({})}>清除筛选</button></div>}
    {open&&<Dialog title="筛选" close={()=>setOpen(false)} save="应用筛选" reset={()=>{setFilters({});setOpen(false);}}
      submit={f=>{setFilters({...filters,...Object.fromEntries(f)});setOpen(false);}}>
      {fields.map(([key,label,options])=><label key={key} className="field">{label}<select name={key} defaultValue={filters[key]??''}>
        <option value="">全部{label}</option>{options.map(([id,text])=><option key={id} value={id}>{text}</option>)}
      </select></label>)}
    </Dialog>}
  </>;
}

import React,{useRef,useState} from 'react';
import {errorText} from './api.mjs';
import {useDeveloperMode} from './developer-mode.jsx';
import {taskStatusLabel} from './task-view.mjs';
import {EmployeeSkills} from './skills.jsx';
const fresh={name:'',role:'',instructions:'',enabled:true};
const labels={idle:'空闲',working:'执行中',queued:'排队中',blocked:'等待前置条件',waiting_input:'等待信息',paused:'已暂停或等待事件'};
export function TeamPanel({api,team,disabled,onSelect,onRefresh,createOnMount=false}){
  const {enabled}=useDeveloperMode();
  const [edit,setEdit]=useState(()=>createOnMount&&team?.enabled?{...fresh}:null),[error,setError]=useState(''),[pending,setPending]=useState(false),submission=useRef(null);
  if(!team)return null;
  async function save(e){e.preventDefault();setPending(true);setError('');submission.current??={...edit,action:edit.id?'update':'create',actionId:crypto.randomUUID()};
    try{await api.call('team-member',submission.current);submission.current=null;setEdit(null);onRefresh?.();}catch(e){setError(errorText(e));if(e.code!=='network')submission.current=null;}finally{setPending(false);}}
  return <section className="team-panel" aria-label="员工团队"><div className="task-heading"><h3>员工团队</h3><button disabled={disabled||pending||!team.enabled} onClick={()=>{submission.current=null;setEdit({...fresh});}}>添加员工</button></div>
    <p className="subtle">总管根据职责和工作要求分工，检查成果并跟进返工。需要你判断的事项会集中显示。</p>
    <label className="task-check"><input type="checkbox" checked={team.enabled} disabled={disabled||pending} onChange={async e=>{setPending(true);setError('');try{await api.call('team-member',{actionId:crypto.randomUUID(),action:'toggle',enabled:e.target.checked});onRefresh?.();}catch(e){setError(errorText(e));}finally{setPending(false);}}}/>启用团队派工</label>
    {error&&<p role="alert" className="error">{error}</p>}
    <div className="team-members">{team.members.map(m=><article key={m.id} className="team-member"><strong>{m.name}{m.chief?' · 总管':''}</strong><span>{m.role} · {m.enabled?labels[m.status]:'已停用'}</span>
      {m.tasks.map(t=><button key={t.id} onClick={()=>onSelect(t.id)}>{t.title} · {taskStatusLabel(t,enabled)||'待接续'}</button>)}
      {!m.chief&&<button disabled={disabled||pending||!team.enabled} onClick={()=>{submission.current=null;setEdit({id:m.id,revision:m.revision,name:m.name,role:m.role,instructions:m.instructions,enabled:m.enabled});}}>编辑员工</button>}
      <EmployeeSkills api={api} member={m} disabled={disabled||pending||!team.enabled}/></article>)}</div>
    {edit&&<form className="team-edit" onSubmit={save}><h4>{edit.id?'编辑员工':'添加员工'}</h4>
      <label>姓名<input autoFocus={createOnMount} required maxLength={40} value={edit.name} onChange={e=>setEdit({...edit,name:e.target.value})}/></label>
      <label>职责名称<input required maxLength={24} value={edit.role} onChange={e=>setEdit({...edit,role:e.target.value})}/></label>
      <label>工作要求<textarea rows={3} required maxLength={4000} value={edit.instructions} onChange={e=>setEdit({...edit,instructions:e.target.value})}/></label>
      <label className="task-check"><input type="checkbox" checked={edit.enabled} onChange={e=>setEdit({...edit,enabled:e.target.checked})}/>允许承接任务</label>
      {submission.current&&<p className="subtle">再次提交会核对同一操作，当前编辑不会替换上次提交。</p>}
      <div className="task-actions"><button disabled={disabled||pending} type="submit">{pending?'保存中…':'保存员工'}</button><button type="button" disabled={pending} onClick={()=>{setEdit(null);submission.current=null;}}>关闭编辑</button></div>
    </form>}
  </section>;
}
export function AssigneeSelect({team,value,onChange}){
  if(!team)return null;
  return <label>负责人<select value={value||''} onChange={e=>onChange(e.target.value)}><option value="">总管负责</option>{team.enabled&&team.members.filter(m=>!m.chief&&m.enabled).map(m=><option key={m.id} value={m.id}>{m.name} · {m.role}</option>)}</select></label>;
}

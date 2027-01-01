import React,{useState} from 'react';
import {useDeveloperMode} from './developer-mode.jsx';
import {taskStatusLabel} from './task-view.mjs';
import {watchPolicyDraft,watchPolicyBody} from './team-overview-view.mjs';
import {Glyph,Person,Pair,Hint,Empty,Dialog,Switch,Toolbar,matches,useStaffWrite} from './staff-controls.jsx';

const kinds={
  overdue:['已逾期','alert','red'],blocked:['等待较久','timer','orange'],
  no_activity:['无新进展','pulse','violet'],due_soon:['即将到期','clock','blue']
};
const rank=Object.keys(kinds);
function timeText(a,now){
  const stamp=a.dueAt??a.observedSince??a.lastActivityAt;
  const minutes=Math.max(0,Math.floor(Math.abs(stamp-now)/60000));
  const span=minutes===0?'不足 1 分钟':minutes>=1440?Math.floor(minutes/1440)+' 天':minutes>=60?Math.floor(minutes/60)+' 小时':minutes+' 分钟';
  return {overdue:'逾期 '+span,blocked:'已等待 '+span,no_activity:span+'无进展',due_soon:'还剩 '+span}[a.type];
}
function Badge({alert}){
  const [title,icon,color]=kinds[alert.type];
  return <span className={'badge '+color}><Glyph name={icon} size={14}/>{title}</span>;
}
function Rules({initial,close,write,disabled}){
  const [draft,set]=useState(()=>watchPolicyDraft(initial));
  const body=watchPolicyBody(draft),change=(key,value)=>set({...draft,[key]:value});
  return <Dialog title="值守设置" close={close} write={write} disabled={disabled||!body} save="保存设置"
    submit={()=>write.send('team-watch-policy',body,body.enabled?'已保存值守设置':'已关闭值守，任务继续执行',close)}>
    <Switch title="启用总管值守" note="关闭后停止提醒，后台任务仍会继续。" checked={draft.enabled} onChange={v=>change('enabled',v)}/>
    <fieldset className="rule-fields" disabled={!draft.enabled}><legend>提醒规则</legend>
      {[['dueSoonMinutes','临近截止','距离截止时间小于或等于设定时长'],['blockedMinutes','等待较久','持续等待前置条件或外部事件'],
        ['inactiveMinutes','无新进展','执行期间未记录到新的工作进展']].map(([key,title,tip])=>
        <div className="setting" key={key}><div><strong>{title}</strong><p>{tip}</p></div>
          <label className="unit"><input type="number" required min="0" max="10080" step="any" aria-label={title}
            value={draft[key]} onChange={e=>change(key,e.target.value)}/>分钟</label></div>)}
      <p className="muted">填 0 关闭对应提醒。超过截止时间的未结束任务仍会提醒。</p>
      {!body&&<p className="error">时间需为 0 或 1 秒至 7 天。</p>}
      <Switch title="提高逾期任务的排队优先级" note="仅对已逾期且排队中的任务生效，不会重试或增加预算。"
        checked={draft.raiseQueuedPriority} onChange={v=>change('raiseQueuedPriority',v)}/>
    </fieldset>
  </Dialog>;
}

export function StaffWatch({hub,projects,onTask}){
  const {enabled}=useDeveloperMode();
  const {read,byId,tab,setTab,filters:f,setFilters}=hub;
  const {watch,tasks}=read.value,{alerts,observedAt:now,policy}=watch;
  const [side,setSide]=useState(null),[rules,setRules]=useState(null);
  const write=useStaffWrite(hub.reload),disabled=hub.disabled||write.blocked;
  const project=new Map(projects.map(p=>[p.id,p.name]));
  const projectName=t=>project.get(t?.projectId)??(t?.projectId?'项目已归档或不可用':'通用工作区');
  const taskMap=new Map(tasks.map(t=>[t.id,t]));
  const overdue=t=>Number.isSafeInteger(t.dueAt)&&t.dueAt>=0&&t.dueAt<=now&&
    ['queued','running','blocked','waiting_event','waiting_input'].includes(t.status);
  const metrics=[
    ['执行中','pulse','blue',tasks.filter(t=>t.status==='running')],
    ['排队中','queue','indigo',tasks.filter(t=>t.status==='queued')],
    ['待我处理','users','orange',tasks.filter(t=>t.needsAttention)],
    ['已逾期','clock','red',tasks.filter(overdue)],
    ['今日已验收','checkcircle','teal',tasks.filter(t=>t.acceptedToday)]
  ];
  const scoped=alerts.filter(a=>!f.owner||f.owner===a.ownerId);
  const unseen=scoped.filter(a=>a.acknowledgedAt==null).length;
  const rows=scoped.filter(a=>(tab===2||(a.acknowledgedAt!=null)===(tab===1))&&(!f.type||a.type===f.type)&&
    matches(f.q,a.title,a.ownerName,projectName(taskMap.get(a.taskId)),kinds[a.type][0]))
    .sort((a,b)=>rank.indexOf(a.type)-rank.indexOf(b.type)||b.createdAt-a.createdAt);
  const close=()=>{setSide(null);setRules(null);write.clear();};
  const ack=a=>write.send('team-watch-ack',{id:a.id,taskId:a.taskId,runId:a.runId,assignmentVersion:a.assignmentVersion,
    ackRevision:a.ackRevision??0},'已知晓，任务状态未变',close);
  const selected=side?.id&&alerts.find(a=>a.id===side.id);
  const task=selected&&taskMap.get(selected.taskId);
  const filtered=Object.values(f).some(Boolean);
  return <>
    <div className="heading"><div><h1>总管值守<span className={'live'+(policy.enabled&&!watch.problem?'':' off')}><i/>
      {watch.problem?'检查异常':policy.enabled?'值守中':'已关闭'}</span></h1><p>关注后台任务的截止时间、等待情况和执行进展。</p></div>
      <div className="buttons"><button className="wb-icon-btn sync" aria-label="刷新值守数据" onClick={hub.reload}><Glyph name="refresh"/></button>
        <button className="wb-btn-primary" onClick={()=>setRules(policy)}><Glyph name="tune"/>值守设置</button></div></div>
    {watch.problem&&<div role="alert" className="wb-alert">最近一次值守检查失败，提醒可能不完整。<button onClick={hub.reload}>重试</button></div>}
    {!side&&!rules&&write.feedback}
    <div className="metrics" aria-label="全团队任务概况">{metrics.map(([title,icon,color,group],i)=>
      <button key={title} className={'metric '+color} onClick={()=>setSide({metric:i})}><span><Glyph name={icon} size={17}/>{title}</span><strong>{group.length}</strong></button>)}</div>
    <Toolbar {...{tab,setTab,filters:f,setFilters}} tabs={[['待知晓',unseen],['已知晓',scoped.length-unseen],['全部提醒']]}
      fields={[hub.ownerField,['type','提醒类型',rank.map(k=>[k,kinds[k][0]])]]} placeholder="搜索任务"/>
    {!policy.enabled?<Empty title="总管值守已关闭" label="值守设置" action={()=>setRules(policy)}>开启后将按规则提醒，现有任务仍照常执行。</Empty>:
      !rows.length?<Empty title={filtered?'没有匹配的提醒':tab===0?'暂无待知晓提醒':tab===1?'暂无已知晓提醒':'暂无提醒'} action={filtered?()=>setFilters({}):null}>
        {filtered?'试试其他搜索词，或清除筛选条件。':'这里仅显示当前有效的后台任务提醒。'}</Empty>:
      <div className="list"><div className="watchgrid labelrow"><span>提醒类型</span><span>任务与项目</span><span className="who">负责人</span><span>提醒原因</span><span className="end">操作</span></div>
        {rows.map(a=>{
          const show=()=>setSide({id:a.id});
          return <article className="item watchgrid" key={a.id} onClick={e=>{if(!e.target.closest('button'))show();}}>
            <span className="category"><Badge alert={a}/></span>
            <button className="summary" onClick={show}><strong title={a.title}>{a.title}</strong><small>{projectName(taskMap.get(a.taskId))}<span className="mobile-person"> · {a.ownerName}</span></small></button>
            <span className="who"><Person member={byId.get(a.ownerId)}/></span>
            <span className={'reason '+kinds[a.type][2]}>{timeText(a,now)}</span>
            <span className="watch-actions">{a.acknowledgedAt!=null?<span className="read"><Glyph name="checkcircle"/>已知晓</span>:
              <button className="ack" aria-label={'知晓提醒 · '+a.title} disabled={disabled} onClick={()=>ack(a)}><Glyph name="check"/>知晓</button>}
              <button className="wb-icon-btn" aria-label={'查看任务 · '+a.title} onClick={show}><Glyph name="chevron"/></button></span>
          </article>;
        })}
        <div className="footnote"><Glyph name="boardInfo" size={15}/>知晓只会标记这条提醒，任务状态保持不变。</div>
      </div>}
    {side?.metric!=null&&<Dialog side title={metrics[side.metric][0]} close={close}>
      {metrics[side.metric][3].map(t=><button key={t.id} className="task-line" onClick={()=>onTask(t.id)}>
        <span className="summary"><strong>{t.title}</strong><small>{byId.get(t.ownerId)?.name} · {projectName(t)}</small></span>
        <span className="badge slate">{side.metric===4?'已验收':taskStatusLabel(t,enabled)}</span><Glyph name="chevron"/></button>)}
      {!metrics[side.metric][3].length&&<p className="muted">当前没有这类任务。</p>}
    </Dialog>}
    {side?.id&&<Dialog side title="任务详情" close={close} write={write} footer={selected&&<>
      <button className="wb-btn-secondary" onClick={()=>onTask(selected.taskId)}>打开任务</button>
      {selected.acknowledgedAt==null&&<button className="wb-btn-primary" disabled={disabled} onClick={()=>ack(selected)}>标记已知晓</button>}</>}>
      {!selected?<p>提醒已失效，请查看最新任务状态。</p>:<>
        <h2 className="task-heading">{selected.title}</h2><p className="muted">{projectName(task)}</p>
        <div className={'warning '+kinds[selected.type][2]}><Badge alert={selected}/><strong>{timeText(selected,now)}</strong></div>
        <section className="block"><h3>执行信息</h3><Pair label="负责人"><Person member={byId.get(selected.ownerId)}/></Pair>
          {task&&<><Pair label="任务状态">{taskStatusLabel(task,enabled)}</Pair><Pair label="优先级">{{high:'高',low:'低'}[task.priority]??'普通'}</Pair></>}
          {selected.dueAt!=null&&<Pair label="截止时间">{new Date(selected.dueAt).toLocaleString('zh-CN')}</Pair>}
          <Pair label="首次提醒">{new Date(selected.createdAt).toLocaleString('zh-CN')}</Pair></section>
        <section className="block"><h3>最近进展</h3>
          <p>{selected.lastActivityAt?'最近一次活动在 '+new Date(selected.lastActivityAt).toLocaleString('zh-CN'):
            selected.observedSince?'自 '+new Date(selected.observedSince).toLocaleString('zh-CN')+' 起持续等待。':
            task?.updatedAt?'任务最近更新于 '+new Date(task.updatedAt).toLocaleString('zh-CN'):'打开任务可查看完整执行记录。'}</p></section>
        <section className="block"><h3>总管建议</h3><p>{selected.reason}</p></section>
        <Hint>知晓提醒不会重新运行、改派或关闭任务。</Hint>
      </>}
    </Dialog>}
    {rules&&<Rules initial={rules} write={write} close={close} disabled={hub.disabled}/>}
    {write.toast}
  </>;
}

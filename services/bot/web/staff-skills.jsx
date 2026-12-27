import React,{useEffect,useRef,useState} from 'react';
import {api,useWorkbenchRead} from './workbench-data.mjs';
import {BoardAvatar} from './team-board-icons.jsx';
import {SkillCandidate,EvaluationHistory,SkillCatalogProblems,ProgramFiles} from './skills.jsx';
import {candidateEvaluation,evaluating} from './skill-evaluation.jsx';
import {skillSourceLabel,skillVersionLabel as version} from './skill-view.mjs';
import {Glyph,Person,Pair,Hint,Empty,Dialog,Switch,Toolbar,matches,useStaffWrite} from './staff-controls.jsx';

const date=t=>t?new Date(t).toLocaleString('zh-CN',{hour12:false}):'';
const candidateType=c=>c.baseSkill?'版本改进':'新技能';
const policyFields=[
  ['autoCandidate','自动整理经验候选','从验收通过的任务中提炼工作方法。'],
  ['autoEnable','自动启用新技能','满足条件时启用新技能，分配给总管和原执行人。'],
  ['autoEvaluate','自动评估改进版本','用历史音乐对比新旧灯光程序，运行本地副本并调用模型。'],
  ['autoRepair','自动修复并重新评估','评估失败或质量下降时优化程序副本，最多 3 轮，会消耗模型额度。'],
  ['autoPromote','自动升级默认版本','仅在回归达标且总管建议升级时替换，复核确认退化后会自动回退。']
];
function HistoryState({read}){
  if(read.error)return <div className="error" role="alert">{read.error}<button type="button" className="text-btn" onClick={read.reload}>重试</button></div>;
  return read.loading?<p role="status">正在读取版本…</p>:null;
}
function SymbolIcon({name}){
  const [icon,color]=/music|audio|light/.test(name)?['waves','violet']:/image|photo/.test(name)?['image','blue']:
    /video|film/.test(name)?['film','teal']:/code|review/.test(name)?['code','indigo']:
    /hardware/.test(name)?['chip','orange']:['book','blue'];
  return <span className={'symbol '+color} style={{'--size':'40px'}}><Glyph name={icon} size={22}/></span>;
}
const canDelete=skill=>skill?.source==='learned';
function Menu({anchor,open,close,skill}){
  const ref=useRef(null);
  useEffect(()=>{
    const el=ref.current;
    el.showModal();
    el.style.left=Math.max(6,anchor.right-el.offsetWidth)+'px';
    el.style.top=Math.max(6,anchor.bottom+el.offsetHeight+10<window.innerHeight?anchor.bottom+4:anchor.top-el.offsetHeight-4)+'px';
    window.addEventListener('resize',close);
    return ()=>{el.close();window.removeEventListener('resize',close);};
  },[]);
  return <dialog ref={ref} className="staff-popup" aria-label="技能操作" onClick={e=>{if(e.target===ref.current)close();}} onCancel={close}>
    {[['detail','技能详情','book'],['edit','编辑技能','compose'],['assign','分配员工','staff'],['versions','版本记录','history'],['delete','删除技能','trash']].filter(([key])=>key!=='delete'||canDelete(skill)).map(([key,label,icon])=>
      <React.Fragment key={key}>{key==='delete'&&<hr/>}<button className={'wb-section-link'+(key==='delete'?' delete-link':'')} onClick={()=>open(key)}><Glyph name={icon}/>{label}</button></React.Fragment>)}
  </dialog>;
}
function SkillRow({skill:s,open,hub,disabled}){
  const members=s.assignedBotIds.map(id=>hub.byId.get(id)).filter(Boolean);
  return <article className="skillgrid item" onClick={e=>{if(!e.target.closest('button'))open('detail');}}>
    <button className="skill-identity" onClick={()=>open('detail')}><SymbolIcon name={s.name}/>
      <span className="summary"><strong title={s.name}>{s.name}</strong><small title={s.description}>{s.description}</small></span></button>
    <span className="origin">{skillSourceLabel(s.source)}</span>
    <button className="ver text-btn" aria-label={s.name+'的版本记录'} title={s.version} onClick={()=>open('versions')}><Glyph name="history"/><span>{version(s.version)}</span></button>
    <button className="stack" aria-label={'分配'+s.name} title={members.map(m=>m.name).join('、')||'分配员工'} onClick={()=>open('assign')}>
      {members.slice(0,3).map(m=><BoardAvatar member={m} key={m.id}/>)}{members.length>3&&<b>+{members.length-3}</b>}<i><Glyph name="plus" size={13}/></i></button>
    <button className="state toggle" role="switch" aria-label={'启用'+s.name} aria-checked={s.enabled} onClick={()=>open('toggle')} disabled={disabled}>
      <span className="switch-track"/><span className="state-title">{s.enabled?'已启用':'已停用'}</span></button>
    <button className="wb-icon-btn" aria-label={s.name+'的更多操作'} onClick={e=>open('menu',e.currentTarget.getBoundingClientRect())}><Glyph name="dots"/></button>
  </article>;
}

function SkillDetails({s,hub,open,close,versions,disabled,write}){
  const history=useWorkbenchRead('skill-history',{name:s.name},15000);
  const items=history.value?.versions??[],v=items.find(item=>item.version===s.version);
  return <Dialog side close={close} write={write} title="技能库" footer={<>
    <button className="text-btn push" disabled={disabled} onClick={()=>open('toggle')}>{s.enabled?'停用技能':'启用技能'}</button>
    <button className="wb-btn-secondary" onClick={()=>open('edit')}><Glyph name="compose"/>编辑技能</button>
    <button className="wb-btn-primary" onClick={()=>open('assign')}><Glyph name="staff"/>分配员工</button></>}>
    <div className="intro"><SymbolIcon name={s.name}/><div><h2>{s.name}</h2><p>{s.description}</p></div></div>
    <div className="tabs detail-tabs"><button className="tab" aria-pressed={!versions} onClick={()=>open('detail')}>技能详情</button>
      <button className="tab" aria-pressed={versions} onClick={()=>open('versions')}>版本记录 <b>{s.versions.length}</b></button></div>
    <HistoryState read={history}/>
    {history.value?.revision!==undefined&&history.value.revision!==s.revision?<Hint>版本已更新，请关闭详情后重新查看。</Hint>:versions?<>{items.map(z=>
      <div className="version-line" key={z.version}><span className={'bead '+(z===v?'active':'')}/><div className="grow">
        <h3 title={z.version}>{version(z.version)} {z===v&&<span className="badge blue">当前版本</span>}</h3><small>{date(z.createdAt)}</small>
        <p>{z.changeNote||z.description}</p><details><summary>查看此版内容</summary><p>{z.content}</p><ProgramFiles item={z}/></details></div>
        {z!==v&&<button className="wb-btn-secondary" disabled={disabled} onClick={()=>open('rollback',z.version)}>使用此版本</button>}</div>)}
      <Hint>切换版本只影响新任务，已分配员工和历史版本会保留。</Hint></>:<>
      <section className="block"><h3>基本信息</h3><Pair label="来源">{skillSourceLabel(s.source)}</Pair>
        <Pair label="当前版本"><button className="text-btn blue-text" onClick={()=>open('versions')}>{version(s.version)}</button></Pair>
        <Pair label="使用状态">{s.enabled?'已启用':'已停用'}</Pair><ProgramFiles item={s}/></section>
      <section className="block"><h3>已分配员工<button className="text-btn blue-text" onClick={()=>open('assign')}>修改</button></h3>
        <div className="wrap">{s.assignedBotIds.length?s.assignedBotIds.map(id=><Person key={id} member={hub.byId.get(id)}/>):'尚未分配'}</div></section>
      <section className="block"><h3>工作方法</h3><p className="prose">{v?.content}</p></section>
      <Hint>新任务按需使用当前版本。已启动的任务保留原版本和执行权限。</Hint>
      {canDelete(s)&&<button className="text-btn delete-link" onClick={()=>open('delete')} disabled={disabled}><Glyph name="trash"/>删除技能</button>}</>}
  </Dialog>;
}

function EditSkill({s,save,close,write,disabled}){
  const history=useWorkbenchRead(s?'skill-history':null,{name:s?.name},60000);
  const current=history.value?.versions.find(v=>v.version===s?.version);
  return <Dialog title={s?'编辑技能':'新建技能'} close={close} write={write} save={s?'保存新版本':'创建技能'}
    disabled={disabled||!!s&&(!current||history.value.revision!==s.revision||!!history.error)}
    submit={f=>save({action:'save',name:s?.name??f.get('name'),description:f.get('description').trim(),content:f.get('content').trim(),
      ...(s?{revision:s.revision,enabled:s.enabled,changeNote:f.get('change').trim()}:{enabled:f.has('enable')})},'已保存技能')}>
    <HistoryState read={history}/>
    {history.value&&history.value.revision!==s?.revision?<Hint>技能已被更新，请关闭并重新编辑。</Hint>:(!s||current)&&<>
      <label className="field">技能名称<input name="name" disabled={!!s} required maxLength={32} pattern="[a-z][a-z0-9]*(?:-[a-z0-9]+)*" defaultValue={s?.name} placeholder="例如 image-check"/></label>
      {!s&&<p className="muted">使用小写英文字母开头，可含数字和连字符，最长 32 位。</p>}
      <label className="field">简短说明<textarea name="description" rows={2} required maxLength={2000} defaultValue={s?.description}/></label>
      <label className="field">工作方法<textarea name="content" rows={8} required maxLength={64000} defaultValue={current?.content}/></label>
      {s?<label className="field">版本说明<input name="change" maxLength={100} required placeholder="简述本次调整"/></label>:
        <label className="checkline"><input type="checkbox" name="enable" defaultChecked/>创建后启用并分配给总管</label>}
    </>}
  </Dialog>;
}

function Policy({policy,save,close,disabled,write}){
  const [draft,set]=useState(policy);
  return <Dialog title="自主学习设置" save="保存设置" close={close} disabled={disabled} write={write}
    submit={()=>save({action:'policy',revision:draft.revision,...Object.fromEntries(policyFields.map(([key])=>[key,!!draft[key]]))},'已保存自主学习设置')}>
    {policyFields.map(([key,title,note],i)=><Switch key={key} title={title} note={note} checked={!!draft[key]} disabled={i>2&&!draft.autoEvaluate}
      onChange={value=>set({...draft,[key]:value,...key==='autoEvaluate'&&!value?{autoRepair:false,autoPromote:false}:{}})}/>)}
    <Hint>自动修复和自动升级需要开启自动评估。自动升级只影响新任务。</Hint>
  </Dialog>;
}

function SkillChange({dialog,hub,write,save,close,disabled}){
  const {type,s,extra}=dialog;
  const props={close,disabled,write,save};
  if(type==='policy')return <Policy {...props} policy={extra}/>;
  if(type==='new'||type==='edit')return <EditSkill {...props} s={s}/>;
  if(type==='ignore')return <Dialog {...props} title="忽略候选？" save="确认忽略"
    submit={()=>save({action:'ignore',candidateId:extra.id,revision:extra.revision},'已忽略候选')}>
    <p>从经验候选中移除「{extra.name}」。原始任务、评估记录和现有技能会保留。</p></Dialog>;
  const base={name:s.name,revision:s.revision};
  if(type==='assign')return <Dialog {...props} title="分配员工" save="保存分配" submit={f=>save({...base,action:'distribute',previous:s.assignedBotIds,
    botIds:[...new Set([...f.getAll('member'),...s.assignedBotIds.filter(id=>!hub.byId.has(id))])]},'已更新员工分配')}>
    <p className="muted">选择可以使用「{s.name}」的员工。{!s.enabled&&'停用期间仅能移除现有分配。'}</p>
    <div className="checks">{hub.members.map(m=>{
      const selected=s.assignedBotIds.includes(m.id);
      return <label key={m.id}><BoardAvatar member={m}/><span>{m.name}{m.enabled===false&&' · 已停用'}</span>
        <input type="checkbox" name="member" defaultChecked={selected} value={m.id} disabled={!selected&&(!s.enabled||m.enabled===false)}/></label>;
    })}</div>
  </Dialog>;
  if(type==='delete'&&!hub.read.value.skills.some(item=>item.name===s.name&&item.revision===s.revision&&canDelete(item))&&!write.blocked)
    return <Dialog title="技能已更新" close={close}><p>请关闭后重新查看，仅经验技能可以删除。</p></Dialog>;
  if(type==='delete')return <Dialog {...props} title="删除技能？" save="确认删除"
    submit={()=>save({...base,action:'delete',previous:s.assignedBotIds,relatedIds:s.relatedIds},'已删除「'+s.name+'」')}>
    <div className="delete-summary"><div className="intro"><SymbolIcon name={s.name}/><div><h3>{s.name}</h3>
      <p className="muted">{skillSourceLabel(s.source)} · 当前版本 {version(s.version)}</p></div></div>
      <Pair label="删除范围">技能及全部 {s.versions.length} 个版本{s.relatedIds.length>0&&'，以及 '+s.relatedIds.length+' 条关联的改进候选'}</Pair>
      {!!s.assignedBotIds.length&&<Pair label="取消分配">{s.assignedBotIds.map(id=>hub.byId.get(id)?.name||id).join('、')}</Pair>}
    </div>
    <Hint>新任务将无法使用这项技能。进行中的任务不受影响，已有评估记录会保留。</Hint>
  </Dialog>;
  if(type==='rollback')return <Dialog {...props} title={'切换到 '+version(extra)+'？'} save="确认切换"
    submit={()=>save({...base,action:'rollback',version:extra},'已切换版本')}>
    <p>「{s.name}」将从 {version(s.version)} 切换到 {version(extra)}。员工分配保持不变，进行中的任务沿用原版。</p></Dialog>;
  return <Dialog {...props} title={'停用「'+s.name+'」？'} save="停用技能"
    submit={()=>save({...base,action:'disable'},'技能已停用')}>
    <p>新任务将不再使用这项技能。员工分配、历史版本和正在执行的任务均保留。</p></Dialog>;
}

export function StaffSkills({hub,onTask}){
  const {read,filters:f,setFilters,tab,setTab,byId}=hub;
  const {skills,candidates,evaluations,policy}=read.value;
  const [side,setSide]=useState(null),[dialog,setDialog]=useState(null),[popup,setPopup]=useState(null);
  const write=useStaffWrite(hub.reload),disabled=hub.disabled||write.blocked;
  function close(){write.clear();setDialog(null);}
  function save(body,message){
    return write.send('skill-action',body,message,()=>{setDialog(null);setSide(null);});
  }
  function open(type,s,extra){
    setPopup(null);write.clear();
    if(type==='menu')setPopup({s,anchor:extra});
    else if(['detail','versions','candidate','record'].includes(type))setSide({type,s});
    else if(type==='toggle'&&!s.enabled)save({action:'enable',name:s.name,revision:s.revision},'技能已启用');
    else setDialog({type,s,extra});
  }
  const owned=skills.filter(s=>!f.owner||s.assignedBotIds.includes(f.owner));
  const drafts=candidates.filter(c=>!f.owner||c.ownerId===f.owner);
  const rows=tab===2?evaluations.filter(e=>matches(f.q,e.name,e.reason,date(e.createdAt))):
    tab===1?drafts.filter(c=>(!f.kind||f.kind===candidateType(c))&&matches(f.q,c.name,c.description,byId.get(c.ownerId)?.name)):
      owned.filter(s=>(!f.origin||s.source===f.origin)&&(!f.status||(s.enabled?'on':'off')===f.status)&&matches(f.q,s.name,s.description,skillSourceLabel(s.source)));
  const fields=tab===2?[]:tab===1?[hub.ownerField,['kind','候选类型',[['版本改进','版本改进'],['新技能','新技能']]]]:
    [hub.ownerField,['origin','来源',[...new Set(skills.map(s=>s.source))].map(v=>[v,skillSourceLabel(v)])],['status','使用状态',[['on','已启用'],['off','已停用']]]];
  const c=side?.type==='candidate'&&candidates.find(c=>c.id===side.s.id);
  const record=side?.type==='record'&&evaluations.find(r=>r.id===side.s.id);
  const detail=side&&['versions','detail'].includes(side.type)&&skills.find(s=>s.name===side.s.name&&(!s.firstRevision||side.s.revision>=s.firstRevision));
  const menuSkill=popup&&skills.find(s=>s.name===popup.s.name&&s.revision===popup.s.revision);
  const clear=()=>setFilters({});
  const hasFilter=Object.values(f).some(Boolean);
  return <>
    <div className="heading"><div><h1>技能库</h1><p>管理团队的工作方法与程序，分配技能并跟踪版本变化。</p></div>
      <div className="buttons"><button className="wb-btn-secondary" onClick={()=>open('policy',null,policy)}><Glyph name="tune"/>自主学习设置</button>
        <button className="wb-btn-primary" disabled={disabled} onClick={()=>open('new')}><Glyph name="plus"/>新建技能</button></div></div>
    <SkillCatalogProblems catalog={read.value}/>
    {!dialog&&!side&&write.feedback}
    <Toolbar {...{tab,setTab,filters:f,setFilters,fields}} tabs={[['全部技能',owned.length],['经验候选',drafts.length],['评估记录']]} placeholder={['搜索技能','搜索候选','搜索记录'][tab]}/>
    {!rows.length?hasFilter?<Empty title="没有匹配的结果" action={clear}>试试其他关键词，或清除筛选条件。</Empty>:
      <Empty title={['暂时没有技能','暂无经验候选','暂无评估记录'][tab]} action={!tab?()=>open('new'):null} label="新建技能">
        {['可以从一次验收通过的工作中提炼技能。','任务验收后，新整理的工作方法会出现在这里。','评估候选后，可在这里查看结果。'][tab]}</Empty>:
      <div className="list">
        {tab===0&&<div className="skillgrid labelrow"><span>技能名称</span><span className="origin">来源</span><span>当前版本</span><span>分配员工</span><span>启用状态</span></div>}
        {tab===0&&rows.map(s=><SkillRow key={s.name} skill={s} hub={hub} disabled={disabled} open={(type,extra)=>open(type,s,extra)}/>)}
        {tab===1&&rows.map(c=><article className="candidate" key={c.id} onClick={()=>open('candidate',c)}>
          <div className="row-flex"><SymbolIcon name={c.name}/><div className="grow"><h3>{c.name}
            <span className={'badge '+(c.baseSkill?'violet':'blue')}>{candidateType(c)}</span></h3><p>{c.description}</p>
            <div className="orig"><Person member={byId.get(c.ownerId)}/><span>{date(c.createdAt)}</span></div></div>
            <button className="wb-btn-secondary">{candidateEvaluation(c,evaluations)?'查看评估':'审阅候选'}</button></div></article>)}
        {tab===2&&rows.map(r=><button className="record" key={r.id} onClick={()=>open('record',r)}>
          <SymbolIcon name={r.name}/><span className="summary"><strong>{r.name}</strong><small>{version(r.baseVersion)} → {version(r.programVersion)} · {date(r.createdAt)}</small></span>
          <span className={'badge '+(evaluating(r)?'blue':r.status==='failed'?'red':r.eligible?'teal':'orange')}>
            {evaluating(r)?'评估中':r.status==='failed'?'评估失败':r.eligible?'评估通过':r.decision==='keep'?'保留原版':'待核对'}</span>
          <span className="record-outcome">{r.rolledBack?'已回退':r.promoted?'已采用':r.decision==='promote'?'建议升级':'未升级'}</span><Glyph name="chevron"/></button>)}
      </div>}
    {side&&!c&&!detail&&!record&&!dialog&&<Dialog title="内容已更新" close={()=>setSide(null)}><p>此项已被其他操作更新，关闭后可查看最新列表。</p></Dialog>}
    {menuSkill&&<Menu anchor={popup.anchor} skill={menuSkill} close={()=>setPopup(null)} open={type=>open(type,menuSkill)}/>}
    {detail&&<SkillDetails key={detail.name+detail.revision} s={detail} hub={hub} write={dialog?null:write} open={(type,extra)=>open(type,detail,extra)}
      versions={side.type==='versions'} close={()=>setSide(null)} disabled={disabled}/>}
    {c&&<Dialog title="经验候选" side close={()=>setSide(null)}
      footer={<>{['ready','failed'].includes(c.status)&&<button className="text-btn push" disabled={disabled} onClick={()=>open('ignore',null,c)}>忽略候选</button>}
        <button className="wb-btn-secondary" onClick={()=>onTask(c.source.taskId)}>查看来源任务</button></>}>
      <div className="intro"><SymbolIcon name={c.name}/><Person member={byId.get(c.ownerId)}/></div>
      <details className="block"><summary>查看工作方法</summary><p className="prose">{c.content}</p></details>
      <SkillCandidate comparison api={api} candidate={c} disabled={disabled} library={read.value} onRefresh={result=>{
        hub.reload();if(result?.result?.kind==='head'){setSide(null);setTab(0);}
      }}/>
    </Dialog>}
    {record&&<Dialog title="评估记录" side close={()=>setSide(null)}>
      <EvaluationHistory comparison item={record} api={api} catalog={{value:read.value,refresh:hub.reload,setValue:hub.reload}} disabled={disabled}
        onRollback={body=>open('rollback',skills.find(s=>s.name===body.name),body.version)}/>
    </Dialog>}
    {dialog&&<SkillChange {...{hub,dialog,write,close,save}} disabled={hub.disabled}/>}
    {write.toast}
  </>;
}

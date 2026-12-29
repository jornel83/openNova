import React,{useState} from 'react';
import {Btn,Media} from './short-video-shared.jsx';
import {VisualResult,VisualBadge,VisualReview} from './short-video-visual.jsx';

const names={post:'仅调后期',local:'本地修复',pickup:'局部补拍',redo:'重做整镜',edit:'剪辑',insert:'替换画面'};
const layer={dialogue:'对白',teaching:'教学',title:'标题'};
const result={cleared:'抽查范围通过，请回看确认',unchanged:'目标时段画面未变化',unresolved:'未解决，请核对原片',review:'无法自动确认，请人工复核'};
const seen={none:'未设首帧',unknown:'无法判读',clear:'未检出叠字',suspect:'疑似有字',present:'检测到文字'};
const intervals=t=>t.from+'–'+t.to+' 秒';
export function RepairResult({version,act,canReview,onSuggest,model}){
  const check=version.verification;
  if(!check)return null;
  return <details className="sv-plan-notes" open={check.status==='unresolved'}>
    <summary>对比第 {check.base} 版 · {result[check.status]}</summary>
    {check.tasks.map(t=><div key={t.index}>
      <b>镜头 {t.index+1} · {intervals(t)} · {names[t.method]}</b>
      <p>{result[t.status]}</p>
      {canReview&&t.reviewScope?<VisualReview label={'第 '+version.number+' 版 · 镜头 '+(t.index+1)+' 修复验收'} act={act} model={model}
        target={{kind:'repair',index:t.index,image:version.video}} review={t.visualReview} onSuggest={value=>onSuggest(t.index,value)}/>:
        t.visualReview&&<div className="sv-vision"><VisualBadge review={t.visualReview}/><VisualResult review={t.visualReview}/></div>}
      {t.applied===false&&<p className="sv-warning">合成记录与修复要求不一致，请检查素材和实际处理范围。</p>}
      {!!t.frames?.length&&<small>抽查 {t.frames.length} 帧（含边界）。{t.frames.some(f=>f.edge&&f.changed===true)&&'相邻画面存在变化，请重点检查。'}</small>}
      <p>{t.frames?.map(f=>f.time+' 秒'+(f.edge?'（边界）':'')+(f.changed==null?'未判明':f.changed?'有变化':'无变化')+
        (!t.visualReview&&f.afterText?'，旧版文字检测待复核':'')).join(' · ')}</p>
    </div>)}
    {check.partial&&<p>仅抽查部分镜头，其他修改请回看确认。</p>}
    <small>抽帧只反映画面变化，不能证明台词、声音或整段文字均已修复。</small>
  </details>;
}

function Scope({w,act,plan,onScopeChange}){
  const shots=w.board.shots;
  const [index,set]=useState(plan?.tasks[0]?.index??0);
  const first=plan?.tasks[0];
  const begin=shots.slice(0,index).reduce((n,s)=>n+s.seconds,0);
  const end=begin+shots[index].seconds;
  const [from,start]=useState(first?.from??begin),[to,stop]=useState(first?.to??end);
  const [strategy,choose]=useState('auto');
  const invalid=from===''||to===''||+from<begin||+to>end||+to- +from<.04-1e-6;
  return <details className="sv-plan-notes" open={plan?.blocked}>
    <summary>{plan?'调整时段与处理方式':'定位并检查重复字幕'}</summary>
    <div className="sv-stack" onChange={()=>{if(plan)onScopeChange?.(plan.id);}}>
      <label>目标镜头<select value={index} onChange={e=>{
        const i=Number(e.target.value),at=shots.slice(0,i).reduce((n,s)=>n+s.seconds,0);
        set(i);start(at);stop(at+shots[i].seconds);
      }}>{shots.map((s,i)=><option key={i} value={i}>{i+1} · {s.title}</option>)}</select></label>
      <div className="sv-row">
        <label>成片起点（秒）<input type="number" min={begin} max={end} step=".01" value={from} onChange={e=>start(e.target.value)}/></label>
        <label>成片终点（秒）<input type="number" min={begin} max={end} step=".01" value={to} onChange={e=>stop(e.target.value)}/></label>
      </div>
      <small>第 {index+1} 镜从 {begin} 秒开始，到 {end} 秒前结束。终点不属于本段。</small>
      <label>处理方式<select value={strategy} onChange={e=>choose(e.target.value)}>
        <option value="auto">根据审阅结果建议</option>{['post','local','pickup','redo'].map(m=><option key={m} value={m}>{names[m]}</option>)}
      </select></label>
      <Btn disabled={invalid} onClick={()=>act('planRepair',{index,from:+from,to:+to,strategy,...(!plan?{request:'检查并移除重复字幕'}:{})})}>
        检查并预览方案</Btn>
      <small>请先复核目标时段的原片。确认方案前不会重做镜头或覆盖原片。</small>
    </div>
  </details>;
}

function SourceDetails({children,title}){
  const [opened,toggle]=useState(false);
  return <details onToggle={e=>toggle(e.currentTarget.open)}>
    <summary>{title}</summary>{opened&&children}
  </details>;
}

export function inspectionTargets(w){
  if(w.proposal||w.pendingRepair||w.lastCheck?.status!=='inspect')return [];
  return (w.lastCheck.indices??[]).filter(i=>{
    const shot=w.board.shots[i];
    return shot&&shot.useEmbedded===undefined&&!shot.fixText;
  });
}

export function RepairDetails({w,act,onScopeChange,regions=[],chooseRegions}){
  const p=w.proposal,r=p?.repair;
  const duplicates=w.duplicates??[];
  if(!r&&p||!w.board.shots.length)return null;
  if(w.pendingRepair)return <section className="sv-card sv-stack">
    <b>补拍已返回 · 合成后核对画面</b><p>保留原声。其他镜头不变。</p>
    <Btn onClick={()=>act('cancelRepair')}>撤回本次补拍</Btn></section>;
  const inspect=inspectionTargets(w);
  if(!r&&!w.currentVersion&&!inspect.length)return null;
  return <section className="sv-card sv-stack">
    {w.lastCheck?.status==='duplicate'&&<p role="alert" className="sv-warning">合成结果与第 {w.lastCheck.sameAs} 版完全相同，未新增版本。请重新检查修改范围。</p>}
    {!!inspect.length&&<>
      <p className="sv-warning" role="alert">镜头 {inspect.map(i=>i+1).join('、')} 有叠字风险，已暂停合成。请逐镜复核片内文字。</p>
      {inspect.map(index=>{
        const s=w.board.shots[index];
        return <div className="sv-stack" role="group" aria-label={'镜头 '+(index+1)+' · 复核片内文字'} key={index}>
          <div className="sv-row">
            <b className="sv-grow">第 {index+1} 镜 · {s.title} · {seen[s.audit?.embeddedText]??'需复核'}</b>
            <Btn disabled={s.locked} onClick={()=>act('textMode',{index,mode:'embedded'})}>不重复叠字</Btn>
            <Btn disabled={s.locked} onClick={()=>act('textMode',{index,mode:'overlay'})}>确认可加字幕</Btn>
          </div>
          {s.locked&&<small>请先在「镜头预览与单独重做」中解锁本镜。</small>}
          <SourceDetails title="查看原片"><Media w={w} id={s.raw||s.media} alt={'第 '+(index+1)+' 镜原片'}/></SourceDetails>
        </div>;
      })}
      <small>不重复叠字会跳过本镜的后期文字。选择后请再次合成审阅版。</small>
    </>}
    {!!duplicates.length&&<small>历史成片内容相同，均已保留。{duplicates.map(v=>'第 '+v.number+' 版与第 '+v.sameAs+' 版').join('、')}</small>}
    {r&&<>
      <h2>字幕修复方案</h2>
      {r.tasks.map(t=>{
        const keep=regions.find(r=>r.index===t.index)?.keep??[];
        const shot=w.board.shots[t.index],paid=t.method==='redo'||t.method==='pickup';
        return <div className="sv-stack" key={t.index}>
          <b>第 {t.index+1} 镜 · {intervals(t)} · {t.label}</b>
          <span>首帧 · {seen[t.frame]}　原片 · {seen[t.source]}　后期 · {t.post.map(k=>layer[k]).join('、')||'无叠字'}</span>
          {t.visualReview&&<div className="sv-vision"><VisualBadge review={t.visualReview}/><VisualResult review={t.visualReview}/></div>}
          {t.boundaries?.map(b=><small key={b.index}>边界对照 · {intervals(b)}，第 {b.index+1} 镜{seen[b.source]}，只检查，不修改。</small>)}
          {t.physical&&<small>原片实物标识已保留。</small>}
          {t.oldConflict&&<small>旧分镜含加字指令。重新制作时会从画面提示词中移除，原文保留。</small>}
          {t.replaceFrame&&<p className="sv-warning">原首帧有文字风险，本次不复用。确认后将按定妆参考重做，可能需要生成新首帧。</p>}
          <small>{t.method==='redo'?'整镜画面和原声将重新生成，原版本可回看。':t.method==='pickup'?'仅替换本段画面，沿用主镜原声。':'沿用原画面素材和原声。'}
            {paid?'需另行确认生成，可能计费。':'仅本机处理，不生成新镜头。'}</small>
          {t.removed?.map((o,i)=><small key={i}>移除{layer[o.kind]} · {+(o.start+t.start).toFixed(3)}–{+(o.end+t.start).toFixed(3)} 秒 · {o.text}</small>)}
          {t.method==='local'&&<><p>只修复勾选的区域。AI 提供的范围可能有偏差，请核对时段和位置，避开实物标识及需保留的文字。修复可能留下模糊或重影。</p>
            {t.regions.map((a,i)=><label className="sv-row" key={i}>
              <input type="checkbox" aria-label={'修复镜头 '+(t.index+1)+' 区域 '+(i+1)} checked={keep.includes(i)}
                onChange={e=>chooseRegions(t.index,e.target.checked?[...keep,i]:keep.filter(k=>k!==i))}/>
              <small>{+(a.start+t.start).toFixed(3)}–{+(a.end+t.start).toFixed(3)} 秒 · 横向 {Math.round(a.x*100)}%–{Math.round((a.x+a.w)*100)}% · 纵向 {Math.round(a.y*100)}%–{Math.round((a.y+a.h)*100)}%</small>
            </label>)}
            {!!t.regions.length&&!keep.length&&<small>请至少选择一个区域。</small>}</>}
          {t.reason&&<p role="alert" className="sv-warning">{t.reason}</p>}
          <SourceDetails title="对照首帧与原片"><div className="sv-compare">
            {shot.keyframe?.image&&<Media w={w} id={shot.keyframe.image} alt="原首帧"/>}
            <Media w={w} id={shot.raw||shot.media} alt="原片"/></div></SourceDetails>
        </div>;
      })}
      {r.blocked&&<p className="sv-warning">尚无可确认的方案。请指定一个镜头和处理范围，或放弃方案后手动编辑。</p>}
      {!!r.reused.length&&<small>沿用镜头 {r.reused.map(i=>i+1).join('、')}，不重做。</small>}
    </>}
    {(r||w.currentVersion)&&<Scope w={w} act={act} plan={r} onScopeChange={onScopeChange}/>}
  </section>;
}

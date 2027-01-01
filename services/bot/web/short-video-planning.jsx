import React,{useState} from 'react';
import {Btn,Dialog,Media,ResearchImageNotice,total} from './short-video-shared.jsx';
import {LinkAccess,useLinkAccess} from './short-video-access.jsx';
import {OverlayEditor} from './short-video-overlays.jsx';
import {normalizeOverlays} from '../projects/short-video-overlays.mjs';
import {scriptFields,scriptSpeech,hasOverlayRequest} from '../projects/short-video-script.mjs';

const observationLabels={
  observed:'已分析参考视频',blocked:'视频访问受限',skipped:'已跳过视频观察',
  unavailable:'浏览器观察不可用',failed:'视频分析未完成',no_video:'未发现可播放的视频',
};
function Observation({w,retry,disabled}){
  const o=w.research.observation??w.originalResearch.observation;
  const [expanded,expand]=useState(false);
  const sheets=o?.sheets||[],pages=o?.pages||sheets.length;
  const canRetry=!!w.brief.url&&(sheets.length>0||w.canObserveVideo!==false)&&
    !w.board&&!w.groups.length&&(o?.status!=='observed'||w.research.needsVideo);
  const access=useLinkAccess(w.projectId,canRetry&&!sheets.length?w.brief.url:'',{videoOnly:true});
  if(!o&&(!w.brief.url||w.canObserveVideo===false||access.invalid))return null;
  async function observe(){
    if(sheets.length||await access.request('status'))retry();
  }
  const stats=[Number.isFinite(o?.duration)&&o.duration>0&&'视频时长 '+Number(o.duration.toFixed(1))+' 秒',
    o?.count>0&&'抽取 '+o.count+' 帧',pages>0&&'拼图 '+pages+' 页'].filter(Boolean);
  return <section className="sv-tip sv-stack sv-observation" aria-label="参考视频">
    <div className="sv-row">
      <div className="sv-grow">
        <strong>{observationLabels[o?.status]||'尚未通过浏览器查看该链接'}</strong>
        {stats.length>0&&<p>{stats.join(' · ')} · 仅分析画面和可见字幕</p>}
        {o?.message&&<p>{o.message}</p>}
      </div>
      {canRetry&&<Btn disabled={disabled||w.visualModel===null||!sheets.length&&!access.ready} onClick={observe}>
        {o?'重试视频观察':'用浏览器查看视频'}</Btn>}
    </div>
    {canRetry&&<ResearchImageNotice model={w.visualModel}/>}
    {canRetry&&(sheets.length?<small>重试将复用已保存的拼图和调研文字，无需重新打开视频。</small>:<LinkAccess access={access} retry/>)}
    {sheets.length>0&&<details onToggle={e=>expand(e.currentTarget.open)}>
      <summary>查看抽帧拼图（{sheets.length} 页）</summary>
      {expanded&&sheets.map((id,i)=><Media key={id} w={w} id={id} alt={'参考视频拼图 '+(i+1)}/>)}
    </details>}
  </section>;
}

const credibilityLabels={high:'较高',medium:'中等',low:'较低'};
const taskKinds={search:'搜索',article:'文章',video:'视频',material:'素材',synthesis:'综合'};
const taskStates={pending:'待开始',running:'进行中',done:'已完成',reused:'已复用',skipped:'已跳过',failed:'失败'};
export function ResearchTasks({plan,status}){
  if(!plan)return null;
  const {tasks=[],gaps=[],conclusion}=plan;
  if(!tasks.length&&!gaps.length&&!conclusion)return null;
  const processed=tasks.filter(t=>['done','reused','skipped','failed'].includes(t.status)).length;
  const reused=tasks.filter(t=>t.status==='reused').length;
  const heading=<><strong>调研清单</strong>{tasks.length>0&&<small>已处理 {processed} / {tasks.length} 项{reused?' · 复用 '+reused+' 项':''}</small>}</>;
  const body=<>
    {tasks.length>0&&<ol aria-label="调研任务" className="sv-research-tasks">
      {tasks.map(t=>{
        const interrupted=t.status==='running'&&status!=='running';
        const state=interrupted?(status==='paused'?'已暂停':'未完成'):
          t.status==='pending'&&status!=='running'?'未开始':taskStates[t.status];
        return <li key={t.id} data-state={interrupted?'pending':t.status}>
          <small>{taskKinds[t.kind]}</small>
          <div>{t.title}{t.detail&&<small>{t.detail}</small>}</div>
          <span>{state}</span>
        </li>;
      })}
    </ol>}
    {conclusion&&<p>{conclusion}</p>}
    {gaps.length>0&&<p><strong>待核实</strong> {gaps.join(' · ')}</p>}
  </>;
  return status?<section className="sv-search-plan sv-research-plan">
    <div>{heading}</div>
    {tasks.length>0&&<progress aria-label="调研任务进度" max={tasks.length} value={processed}/>}
    {body}
  </section>:<details className="sv-search-plan sv-research-plan">
    <summary>{heading}{gaps.length>0&&<small>{gaps.length} 项待核实</small>}</summary>
    {body}
  </details>;
}

function SearchDirection({plan}){
  if(!plan)return null;
  const {subject,questions=[],queries=[]}=plan;
  if(!subject&&!questions.length&&!queries.length)return null;
  return <details className="sv-search-plan">
    <summary>搜索方向</summary>
    {subject&&<p><strong>选题</strong> {subject}</p>}
    {questions.length>0&&<><strong>调研问题</strong><ul>{questions.map((q,i)=><li key={i}>{q}</li>)}</ul></>}
    {queries.length>0&&<><strong>搜索词</strong><ul>{queries.map((q,i)=><li key={i}>{q}</li>)}</ul></>}
  </details>;
}

export function Research({w,act,go}){
  const result=w.originalResearch;
  const [summary,write]=useState(w.research.summary??'');
  const needsVideo=w.research.needsVideo;
  const [selected,tick]=useState(()=>result.sources.flatMap((s,i)=>w.research.sources.some(r=>r.url===s.url)?[i]:[]));
  const [seconds,change]=useState(w.research.seconds);
  const notes=w.research.videoNotes??result.videoNotes;
  const plan=w.research.searchPlan??result.searchPlan;
  const researchPlan=w.research.researchPlan??result.researchPlan;
  const canRefresh=!w.groups.length&&!w.board;
  const [subject,setSubject]=useState('');
  const needsSubject=!needsVideo&&!plan?.subject&&!w.brief.topic?.trim()&&(!w.brief.url||w.canObserveVideo||!!notes?.length);
  const hasVideo=!!notes?.length||(w.research.observation??result.observation)?.status==='observed';
  const invalidTime=!Number.isInteger(seconds)||seconds<1||seconds>300;
  const invalid=invalidTime||(!needsVideo&&!summary.trim());
  return <>
    <section className="sv-card sv-stack">
      <div className="sv-row"><h2 className="sv-grow">{result.title}</h2>
        <span className="sv-tag">{needsVideo?'等待视频':result.hasCharacters?'角色与场景':'无角色 · 关键帧'}</span></div>
      {!!result.webNotes?.length&&<div role="status" className="sv-tip">{result.webNotes.join(' ')}</div>}
      <Observation w={w} retry={()=>act('retryVideo',{summary,seconds,selected,...(w.visualModel?{allowAnalysis:true}:{})})} disabled={invalid}/>
      {!!notes?.length&&<details><summary>查看参考视频的画面依据</summary>
        {notes.map(({id,text,note},i)=><div className="sv-tip" key={i}>
          <strong>{id}</strong><p>{text}</p><small>{note}</small></div>)}
        <small>请在下方注明需要借鉴的部分。用户上传的角色图优先。</small>
      </details>}
      {needsVideo&&<p className="sv-hint">暂时没有可用的调研内容。可补充创作要求后重试视频观察，或返回修改选题。</p>}
      <label>{needsVideo?'补充创作要求':'调研结论与创作要求'}<textarea value={summary} rows={7} maxLength={2400} onChange={e=>write(e.target.value)}/></label>
      <div className="sv-row"><label>预计时长（秒）<input type="number" min="1" max="300" value={seconds} onChange={e=>change(Number(e.target.value))}/></label>
        <small>{w.brief.seconds?'按指定时长规划':needsVideo?'可修改预计时长':'AI 建议 '+result.seconds+' 秒'} · 最长 5 分钟</small></div>
    </section>
    {(canRefresh||!!result.sources.length||!!plan||!!researchPlan)&&<section className="sv-card sv-stack sv-sources">
      <div className="sv-row">
        <h2 className="sv-grow">调研资料</h2>
        {canRefresh&&<Btn disabled={invalidTime||!summary.trim()||(needsSubject&&!subject.trim())}
          onClick={()=>act('refreshResearch',{summary,seconds,...(needsSubject?{subject:subject.trim()}:{})})}>重新调研</Btn>}
      </div>
      {canRefresh&&<small>当前策划模型会按需联网搜索和补查（最多 4 组查询）。{hasVideo?'保留已有视频理解，无需重新取帧。':w.brief.url?'不会重新打开参考视频。':''}</small>}
      {canRefresh&&needsSubject&&<label>公开搜索主题<input type="text" maxLength={180} value={subject}
        placeholder="填写可公开检索的主题，素材内容不会用于搜索" onChange={e=>setSubject(e.target.value)}/></label>}
      <ResearchTasks plan={researchPlan}/>
      <SearchDirection plan={plan}/>
      {!result.sources.length&&<p className="sv-muted">暂无调研资料。</p>}
      {result.sources.map((s,i)=><div className="sv-source" key={i}><input type="checkbox" aria-label={'采用来源 '+(i+1)}
        checked={selected.includes(i)} onChange={()=>tick(selected.includes(i)?selected.filter(n=>n!==i):[...selected,i])}/>
        <div className="sv-grow">
          <div className="sv-row"><a href={s.url} target="_blank" rel="noopener noreferrer">{i+1}. {s.title}</a>
            {Object.hasOwn(credibilityLabels,s.credibility)&&<small>可信度{credibilityLabels[s.credibility]}</small>}</div>
          {s.reason&&<small><strong>入选理由</strong> {s.reason}</small>}
          <p>{s.excerpt}</p>
        </div></div>)}
    </section>}
    <div className="sv-row sv-footer">{!w.groups.length&&<Btn onClick={()=>go('brief')}>修改选题</Btn>}<span className="sv-grow"/>
      {!!w.groups.length&&<Btn onClick={()=>go('directions')}>查看已有方向</Btn>}
      {!needsVideo&&<Btn primary icon="spark" disabled={invalid}
        onClick={()=>act('directions',{summary,seconds,selected})}>生成创意方向</Btn>}</div>
  </>;
}

export function Directions({w,act,go}){
  const [group,setGroup]=useState(w.group),[choice,pick]=useState(w.choice);
  const [groups,setGroups]=useState(w.groups);
  const [edit,setEdit]=useState(null);
  const current=groups[group];
  function apply(){
    const rows=structuredClone(groups);
    rows[group].options[edit.index]={...edit.value,updated:true};
    setGroups(rows);pick(edit.index);setEdit(null);
  }
  return <>
    <div className="sv-row">
      <Btn onClick={()=>go('research')}>返回调研</Btn>
      {groups.length>1&&<select aria-label="历史方案" className="sv-fit" value={group} onChange={e=>{
        const value=Number(e.target.value);setGroup(value);pick(groups[value].recommended);
      }}>{groups.map((_,i)=><option key={i} value={i}>第 {i+1} 组</option>)}</select>}
      <span className="sv-grow"/><Btn icon="spark" onClick={()=>act('directions',{
        summary:current.research.summary,seconds:current.research.seconds,
        selected:w.originalResearch.sources.flatMap((s,i)=>current.research.sources.some(r=>r.url===s.url)?[i]:[]),
      })}>重新生成</Btn>
    </div>
    <div className="sv-directions">{current.options.map((o,i)=><article key={i} className={'sv-card '+(choice===i?'is-selected':'')}>
      <button type="button" className="sv-choose" aria-pressed={choice===i} onClick={()=>pick(i)}>
        <span className="sv-row"><span className="sv-number">{choice===i?'✓':'0'+(i+1)}</span>{current.recommended===i&&<span className="sv-tag">AI 推荐</span>}</span>
        <strong>{o.title}</strong><span className="sv-muted">{o.format}{o.updated?' · 已修改':''}</span>
        <span>{o.synopsis}</span><span className="sv-quote">“{o.hook}”</span>
        <small>{o.updated?'原推荐理由 · ':''}{o.reason}</small>
      </button>
      <Btn icon="pen" onClick={()=>setEdit({index:i,value:o})}>编辑</Btn>
    </article>)}</div>
    <div className="sv-row sv-footer"><small className="sv-grow">已选「{current.options[choice].title}」 · {current.research.seconds} 秒</small>
      <Btn primary icon="spark" onClick={()=>act('storyboard',{choice,group,option:current.options[choice]})}>生成剧本与分镜</Btn></div>
    {edit&&<Dialog title="编辑方向" close={()=>setEdit(null)} footer={<><Btn onClick={()=>setEdit(null)}>取消</Btn>
      <Btn primary disabled={['title','format','synopsis','hook'].some(k=>!edit.value[k].trim())} onClick={apply}>保存并选用</Btn></>}>
      <div className="sv-stack">{[['title','标题',60],['format','表现形式',40],['synopsis','故事梗概',500],['hook','开场白',300]].map(([k,label,max])=>
        <label key={k}>{label}<textarea rows={max>100?3:1} maxLength={max} value={edit.value[k]} onChange={e=>setEdit({...edit,value:{...edit.value,[k]:e.target.value}})}/></label>)}</div>
    </Dialog>}
  </>;
}

import {FirstFrames,ProductionNotes,estimate,generated,videoModels,videoJobs,videoApproval} from './short-video-production.jsx';
import {VisualAuto} from './short-video-visual.jsx';
const overlayLabels={dialogue:'对白字幕',teaching:'教学字幕',title:'标题标注'};
function ScriptPreview({shot}){
  const {visual,camera,narration,sound,overlays}=scriptFields(shot),speech=scriptSpeech(shot);
  return <>
    <p>{visual}</p>
    {shot.actions?.length>0&&<p>动作 · {shot.actions.join('，')}</p>}
    {camera&&<p>运镜 · {camera}</p>}
    {speech&&<div className="sv-quote">{speech}</div>}
    {narration&&<p>旁白 · {narration}</p>}
    {sound&&<p>声音 · {sound}</p>}
    {overlays.map((r,i)=><p key={i}>{overlayLabels[r.kind]} · {r.start}–{r.end} 秒 · {r.text}{r.enabled?'':'（关闭）'}</p>)}
  </>;
}
const invalidDuration=s=>!Number.isInteger(s.seconds)||s.seconds<1||s.seconds>15;
function invalidOverlays(s){
  if(!s.overlays)return false;
  try{normalizeOverlays(s.overlays,s.seconds);return false;}catch{return true;}
}
export function Board({w,act,go,shoot=false}){
  const [script,showScript]=useState(false),[cloud,showCloud]=useState(false);
  // Keep only user edits locally so fresh review badges and warnings appear
  // without resetting the selected shot or overwriting the subtitle editor.
  const [edits,setEdits]=useState({}),[index,select]=useState(0);
  const rows=w.board.shots.map((s,i)=>edits[i]?{...s,...edits[i]}:s);
  const [editLayers,showLayers]=useState(false);
  const shot=rows[index],fields=scriptFields(shot),speech=scriptSpeech(shot);
  const legacy=!generated(shot),original=w.board.shots[index];
  // Keep the active input stable while typing a new label or a partial quote.
  const projected=shot.visual!=null||hasOverlayRequest(original.prompt)||
    /(?:运镜|声音|音效|旁白|画外音|台词|对白)[：:]/u.test(original.prompt);
  const source=w.brief.files.find(f=>f.number===null&&/^(image|video)\//.test(f.type));
  const set=patch=>{
    const next={...edits[index],...patch};
    if(patch.lines&&speech!==shot.dialogue)next.dialogue=speech;
    if(patch.dialogue===''&&speech)next.lines=[];
    if(patch.dialogue!==undefined&&shot.lines){
      const list=next.dialogue.split('\n').filter(Boolean);
      next.lines=list.map((text,j)=>({...shot.lines[j],text}));
    }
    setEdits({...edits,[index]:next});
  };
  // Keep the source trim in the draft so undoing a model change restores it.
  const submission=rows.map((s,i)=>s.method===w.board.shots[i].method?s:{...s,offset:0});
  const dirty=JSON.stringify(w.board.shots)!==JSON.stringify(rows);
  const duration=total(rows);
  const badDuration=submission.findIndex(invalidDuration);
  const badTime=badDuration===-1?submission.findIndex(invalidOverlays):-1;
  const invalid=badDuration!==-1||badTime!==-1||submission.some(s=>!s.prompt.trim()||s.visual!==undefined&&!s.visual.trim()||!s.title.trim()||s.offset<0||s.offset>86400||s.generationSeconds!=null&&(!Number.isInteger(s.generationSeconds)||s.generationSeconds<1||s.generationSeconds>15));
  const hasRoles=!!w.board.looks.scene;
  const missing=Object.values(w.board.looks).filter(l=>!l.image||l.index!=null&&!w.assets?.[l.image]?.upload&&!l.number&&
    (w.board.shots[l.index].prompt!==rows[l.index].prompt||w.board.shots[l.index].visual!==rows[l.index].visual)).length;
  const pending=rows.filter((s,i)=>generated(s)&&(!s.media||
    ['method','dialogue','prompt','visual','camera','narration','sound','generationSeconds','cast','actions','lines'].some(k=>JSON.stringify(s[k])!==JSON.stringify(w.board.shots[i][k]))));
  const jobs=pending.length,work=videoJobs(pending);
  const start=()=>shoot&&work.notices.length?showCloud(true):act(shoot?'render':'looks',{shots:submission,allowGeneration:true});
  const confirmTitle=work.seedance&&work.cloud?'确认使用云端视频模型':work.seedance?'确认使用 Seedance':'确认使用 HappyWan';
  return <>
    <div className="sv-row"><strong className="sv-grow">{w.direction.title}</strong><Btn onClick={()=>showScript(true)}>完整剧本</Btn>
      <span className="sv-tag">{rows.length} 个镜头 · {duration} 秒</span><small>{w.brief.ratio} · {w.brief.quality}p</small></div>
    {w.direction.synopsis&&<p className="sv-tip">{w.direction.synopsis}</p>}
    {script&&<Dialog title="完整剧本" close={()=>showScript(false)}>
      <div className="sv-stack">{rows.map((s,i)=><section key={i}><b>{i+1} · {s.title} · {s.seconds} 秒</b>
        <ScriptPreview shot={s}/></section>)}</div>
    </Dialog>}
    {shoot&&estimate(w,work.spark)&&<small>本地 Spark{estimate(w,work.spark)}</small>}
    {cloud&&<Dialog title={confirmTitle} close={()=>showCloud(false)} footer={<>
      <Btn onClick={()=>showCloud(false)}>取消</Btn>
      <Btn primary onClick={()=>{showCloud(false);act('render',{shots:submission,allowGeneration:true,...videoApproval(work)});}}>确认并生成</Btn></>}>
      <div className="sv-stack">
        {work.notices.map(text=><p key={text}>{text}</p>)}
        {work.spark>0&&<p>另有 {work.spark} 个镜头使用本地 Spark。</p>}
        <small>{w.brief.ratio} · {w.brief.quality}p{work.seedance?' · Seedance 至少生成 4 秒，短镜头按分镜时长裁切。':''}</small>
      </div>
    </Dialog>}
    <VisualAuto w={w} act={act} disabled={dirty}/>
    {shoot&&<FirstFrames w={w} act={act} dirty={dirty} shots={rows}/>}
    <section className="sv-board">
      <nav aria-label="镜头列表">{rows.map((s,i)=><button type="button" className={i===index?'is-selected':''} key={i} onClick={()=>select(i)}>
        <span className="sv-number">{i+1}</span><span><strong>{s.title}</strong><small>{s.seconds} 秒{s.locked?' · 已锁定':''}{s.media?' · 已完成':''}</small></span></button>)}</nav>
      <div className="sv-card sv-stack">
        <div className="sv-row"><h2 className="sv-grow">镜头 {index+1}</h2>
          <Btn soft={shot.locked} onClick={()=>set({locked:!shot.locked})}>{shot.locked?'解锁':'锁定镜头'}</Btn></div>
        {shot.media&&<div className="sv-shot-media"><Media w={w} id={shot.media} alt={shot.title}/></div>}
        <fieldset className="sv-stack" disabled={shot.locked}>
          <label>标题<input maxLength={80} value={shot.title} onChange={e=>set({title:e.target.value})}/></label>
          <label>画面<textarea aria-label="画面与动作" disabled={shoot} maxLength={1200} rows={3}
            value={projected?fields.visual:shot.prompt} onChange={e=>set({[projected?'visual':'prompt']:e.target.value})}/></label>
          {projected&&shot.prompt!==fields.visual&&<details className="sv-location">
            <summary>查看分镜原文</summary><small>{shot.prompt}</small></details>}
          <label>运镜<input maxLength={500} value={fields.camera} placeholder="如固定机位、缓慢推进" onChange={e=>set({camera:e.target.value})}/></label>
          <label>台词<textarea aria-label="台词与声音" maxLength={500} rows={2} value={speech} onChange={e=>set({dialogue:e.target.value})}/></label>
          <label>旁白<textarea maxLength={500} rows={2} value={fields.narration} placeholder="只写不在台词中的画外旁白" onChange={e=>set({narration:e.target.value})}/></label>
          <label>声音<input maxLength={500} value={fields.sound} placeholder="环境声和音效" onChange={e=>set({sound:e.target.value})}/></label>
          <div className="sv-row"><b className="sv-grow">后期文字</b>
            <Btn disabled={invalidDuration(shot)} onClick={()=>showLayers(true)}>编辑本镜字幕与标题</Btn></div>
          <small>对白字幕由合成时的总开关控制，教学字幕和标题标注可独立启用。镜头中原有的招牌等实物文字可保留。</small>
          {fields.overlays.map((r,i)=><small key={i}>{overlayLabels[r.kind]} · {r.start}–{r.end} 秒 · {r.text}{r.enabled?'':'（关闭）'}</small>)}
          {!shot.overlays&&fields.overlays.length>0&&<small className="sv-warning">已从原文提取文字供核对，默认不叠加。</small>}
          {editLayers&&!invalidDuration(shot)&&<OverlayEditor shots={[shot]} settings={{captions:true}} storyboardIndex={index} close={()=>showLayers(false)}
            apply={patch=>{set({overlays:patch.overlays[0]});showLayers(false);}}/>}
          {!shoot&&<ProductionNotes shot={{...shot,dialogue:speech}} looks={w.board.looks} set={set}/>}
          {legacy&&<small>当前沿用原项目的本地制作方式{shot.method==='source'&&source?'（'+source.name+'）':''}。选择模型后才会切换。</small>}
          <div className="sv-row sv-shot-options"><label className="sv-grow">制作方式<select value={legacy?'':shot.method} onChange={e=>set({method:e.target.value})}>
            {legacy&&<option value="" hidden disabled>改用视频模型…</option>}
            {videoModels.map(([value,name])=><option key={value} value={value}>{name}</option>)}</select></label>
            <label>时长（秒）<input type="number" min="1" max="15" aria-invalid={invalidDuration(shot)} value={shot.seconds} onChange={e=>set({seconds:e.target.value===''?'':Number(e.target.value)})}/></label>
            {shot.method==='source'&&source?.type.startsWith('video/')&&<label>素材起点（秒）<input type="number" min="0" step="0.1" value={shot.offset} onChange={e=>set({offset:Number(e.target.value)})}/></label>}
          </div>
          {shot.method==='h3'&&<small>MiniMax H3 使用本地 Spark，多张参考图会先合成首帧。短镜头至少生成 4 秒再裁切。</small>}
          {shot.method==='happywan'&&<small>HappyWan 通过阿里云百炼生成。确认生成后将发送参考图和提示词，可能计费。</small>}
          {shot.method==='seedance'&&<small>火山方舟 Seedance 2.5 · {w.brief.ratio} · {w.brief.quality}p · 生成 4–15 秒，短于 4 秒的镜头按分镜裁切。首帧画幅需与项目一致。</small>}
          {!legacy&&!generated(original)&&<div><Btn onClick={()=>set({method:original.method,
            ...(shot.generationSeconds!==original.generationSeconds?{generationSeconds:original.generationSeconds}:{})})}>恢复本地制作方式</Btn></div>}
        </fieldset>
      </div>
    </section>
    {badDuration!==-1?<small className="sv-warning" role="alert">请将镜头 {badDuration+1} 的时长设为 1–15 秒的整数，再编辑字幕与标题。</small>:
      badTime!==-1?<small className="sv-warning">请核对镜头 {badTime+1} 的字幕和标题时间，不能超过镜头时长。</small>:
      invalid||duration>300?<small>请补齐标题和画面，每镜 1–15 秒，全片不超过 300 秒。</small>:
      !shoot&&<small>锁定后保留该镜头。已有角色和场景参考图会直接沿用，其余图片由 Spark 生成。</small>}
    <div className="sv-row sv-footer"><Btn onClick={()=>go(shoot?'looks':'directions')}>上一步</Btn><span className="sv-grow"/>
      {shoot&&dirty&&<Btn disabled={invalid||duration>300} onClick={()=>act('saveForFrames',{shots:submission})}>保存镜头设置</Btn>}
      {!shoot&&<Btn disabled={invalid||duration>300} onClick={()=>act('saveBoard',{shots:submission})}>保存分镜</Btn>}
      <Btn primary disabled={invalid||duration>300} onClick={start}>
        {shoot?(jobs?'生成 '+jobs+' 个镜头':'进入项目对话'):missing?'生成 '+missing+' 张'+(hasRoles?'定妆图':'关键帧'):'确认分镜，查看参考图'}</Btn>
    </div>
  </>;
}

import React,{useState} from 'react';
import {Btn,Dialog,Segment} from './short-video-shared.jsx';
import {embeddedWindows,normalizeOverlays,overlayPositions,overlayRows} from '../projects/short-video-overlays.mjs';
import {scriptFields} from '../projects/short-video-script.mjs';

const labels={dialogue:'对白字幕',teaching:'教学字幕',title:'标题标注'};
const positions={top:'上方',middle:'居中',bottom:'下方'};
const byKind=(rows,kind)=>rows.filter(r=>r.kind===kind);
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const line=(shot,kind,text='')=>({kind,text,start:0,end:shot.seconds,position:overlayPositions[kind],enabled:true});
const plain=(s,rows)=>rows.length===1&&rows[0].start===0&&rows[0].end===s.seconds&&rows[0].position==='bottom'&&rows[0].enabled;

export function stagedOverlays(shots,{overlays,subtitles}){
  return shots.map((s,i)=>{
    const line=subtitles?.[i]?.trim();
    // The legacy compose API sends every line, using dialogue equality to
    // clear overrides. Mirror that here so untouched narration and ASR survive.
    const subtitle=line===undefined?s.subtitle:line===s.dialogue?undefined:line;
    return {...s,overlays:overlays?.[i]??s.overlays,subtitle};
  });
}

// A caption parsed from an older visual description is a suggestion only.
// Never copy all suggestions or freeze automatically timed cues when editing one row.
function editable(s){
  let rows;
  try{rows=overlayRows(s);}
  catch{
    // A shortened shot may have a previously valid end time past the new cut.
    // Keep it editable; the Apply button still checks the new duration.
    rows=Array.isArray(s.overlays)?s.overlays.map(r=>({...r})):[];
    if(!byKind(rows,'dialogue').length)rows.push(...overlayRows({...s,overlays:undefined}));
  }
  if(!s.overlays){
    for(const r of scriptFields(s).overlays)if(r.kind!=='dialogue'||!rows.some(v=>v.kind==='dialogue'))rows.push({...r,enabled:false});
  }
  return rows;
}

function settingsFor(staged,initial,draft,settings,captions){
  const overlays=staged.map((_,i)=>settings.overlays?.[i]??null);
  const subtitles=staged.map(s=>s.subtitle??s.dialogue??'');
  let changed=!!settings.subtitles;
  for(const [i,shot] of staged.entries()){
    let rows=shot.overlays??[];
    for(const kind of Object.keys(labels)){
      const before=byKind(initial[i],kind),after=byKind(draft[i],kind);
      if(same(before,after))continue;
      const oldExplicit=byKind(rows,kind);
      rows=rows.filter(r=>r.kind!==kind);
      // Clearing an inherited narration needs an explicit mute. An empty subtitle
      // equal to the empty dialogue would be removed by the legacy API on save.
      if(kind==='dialogue'&&!after.length&&shot.narration&&!shot.dialogue){
        rows.push({...line(shot,'dialogue',shot.narration),enabled:false});
      }else if(kind==='dialogue'&&(!after.length||(!oldExplicit.length&&plain(shot,after)))){
        // Preserve the single-line API for older projects and manual SRT overrides.
        changed=true;
        subtitles[i]=after[0]?.text.trim()??'';
      }else rows.push(...after);
    }
    // Keep other extracted suggestions available after enabling a different track.
    if(!shot.overlays&&rows.length){
      for(const kind of ['teaching','title']){
        const prior=byKind(initial[i],kind);
        if(same(prior,byKind(draft[i],kind)))rows.push(...prior);
      }
    }
    const normalized=normalizeOverlays(rows,shot.seconds);
    if(!same(rows,shot.overlays??[]))overlays[i]=normalized;
  }
  return {captions,...(changed?{subtitles}:{}),...(overlays.some(Boolean)?{overlays}:{})};
}

export function OverlayEditor({shots,settings,close,apply,storyboardIndex}){
  const planning=storyboardIndex!=null;
  const [initial]=useState(()=>stagedOverlays(shots,settings).map(editable));
  const [draft,setDraft]=useState(initial),[kind,choose]=useState('dialogue');
  const [captions,toggle]=useState(settings.captions);
  const staged=stagedOverlays(shots,settings);
  const title=labels[kind];
  const update=(i,next)=>setDraft(draft.map((rows,n)=>i===n?next:rows));
  const patch=(i,row,values)=>update(i,draft[i].map(r=>r===row?{...r,...values}:r));
  const toggleAll=enabled=>setDraft(draft.map(rows=>rows.map(r=>r.kind===kind?{...r,enabled}:r)));
  const active=draft.flat().filter(r=>r.kind===kind&&r.enabled).length;
  let next;
  try{
    if(planning){
      const shot=shots[0];
      if(same(draft,initial)){
        if(shot.overlays)normalizeOverlays(shot.overlays,shot.seconds);
        next={overlays:[shot.overlays]};
      }else{
        const before=byKind(initial[0],'dialogue'),after=byKind(draft[0],'dialogue');
        const inherited=!shot.overlays?.some(row=>row.kind==='dialogue')&&same(before,after);
        const rows=draft[0].filter(r=>!inherited||r.kind!=='dialogue');
        if(!after.length&&before.length&&(shot.dialogue||shot.narration))
          rows.push({...line(shot,'dialogue',shot.dialogue||shot.narration),enabled:false});
        next={overlays:[normalizeOverlays(rows,shot.seconds)]};
      }
    }else next=settingsFor(staged,initial,draft,settings,captions);
  }catch{/* Keep invalid drafts visible. */}
  return <Dialog title={planning?'镜头 '+(storyboardIndex+1)+' · 后期文字':'编辑字幕'} close={close} footer={<>
    <Btn onClick={close}>取消</Btn>
    <Btn primary disabled={!next} onClick={()=>apply(next)}>{planning?'应用到分镜':'应用到下次合成'}</Btn>
  </>}>
    <div className="sv-stack">
      <Segment label="字幕类型" value={kind} choices={Object.entries(labels)} onChange={choose}/>
      <div className="sv-row">
        {kind==='dialogue'&&!planning?<>
          <b className="sv-grow">对白字幕总开关</b>
          <Segment label="对白字幕总开关" value={captions} choices={[[false,'关闭'],[true,'开启']]} onChange={toggle}/>
        </>:<>
          <b className="sv-grow">{title} · 已启用 {active} 条</b>
          <Btn onClick={()=>toggleAll(false)}>全部关闭</Btn><Btn onClick={()=>toggleAll(true)}>全部开启</Btn>
        </>}
      </div>
      <small>起止时间从本镜开头计，结束时刻不显示。{planning?'仅用于后期合成，具体显示可在审阅时调整。':'只改后期文字会沿用画面和原声。'}</small>
      {kind==='dialogue'&&!captions&&<p className="sv-tip">对白字幕已关闭，启用的对白仅保留在 SRT 文件里。</p>}
      {!next&&<p className="sv-warning" role="alert">请核对三类文字及时间。每条至少 0.04 秒且不超过镜头时长，每镜最多 32 条、共 4000 字。</p>}
      {draft.map((rows,i)=>{
        const shot=shots[i],lines=byKind(rows,kind),risk=embeddedWindows(shot),number=(storyboardIndex??i)+1;
        return <section key={i} className="sv-stack sv-card" aria-label={'镜头 '+number+' · '+title}>
          <div className="sv-row"><b className="sv-grow">{number} · {shot.title} · {shot.seconds} 秒</b>
            <Btn disabled={rows.length>=32} onClick={()=>update(i,[...rows,line(shot,kind)])}>添加{title}</Btn>
          </div>
          {!!risk.length&&<small className="sv-warning">本镜疑似已有片内文字。合成将跳过冲突时段，请在镜头检查中核对。</small>}
          {lines.map((row,n)=>{
            const label=title+' · 镜头 '+number+' · 第 '+(n+1)+' 条';
            return <div key={n} className="sv-stack">
              <div className="sv-row">
                <Btn soft={row.enabled} aria-pressed={row.enabled} aria-label={label+' 开关'}
                  onClick={()=>patch(i,row,{enabled:!row.enabled})}>{row.enabled?'已启用':'已关闭'}</Btn>
                {['start','end'].map((field,k)=><label key={field} style={{flex:'1 1 72px',minWidth:0}}>{k?'结束':'开始'}（秒）
                  <input type="number" min="0" max={shot.seconds} step=".01" aria-label={label+(k?' 结束':' 开始')} value={row[field]}
                    onChange={e=>patch(i,row,{[field]:e.target.value===''?'':Number(e.target.value)})}/></label>)}
                <label style={{flex:'1 1 76px'}}>位置<select aria-label={label+' 位置'} value={row.position}
                  onChange={e=>patch(i,row,{position:e.target.value})}>
                  {Object.entries(positions).map(([key,name])=><option key={key} value={key}>{name}</option>)}
                </select></label>
                <Btn aria-label={'删除'+label} onClick={()=>update(i,rows.filter(r=>r!==row))}>删除</Btn>
              </div>
              <textarea aria-label={label} rows={2} maxLength={500} value={row.text}
                onChange={e=>patch(i,row,{text:e.target.value})}/>
            </div>;
          })}
        </section>;
      })}
    </div>
  </Dialog>;
}

/** A local, bounded repair proposal. Only the host resolves the cut, references and receipts. */
import {randomUUID} from 'node:crypto';
import {clearClip,digest,ensure,isGeneratedShot,retakeMethod} from './short-video-model.mjs';
import {selectedShot,timelineShot} from './short-video-assembly.mjs';
import {activeOverlays,embeddedWindows,normalizeOverlays,overlayRows} from './short-video-overlays.mjs';
import {hasOverlayRequest} from './short-video-script.mjs';
import {subtitleDocument} from './short-video-cut.mjs';

const intersects=(a,b)=>a.start<b.end&&a.end>b.start;
const current=w=>w.versions.find(v=>v.number===w.currentVersion);
const round=n=>Math.round(n*10000)/10000;
const bounds=(shots,index)=>{
  const start=shots.slice(0,index).reduce((n,s)=>n+s.seconds,0);
  return {index,start,end:start+shots[index].seconds};
};
const actionNames={post:'调整后期字幕',local:'本地修复原片文字',pickup:'局部补拍画面',redo:'重做整镜'};
const removal=/重[叠复]|叠[字加]|[双两]重|多[了余]|[两二多][份次遍]|出现了两|重影|去[掉除字]|删|移除|擦除|消除|关闭|清除|遮挡/;
export const textIssue=s=>/字幕|标注|叠字|标题|屏显|贴字|双重文字|文字|重复显示|显示.{0,3}[两二]次|[「“”」].{0,16}(?:出现|显示).{0,4}[两二](?:次|遍)|去字|字卡|花字|[字行].{0,6}重复|重复.{0,8}[字行]|[「“”」].{0,32}重复|重复.{0,32}[「“”」]/.test(s);
const digit=s=>{
  if(/^\d+$/.test(s))return +s;
  const n=x=>'零一二三四五六七八九'.indexOf(x==='两'?'二':x);
  const [t,u]=s.split('十');
  return u===undefined?n(t):(t?n(t):1)*10+(u?n(u):0);
};
// A mention is not an instruction. Keep constraints out of both the target
// list and the text used to infer removal. Contradictions require a new scope.
const preserve=/保留|保持|维持|原样|照旧|不(?:变|动|改|删|修|去|做|调整|处理|要|必|用|需|得|能|可|许|进行|碰|重复)|禁止|无[需须]|勿|别(?:动|改|删|去|修|处理|调整|碰|管|换|重做|再)|避免(?:改|删|去|动)|没(?:有)?(?:问题|重复|叠字)|(?<!不)正常/u;
const ambiguous=/或|还是(?=第|镜头|\d)|不确定|可能是|除(?:了|去)?第.+(?:以外|之外|外)/u;
function clauses(request){
  // Convert an entire clock first: the trailing "22秒" in 00:21–00:22秒
  // must never become a free-standing request for the following shot.
  const s=request.normalize('NFKC').replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"/gu,'')
    .replace(/[\r\n]/gu,',').replace(/\s+/gu,'')
    .replace(/第([一二两三四五六七八九十\d]+(?:[、,和及与][一二两三四五六七八九十\d]+)+)镜/gu,
      (_,list)=>list.split(/[、,和及与]/).map(n=>'第'+n+'镜').join('、'))
    .replace(/第([一二两三四五六七八九十]+)秒/gu,(_,n)=>'第'+digit(n)+'秒')
    .replace(/第([一二两三四五六七八九十\d]+)(?:镜头?)?(?:-|~|–|—|至|到)第?([一二两三四五六七八九十\d]+)镜/gu,(_,a,b)=>{
      const start=digit(a),end=digit(b);
      if(start<1||end<start||end>60)return '无效时码';
      return Array.from({length:end-start+1},(_,i)=>'第'+(start+i)+'镜').join('、');
    })
    .replace(/\d+(?::\d+)+(?:\.\d+)?秒?/gu,clock=>{
      const parts=clock.replace(/秒$/u,'').split(':');
      if(parts.length>3||!parts.slice(1).every(v=>/^[0-5]\d(?:\.\d+)?$/u.test(v)))return '无效时码';
      return parts.reduce((n,v)=>60*n+Number(v),0)+'秒';
    });
  return s.split(/[,。;!?]|但是|但(?!凡)/u).filter(Boolean);
}

// Parse one positive scope or one exclusion at a time. null is an invalid
// scope, whereas [] means the clause names no location.
function ranges(s,spans,total,protectedRange=false,frame){
  if(s.includes('无效时码')||ambiguous.test(s)||/(?:^|[^\d.秒])-\d+(?:\.\d+)?秒/u.test(s))return null;
  const explicit=[...new Set([...s.matchAll(/(?:第?([一二两三四五六七八九十\d]+)(?:个)?镜(?:头)?|镜头([一二两三四五六七八九十\d]+))/gu)]
    .map(m=>digit(m[1]||m[2])-1))];
  if(explicit.some(i=>!spans[i]))return null;
  const intervals=[];
  for(const [,ordinal,n,m,direction] of s.matchAll(/(第)?(\d+(?:\.\d+)?)(?:秒?(?:-|~|–|—|到|至)第?(\d+(?:\.\d+)?))?秒(以前|之前|以后|之后|前(?!后)|后)?/gu)){
    if(direction){
      if(!protectedRange||m)return null;
      intervals.push(direction.endsWith('前')?[0,+n]:[+n,total]);
    }else if(m)intervals.push([+n,+m]);
    else if(ordinal&&!n.includes('.'))intervals.push([+n-1,+n]);
    else intervals.push([+n]);
  }
  if(!intervals.length){
    for(const m of s.matchAll(/(?<![\d.:])(\d{1,3}\.\d{3})(?![\d.])/gu))intervals.push([+m[1]]);
  }
  if(!intervals.length&&!explicit.length&&frame)intervals.push([frame.time]);
  if(!intervals.length)return explicit.map(i=>({...spans[i],from:spans[i].start,to:spans[i].end}));
  const results=[];
  for(const [from,to] of intervals){
    if(!(from>=0&&from<=total)||to!=null&&!(to>from&&to<=total))return null;
    for(const span of spans){
      if(to==null){
        if(from<span.start||from>=span.end&&!(from===total&&span.end===total))continue;
        results.push({...span,from:round(Math.max(span.start,from-.4)),to:round(Math.min(span.end,from+.6))});
      }else if(from<span.end&&to>span.start){
        const a=Math.max(span.start,from),b=Math.min(span.end,to);
        if(!protectedRange&&b-a<.04-1e-6)return null;
        results.push({...span,from:round(a),to:round(b)});
      }
    }
  }
  if(explicit.length&&(explicit.some(i=>!results.some(t=>t.index===i))||results.some(t=>!explicit.includes(t.index))))return null;
  return results;
}

function repairScope(shots,request,frame,selection){
  const spans=shots.map((_,i)=>bounds(shots,i)),total=spans.at(-1).end;
  const positive=[],excluded=[],keepKinds=[];
  const blocked={targets:[],intent:''};
  let chosen;
  if(selection){
    const {index,from,to}=selection;
    const span=spans[index];
    ensure(Number.isInteger(index)&&span&&Number.isFinite(from)&&Number.isFinite(to)&&
      from>=span.start&&to<=span.end&&to-from>=.04-1e-6);
    chosen=[{...span,from:round(from),to:round(to)}];
  }
  for(const part of clauses(request)){
    if(!preserve.test(part)){positive.push(part);continue;}
    const keep=ranges(part,spans,total,true);
    if(!keep)return blocked;
    if(keep.length)excluded.push(...keep);
    else if(cueKind(part))keepKinds.push(cueKind(part));
    // Untargeted "不要删除" also protects a paused frame. A separate
    // request to keep the soundtrack doesn't authorize or prohibit deletion.
    else if(!/其他|其它|其余|剩余|原声|音轨|配乐/u.test(part))return blocked;
  }
  const intent=positive.join(',');
  if(!intent)return blocked;
  const targets=chosen??ranges(intent,spans,total,false,frame);
  if(!targets?.length||targets.length>6||new Set(targets.map(t=>t.index)).size!==targets.length)return blocked;
  if(targets.some(t=>excluded.some(r=>r.from<t.to&&r.to>t.from)))return blocked;
  if(keepKinds.length&&(!cueKind(intent)||keepKinds.includes(cueKind(intent))))return blocked;
  return {targets,intent,keepKinds,excluded};
}

// An ordinal ("第22秒") describes [21,22). A player timestamp of 22.000
// belongs to the following shot. A boundary sample never expands scope.
export function locateRepair(shots,request,frame,selection){
  return repairScope(shots,request,frame,selection).targets;
}

export function overlayChanges(rows,shots){
  if(rows===undefined)return;
  ensure(Array.isArray(rows)&&rows.length===shots.length);
  return Array.from(rows,(row,i)=>row===null?null:normalizeOverlays(row,shots[i].seconds));
}
const windowFor=t=>({start:round(t.from-t.start),end:round(t.to-t.start)});
const known=s=>['suspect','present'].includes(s);
const geometry=r=>[r.x,r.y,r.w,r.h].every(Number.isFinite)&&r.x>=0&&r.y>=0&&r.w>=.01&&r.h>=.01&&
  r.h<=.22&&r.x+r.w<=1&&r.y+r.h<=1;
const cueKind=request=>/教学|步骤|调料|配方|用量/.test(request)?'teaching':/标题|标注/.test(request)?'title':
  /对白|对话|台词|旁白/.test(request)?'dialogue':null;
const cleanFrame=s=>s.keyframe?.image;
const sameSource=s=>!s.insert&&!s.timingPlan&&!s.manualOffset;
const physicalOnly=s=>sameSource(s)&&s.audit?.embeddedText==='clear'&&s.audit?.physicalText===true;

// Walk the actual selected source segments (including inserts and speed changes).
// The result always uses shot-local output seconds, never raw file offsets.
async function evidence(w,lib,t,inspect,signal,includeFrame=true){
  const shot=selectedShot(w,t.index),fps=w.fps??current(w)?.fps??30;
  const timeline=timelineShot(shot,lib,fps),slot=windowFor(t);
  const parts=timeline.segments??[{path:timeline.path,start:timeline.offset??0,end:(timeline.offset??0)+shot.seconds,frames:shot.seconds*fps}];
  let cursor=0,status='clear';
  const regions=[];
  for(const part of parts){
    const start=cursor,end=cursor+=part.frames/fps;
    if(!intersects(slot,{start,end}))continue;
    const scale=(part.end-part.start)/(end-start);
    const src=lib.get(part.path===timeline.path?(shot.raw||shot.media):(shot.insert?.raw||shot.insert?.media));
    ensure(src.path===part.path,'project_asset_changed');
    const a=part.start+(Math.max(slot.start,start)-start)*scale;
    const b=Math.min(part.end,part.start+(Math.min(slot.end,end)-start)*scale);
    if(physicalOnly(shot))continue;
    const report=await inspect({asset:src,start:a,end:b,signal});
    lib.get(src.id);
    if(report.status==='present'||report.status==='suspect'&&!known(status)||report.status==='unknown'&&status==='clear')status=report.status;
    for(const r of report.regions??[]){
      if(!geometry(r))continue;
      const from=round(Math.max(slot.start,start,Number.isFinite(r.start)?start+(r.start-part.start)/scale:start));
      const to=round(Math.min(slot.end,end,Number.isFinite(r.end)?start+(r.end-part.start)/scale:end));
      if(to-from>=.04)regions.push({x:r.x,y:r.y,w:r.w,h:r.h,start:from,end:to});
    }
  }
  // A weak local result must not erase a conflicting earlier visual finding.
  // Only freshly located regions can be selected for an in-place repair.
  const previous=shot.audit;
  if(sameSource(shot)&&!physicalOnly(shot)&&!known(status)&&
    (previous?.burnIn||known(previous?.embeddedText))&&
    (!previous.captionCandidates?.length||previous.captionCandidates.some(r=>intersects(r,slot))))status='suspect';
  const matching=activeOverlays(shot,w.captions).filter(o=>intersects(o,slot));
  const frame=includeFrame&&cleanFrame(shot);
  let frameStatus=frame?(await inspect({asset:lib.get(frame),signal})).status:'none';
  if(frame&&known(shot.keyframe.textStatus))frameStatus=shot.keyframe.textStatus;
  if(frame)lib.get(frame);
  const oldConflict=hasOverlayRequest(shot.prompt);
  return {...t,frame:frameStatus,source:status,physical:physicalOnly(shot),oldConflict,regions:regions.slice(0,24),
    post:[...new Set(matching.map(o=>o.kind))],locked:!!shot.locked};
}

// Older boards may have no audit at all. Do not trust a previous audit after
// changing footage or its time map. Give the editor a decision before mixing.
export async function checkOverlaySources(w,lib,inspect,signal){
  const shots=w.board.shots,indices=[];
  for(const [i,s] of shots.entries()){
    if(s.useEmbedded!==undefined&&!s.fixText||physicalOnly(s))continue;
    const active=activeOverlays(s,w.captions);
    if(!active.length)continue;
    // activeOverlays already subtracts the old, time-bounded bands. Legacy
    // audits may have burnIn but no embeddedText field. Keep this timing.
    if(!s.textRepair&&sameSource(s)&&(s.audit?.burnIn||s.audit?.captionCandidates?.length||
      ['clear','present','suspect'].includes(s.audit?.embeddedText)))continue;
    const span=bounds(shots,i);
    const data=await evidence(w,lib,{...span,from:span.start,to:span.end},inspect,signal,false);
    if(data.source==='clear')continue;
    const a=s.audit??={warnings:[],cues:[],missing:[],offset:s.offset??0};
    const message=data.source==='unknown'?'原片文字无法判读，请复核后再加字幕。':'原片疑似已有文字，请先复核冲突时段。';
    a.warnings=[...new Set([...(a.warnings??[]),message])];
    a.embeddedText=data.source;
    a.captionCandidates=data.regions;
    a.burnIn=known(data.source);
    const remaining=embeddedWindows(s);
    if(!data.regions.length||active.some(c=>remaining.some(r=>intersects(r,c))))indices.push(i);
  }
  return indices;
}

function removePost(s,t,request){
  const slot=windowFor(t);
  const kind=cueKind(request);
  if(!kind&&t.post.length>1&&!/全部|所有/.test(request))return false;
  const original=overlayRows(s);
  const removed=[];
  const next=original.flatMap(o=>{
    if(!o.enabled||!t.post.includes(o.kind)||kind&&o.kind!==kind||!intersects(o,slot))return [o];
    removed.push({kind:o.kind,text:o.text,start:Math.max(o.start,slot.start),end:Math.min(o.end,slot.end)});
    const pieces=[];
    if(slot.start-o.start>=.04)pieces.push({...o,end:slot.start});
    if(o.end-slot.end>=.04)pieces.push({...o,start:slot.end});
    return pieces.length?pieces:[{...o,enabled:false}];
  });
  if(next.length>32||digest(original)===digest(next))return false;
  s.overlays=normalizeOverlays(next,s.seconds);
  t.removed=removed;
  return true;
}

export async function repairProposal(w,lib,job,inspect,signal){
  const {request,feedback,selection,strategy='auto'}=job;
  ensure(strategy==='auto'||Object.hasOwn(actionNames,strategy));
  const shots=structuredClone(w.board.shots);
  const {targets,intent,keepKinds,excluded}=repairScope(shots,request,feedback?.frame,selection);
  const tasks=[],changed=[],pickups=[];
  const repair={id:randomUUID(),base:w.currentVersion??null,tasks,blocked:!targets.length};
  for(const target of targets){
    const t=await evidence(w,lib,target,inspect,signal),s=shots[t.index];
    t.boundaries=[];
    for(const n of [t.index-1,t.index+1]){
      if(!shots[n]||(n<t.index?t.from>t.start:t.to<t.end))continue;
      const span=bounds(shots,n);
      const edge=n<t.index?{from:span.end-.25,to:span.end}:{from:span.start,to:span.start+.25};
      const other=await evidence(w,lib,{...span,...edge},inspect,signal,false);
      t.boundaries.push({index:n,...edge,source:other.source,post:other.post});
    }
    const range=windowFor(t);
    const method=strategy!=='auto'?strategy:t.post.length?'post':t.regions.length?'local':'pickup';
    t.method=method;t.label=actionNames[method];tasks.push(t);
    if(s.locked)t.reason='镜头已锁定，需先解锁。';
    else if(!current(w)&&['redo','pickup'].includes(method))t.reason='请先合成首版作为补拍或重做的对照。';
    else if(method==='redo'&&excluded.some(r=>r.index===t.index))t.reason='整镜重做会影响明确保留的时段，请选择局部处理。';
    else if(keepKinds.length&&method!=='post')t.reason='需保留其他文字，请核对区域后在后期单独调整。';
    else if(strategy==='auto'&&!removal.test(intent))t.reason='请在字幕编辑中确认文案和时码，或选择处理方式。';
    else if(method==='post'){
      if(!removePost(s,t,intent))t.reason=t.post.length>1?'该时段含多类字幕，请明确要移除哪一类。':
        '目标时段没有对应的后期叠字，关闭字幕无法清除原片文字。';
    }else if(method==='local'){
      if(!t.regions.length)t.reason='未定位到可修复的文字区域，请核对原片或选择其他方式。';
      else{
        const regions=[...(s.textRepair?.regions??[]),...t.regions];
        const unique=[...new Map(regions.map(r=>[digest(r),r])).values()];
        if(unique.length>24||unique.length===s.textRepair?.regions?.length)t.reason='没有新增可处理的区域，请核对原片。';
        else{
          s.textRepair={media:s.media,regions:unique};
          if(!s.fixText&&s.useEmbedded===false)delete s.useEmbedded;
        }
      }
    }else if(method==='pickup'){
      if(strategy==='auto'&&!known(t.source))t.reason='无法确定原片是否有叠字，请人工核对并选择处理方式。';
      else if(!isGeneratedShot(s)||t.to-t.from<.1||s.insert)t.reason='此片段不适合直接补拍，请检查现有补充画面或选择其他方式。';
      else{
        const item={index:t.index,at:range.start,duration:round(t.to-t.from),offset:0,previous:t.index>0,
          request:'补拍无叠字的连续画面，保持场景与动作连贯。'+s.prompt.slice(0,680)};
        if(t.frame==='clear'){item.anchor=cleanFrame(s);item.previous=false;}
        pickups.push(item);
      }
    }else{
      if(s.keyframe?.locked&&t.frame!=='clear')t.reason='首帧有文字风险且已锁定，请先解锁并更换。';
      else{
        if(cleanFrame(s)&&t.frame!=='clear'){
          t.replaceFrame=true;delete s.keyframe;
        }
        s.method=retakeMethod(s);clearClip(s);s.offset=0;
        changed.push(t.index);
      }
    }
    if(t.reason)repair.blocked=true;
  }
  if(pickups.length&&pickups.length!==targets.length)repair.blocked=true;
  repair.reused=shots.flatMap((_,index)=>tasks.some(t=>t.index===index)?[]:[index]);
  const summary=tasks.length?tasks.map(t=>'镜头 '+(t.index+1)+' · '+t.label).join('，'):'请指定镜号或成片时间，尚未安排修改。';
  return {request,summary,shots,changed,captions:w.captions,music:w.music,repair,
    ...(pickups.length&&!repair.blocked?{pickups}:{})};
}

function rendered(shot,captions){
  const {media,raw,seconds,manualOffset,offset=0,insert,timingPlan,pitchRatio=1,audit}=shot;
  const take=insert&&[insert.media,insert.raw,insert.at,insert.duration,insert.offset,insert.span,insert.ambience===true];
  const repair=shot.fixText&&!insert&&!timingPlan&&!manualOffset?(audit?.repairs?.length?audit.repairs:audit?.captionCandidates):undefined;
  const extra=shot.textRepair?.media===media?shot.textRepair?.regions:undefined;
  const cues=activeOverlays({...shot,repairs:extra??repair},captions)
    .map(c=>[c.kind,c.text,c.start,c.end,c.position]);
  return [media,raw,seconds,manualOffset?offset:audit?.audioStart??audit?.offset??offset,
    manualOffset?null:audit?.audioEnd,take,timingPlan,pitchRatio,repair,extra,cues];
}
export function cutDelta(w){
  const v=current(w);
  const shots=w.board.shots;
  const indices=shots.flatMap((s,i)=>{
    const old=v?.board?.shots?.[i];
    return !old||digest(rendered(old,v.captions))!==digest(rendered(s,w.captions))?[i]:[];
  });
  const video=!v||!!indices.length||shots.length!==v.board.shots.length||
    w.music!==v.music||w.brief.quality!==v.brief?.quality||w.brief.ratio!==v.brief?.ratio||
    (w.fps??30)!==(v.fps??30);
  const cover=!!v&&w.coverAt!==v.coverAt;
  const subtitles=!!v&&subtitleDocument(shots,w.brief.ratio,w.fps??30)!==
    subtitleDocument(v.board.shots,v.brief?.ratio,v.fps??30);
  return {indices,video,cover,subtitles,changed:video||cover||subtitles};
}

export function duplicateVersions(w){
  const seen=new Map();
  return w.versions.flatMap(v=>{
    const hash=w.assets[v.video]?.sha256;
    if(!hash||v.attachments)return [];
    if(seen.has(hash))return [{number:v.number,sameAs:seen.get(hash)}];
    seen.set(hash,v.number);return [];
  });
}

export function confirmRepair(w,b,action){
  const plan=w.proposal?.repair;
  if(!plan){ensure(!b.repairId&&b.repairRegions===undefined,'short_video_changed');return;}
  ensure(!plan.blocked&&plan.tasks.length,'short_video_no_change');
  ensure(b.repairId===plan.id&&plan.base===(w.currentVersion??null),'short_video_confirmation');
  ensure(action==='confirmPickups'?plan.tasks.every(t=>t.method==='pickup'):plan.tasks.every(t=>t.method!=='pickup'));
  // Only the host supplies coordinates. The editor may narrow a proposal
  // to keep an existing line or a packaging label in the same time window.
  if(b.repairRegions!==undefined){
    const rows=b.repairRegions;
    ensure(action==='compose'&&Array.isArray(rows)&&rows.length&&rows.length<=plan.tasks.length);
    const used=new Set();
    for(const row of rows){
      const t=plan.tasks.find(x=>x.index===row?.index&&x.method==='local');
      ensure(t&&!used.has(t.index)&&Array.isArray(row.keep)&&row.keep.length&&row.keep.length<=t.regions.length&&
        new Set(row.keep).size===row.keep.length&&row.keep.every(k=>Number.isInteger(k)&&!!t.regions[k]));
      used.add(t.index);
      t.regions=row.keep.map(k=>t.regions[k]);
      const before=w.board.shots[t.index].textRepair?.regions??[];
      const regions=[...new Map([...before,...t.regions].map(r=>[digest(r),r])).values()];
      ensure(regions.length>before.length,'short_video_no_change');
      w.proposal.shots[t.index].textRepair.regions=regions;
    }
  }
  if(action==='confirmPickups'&&plan.base!=null)
    ensure(!cutDelta(w).changed&&w.versions.some(v=>v.number===plan.base),'short_video_repair_scope');
}

// A change in the free-form request or summary is never an editing operation.
export function compositionCheck(w,repair){
  const delta=cutDelta(w);
  ensure(delta.changed,'short_video_no_change');
  const v=current(w);
  if(!v)return;
  const tasks=repair?.tasks??delta.indices.slice(0,6).map(index=>{
    const s=w.board.shots[index],old=v.board.shots[index];
    const span=bounds(w.board.shots,index);
    const method=s.media!==old?.media?'redo':s.insert?.media!==old?.insert?.media&&s.insert?.media?'insert':
      s.fixText&&!old?.fixText?'local':'edit';
    return {...span,from:span.start,to:span.end,method};
  });
  if(repair){
    ensure(repair.base===v.number&&tasks.every(t=>delta.indices.includes(t.index)),'short_video_no_change');
    ensure(delta.indices.every(i=>tasks.some(t=>t.index===i)),'short_video_repair_scope');
    ensure(w.music===v.music&&w.brief.quality===v.brief.quality&&(w.fps??30)===(v.fps??30),'short_video_repair_scope');
  }
  return {base:v.number,tasks,focused:!!repair,partial:delta.indices.length>tasks.length,
    filesOnly:!delta.video,subtitles:delta.subtitles,cover:delta.cover};
}

const taskId=r=>r?.video?.taskId;
function newTake(w,old,t){
  const s=w.board.shots[t.index],prior=old.board.shots[t.index];
  const take=t.method==='pickup'?s.insert:s;
  if(!take?.media||!prior)return false;
  const receipt=w.receipts?.[take.media],id=taskId(receipt);
  if(!id||receipt.requestId!==take.media||!receipt.artifact?.sha256||receipt.artifact.sha256!==w.assets[take.media]?.sha256)return false;
  if(w.assets[take.media].raw!==take.raw||take.raw&&(!receipt.master?.sha256||receipt.master.sha256!==w.assets[take.raw]?.sha256))return false;
  if(Object.entries(w.receipts).some(([key,r])=>key!==take.media&&taskId(r)===id))return false;
  if(t.method==='pickup'&&(s.media!==prior.media||s.raw!==prior.raw||
      Math.abs(take.at-(t.from-t.start))>.001||Math.abs(take.duration-(t.to-t.from))>.001))return false;
  const prev=t.method==='pickup'?prior.insert:prior;
  const hash=w.assets[take.raw||take.media]?.sha256;
  return !!hash&&take.media!==prev?.media&&hash!==w.assets[prev?.raw||prev?.media]?.sha256&&
    hash!==w.assets[prior.raw||prior.media]?.sha256;
}
export function validateActions(w,check){
  if(!check)return;
  const old=current(w);
  ensure(old?.number===check.base,'short_video_changed');
  // Receipt checks apply to all new takes, even beyond the visual sample limit.
  for(const [index,s] of w.board.shots.entries()){
    const prior=old.board.shots[index];
    if(!prior)continue;
    if(isGeneratedShot(s)&&s.media!==prior.media)
      ensure(newTake(w,old,{index,method:'redo'}),'short_video_repair_receipt');
    if(s.insert?.media&&s.insert.media!==prior.insert?.media&&!w.assets[s.insert.media]?.upload)
      ensure(newTake(w,old,{index,method:'pickup',start:0,from:s.insert.at,to:s.insert.at+s.insert.duration}),'short_video_repair_receipt');
  }
  if(!check.focused)return;
  for(const t of check.tasks){
    const s=w.board.shots[t.index],prior=old.board.shots[t.index];
    if(t.method==='redo'||t.method==='pickup')ensure(newTake(w,old,t),'short_video_repair_receipt');
    else ensure(s.media===prior.media&&s.raw===prior.raw,'short_video_repair_scope');
    if(t.method==='local')ensure(s.textRepair?.media===s.media&&s.textRepair.regions.some(r=>intersects(r,windowFor(t))),'short_video_no_change');
    if(t.method==='post')ensure(digest(activeOverlays(s,w.captions))!==digest(activeOverlays(prior,old.captions)),'short_video_no_change');
  }
}

function landmarks(task,old,w){
  const {index,from,to,start}=task,shot=old.board.shots[index];
  if(!shot)return [];
  const then=bounds(old.board.shots,index),fps=w.fps??30;
  const points=[];
  const add=(after,before,edge=false)=>{
    if(before>=0&&after>=0&&before<old.seconds&&after<w.board.shots.reduce((a,s)=>a+s.seconds,0))
      points.push({after:round(after),before:round(before),edge});
  };
  const map=at=>then.start+(at-start)*shot.seconds/w.board.shots[index].seconds;
  const count=Math.min(8,Math.max(3,Math.ceil((to-from)*4)));
  for(let i=0;i<count;i++){
    const at=from+(i+.5)*(to-from)/count;
    add(at,map(at));
  }
  for(const r of task.regions?.slice(0,6)??[]){
    const at=start+(r.start+r.end)/2;
    add(at,map(at));
  }
  // Include the last decoded picture before each cut and the first one after.
  for(const edge of [from,to]){
    const a=edge-1/fps;
    add(a,map(edge)-1/(old.fps??30),edge===from);
    add(edge,map(edge),edge===to);
  }
  return [...new Map(points.map(p=>[p.before+'/'+p.after,p])).values()].sort((a,b)=>a.after-b.after);
}

// The requested action alone is not evidence that the encoder used it.
function appliedToOutput(t,decision,w,old){
  if(!decision?.picture?.length)return null;
  const s=w.board.shots[t.index],fps=w.fps??30;
  const main=s.raw||s.media;
  const originalVoice=old.decisions?.[t.index]?.voice;
  if(t.method!=='redo'&&originalVoice&&['asset','start','end','pitch'].some(k=>originalVoice[k]!==decision.voice?.[k]))return false;
  if(t.method==='pickup'){
    const insert=s.insert?.raw||s.insert?.media,first=Math.round(t.from*fps);
    return !!insert&&decision.picture.some(r=>r.asset===insert&&r.outputFrames[0]===first&&
      r.outputFrames[1]===first+Math.round((t.to-t.from)*fps));
  }
  if(t.method==='redo')return decision.picture.every(p=>p.asset===main);
  if(t.method==='local')return ['temporal','spatial'].includes(decision.repair);
  if(t.method==='post')return Array.isArray(decision.overlays)&&
    digest(decision.overlays)===digest(activeOverlays(s,w.captions));
  return null;
}

export async function verifyComposition(w,lib,after,check,compare,signal,decisions){
  if(!check)return;
  const old=current(w),before=lib.get(old.video);
  const tasks=[];
  for(const t of check.tasks){
    const points=landmarks(t,old,w);
    const frames=points.length?await compare({before,after,samples:points.map(({before,after})=>({before,after})),signal}):{results:[]};
    const detail=points.map((p,i)=>{
      const result=frames.results[i];
      return {time:p.after,edge:p.edge,changed:result?.changed??null,beforeText:result?.beforeRegions?.length??null,
        afterText:result?.afterRegions?.length??null};
    });
    const target=detail.filter(s=>!s.edge);
    const hasChange=target.some(s=>s.changed===true);
    const uncertain=!target.length||target.some(s=>s.changed==null);
    const outside=detail.some(s=>s.edge&&s.changed!==false);
    const applied=appliedToOutput(t,decisions?.[t.index],w,old);
    let status='review';
    if(!uncertain&&!hasChange)status='unchanged';
    else if(check.focused&&hasChange){
      const seen=target.filter(s=>s.beforeText>0);
      if(applied===false)status='unresolved';
      else if(target.some(s=>s.afterText>0))status='review';
      else if(applied===true&&seen.length&&!uncertain&&!outside&&target.every(s=>s.afterText===0)&&seen.every(s=>s.changed===true))status='cleared';
    }
    tasks.push({index:t.index,from:t.from,to:t.to,method:t.method,applied,status,frames:detail});
  }
  lib.get(old.video);lib.get(after.id);
  const status=tasks.length&&!check.partial&&tasks.every(t=>t.status==='cleared')?'cleared':
    tasks.some(t=>t.status==='unchanged'||t.status==='unresolved')?'unresolved':'review';
  return {base:old.number,status,tasks,partial:check.partial};
}

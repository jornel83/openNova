/** A model chooses tasks and assesses each batch. Only the host binds those
 * choices to existing project inputs and metered, read-only research tools. */
import {createResearchBudget} from '../research/budget.mjs';
import {withResearchSignal} from '../research/policy.mjs';
import {topicPlan,reviewResearch,searchTerm,label} from './short-video-topic-research.mjs';
import {researchQuery} from './short-video-search-topic.mjs';

const fail=reason=>{throw Error('short_video_plan_'+reason);};
const key=q=>q.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu,'');
const searchCount=s=>s.tasks.filter(t=>t.kind==='search').length;
const project=s=>({tasks:s.tasks.map(({id,kind,title,detail,status})=>({id,kind,title,status,...(detail?{detail}:{})})),
  ...(s.conclusion?{conclusion:s.conclusion}:{}),...(s.gaps?.length?{gaps:s.gaps}:{})});
const available=(s,api,limit)=>[
  ...api.tools.filter(x=>!s.tasks.some(t=>t.kind===x.kind&&t.target===x.target)),
  ...(api.search&&s.plan.subject&&limit>searchCount(s)?[{kind:'search',remaining:limit-searchCount(s)}]:[]),
];
function add(s,fields){
  const id=1+Math.max(0,...s.tasks.map(t=>Number(t.id.slice(5))));
  const task={id:'task-'+id,status:'pending',...fields};
  s.tasks.push(task);
  return task;
}
function enqueue(s,api,limit,proposals){
  const start=s.tasks.length;
  for(const p of proposals.slice(0,20)){
    const choices=available(s,api,limit);
    const tool=choices.find(x=>x.kind===p?.kind&&(!x.target||p.target===x.target||
      (!p.target&&choices.filter(t=>t.kind===p.kind).length===1)));
    if(!tool)continue;
    const title=label(p.title,90);
    if(tool.kind==='search'){
      const query=searchTerm(s.plan.subject,p.query);
      if(!query||!key(query)||(api.topic&&!searchTerm(api.topic,query))||s.plan.queries.some(q=>key(q)===key(query)))continue;
      s.plan.queries.push(query);
      add(s,{kind:'search',title:(s.round?'补查 · ':'')+(title||query),query});
    }else add(s,{kind:tool.kind,target:tool.target,title:title||tool.title});
  }
  // A plan may not silently omit user-supplied primary inputs.
  if(!s.round)for(const t of available(s,api,limit))if(t.required)add(s,{kind:t.kind,target:t.target,title:t.title});
  return s.tasks.length>start;
}

function init(options,api){
  const cache=options.researchCheckpoint;
  if(cache?.version===2)return structuredClone(cache);
  const s={version:2,round:0,tasks:[],plan:{subject:api.topic,queries:[],questions:[]},rows:[],reads:0,
    materials:[],partial:{},webNotes:[],gaps:[]};
  for(const task of api.reused)add(s,{...task,status:'reused'});
  // Keep completed work when resuming a pre-upgrade research job.
  const old=cache?.done?.searchPlan??cache?.plan;
  if(old){
    s.plan={...old,queries:[]};
    for(const [index,query] of old.queries.entries()){
      const rows=cache.groups?.[index];
      if(!rows&&!cache.done)continue;
      add(s,{kind:'search',title:query,query,status:'reused'});
      s.plan.queries.push(query);
      if(rows)s.rows.push(...rows);
    }
    if(cache.done)s.rows.push(...cache.done.sources);
    s.reads=Math.min(6,s.plan.queries.length*2);
  }
  return s;
}
function limitsFor({webConfig},api){
  const c=webConfig?.limits??{};
  // The agent may reduce existing service budgets, never raise them.
  return {searchMs:60_000,fetchMs:15_000,softMs:400_000,webMs:420_000,...c,
    searchCalls:api.search?Math.min(c.searchCalls??4,4):0,fetchCalls:api.read?Math.min(c.fetchCalls??6,6):0};
}

async function execute(task,s,api,limits,claim,persist){
  const {kind,target}=task;
  if(kind==='search'){
    const reserve=s.tasks.some(t=>t.kind==='article'&&t.status==='pending')?1:0;
    const allowance=Math.max(0,Math.min(2,limits.fetchCalls-s.reads-reserve));
    const seen=new Set(s.rows.map(r=>r.url));
    const {rows,reads}=await api.searchGroup({query:task.query,subject:s.plan.subject,seen,allowance,claim});
    s.reads+=reads;
    s.rows.push(...rows);
    task.detail=rows.length?'取得 '+rows.length+' 条候选资料':'未找到新的候选资料';
  }else if(kind==='article'){
    if(s.reads>=limits.fetchCalls)fail('url');
    s.reads++;
    s.article=await claim('read','article',api.article);
    if(!s.plan.subject)s.plan.subject=label(researchQuery(s.article.title),180);
    task.detail='已读取指定网页正文';
    s.webNotes.push('已提取指定网页文字，未分析网页中的视频和声音。');
  }else if(kind==='video'&&target==='link'){
    const {observation,material}=await api.video();
    s.observation=observation;
    if(material){
      s.materials.push(material);
      task.detail=observation.count+' 帧 · '+observation.pages+' 页拼图';
    }else{
      task.status=observation.status==='skipped'?'skipped':'failed';
      task.detail='未取得可用的视频分析';
      s.webNotes.push('视频观察 · 未分析参考视频。');
    }
  }else{
    const result=await api.material(target,s.partial[target],rows=>{
      s.partial[target]=structuredClone(rows);persist();
    });
    delete s.partial[target];
    s.materials.push(...result.materials);s.webNotes.push(...result.webNotes);
    task.detail=result.materials.some(m=>!m.text)?'仅按图号引用，未分析图片像素':'已分析 '+result.materials.length+' 份素材';
  }
  if(task.status==='running')task.status='done';
}

function collect(options,s){
  const prev=options.refreshResearch;
  const observation=prev?.observation??s.observation;
  const materials=prev?[...(prev.videoNotes??[]),...(prev.materialNotes??[])]:s.materials;
  const needsVideo=!!(observation&&!prev&&!s.done.sources.length&&!s.plan.subject&&
    !materials.some(m=>m.id==='主素材'||m.id==='参考观察'));
  return {...s.done,materials,observation,needsVideo,researchPlan:project(s)};
}
export async function runResearch(options,api){
  const {signal,onResearchPlan,onResearchProgress:progress,saveResearchCheckpoint:save}=options;
  const s=init(options,api),limits=limitsFor(options,api);
  const max=limits.searchCalls;
  const refresh=!!options.refreshResearch;
  const mustSearch=refresh||api.search&&!!api.topic&&/联网|网上的?|查资料|搜索|调研/u.test(options.brief.topic);
  const persist=()=>{signal.throwIfAborted();save?.(structuredClone(s));onResearchPlan?.(project(s));};
  if(s.done){onResearchPlan?.(project(s));return collect(options,s);}
  if(!s.planned){
    progress?.('正在分析创作意图，拆解调研任务');
    const request={topic:api.topic,tools:available(s,api,Math.min(max,3)),reused:api.reused,refresh,mustSearch,
      seconds:options.brief.seconds??null,format:options.brief.ratio,
      intent:options.brief.topic?.replace(/(?:https?:\/\/|www\.)[^\s，。；！]+/giu,'').replace(/[?&#][\w.-]+=[^\s，。；！]+/gu,'').slice(0,1200).toWellFormed()};
    const {subject,questions,tasks,reason}=await topicPlan(options,request);
    Object.assign(s.plan,{subject,questions});
    s.conclusion=reason;
    enqueue(s,api,Math.min(max,3),tasks);
    if(mustSearch&&!searchCount(s)&&!s.tasks.some(t=>t.kind==='article'))fail('response');
    s.planned=true;persist();
  }
  const budget=createResearchBudget({limits});
  budget.open('topic',{signal});
  async function claim(kind,key,run){
    const lease=budget.claim('topic',{kind,key});
    try{return await withResearchSignal({},lease.signal,()=>run(lease.signal));}
    finally{lease.finish();}
  }
  try{
    while(!s.done){
      for(const task of s.tasks){
        if(!['pending','running'].includes(task.status))continue;
        signal.throwIfAborted();
        // Permission may change while planning or before a checkpoint is resumed.
        if(task.target==='link')api.requireUserLink();
        task.status='running';persist();progress?.(task.title);
        try{await execute(task,s,api,limits,claim,persist);}
        catch(error){
          signal.throwIfAborted();
          if(!['search','article'].includes(task.kind)){
            task.status='pending';persist();throw error;
          }
          task.status='failed';
          task.detail=task.kind==='article'?'指定网页暂不可读':'本次搜索未完成';
        }
        persist();
      }
      const rows=[...new Map(s.rows.map(r=>[r.url,r])).values()];
      const tools=s.round<2?available(s,api,max):[];
      progress?.('正在核对调研依据，判断是否需要补查');
      const review=!s.tasks.length?{decision:'finish',reason:s.conclusion,gaps:[],sources:[]}:
        await reviewResearch(options,s.plan,rows,{round:s.round+1,tools,
        tasks:project(s).tasks,article:s.article?.excerpt.slice(0,1600),remainingRounds:2-s.round,
        mustSearch,previousGaps:s.gaps});
      s.conclusion=review.reason;s.gaps=review.gaps;
      if(review.decision==='continue'){
        if(tools.length){
          s.round++;
          if(enqueue(s,api,max,review.tasks)){persist();continue;}
        }
        s.webNotes.push('补查已达上限或没有可用的新任务，部分问题仍待核实。');
        s.conclusion='已停止补查，根据现有证据整理。';
      }
      const sources=[...new Map([s.article,...review.sources].filter(Boolean).map(r=>[r.url,r])).values()];
      const failed=s.tasks.some(t=>t.kind==='search'&&t.status==='failed');
      if(s.tasks.some(t=>t.kind==='article'&&t.status==='failed'))s.webNotes.push('指定链接未能读取。');
      if(!review.sources.length&&(searchCount(s)||mustSearch)){
        if(refresh||(!sources.length&&!s.materials.length&&!s.observation)){
          // Preserve local and video work. A deliberate retry may try the web again.
          s.tasks=s.tasks.filter(t=>t.kind!=='search'&&!(t.kind==='article'&&t.status==='failed'));
          s.rows=[];s.reads=s.article?1:0;s.round=0;s.gaps=[];s.plan.queries=[];s.planned=false;
          save?.(structuredClone(s));
          fail(failed?'web_search':'web_empty');
        }
        s.webNotes.push('未取得通过筛选的主题资料，仅使用已有依据，可重新调研。');
      }else if(failed)s.webNotes.push('部分主题搜索未完成，已根据其余资料整理。');
      if(!sources.length&&!s.materials.length&&!s.observation&&s.tasks.some(t=>t.kind==='article')){
        s.tasks=s.tasks.filter(t=>t.kind!=='article');s.planned=false;s.reads=0;save?.(structuredClone(s));fail('url');
      }
      for(const t of available(s,api,max))if(t.kind!=='search')add(s,{kind:t.kind,target:t.target,title:t.title,
        status:'skipped',detail:'本次计划未使用'});
      add(s,{kind:'synthesis',status:'running',title:'整合依据与创作要求'});
      s.done={sources,webNotes:s.webNotes,...(s.plan.queries.length?{searchPlan:s.plan}:{})};
      s.rows=[];persist();
    }
    return collect(options,s);
  }finally{budget.finish('topic');}
}

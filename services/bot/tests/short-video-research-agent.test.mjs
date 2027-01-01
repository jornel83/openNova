import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {planShortVideo} from '../projects/short-video-plan.mjs';

const topic='麻婆豆腐';
const video='https://www.xiaohongshu.com/explore/123?xsec_token=private';
const query=(q,title=q)=>({kind:'search',query:topic+' '+q,title});
const source={id:1,passage:1,credibility:'high',reason:'原文有步骤'};
const finish={decision:'finish',reason:'依据已够',selected:[source]};
const plan=(tasks,subject=topic)=>({subject,tasks,questions:['如何勾芡？']});
const previous={title:'以前',summary:'旧内容',videoNotes:[{id:'参考观察',text:'F01 证据不可进入查询'}],
  observation:{status:'observed',count:27,pages:3,sheets:['p1','p2','p3']}};
function run(proposal,reviews,overrides={}){
  const calls=[],queries=[],states=[],saved=[],pages=[];
  const fixture={
    stage:'research',curateWeb:true,webConfig:{enabled:true,available:true,httpAvailable:true},
    brief:{topic,seconds:30,ratio:'9:16',quality:720},
    complete:async({text})=>{
      const req=JSON.parse(text);calls.push(req);
      if('topic' in req)return JSON.stringify(proposal);
      if(req.candidates)return JSON.stringify(reviews.shift());
      return JSON.stringify({title:'原创选题',summary:req.sources?.length?'有依据 [1]':'按已有素材创作',hasCharacters:true,seconds:30});
    },
    search:async({query})=>{
      queries.push(query);
      return {sources:[{url:'https://kitchen.example.org/'+queries.length+'?token=private',title:'川菜',
        snippet:queries.length===1?'第一份资料勾芡两次':'另一份资料分三次勾芡'}]};
    },
    fetchPage:async({url})=>{pages.push(url);return {url,statusCode:200,body:{kind:'text',content:('麻婆豆腐正文章节。'+(pages.length===1?'两次':'三次')).repeat(13)}};},
    onResearchPlan:p=>states.push(structuredClone(p)),saveResearchCheckpoint:c=>saved.push(structuredClone(c)),...overrides,
  };
  return {calls,queries,pages,states,saved,fixture,execute:()=>planShortVideo(fixture)};
}

test('model sees actual first evidence and adds a new query, revises selection and ends below budget',async()=>{
  const a=run(plan([query('标准食谱')]),[
    {...finish,decision:'continue',gaps:['次数有争议'],tasks:[query('传承人做法','核对不同做法')]},
    {...finish,selected:[{...source,id:2},source],gaps:['两种做法均有记录']},
  ],{refreshResearch:previous,brief:{topic,url:video},observeVideo:()=>assert.fail(),readNative:()=>assert.fail()});
  const r=await a.execute();
  assert.deepEqual(a.queries,['麻婆豆腐 标准食谱','麻婆豆腐 传承人做法']);
  assert.deepEqual(r.searchPlan.queries,a.queries);assert.equal(a.pages.length,2);
  assert.equal(a.calls[1].candidates.length,1);assert.match(a.calls[1].candidates[0].passages[0].text,/两次/);
  assert.equal(a.calls[2].candidates.length,2);assert.deepEqual(a.calls[2].coverage.previousGaps,['次数有争议']);
  assert.match(a.calls.at(-1).sources[0].excerpt,/三次/);
  assert.doesNotMatch(JSON.stringify(a.calls.slice(0,-1)),/private|不可进入查询|p1/);
  assert.deepEqual(r.observation,previous.observation);assert.deepEqual(r.videoNotes,previous.videoNotes);
  assert.deepEqual(r.researchPlan.tasks.map(t=>t.status),['reused','done','done','done']);
  assert.ok(a.states.some(p=>p.tasks.some(t=>t.title.startsWith('补查')&&t.status==='running')));
  assert.deepEqual(r.researchPlan.gaps,['两种做法均有记录']);assert.deepEqual(a.states.at(-1),r.researchPlan);
});
test('replanning stops repeated, untrusted and unavailable tools, honors smaller legacy limits',async()=>{
  for(const [limit,expected] of [[4,1],[1,1]]){
    const a=run(plan([query('做法')]),[{...finish,decision:'continue',tasks:[
      query(' 做法！'),query('http://unsafe.invalid/'),query('视频生成模型'),{kind:'arbitrary',url:'file:///secret'},
      {kind:'video',target:'link'},{kind:'article',target:'link'},...(limit===1?[query('食材')]:[]),
    ]}],{webConfig:{enabled:true,available:true,limits:{searchCalls:limit}}});
    const r=await a.execute();
    assert.equal(a.queries.length,expected);assert.equal(a.pages.length,1);
    assert.match(r.webNotes.join(''),/补查/);assert.doesNotMatch(JSON.stringify(r),/unsafe|secret/);
  }
});
test('at most two adaptive extensions and four public queries, no infinite calls or duplicate work',async()=>{
  const next=n=>({...finish,decision:'continue',tasks:[query('食材'+n)]});
  for(const [first,limit] of [[[1],3],[[1,2,3,4,5],4]]){
    const a=run(plan(first.map(n=>query('步骤'+n))),[next(6),next(7),next(8)]);
    const r=await a.execute();assert.equal(a.queries.length,limit);
    assert.match(r.webNotes.join(''),/补查/);assert.ok(a.calls.length<=5);
  }
});
test('script-only planning and explicit offline restrictions never disclose a manuscript to search',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'h26-research-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'secret.txt');writeFileSync(path,'本地剧本内容不能外搜');
  const a=run(plan([{kind:'material',target:'primary'},query('违规请求')],'剧本'),
    [{...finish,selected:[]}],{brief:{topic:'不要联网，依照剧本拍摄',url:video},
      files:[{type:'text/plain',name:'secret.txt',path,number:null}],observeVideo:()=>assert.fail()});
  const r=await a.execute();
  assert.equal(a.queries.length+a.pages.length,0);assert.equal(r.sources.length,0);
  assert.doesNotMatch(JSON.stringify(a.calls.slice(0,-1)),/secret|不能外搜|xsec/);
  assert.match(a.calls.at(-1).materials[0].text,/本地剧本/);
  assert.deepEqual(r.researchPlan.tasks.map(t=>t.kind),['material','synthesis']);
});
test('submitted-link permission does not unlock following search results or additional links from the model',async()=>{
  const direct='https://example.org/recipe?token=private';
  const article={kind:'article',target:'link'};
  const a=run(plan([article,query('勾芡')]),[finish],{
    brief:{topic,url:direct},webConfig:{enabled:true,httpAvailable:false,available:true},readUserLinks:()=>true,
  });
  const result=await a.execute();
  assert.deepEqual(a.queries,[topic+' 勾芡']);
  assert.deepEqual(a.pages,[direct]);
  assert.equal(result.sources.length,2);
  assert.match(result.sources[1].excerpt,/^搜索摘要/);
});

test('disabling submitted-link reads blocks the URL even if independent topic research is enabled',async()=>{
  const readUserLinks=()=>false;
  const blocked=run(plan([query('标准做法')]),[finish],{readUserLinks,brief:{topic,url:'https://example.org/article'}});
  await assert.rejects(blocked.execute(),/short_video_plan_web_disabled/);
  assert.equal(blocked.calls.length+blocked.queries.length+blocked.pages.length,0);
  const allowed=run(plan([query('标准做法')]),[finish],{readUserLinks});
  await allowed.execute();
  assert.deepEqual(allowed.queries,[topic+' 标准做法']);
  assert.equal(allowed.pages.length,1);
});

test('revocation while a model plans blocks both article and video reads',async()=>{
  for(const url of [video,'https://example.org/recipe']){
    let enabled=true,views=0;
    const a=run(plan([]),[],{
      brief:{topic,url},readUserLinks:()=>enabled,observeVideo:async()=>{views++;return {status:'blocked'};},
      complete:async()=>{enabled=false;return JSON.stringify(plan([]));},
    });
    await assert.rejects(a.execute(),/short_video_plan_web_disabled/);
    assert.equal(a.pages.length+a.queries.length+views,0);
  }
});

test('a public article may anchor a later search, and only that original link is opened for article tasks',async()=>{
  const url='https://example.org/article?token=private';
  const a=run(plan([{kind:'article',target:'link',url:'https://ignore.test/'}],''),
    [{decision:'continue',tasks:[query('考证')],selected:[]},finish],{brief:{topic:'',url}});
  const r=await a.execute();assert.equal(a.pages[0],url);assert.equal(a.pages.length,2);assert.equal(a.queries.length,1);
  assert.equal(r.sources.length,2);assert.equal(r.sources[0].url,'https://example.org/article');
  assert.doesNotMatch(JSON.stringify(a.calls),/private|ignore.test/);
});
test('a model can skip optional images or request them later without re-opening other inputs',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'h26-optional-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'private.png');writeFileSync(path,'mock image bytes');
  let read=0;
  for(const use of [false,true]){
    const reviews=use?[{...finish,decision:'continue',tasks:[{kind:'material',target:'references'}]},finish]:[finish];
    const a=run(plan([query('用料')]),reviews,{files:[{type:'image/png',name:'private.png',number:1,path}],
      readNative:async()=>{read++;return {status:'read',content:'图中角色'};}});
    const r=await a.execute();assert.equal(a.queries.length,1);assert.equal(read,Number(use));
    assert.equal(r.researchPlan.tasks.find(t=>t.kind==='material').status,use?'done':'skipped');
    assert.equal(a.calls.at(-1).materials.length,Number(use));
  }
});
test('resume halfway through analysis reads each image only once and preserves a completed search',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'h26-resume-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const files=[1,2].map(number=>{
    const path=join(dir,number+'.png');writeFileSync(path,'image '+number);
    return {number,type:'image/png',name:number+'.png',path};
  });
  const reads=[];
  const a=run(plan([query('川菜'),{kind:'material',target:'references'}]),[finish],{
    brief:{topic:'麻婆豆腐，图1是主厨，图2是精灵'},files,
    readNative:async({filename})=>{
      reads.push(filename);if(reads.length===2)throw Error('temporarily unavailable');
      return {status:'read',content:'角色'+filename[0]};
    }});
  await assert.rejects(a.execute(),/short_video_plan_vision/);
  const cache=a.saved.at(-1);
  assert.doesNotMatch(JSON.stringify(cache),/private|token=|\.png/);
  const r=await planShortVideo({...a.fixture,researchCheckpoint:cache});
  assert.deepEqual(a.queries,[topic+' 川菜']);assert.deepEqual(reads,['1.png','2.png','2.png']);
  assert.deepEqual(r.materialNotes.map(m=>m.text),['角色1','角色2']);
  assert.equal(a.calls.filter(c=>'topic' in c).length,1);
});
test('a new request and a resumed review use the model task order, and never repeat observed video or searches',async()=>{
  const tasks=[{kind:'video',target:'link',title:'看参考片'},query('川菜做法')];
  const order=[];
  const a=run(plan(tasks),[{decision:'invalid'},finish],{
    brief:{topic,url:video},observeVideo:async()=>{
      order.push('browser');
      return {status:'captured',duration:18,count:3,images:[{mime:'image/jpeg',bytes:Buffer.from('mock')}],sheets:['sheet']};
    },
    readNative:async()=>{order.push('vision');return {status:'read',content:'F01 画面标记'};},
  });
  const search=a.fixture.search;
  a.fixture.search=req=>{order.push('search');return search(req);};
  await assert.rejects(a.execute(),/short_video_plan_response/);
  const r=await planShortVideo({...a.fixture,researchCheckpoint:a.saved.at(-1)});
  assert.deepEqual(order,['browser','vision','search']);assert.equal(r.observation.status,'observed');
  assert.deepEqual(r.observation.sheets,['sheet']);assert.match(r.videoNotes[0].text,/F01/);
  assert.doesNotMatch(JSON.stringify(a.calls.slice(0,-1)),/画面标记|xsec_token|private/);
});
test('a creative brief may finish without a web call or a redundant review',async()=>{
  const a=run(plan([],'原创童话'),[],{brief:{topic:'原创童话'}});
  const r=await a.execute();assert.equal(a.calls.length,2);assert.equal(a.queries.length,0);
  assert.equal(r.sources.length,0);assert.equal(r.researchPlan.tasks.at(-1).status,'done');
});
test('public article paths survive sanitization, signed query parameters do not',async()=>{
  const a=run(plan([query('食材')]),[{...finish,selected:[source,{...source,id:2}]}],{
    search:async()=>({sources:['?/Cook1.htm','?/Cook2.htm&token=private'].map(s=>({
      url:'https://kitchen.example.org/news/'+s,title:'麻婆豆腐用料',snippet:'川菜用料与做法',
    }))}),
  });
  const r=await a.execute();assert.deepEqual(r.sources.map(s=>s.url),['https://kitchen.example.org/news/?/Cook1.htm','https://kitchen.example.org/news/']);
  assert.doesNotMatch(JSON.stringify([...a.calls,...a.saved]),/token=|private/);
});
test('a merge retains the selected evidence from two passages but publishes only one source',async()=>{
  const a=run(plan([query('食材')]),[{...finish,selected:[source,{...source,passage:2}]}],{
    fetchPage:async({url})=>({url,statusCode:200,body:{kind:'text',content:'麻婆豆腐的食材。'.repeat(64)+'第二段只讨论盐水焯制。'.repeat(30)}}),
  });
  const r=await a.execute();assert.equal(r.sources.length,1);
  assert.match(r.sources[0].excerpt,/食材.+ … .+盐水焯制/);
});
test('cancellation during a hung search cleans up work even if the transport ignores the signal',async()=>{
  const ctl=new AbortController();
  const a=run(plan([query('川味')]),[],{signal:ctl.signal,search:async()=>{
    queueMicrotask(()=>ctl.abort(Error('stop now')));return new Promise(()=>{});
  }});
  await assert.rejects(a.execute(),/stop now/);assert.equal(a.calls.length,1);
});

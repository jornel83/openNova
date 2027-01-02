import test from 'node:test';
import assert from 'node:assert/strict';
import {planShortVideo} from '../projects/short-video-plan.mjs';
import {researchQuery,relevantSource} from '../projects/short-video-search-topic.mjs';

const subject='麻婆豆腐';
const topic='帮我用图1和图2里的2个角色，参考小红书链接里视频和网上的烹饪资料制作一个麻婆豆腐的视频';
const url='https://www.xiaohongshu.com/explore/123?xsec_token=private';
const brief={topic,url,ratio:'9:16',quality:720,seconds:30};
const plan={subject,questions:['用哪些食材？','如何烧制？'],queries:['麻婆豆腐 食材','麻婆豆腐 烹饪步骤']};
const propose=({subject,questions,queries})=>({subject,questions,tasks:queries.map(query=>({kind:'search',title:query,query}))});
const irrelevant=[
  {title:'参考视频生成 - 跳转到主要内容',url:'https://platform.qianwenai.com/docs/video',snippet:'工作台，API 说明'},
  {title:'Wan 2.6 — generate from reference',url:'https://docs.qwencloud.com/video',snippet:'Skip to main content. Upload reference images before generation.'},
  {title:'使用说明',url:'https://github.com/org/project',snippet:'使用参考图生成视频，替换人物，区分首帧和尾帧'},
  {title:'Seedance 2.0 — 全量案例（第 3/4 页）',url:'https://github.com/LearnPrompt/awesome-seedance',snippet:'麻婆豆腐的日式动画，视频生成提示词'},
];
const videoNotes=[{id:'参考观察',text:'F01 少年端汤圆，F27 流馅',note:'未听取原声'}];
const observation={status:'observed',duration:120,count:27,pages:3,sheets:['a-private','b-private','c-private']};
const previous={summary:'旧结论不可当证据',title:'旧选题',videoNotes,observation,sources:irrelevant,seconds:30,hasCharacters:true};
const good={title:'烹饪步骤',url:'https://kitchen.example.org/recipe?utm_tracking=private',snippet:'麻婆豆腐要点'};
const picked={decision:'finish',selected:[{id:1,passage:1,credibility:'high',reason:'描述调味和烧制'}]};
const final={title:'麻婆豆腐新故事',seconds:44,summary:'操作要点 [1]，参考 F01。',hasCharacters:true};
function scenario(){
  const calls=[],queries=[],pages=[];
  const fixture={
    stage:'research',refreshResearch:previous,brief,webConfig:{enabled:true,available:true,httpAvailable:true},
    files:[1,2].map(number=>({number,type:'image/png',name:'private.png',path:'/private/no-read'})),
    observeVideo:()=>assert.fail('must not open a browser'),readNative:()=>assert.fail('must not read assets'),
    search:async({query})=>{queries.push(query);return {sources:[...irrelevant,good]};},
    fetchPage:async({url})=>{pages.push(url);return {url,statusCode:200,body:{kind:'text',content:'麻婆豆腐调味和烧制。'.repeat(15)}};},
    complete:async({text})=>{
      const req=JSON.parse(text);
      calls.push(req);
      return JSON.stringify(req.topic?propose(plan):req.candidates?(req.candidates.length?picked:{decision:'finish',selected:[]}):final);
    },
  };
  return {fixture,calls,queries,pages};
}
test('Mapo brief and four irrelevant video tool hits are separated from genuine technical subjects',()=>{
  assert.equal(researchQuery(topic),subject);
  assert.equal(relevantSource('视频模型指南',{excerpt:'Skip to main content'}),false);
  for(const {snippet:excerpt,...hit} of irrelevant){
    assert.equal(relevantSource(subject,{...hit,excerpt}),false);
    assert.equal(relevantSource('Seedance 模型和参考视频生成技术对比',{...hit,excerpt}),true);
  }
});
test('refresh plans only from public subject, reviews trusted IDs and reuses cached video and character descriptions',async()=>{
  const {fixture,calls,queries,pages}=scenario();
  const materialNotes=[{id:'图1',kind:'image/png',text:'黑发阿简'}];
  const result=await planShortVideo({...fixture,refreshResearch:{...previous,materialNotes,userRequirement:'希望更幽默'}});
  assert.deepEqual(queries,plan.queries);
  assert.deepEqual(pages,[good.url]);
  assert.equal(calls[0].topic,subject);assert.equal(calls[0].refresh,true);
  assert.equal(calls[1].candidates.length,1);
  assert.equal(calls[1].candidates[0].host,'kitchen.example.org');
  assert.equal(calls[2].brief.userRequirement,'希望更幽默');
  assert.deepEqual(calls[2].referenceNumbers,[1,2]);
  assert.equal(calls[2].materials[1].text,'黑发阿简');
  assert.doesNotMatch(JSON.stringify(calls),/private|\.png|旧结论|千问|Seedance|xsec_token/);
  assert.deepEqual(result.videoNotes,videoNotes);
  assert.deepEqual(result.observation,observation);
  assert.deepEqual(result.searchPlan,plan);
  assert.equal(result.sources[0].url,'https://kitchen.example.org/recipe');
  assert.equal(result.sources[0].credibility,'high');
  assert.equal(result.seconds,30);
  assert.equal(result.summary,final.summary);
});
test('fresh curation still separates the linked video, and a video-only retry never re-runs topic research',async()=>{
  const {fixture,calls,queries}=scenario();
  const result=await planShortVideo({...fixture,refreshResearch:undefined,curateWeb:true,files:[],
    observeVideo:async()=>({status:'blocked',message:'登录后再试'})});
  assert.equal(result.observation.status,'blocked');
  assert.equal(result.sources.length,1);
  assert.equal(calls.length,3);
  const again=await planShortVideo({...fixture,refreshResearch:undefined,curateWeb:true,files:[],retryResearch:result,
    observeVideo:async()=>({status:'blocked',message:'仍未登录'})});
  assert.deepEqual(again.sources,result.sources);
  assert.deepEqual(again.searchPlan,plan);
  assert.equal(calls.length,3);assert.equal(queries.length,2);
});
test('invalid final source numbers can be retried without a second search, read or review',async()=>{
  const {fixture,queries,pages,calls}=scenario();
  let checkpoint;
  const saveResearchCheckpoint=value=>{checkpoint=structuredClone(value);};
  await assert.rejects(planShortVideo({...fixture,saveResearchCheckpoint,complete:async req=>{
    const text=await fixture.complete(req);
    return calls.length>=3?JSON.stringify({...final,summary:'不在列表中的来源 [2]'}):text;
  }}),/short_video_plan_response/);
  assert.equal(calls.length,4);assert.deepEqual(calls[2],calls[3]);
  assert.equal(checkpoint.done.sources.length,1);
  assert.doesNotMatch(JSON.stringify(checkpoint),/xsec|private|旧结论|观察/);
  const done=await planShortVideo({...fixture,researchCheckpoint:checkpoint});
  assert.deepEqual(queries,plan.queries);assert.equal(pages.length,1);
  assert.equal(calls.length,5);assert.deepEqual(calls[2],calls[4]);
  assert.equal(done.summary,final.summary);
});
test('refresh rejects unsafe and unrelated keywords, ignores invented URLs and labels snippets separately',async()=>{
  const {fixture,queries,pages}=scenario();
  const alt={...plan,queries:['Seedance 麻婆豆腐 提示词','麻婆豆腐 https://example.org','不相关',...plan.queries,...plan.queries]};
  const chosen={...picked.selected[0],url:'https://fabricated.example.org',excerpt:'made up'};
  const result=await planShortVideo({...fixture,webConfig:{enabled:true,available:true,httpAvailable:false,limits:{searchCalls:1}},
    complete:async({text})=>{
      const req=JSON.parse(text);
      return JSON.stringify(req.topic?propose(alt):req.candidates?{decision:'finish',selected:[{...chosen,id:99},{...chosen,passage:22},chosen,chosen]}:final);
    }});
  assert.deepEqual(queries,[plan.queries[0]]);
  assert.equal(pages.length,0);assert.equal(result.sources.length,1);
  assert.equal(result.sources[0].credibility,'medium');
  assert.equal(result.sources[0].excerpt,'搜索摘要 · '+good.snippet);
  assert.equal(result.sources[0].url,'https://kitchen.example.org/recipe');
});
test('partial outage uses surviving evidence, full outage and no relevant results keep the previous project intact',async()=>{
  const {fixture}=scenario();
  const before=structuredClone(previous);
  const unavailable=async()=>{throw Error('secret-provider-message');};
  const result=await planShortVideo({...fixture,search:req=>req.query===plan.queries[0]?unavailable():fixture.search(req)});
  assert.match(result.webNotes.join(''),/部分主题搜索未完成/);
  assert.doesNotMatch(JSON.stringify(result),/secret-provider-message/);
  await assert.rejects(planShortVideo({...fixture,search:unavailable}),/short_video_plan_web_search/);
  await assert.rejects(planShortVideo({...fixture,search:async()=>({sources:irrelevant})}),/short_video_plan_web_empty/);
  await assert.rejects(planShortVideo({...fixture,complete:async({text})=>JSON.stringify(JSON.parse(text).topic?propose(plan):{decision:'finish',selected:[]})}),
    /short_video_plan_web_empty/);
  await assert.rejects(planShortVideo({...fixture,webConfig:{enabled:false}}),/short_video_plan_web_disabled/);
  assert.deepEqual(previous,before);
});
test('repeated refresh retains legacy role descriptions and local video notes even without kind metadata',async()=>{
  const {fixture,calls}=scenario();
  const note={id:'主素材',text:'本地视频 F01 到 F09'};
  const roles='角色与场景：图1主厨，图2精灵。';
  const first=await planShortVideo({...fixture,refreshResearch:{...previous,summary:'旧结论\n'+roles,videoNotes:[note]}});
  const next=await planShortVideo({...fixture,refreshResearch:first});
  for(const item of [first,next]){
    assert.deepEqual(item.videoNotes,[note]);assert.equal(item.materialNotes,undefined);
  }
  for(const call of [calls[2],calls[5]]){
    assert.equal(call.referenceDescription,roles);assert.deepEqual(call.materials,[note]);
  }
});
test('a private local title never becomes a query and an explicit topic can rescue a waiting video',async()=>{
  const {fixture,calls,queries}=scenario();
  await assert.rejects(planShortVideo({...fixture,brief:{...brief,topic:'',url:''},
    refreshResearch:{...previous,title:'私密文档标题',materialNotes:[{text:'私人内容'}]}}),/short_video_plan_web_empty/);
  assert.equal(calls.length,0);assert.equal(queries.length,0);
  const result=await planShortVideo({...fixture,brief:{...brief,topic:''},files:[],
    refreshResearch:{needsVideo:true,summary:'',userRequirement:'麻婆豆腐',observation:{status:'blocked'}}});
  assert.equal(calls[0].topic,subject);assert.equal(result.observation.status,'blocked');
  assert.equal(result.needsVideo,undefined);
  const local=await planShortVideo({...fixture,brief:{...brief,topic:'',url:''},
    refreshResearch:{...previous,publicSubject:subject,title:'私密文档标题',materialNotes:[{id:'主素材',text:'私人内容'}]}});
  assert.deepEqual(local.searchPlan,plan);assert.equal(calls[3].topic,subject);assert.doesNotMatch(JSON.stringify(calls[3]),/私人|私密/);
});

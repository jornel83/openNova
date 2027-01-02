import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {planShortVideo} from '../projects/short-video-plan.mjs';

const brief={topic:'制作关于潮汐的短片',seconds:null,ratio:'9:16',quality:720};
const research={title:'海边的一天',summary:'潮水改变礁石露出的面积。',seconds:18,hasCharacters:true};
const directions={recommended:1,options:['观察','对比','故事'].map(format=>({
  title:format+'潮汐',format,synopsis:format+'潮水涨落',hook:'石头去哪了？',reason:'直观',
}))};
const shots=[{title:'提问',seconds:8,visual:'海边的脚印',dialogue:''},
  {title:'解答',seconds:10,prompt:'礁石逐渐露出',dialogue:'退潮了。',cast:['小鹄']}];
const board={roles:[{name:'小鹄',description:'戴蓝帽',ref:7}],scene:{description:'沙滩',ref:3},shots};
const summary={stage:'research',brief};
const ideas={stage:'directions',brief,research};
const story={...ideas,stage:'storyboard',directions,files:[{number:3},{number:7}]};
const response={message:'short_video_plan_response'};

// Record only the in-memory mock requests; no model, browser or project state.
function run(input,...replies){
  const calls=[];
  const result=planShortVideo({...input,complete:async request=>{
    const reply=replies[calls.push(request)-1];
    if(reply instanceof Error)throw reply;
    return typeof reply==='string'?reply:JSON.stringify(reply);
  }});
  return {result,calls};
}
function oneCorrection(calls,field){
  assert.equal(calls.length,2);
  assert.equal(calls[1].text,calls[0].text);
  assert.equal(calls[1].signal,calls[0].signal);
  assert.ok(calls[1].system.startsWith(calls[0].system));
  assert.match(calls[1].system.slice(calls[0].system.length),field);
  assert.doesNotMatch(calls[1].system+calls[1].text,/UNTRUSTED_OUTPUT/);
}

test('complete JSON, including a fenced answer, needs one call and uses the explicit duration when provided',async()=>{
  for(const seconds of [null,1,30,300]){
    const {result,calls}=run({...summary,brief:{...brief,seconds}},'\x60\x60\x60json\n'+JSON.stringify({
      ...research,seconds:seconds===null?18:'bad',hasCharacters:false,
    })+'\n\x60\x60\x60');
    const value=await result;
    assert.equal(value.seconds,seconds??18);
    assert.equal(value.hasCharacters,false);
    assert.equal(calls.length,1);
    assert.match(calls[0].system,/四个字段全部必填/);
  }
});

test('automatic duration and role presence are never inferred from a topic, prior placeholder or wrong types',async()=>{
  for(const [patch,field] of [
    [{seconds:undefined},/seconds/],[{seconds:0},/seconds/],[{seconds:301},/seconds/],[{seconds:'30'},/seconds/],
    [{hasCharacters:undefined},/hasCharacters/],[{hasCharacters:0},/hasCharacters/],[{hasCharacters:'false'},/hasCharacters/],
    [{title:' '},/title/],[{summary:'https://%'},/summary/],[{summary:'x'.repeat(1701)},/summary/],
  ]){
    const {result,calls}=run({...summary,brief:{...brief,topic:'无人物短片，参考片长 30 秒'},
      retryResearch:{needsVideo:true,hasCharacters:false,summary:'旧版说明'}},
    {...research,...patch,extra:'UNTRUSTED_OUTPUT'},{...research,hasCharacters:false});
    assert.equal((await result).hasCharacters,false);
    oneCorrection(calls,field);
  }
});

test('one failed JSON correction exposes only the public error and never repeats a malformed or oversized payload',async()=>{
  for(const first of ['{ "UNTRUSTED_OUTPUT":','["UNTRUSTED_OUTPUT"]','UNTRUSTED_OUTPUT'.repeat(12000)]){
    const {result,calls}=run(summary,first,{title:'UNTRUSTED_OUTPUT'},research);
    await assert.rejects(result,error=>{
      assert.equal(error.message,response.message);
      assert.doesNotMatch(JSON.stringify(error)+error.stack,/UNTRUSTED_OUTPUT/);
      return true;
    });
    oneCorrection(calls,/JSON/);
  }
});

test('invented source IDs cannot be repaired by inventing sources or changing the numbering of a submitted article',async()=>{
  let reads=0;
  const input={...summary,brief:{...brief,url:'https://example.org/tide?token=UNTRUSTED_OUTPUT'},
    readUserLinks:()=>true,fetchPage:async({url})=>{
      reads++;
      return {url,statusCode:200,body:{kind:'text',content:'潮汐的观测记录。'.repeat(16)}};
    }};
  const extra={...research,summary:'来源 [2]',sources:[{},{}]};
  const {calls,result}=run(input,extra,{...research,summary:'来源 [1]'});
  assert.equal((await result).sources.length,1);
  oneCorrection(calls,/sources/);
  assert.equal(reads,1);
  const none=run(summary,extra,{...research,summary:'来源 [0]'});
  await assert.rejects(none.result,response);
  oneCorrection(none.calls,/sources/);
});

test('signed manuscript URLs are scrubbed before checkpoints and both requests, without modifying originals or old records',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'h26-input-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'script.txt');
  const plain='第一段。https://example.org/tide。第二段，潮差=2 米。';
  const original=plain.replace('/tide','/tide?key=UNTRUSTED_OUTPUT#private');
  writeFileSync(path,original);
  for(const curateWeb of [false,true]){
    let saved,requests=0;
    const files=[{path,type:'text/plain',name:'script.txt',number:null}];
    const input={...summary,files,curateWeb,readUserLinks:()=>false,
      brief:{...brief,topic:'不要联网，仅根据本地素材创作',url:curateWeb?'https://example.org/unused':''},
      saveResearchCheckpoint:data=>{saved=structuredClone(data);assert.doesNotMatch(JSON.stringify(data),/UNTRUSTED_OUTPUT|private/);},
      complete:async({text})=>{
        const req=JSON.parse(text);
        if('topic' in req)return JSON.stringify({subject:req.topic,tasks:[{kind:'material',target:'primary'}]});
        if(req.candidates)return JSON.stringify({decision:'finish',reason:'依据文稿',selected:[]});
        requests++;
        assert.equal(req.materials[0].text,plain);
        return '{}';
      }};
    await assert.rejects(planShortVideo(input),response);
    assert.equal(requests,2);
    const record=curateWeb?saved:saved.prepared;
    assert.equal(record.materials[0].text,plain);
    record.materials[0].text=original;
    const retry=run({...input,researchCheckpoint:saved},{},research);
    await retry.result;
    oneCorrection(retry.calls,/hasCharacters/);
    assert.equal(JSON.parse(retry.calls[0].text).materials[0].text,plain);
    assert.equal(record.materials[0].text,original);
  }
  assert.equal(readFileSync(path,'utf8'),original);
});

test('revoking user-link access after a bad summary prevents its correction, without blocking unrelated text',async()=>{
  for(const curateWeb of [false,true]){
    let allowed=true,reads=0,requests=0;
    const input={...summary,brief:{...brief,url:'https://example.org/tide'},curateWeb,
      readUserLinks:()=>allowed,
      fetchPage:async({url})=>{
        reads++;
        return {url,statusCode:200,body:{kind:'text',content:'潮汐观测记录。'.repeat(16)}};
      },
      complete:async({text})=>{
        const req=JSON.parse(text);
        if(req.topic)return JSON.stringify({subject:'潮汐',tasks:[{kind:'article',target:'link'}]});
        if(req.candidates)return JSON.stringify({decision:'finish',reason:'资料已齐',selected:[]});
        requests++;
        allowed=false;
        return '{}';
      }};
    await assert.rejects(planShortVideo(input),{message:'short_video_plan_web_disabled'});
    assert.deepEqual([reads,requests],[1,1]);
  }
  const local=run({...summary,readUserLinks:()=>false},{},research);
  await local.result;
  oneCorrection(local.calls,/hasCharacters/);
});

test('directions require all three distinct options and an explicit recommendation, without losing prior titles',async()=>{
  for(const [patch,field] of [
    [{recommended:undefined},/recommended/],[{recommended:'1'},/recommended/],
    [{options:directions.options.slice(1)},/options/],
    [{options:directions.options.map(option=>({...option,hook:null}))},/hook/],
    [{options:directions.options.map(option=>({...option,title:'上次的标题'}))},/title/],
  ]){
    const {calls,result}=run({...ideas,prior:[{title:'上次的标题'}]},{...directions,...patch},directions);
    assert.deepEqual(await result,directions);
    oneCorrection(calls,field);
    assert.deepEqual(JSON.parse(calls[1].text).prior,[{title:'上次的标题'}]);
  }
});

test('only one missing shot duration can be derived and must pass all ordinary time and overlay checks',async()=>{
  const first={...shots[0],seconds:undefined};
  const {calls,result}=run(story,{...board,shots:[first,shots[1]]});
  const value=await result;
  assert.equal(calls.length,1);
  assert.equal(value.shots[0].seconds,8);
  assert.equal(value.shots[0].prompt,first.visual);
  assert.deepEqual(value.shots[1].cast,[0]);
  for(const rows of [[first,{...shots[1],seconds:undefined}],[first,{...shots[1],seconds:1}],
    [{...first,seconds:0},shots[1]],[{...first,seconds:null},shots[1]],
    [{...first,overlays:[{kind:'title',text:'潮汐',start:7,end:9,position:'top',enabled:true}]},shots[1]]]){
    const retry=run(story,{...board,shots:rows},board);
    assert.equal((await retry.result).shots.length,2);
    oneCorrection(retry.calls,/seconds|overlays/);
  }
});

test('storyboard correction keeps sparse references, role count, speakers, actions and duration boundaries',async()=>{
  for(const [patch,field] of [[{roles:[]},/roles/],[{scene:{...board.scene,ref:1}},/ref/],
    [{scene:{...board.scene,ref:7}},/ref/],[{scene:{...board.scene,ref:'3'}},/ref/],
    ...[[{cast:['陌生人']},/cast/],[{actions:'行走'},/actions/],[{actions:Array(6).fill('行走')},/actions/],
      [{lines:[{speaker:'小鹄',text:'退潮了。',offscreen:'false'}]},/offscreen/],
      [{lines:[]},/lines/],[{generationSeconds:9},/generationSeconds/],[{seconds:9},/targetSeconds/],
    ].map(([row,hint])=>[{shots:[shots[0],{...shots[1],...row}]},hint])]){
    const {result,calls}=run(story,{...board,...patch},{...board,scene:{description:'海边',ref:7}},board);
    await assert.rejects(result,response);
    oneCorrection(calls,field);
    assert.deepEqual(JSON.parse(calls[1].text).referenceNumbers,[3,7]);
  }
});

test('abort, authentication, quota, transport and unrelated edit errors do not start schema correction',async()=>{
  for(const message of ['AbortError','unauthorized','rate_limit_exceeded','ECONNRESET','incomplete_model_response',response.message]){
    const {calls,result}=run(summary,Error(message),research);
    await assert.rejects(result,{message:'short_video_plan_model'});
    assert.equal(calls.length,1);
  }
  const limited=run(summary,{error:{code:429,message:'UNTRUSTED_OUTPUT'}},research);
  await assert.rejects(limited.result,{message:'short_video_plan_model'});
  assert.equal(limited.calls.length,1);
  const network=run(summary,{},Error('provider unavailable'),research);
  await assert.rejects(network.result,{message:'short_video_plan_model'});
  assert.equal(network.calls.length,2);
  const edit=run({stage:'edit',prior:{request:'缩短镜头',shots:[{...shots[1],locked:true}]}},
    {summary:'变化',edits:[{index:0,seconds:8}]});
  await assert.rejects(edit.result,response);
  assert.equal(edit.calls.length,1);
});

test('cancelled requests cannot send corrections or apply late results',async()=>{
  for(const stopAt of [1,2]){
    const controller=new AbortController();
    let count=0;
    await assert.rejects(planShortVideo({...ideas,signal:controller.signal,complete:async()=>{
      if(++count!==stopAt)return '{}';
      controller.abort(Error('cancelled'));
      return stopAt===1?'{}':JSON.stringify(directions);
    }}),/cancelled/);
    assert.equal(count,stopAt);
  }
});

test('changing the active model during a storyboard correction discards the late answer',async()=>{
  const ref={id:'deepseek',model:'deepseek-flash'};
  let count=0;
  await assert.rejects(planShortVideo({...story,models:{activeRef:()=>ref},complete:async()=>{
    if(++count===1)return '{}';
    ref.model='another-model';
    return JSON.stringify(board);
  }}),{message:'short_video_plan_model'});
  assert.equal(count,2);
});

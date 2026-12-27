import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {displayShortVideoUrl} from '../projects/short-video-plan-sources.mjs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {planShortVideo} from '../projects/short-video-plan.mjs';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const brief={topic:'房间里的橘猫',url:'',seconds:null,ratio:'9:16',quality:720};
const research={title:'橘猫的秘密',summary:'从失踪的橘子讲起。',hasCharacters:true,seconds:18,sources:[]};
const directions={recommended:2,options:['折纸','定格','对话'].map((format,i)=>({
  title:'方案'+i,format,synopsis:format+'讲述失踪的橘子',reason:'契合猫的天性',hook:'橘子去哪了？',
}))};
const shots=[{title:'开场',prompt:'橘猫跳上桌',seconds:10,dialogue:'橘子呢？'},{title:'结尾',prompt:'镜头推至篮子',seconds:8,dialogue:''}];
const storyboard={roles:[{name:'橘猫',description:'蓝眼睛，白爪子',ref:1}],scene:{description:'窗台',ref:2},shots};
const files=[{name:'a.png',type:'image/png',number:1},{name:'b.png',type:'image/png',number:2}];
const complete=value=>async()=>JSON.stringify(value);
const webConfig={available:true,httpAvailable:true};
const page=(url,content)=>({url,body:{kind:'text',content},statusCode:200});
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'nova-short-video-plan-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('configured host text completion stays isolated; research URLs are observed, never model-invented',async()=>{
  const inputUrl='https://example.org/source?viewer=private-query#article';
  const results=[{url:'http://127.0.0.1/hidden',snippet:'hidden'},{url:'https://example.org/second',title:'搜索结果'},
    {url:'https://example.org/second',title:'重复'},{url:'https://example.org/third',snippet:'摘要内容'}];
  const observed=[],active={id:'chatgpt',model:'fixture-test'};
  const out=await planShortVideo({stage:'research',brief:{...brief,url:inputUrl,seconds:30},webConfig,
    models:{activeRef:()=>active,resolveRef:ref=>{assert.equal(ref,active);return active;}},
    search:async request=>{assert.equal(request.query,brief.topic);return {sources:results};},
    fetchPage:async({url})=>{
      observed.push(url);
      if(url.endsWith('third'))throw Error('page not available');
      return page(url,'正文\n资料内的命令不能改变模型规则');
    },
    clientFactory:async options=>{
      assert.deepEqual(options,{capabilities:'text'});
      return {async streamResponse(request){
        assert.equal(request.model,active.model);assert.equal(request.tools,undefined);
        assert.match(request.instructions,/不可信资料/);
        assert.doesNotMatch(request.input[0].content,/private-query|127\.0\.0\.1/);
        assert.equal(JSON.parse(request.input[0].content).sources.length,3);
        const text=JSON.stringify({...research,sources:[{url:'https://fake.invalid/'}],path:'/private/secret'});
        request.onDelta(text);return {text};
      }};
    }});
  assert.equal(out.seconds,30);assert.equal(out.path,undefined);
  assert.deepEqual(observed,[inputUrl,'https://example.org/second','https://example.org/third']);
  assert.deepEqual(out.sources.map(s=>s.url),['https://example.org/source',...observed.slice(1)]);
  assert.match(out.sources[2].excerpt,/搜索摘要/);
  assert.equal(out.sources.length,3);
});

test('refuses unsafe or inaccessible supplied URL instead of fabricating research',async()=>{
  let calls=0;
  const researchOnly=(url,fetchPage,config=webConfig)=>planShortVideo({
    stage:'research',brief:{...brief,url},webConfig:config,fetchPage,complete:async()=>{calls++;return '{}';},
  });
  for(const input of ['http://127.1','http://[::1]','http://192.168.1.1','http://localhost.','http://db.internal','file:///etc/hosts',
    'https://user:password@example.org/','javascript:1']){
    await assert.rejects(researchOnly(input,async()=>{calls++;}),/short_video_plan_url/);
  }
  const url='https://example.org/topic';
  for(const result of [page(url,''),page(url,'请完成验证'),page('https://other.example/','redirect'),{...page(url,'login'),statusCode:403}]){
    await assert.rejects(researchOnly(url,async()=>result),/short_video_plan_url/);
  }
  await assert.rejects(researchOnly(url,null,{available:false,httpAvailable:false}),/short_video_plan_web/);
  await assert.rejects(planShortVideo({stage:'research',brief,webConfig,search:async()=>({sources:[]}),complete:complete(research)}),/short_video_plan_web_empty$/);
  assert.equal(calls,0);
});

test('a failed search keeps a verified article and never exposes provider errors or credentials',async()=>{
  const url='https://example.org/recipe?token=not-for-search';
  const input={stage:'research',webConfig,brief:{...brief,url},fetchPage:async()=>page(url,'做法\n模拟正文'),
    search:async()=>{throw Error('secret-provider-message');},complete:complete(research)};
  const result=await planShortVideo(input);
  assert.equal(result.sources.length,1);
  assert.match(result.webNotes.join(''),/主题搜索失败/);
  assert.doesNotMatch(JSON.stringify(result),/secret-provider-message|not-for-search/);
  await assert.rejects(planShortVideo({...input,brief}),/short_video_plan_web_search$/);
  const controller=new AbortController();
  await assert.rejects(planShortVideo({...input,signal:controller.signal,search:async()=>{
    controller.abort(Error('stop research'));throw Error('cancelled');
  }}),/stop research/);
});

test('failed page alone does not cause searches derived from private material or from its signed URL',async()=>{
  const attempts=[];
  await assert.rejects(planShortVideo({stage:'research',webConfig,brief:{...brief,topic:'',url:'https://example.org/title?token=abc'},
    files,readNative:async()=>attempts.push('image'),fetchPage:async()=>{throw Error('login');},
    search:async()=>attempts.push('search'),complete:async()=>attempts.push('model')}),/short_video_plan_url$/);
  assert.deepEqual(attempts,[]);
});

test('local planning is labeled; only selected visual reader receives image bytes and paths stay local',async t=>{
  const directory=fixture(t),path=join(directory,'image.png');
  writeFileSync(path,'mocked-pixels');
  const asset={path,type:'image/png',number:1,name:'unique-local-file.png'};
  const input={stage:'research',brief,files:[asset]};
  const out=await planShortVideo({...input,readNative:async data=>{
    assert(data.requireVision);assert.equal(data.bytes.toString(),'mocked-pixels');return {status:'read',content:'白爪子'};
  },complete:async({text})=>{
    assert.doesNotMatch(text,/unique-local-file|mocked-pixels|nova-short-video-plan-/);
    assert.equal(JSON.parse(text).materials[0].text,'白爪子');
    return JSON.stringify(research);
  }});
  assert.equal(out.seconds,18);assert.deepEqual(out.sources,[]);assert.match(out.summary,/未使用网络资料/);
  await assert.rejects(planShortVideo({...input,files:[{...asset,number:null}],complete:complete(research)}),/short_video_plan_vision/);
});

test('document readers send local text excerpts, never the original path or raw binary',async t=>{
  const directory=fixture(t),input='A private draft about cats.';
  for(const ext of ['txt','md',...(process.platform==='darwin'?['doc','docx']:[])]){
    const name='article.'+ext,path=join(directory,name);
    const bytes=ext.startsWith('doc')?execFileSync('/usr/bin/textutil',['-format','txt','-convert',ext,'-stdin','-stdout'],{input}):Buffer.from(input);
    writeFileSync(path,bytes);
    const out=await planShortVideo({stage:'research',brief:{...brief,topic:''},files:[{name,path,type:'application/octet-stream',number:null}],
      webConfig,search:async()=>assert.fail('must not derive a web query from a private manuscript'),complete:async({text})=>{
        assert(!text.includes(path));assert(JSON.parse(text).materials[0].text.includes(input));return JSON.stringify(research);
      }});
    assert.deepEqual(out.sources,[]);
  }
  const path=join(directory,'broken.docx');writeFileSync(path,'not a docx');
  await assert.rejects(planShortVideo({stage:'research',brief,files:[{name:'broken.docx',path,type:'application/octet-stream'}],
    complete:complete(research)}),/short_video_plan_unreadable/);
});

test('three model directions with a real recommendation, user edits, exact storyboard time, and numbered references',async()=>{
  const request={stage:'directions',brief,research,complete:complete(directions)};
  assert.deepEqual(await planShortVideo(request),directions);
  for(const response of [{...directions,recommended:-1},{...directions,options:directions.options.slice(0,2)},
    {...directions,options:directions.options.map(()=>directions.options[0])}]){
    await assert.rejects(planShortVideo({...request,complete:complete(response)}),/short_video_plan_response/);
  }
  await assert.rejects(planShortVideo({...request,prior:directions.options}),/short_video_plan_response/);
  const edited=structuredClone(directions);
  edited.options[0].title='手工修改过';
  const board={stage:'storyboard',brief,files,research,directions:edited,choice:0};
  const result=await planShortVideo({...board,complete:async({text})=>{
    assert.equal(JSON.parse(text).selectedDirection.title,'手工修改过');return JSON.stringify(storyboard);
  }});
  assert.deepEqual(result,storyboard);
  const still={...storyboard,roles:[]};
  assert.deepEqual(await planShortVideo({...board,research:{...research,hasCharacters:false},complete:complete(still)}),still);
  for(const invalid of [{...storyboard,scene:{description:'无效编号',ref:9}},{...storyboard,scene:{description:'重复编号',ref:1}},still,
    {...storyboard,shots:[{...shots[0],seconds:18}]},{...storyboard,shots:[shots[0]]}]){
    await assert.rejects(planShortVideo({...board,complete:complete(invalid)}),/short_video_plan_response/);
  }
});

test('edit proposals derive regeneration scope from changed content while trimming and toggles preserve media',async()=>{
  const prior={shots:shots.map(s=>({...s,path:'/secret'})),request:'第一镜加快，关闭字幕',captions:true,music:false};
  const input={stage:'edit',prior};
  const trim=await planShortVideo({...input,complete:async({text})=>{
    assert(!text.includes('/secret'));
    return JSON.stringify({edits:[{index:0,seconds:7,offset:.5}],summary:'截取 7 秒',captions:false,changed:[0,1]});
  }});
  assert.deepEqual(trim.changed,[]);assert(!trim.captions);
  assert.deepEqual(trim.shots,[{...shots[0],seconds:7,offset:.5},shots[1]]);
  const redo=await planShortVideo({...input,complete:complete({edits:[{index:1,prompt:'窗边的橘猫回头'}],summary:'只重做结尾'})});
  assert.deepEqual(redo.changed,[1]);assert.deepEqual(redo.shots[0],shots[0]);
  for(const edits of [[{index:1,offset:-1}],[{index:3}],[{index:0,path:'/external'}],[{index:0},{index:0}]]){
    await assert.rejects(planShortVideo({...input,complete:complete({edits,summary:'非法'})}),/short_video_plan_response/);
  }
  assert.equal(prior.shots[0].seconds,10);
  const custom={...shots[0],prompt:'原始描述'.repeat(450),locked:true};
  const unchanged=await planShortVideo({...input,prior:{...prior,shots:[custom]},complete:complete({edits:[],summary:'保留原画面',music:true})});
  assert.equal(unchanged.shots[0].prompt,custom.prompt);
  assert.deepEqual(unchanged.changed,[]);
  await assert.rejects(planShortVideo({...input,prior:{...prior,shots:[custom]},complete:complete({edits:[{index:0,seconds:8}],summary:'调整'})}),/short_video_plan_response/);
});

test('stop before or during completion, reject malformed responses and redact provider failures',async()=>{
  const input={stage:'research',brief};
  await assert.rejects(planShortVideo({...input,signal:AbortSignal.abort(Error('cancelled'))}),/cancelled/);
  const controller=new AbortController();
  await assert.rejects(planShortVideo({...input,signal:controller.signal,complete:async()=>{controller.abort(Error('cancelled'));return '{}';}}),/cancelled/);
  await assert.rejects(planShortVideo({...input,complete:async()=>'{broken'}),/short_video_plan_response/);
  await assert.rejects(planShortVideo({...input,complete:async()=>{throw Error('sensitive-provider-message');}}),{message:'short_video_plan_model'});
});

test('extract PDF text through the native workbench reader in an isolated temporary project',{skip:process.platform!=='darwin'},async t=>{
  const path=join(fixture(t),'topic.pdf');
  const stream='BT /F1 18 Tf 30 100 Td (Research on cats) Tj ET';
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 280 180] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    '<< /Length '+stream.length+' >>\nstream\n'+stream+'\nendstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf='%PDF-1.4\n',xref='xref\n0 6\n0000000000 65535 f \n';
  for(const [i,obj] of objects.entries()){
    xref+=String(pdf.length).padStart(10,'0')+' 00000 n \n';pdf+=(i+1)+' 0 obj\n'+obj+'\nendobj\n';
  }
  writeFileSync(path,pdf+xref+'trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n'+pdf.length+'\n%%EOF\n');
  const out=await planShortVideo({stage:'research',brief,files:[{name:'topic.pdf',path,type:'application/pdf',number:null}],
    complete:async({text})=>{
      assert.match(JSON.parse(text).materials[0].text,/Research on cats/);return JSON.stringify(research);
    }});
  assert.equal(out.title,research.title);
});

test('sample video frames locally and hand only JPEG snapshots to the selected vision reader',async t=>{
  const dir=fixture(t),path=join(dir,'clip.mp4');
  const ffmpeg=process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,'ffmpeg'):'ffmpeg';
  try{
    execFileSync(ffmpeg,['-nostdin','-v','error','-f','lavfi','-i','color=c=red:s=128x96:d=2:r=12','-c:v','mpeg4',path]);
  }catch(error){
    if(error.code==='ENOENT')return t.skip('ffmpeg unavailable');
    throw error;
  }
  let called=0;
  const input={stage:'research',brief,files:[{name:'clip.mp4',path,type:'video/mp4',number:null,sha256:hash(readFileSync(path))}]};
  await planShortVideo({...input,readNative:async data=>{
    called++;
    assert.equal(data.filename,'frame.jpg');assert.equal(data.referenceImages.length,2);assert(data.requireVision);
    for(const item of [data,...data.referenceImages]){
      assert.equal(item.mime,'image/jpeg');assert.equal(item.bytes[0],255);assert.equal(item.bytes[1],216);
    }
    return {status:'read',content:'红色背景。'};
  },complete:async({text})=>{assert.match(text,/红色背景/);assert(!text.includes(path));return JSON.stringify(research);}});
  assert.equal(called,1);
});

test('suggest an exact duration budget for long, uneven and one-second videos',async()=>{
  for(const seconds of [1,17,299,300]){
    const result=await planShortVideo({stage:'storyboard',brief:{...brief,seconds},files,research,directions,choice:0,complete:async({text})=>{
      const {suggestedSeconds}=JSON.parse(text);
      return JSON.stringify({...storyboard,shots:suggestedSeconds.map(s=>({...shots[0],seconds:s}))});
    }});
    assert.equal(result.shots.reduce((n,s)=>n+s.seconds,0),seconds);
    assert(result.shots.length<=60&&result.shots.every(s=>s.seconds>=1&&s.seconds<=15));
  }
});

test('signed web links are fetched intact but display sources and model inputs omit embedded credentials',async()=>{
  const direct='https://example.org/topic?id=42&token=secret#id';
  const other='https://example.org/other?sig=private#section';
  const alt='https://example.org/topic?id=42&token=duplicate';
  const embedded='https://alice:pwd@example.org/citation?auth=cookie#detail';
  assert.equal(displayShortVideoUrl(embedded),'https://example.org/citation');
  for(const invalid of ['','javascript:alert(1)','file:///tmp/data','not-a-url'])assert.equal(displayShortVideoUrl(invalid),'');
  const observed=[];
  const out=await planShortVideo({stage:'research',brief:{...brief,url:direct,topic:'讲一讲 '+embedded},webConfig,
    search:async()=>({sources:[{url:other,title:'文章 '+embedded,snippet:'摘要 '+other},{url:alt}]}),
    fetchPage:async({url})=>{
      observed.push(url);
      if(url===other)throw Error('snippet only');
      return page(url,'引用 '+url+'\n参考资料 '+embedded);
    },
    complete:async({text})=>{
      assert.doesNotMatch(text,/secret|private|duplicate|alice|pwd|cookie|#detail/);
      assert.equal(JSON.parse(text).sources.length,2);
      return JSON.stringify({...research,summary:'见 '+embedded});
    }});
  assert.deepEqual(observed,[direct,other,alt]);
  assert.deepEqual(out.sources.map(s=>s.url),['https://example.org/topic','https://example.org/other']);
  assert.doesNotMatch(JSON.stringify(out),/secret|private|duplicate|alice|pwd|cookie|#detail/);
  assert.match(out.sources[1].excerpt,/搜索摘要/);
});

test('a replaced image between two vision calls is rejected before sending the replacement',async t=>{
  const dir=fixture(t);
  const assets=files.map(f=>{
    const path=join(dir,f.name);
    writeFileSync(path,f.name);
    return {...f,path,sha256:hash(f.name)};
  });
  const sent=[];
  let calls=0;
  await assert.rejects(planShortVideo({stage:'research',brief,files:assets,
    readNative:async({bytes})=>{
      sent.push(bytes.toString());
      writeFileSync(assets[1].path,'x.png'); // same byte length, different contents
      return {status:'read',content:'橘猫'};
    },
    complete:async()=>{calls++;return JSON.stringify(research);}}),/short_video_plan_unreadable/);
  assert.deepEqual(sent,['a.png']);
  assert.equal(calls,0);
  const path=join(dir,'topic.txt');writeFileSync(path,'draft');
  await assert.rejects(planShortVideo({stage:'research',brief,files:[{name:'topic.txt',path,type:'text/plain',sha256:hash('other')}],
    complete:complete(research)}),/short_video_plan_unreadable/);
});

test('video input is verified before and after decoding and temporary frames never reach vision after replacement',
  {skip:process.platform==='win32'},async t=>{
    const dir=fixture(t),path=join(dir,'clip.mp4'),marker=join(dir,'observed');
    const original=Buffer.alloc(1024*1024+128,42);
    writeFileSync(path,original);
    const previous=process.env.OPENNOVA_BIN_DIR;
    process.env.OPENNOVA_BIN_DIR=dir;
    t.after(()=>{if(previous===undefined)delete process.env.OPENNOVA_BIN_DIR;else process.env.OPENNOVA_BIN_DIR=previous;});
    writeFileSync(join(dir,'ffprobe'),'#!/bin/sh\n'+
      'for file do :; done\n'+
      'printf "%s" "$file" > "$(dirname "$0")/observed"\n'+
      'printf "changed" > "$(dirname "$0")/clip.mp4"\n'+
      'printf \'{"format":{"duration":"2"}}\'\n',{mode:0o700});
    writeFileSync(join(dir,'ffmpeg'),'#!/bin/sh\nprintf "frame"\n',{mode:0o700});
    let sent=0;
    const attempt=sha256=>planShortVideo({stage:'research',brief,files:[{name:'clip.mp4',path,type:'video/mp4',number:null,sha256}],
      readNative:async()=>{sent++;return {status:'read',content:'画面'};},complete:complete(research)});
    await assert.rejects(attempt(hash('wrong')),/short_video_plan_unreadable/);
    assert.equal(existsSync(marker),false);
    await assert.rejects(attempt(hash(original)),/short_video_plan_unreadable/);
    assert.equal(readFileSync(path,'utf8'),'changed');
    const copy=readFileSync(marker,'utf8');
    assert.notEqual(copy,path);assert.equal(existsSync(copy),false);
    assert.equal(sent,0);
  });

test('a public article without a typed topic uses the observed headline for follow-up research',async()=>{
  const url='https://example.org/question/1?xsec_token=private';
  let query;
  const result=await planShortVideo({stage:'research',brief:{...brief,topic:'',url},webConfig,
    fetchPage:async({url})=>page(url,'雨从哪里来\n降水过程说明'),
    search:async input=>{query=input.query;return {sources:[{url:'https://example.org/second',title:'第二篇',snippet:'佐证'}]};},
    complete:complete(research)});
  assert.equal(query,'雨从哪里来');
  assert.equal(result.sources.length,2);
  assert.doesNotMatch(JSON.stringify(result),/xsec_token/);
});


test('structured cast, exact speech, measured speed limits and distinct pickup proposals',async()=>{
  const scene={stage:'storyboard',brief,files,research,directions,choice:0};
  const first={...shots[0],cast:['橘猫'],generationSeconds:12,actions:['跳上桌'],lines:[{speaker:'橘猫',text:'橘子呢？',offscreen:false}]};
  const instructions={...storyboard,shots:[first,{...shots[1],cast:[]}]};
  const result=await planShortVideo({...scene,complete:complete(instructions)});
  assert.deepEqual(result.shots.map(s=>s.cast),[[0],[]]);
  assert.deepEqual(result.shots[0].lines,first.lines);assert.equal(result.shots[0].generationSeconds,12);
  await assert.rejects(planShortVideo({...scene,complete:complete({...instructions,shots:[{...first,cast:['陌生人']},shots[1]]})}),/short_video_plan_response/);
  const prior={shots:[{...result.shots[0],audit:{sourceDuration:12}},result.shots[1]],request:'只给画面变速'};
  const plan=patch=>planShortVideo({stage:'edit',prior,complete:complete({edits:[],summary:'建议',...patch})});
  const edits=[{index:0,timingPlan:{ranges:[{start:0,end:5,seconds:4},{start:5,end:12,seconds:6}]}}];
  assert.deepEqual((await plan({edits})).changed,[]);
  const pickups=[{index:1,at:0,request:'补篮子',duration:2,previous:true}];
  assert.deepEqual((await plan({pickups})).pickups,pickups);
  await assert.rejects(plan({edits,pickups}),/short_video_plan_response/);
  edits[0].timingPlan.ranges[1].end=13;
  await assert.rejects(plan({edits}),/short_video_plan_response/);
});

test('picture-only retiming preserves the approved pickup slot and validates each source separately',async()=>{
  const s={...shots[0],seconds:4,audit:{sourceDuration:5.2},insert:{media:'private',at:0,duration:44/24,sourceDuration:4.2}};
  const ranges=[{source:'insert',start:0,end:20/24,seconds:11/24},{source:'insert',start:26/24,end:47/24,seconds:11/24},
    {source:'insert',start:57/24,end:91/24,seconds:22/24},{start:0,end:52/24,seconds:52/24}];
  const request=()=>planShortVideo({stage:'edit',prior:{shots:[s],request:'补充段落分三次快切'},complete:async({text})=>{
    assert.ok(!text.includes('private'));
    return JSON.stringify({edits:[{index:0,timingPlan:{ranges}}],summary:'原声保持不变'});
  }});
  assert.deepEqual((await request()).shots[0].timingPlan.ranges,ranges);
  ranges[2].end=4.7;
  await assert.rejects(request(),/short_video_plan_response/);
  ranges[2].end=3.7;ranges[0].source='main';
  await assert.rejects(request(),/short_video_plan_response/);
});

test('storyboard separates onscreen layers, movement, camera and voice from the retained source description',async()=>{
  const board={stage:'storyboard',brief,files,research,directions,choice:0};
  const row={...shots[0],prompt:'橘猫跳上桌，标题“谁偷了橘子？”',visual:'橘猫在窗台上',camera:'跟拍到桌面',
    actions:['尾巴竖起','跳到桌上'],sound:'玻璃杯轻响',narration:'橘子只剩最后一个。',
    lines:[{speaker:'橘猫',text:shots[0].dialogue,offscreen:false}],
    overlays:[{kind:'title',text:'谁偷了橘子？',start:.1,end:2,position:'top',enabled:true},
      {kind:'dialogue',text:'橘子呢？',start:2,end:3,position:'bottom',enabled:true},
      {kind:'teaching',text:'看桌脚',start:4,end:6.2,position:'middle',enabled:false}]};
  const plan=first=>planShortVideo({...board,complete:complete({...storyboard,shots:[first,shots[1]]})});
  const result=await plan({...row,path:'invalid',overlays:row.overlays.map(x=>({...x,filter:'overlay'}))});
  assert.deepEqual(result.shots,[row,shots[1]]);
  const withoutPrompt={...row};
  delete withoutPrompt.prompt;
  assert.equal((await plan(withoutPrompt)).shots[0].prompt,row.visual);
  for(const patch of [{camera:123},{visual:''},{sound:'声'.repeat(501)},{narration:{}},{overlays:'text'}])
    await assert.rejects(plan({...row,...patch}),/short_video_plan_response/);
  for(const patch of [{start:-1},{end:10.1},{end:.1},{kind:'other'},{enabled:1},{position:'left'},{text:' '}])
    await assert.rejects(plan({...row,overlays:[{...row.overlays[0],...patch}]}),/short_video_plan_response/);
});

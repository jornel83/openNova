import test,{after,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {build} from 'esbuild';
import {canPlanFromFeedback} from '../web/short-video-discussion.mjs';

const root=resolve(import.meta.dirname,'../../..');
const require=createRequire(join(root,'engine/harness/packages/client/ui-primitives/package.json'));
const {JSDOM}=require('jsdom');
const dom=new JSDOM('<!doctype html><html><body></body></html>',{url:'http://localhost/',pretendToBeVisual:true});
dom.window.HTMLDialogElement.prototype.showModal=function(){this.open=true;};
dom.window.HTMLDialogElement.prototype.close=function(){this.open=false;};
Object.assign(globalThis,{window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,
  requestAnimationFrame:dom.window.requestAnimationFrame.bind(dom.window),IS_REACT_ACT_ENVIRONMENT:true});
const React=require('react');
const {render,fireEvent,act,cleanup,within}=require('@testing-library/react');
const directory=mkdtempSync(join(tmpdir(),'nova-short-video-review-'));
afterEach(cleanup);
after(()=>{dom.window.close();rmSync(directory,{recursive:true,force:true});});
const bundle=await build({
  stdin:{contents:`export {Review} from './services/bot/web/short-video-review.jsx';
    export {api} from './services/bot/web/workbench-data.mjs';`,resolveDir:root},
  bundle:true,write:false,platform:'node',format:'cjs',jsx:'automatic',
  plugins:[{name:'shared-react',setup(builder){
    builder.onResolve({filter:/^react(?:-dom)?(?:\/.*)?$/},args=>({path:require.resolve(args.path),external:true}));
  }}],
});
writeFileSync(join(directory,'review.cjs'),bundle.outputFiles[0].text);
const {Review,api}=require(join(directory,'review.cjs'));

const shots=['云层','雨滴','彩虹'].map((title,i)=>({title,prompt:`特写${title}`,dialogue:`观察${title}`,seconds:5,
  method:i===2?'still':'h3',locked:i===0,media:'part'+i,offset:0}));
const versions=[1,2].map(number=>({number,shotSeconds:number===1?[5,5,5]:[5,4,5],fps:24,video:'film'+number,subtitles:'captions'+number,
  width:720,height:1280,seconds:number===1?15:14,request:number===1?'':'第二镜缩短一秒',createdAt:1770000000000+number}));
const saved={mp4:'export',clean:'clean',csv:'csv',cover:'cover',srt:'subtitles',plan:'sheet',folder:'/mock/project/short-video/v1'};
const assets=Object.fromEntries([
  ['part0','开头.mp4','video/mp4'],['part1','特写.mp4','video/mp4'],['part2','结尾.png','image/png'],
  ...versions.flatMap(v=>[[v.video,v.video+'.mp4','video/mp4'],[v.subtitles,v.subtitles+'.srt','application/x-subrip']]),
  [saved.cover,'封面.jpg','image/jpeg'],[saved.mp4,'成片.mp4','video/mp4'],[saved.srt,'字幕.srt','application/x-subrip'],[saved.plan,'制作单.json','application/json'],
  [saved.clean,'无新增字幕版.mp4','video/mp4'],[saved.csv,'逐镜生成耗时.csv','text/csv'],
].map(([id,name,type])=>[id,{id,name,type}]));
const request='把第 2 镜改成逆光拍摄，保留雨滴特写。';
const proposal={request,summary:'仅重做雨滴镜头，保留其他镜头。',changed:[1],captions:true,music:false,
  shots:shots.map((shot,i)=>i===1?{...shot,prompt:'逆光拍摄雨滴',media:undefined}:shot)};
const base={projectId:'short-video-review',brief:{ratio:'9:16',quality:720,files:[]},stage:'chat',
  direction:{title:'雨从哪里来'},board:{shots,looks:{}},assets,history:[],captions:true,music:false,versions:[]};

async function openReview(t,patch={},props={}){
  const calls=[],navigation=[],reads=[],w=structuredClone({...base,...patch});
  t.mock.method(api,'call',async(name,body)=>{
    reads.push({name,...body});
    return {url:'/media/'+body.id};
  });
  const view=render(React.createElement(Review,{w,act:(...args)=>calls.push(args),go:page=>navigation.push(page),...props}));
  await act(async()=>{});
  const button=(name,scope=view)=>scope.getByRole('button',{name});
  const click=(name,scope)=>act(async()=>{fireEvent.click(button(name,scope));});
  const change=(node,value)=>fireEvent.change(node,{target:{value}});
  return {view,w,calls,navigation,reads,button,click,change};
}

test('review: project chat exposes captions and soundtrack, no manual tempo control',async t=>{
  const {view,w,calls,navigation,reads,button,click}=await openReview(t);
  assert.equal(view.queryByText('项目对话'),null);
  assert.ok(view.getByText('镜头已就绪'));
  assert.equal(view.queryByRole('textbox'),null);
  fireEvent.click(view.getByText('基础剪辑'));
  assert.ok(view.getByText('9:16 · 720p · 15 秒'));
  assert.deepEqual(view.getAllByRole('group',{name:/.+/}).map(el=>el.getAttribute('aria-label')),['字幕','配乐']);
  assert.equal(button('开启').getAttribute('aria-pressed'),'true');
  assert.equal(button('不添加').getAttribute('aria-pressed'),'true');
  assert.ok(view.getByText(/保留原声，在本机合成/));
  assert.equal(view.queryByRole('combobox',{name:'审阅版本'}),null);
  assert.deepEqual(reads,[]);
  await click('查看定妆');
  await click('查看分镜');
  assert.deepEqual(navigation,['looks','shots']);
  assert.equal(calls.length,0);
  await click('合成审阅版');
  assert.deepEqual(calls,[['compose',{captions:true,music:false}]]);
});

async function openClips(view){
  fireEvent.click(view.getByText(/镜头检查与单独重做/));
  fireEvent.click(view.getByText('镜头预览与单独重做'));
  await view.findByLabelText('雨滴');
}

test('review: only one composer, settings flow back to chat without an automatic edit or render',async t=>{
  const settings=[];
  const {view,calls,click}=await openReview(t,{versions},{onSettingsChange:state=>settings.push(state)});
  assert.equal(view.queryByRole('textbox',{name:'剪辑要求'}),null);
  assert.equal(view.queryByRole('button',{name:'发送'}),null);
  assert.equal(view.queryByText('结尾多停一秒'),null);
  assert.equal(settings.length,0);
  const header=view.getByText('基础剪辑');
  assert.equal(header.parentNode.open,false);
  fireEvent.click(header);
  await click('关闭');
  await click('自动搭配');
  await click('1080p');
  assert.ok(view.getByText(/可用时复用配乐/));
  assert.deepEqual(settings.at(-1),{captions:false,music:true,quality:1080});
  assert.equal(calls.length,0);
});

test('review: an edit proposal lists locked, changed and reused shots, blocks conflicting actions and waits for approval',async t=>{
  const history=[{request,summary:proposal.summary}];
  const {view,w,button,calls,click}=await openReview(t,{proposal,history,versions,captions:false,music:true});
  assert.ok(view.getByRole('heading',{name:'确认剪辑方案'}));
  assert.ok(view.getByText(request));
  assert.ok(view.getByText(proposal.summary));
  assert.ok(view.getByText('需重新生成'));
  assert.ok(view.getByText(/逆光拍摄雨滴/));
  assert.ok(view.getByText('沿用画面'));
  fireEvent.click(view.getByText('基础剪辑'));
  assert.ok(view.getByText('Spark 生成 1 个镜头'));
  assert.equal(button('开启').getAttribute('aria-pressed'),'true');
  assert.equal(button('不添加').getAttribute('aria-pressed'),'true');
  assert.equal(view.queryByRole('textbox',{name:'剪辑要求'}),null);
  fireEvent.click(view.getByText('回看已合成版本'));
  for(const name of ['查看定妆','查看分镜','恢复此版','定稿并导出'])assert.ok(button(name).disabled);
  await openClips(view);
  for(const btn of view.getAllByRole('button',{name:'重做此镜头'}))assert.ok(btn.disabled);
  assert.equal(calls.length,0);
  await click('确认并合成');
  assert.deepEqual(calls,[['compose',{captions:true,music:false,allowGeneration:true}]]);
  assert.deepEqual(w.board.shots,shots);
});

test('review: read a local timing proposal and discard it without overwriting the working cut',async t=>{
  const local={...proposal,changed:[],request:'第二镜缩短一秒',summary:'保留画面，只修改时长',
    shots:shots.map((s,i)=>i===1?{...s,seconds:4}:s)};
  const {view,w,click,calls}=await openReview(t,{proposal:local});
  assert.ok(view.getByText('9:16 · 720p · 14 秒'));
  assert.equal(view.queryByText(/Spark 生成/),null);
  assert.ok(view.getByText(/保留原声，在本机合成/));
  await click('放弃方案');
  assert.deepEqual(calls,[['discard']]);
  assert.deepEqual(w.board.shots,shots);
});

test('review: lock prevents retakes, cancelled changes stay local and a confirmed retake targets one shot',async t=>{
  const {view,w,button,calls,click,change}=await openReview(t);
  await openClips(view);
  assert.ok(button('已锁定').disabled);
  assert.equal(view.getByLabelText('雨滴').getAttribute('src'),'/media/part1');
  assert.equal(view.getByRole('img',{name:'彩虹'}).getAttribute('src'),'/media/part2');
  const [middle,last]=view.getAllByRole('button',{name:'重做此镜头'});
  fireEvent.click(last);
  const first=within(view.getByRole('dialog',{name:'重做镜头 3'}));
  assert.ok(first.getByText(/原为本地制作.*Spark.*MiniMax H3/));
  change(first.getByLabelText('修改要求'),'这条要求不应提交');
  await click('取消',first);
  assert.equal(view.queryByRole('dialog'),null);
  fireEvent.click(middle);
  const dialog=within(view.getByRole('dialog',{name:'重做镜头 2'}));
  const field=dialog.getByLabelText('修改要求');
  assert.equal(field.value,'');
  assert.equal(field.maxLength,900);
  assert.ok(dialog.getByText(/仅生成这个镜头/));
  change(field,request);
  assert.equal(calls.length,0);
  await click('确认重新生成',dialog);
  assert.deepEqual(calls,[['redo',{index:1,request,allowGeneration:true}]]);
  assert.deepEqual(w.board.shots,shots);
});

for(const [method,flag,provider] of [['seedance','allowSeedance','火山方舟'],['happywan','allowCloud','阿里云百炼']]){
  test('review: '+method+' retake explains the provider and only authorizes that provider',async t=>{
    const rows=shots.map((s,i)=>i===1?{...s,method}:s);
    const {view,click,calls}=await openReview(t,{board:{shots:rows,looks:{}}});
    await openClips(view);
    fireEvent.click(view.getAllByRole('button',{name:'重做此镜头'})[0]);
    const modal=within(view.getByRole('dialog'));
    assert.ok(modal.getByText(new RegExp(provider+'.*计费')));
    assert.equal(calls.length,0);
    await click('确认重新生成',modal);
    assert.deepEqual(calls,[['redo',{index:1,request:'',allowGeneration:true,[flag]:true}]]);
  });
}

test('review: a mixed edit separately discloses both providers and a local-to-H3 change',async t=>{
  const rows=shots.map((s,i)=>({...s,locked:false,method:['seedance','happywan','still'][i]}));
  const changed=rows.map((s,i)=>({...s,media:undefined,method:i===2?'h3':s.method}));
  const {view,calls,click}=await openReview(t,{board:{shots:rows,looks:{}},proposal:{...proposal,shots:changed,changed:[0,1,2]}});
  assert.ok(view.getByText(/原为本地制作.*Spark.*MiniMax H3/));
  assert.ok(view.getByText(/HappyWan.*阿里云百炼.*Seedance.*火山方舟.*Spark 生成 1 个镜头/));
  assert.equal(calls.length,0);
  await click('确认并合成');
  assert.deepEqual(calls,[['compose',{captions:true,music:false,allowGeneration:true,allowCloud:true,allowSeedance:true}]]);
});

test('review: retained Seedance clips support inspection and never authorize a new cloud job during local composition',async t=>{
  const rows=[{...shots[1],method:'seedance'}];
  const {view,calls,click}=await openReview(t,{board:{shots:rows,looks:{}},timings:[]});
  fireEvent.click(view.getByText(/镜头检查与单独重做/));
  assert.ok(view.getByText(/0 \/ 1 已分析/));
  await click('检查画面与台词');
  assert.ok(view.getByRole('button',{name:'确认检查 1 镜'}));
  await click('取消',within(view.getByRole('dialog')));
  await click('合成审阅版');
  assert.deepEqual(calls,[['compose',{captions:true,music:false}]]);
});

test('review: switching the preview alone is read-only, restore and export target the selected version',async t=>{
  const {view,calls,change,click}=await openReview(t,{versions,currentVersion:1});
  const select=view.getByRole('combobox',{name:'审阅版本'});
  assert.equal(select.value,'1');
  assert.equal(view.getByLabelText('第 1 版').getAttribute('src'),'/media/film1');
  await act(async()=>{change(select,'2');});
  assert.equal(view.getByLabelText('第 2 版').getAttribute('src'),'/media/film2');
  assert.ok(view.getByText('720 × 1280 · 14 秒'));
  assert.ok(view.getByText(versions[1].request));
  assert.equal(calls.length,0);
  await click('恢复此版');
  assert.deepEqual(calls,[['restore',{number:2}]]);
  await act(async()=>{change(select,'1');});
  await click('定稿并导出');
  assert.deepEqual(calls[1],['export',{number:1}]);
});

test('review: macOS export previews stay inside the selected conversation, including the full timing table',async t=>{
  document.documentElement.dataset.desktopApp='macos';
  t.after(()=>{delete document.documentElement.dataset.desktopApp;});
  const text={
    csv:'\ufeff任务,镜号,耗时秒\r\n主镜,8,452\r\n本地合成,,6.602\r\n',
    subtitles:'1\n00:00:00,000 --> 00:00:01,000\n<字幕>',
    sheet:'{"text":"<img src=x>"}',
  };
  t.mock.method(globalThis,'fetch',async url=>new Response(text[url.split('/').at(-1)]));
  const {view,button,calls,reads,change,click}=await openReview(t,{versions:[{...versions[0],saved},versions[1]],final:1});
  const select=view.getByRole('combobox',{name:'审阅版本'});
  assert.equal(select.value,'2');
  assert.equal(view.queryByRole('link'),null);
  await act(async()=>{change(select,'1');});
  assert.ok(button('已定稿导出').disabled);
  fireEvent.click(view.getByText('查看导出文件与位置'));
  assert.ok(view.getByText(saved.folder));
  assert.ok(!reads.some(r=>Object.values(saved).includes(r.id)));
  for(const [name,id] of [['成片 MP4',saved.mp4],['生成耗时 CSV',saved.csv],['封面 JPG',saved.cover],
    ['字幕 SRT',saved.srt],['制作单 JSON',saved.plan],['无新增字幕版',saved.clean]]){
    await click(name);
    const dialog=view.getByRole('dialog',{name:name+' · 第 1 版'});
    assert.equal(reads.at(-1).id,id);
    assert.equal(dialog.querySelector('a'),null);
    if(id===saved.mp4||id===saved.clean){
      const video=dialog.querySelector('video');
      assert.equal(video.getAttribute('src'),'/media/'+id);
      assert.ok(video.controls&&video.playsInline);
    }else if(id===saved.csv){
      const rows=within(dialog).getAllByRole('row');
      assert.equal(rows.length,3);
      assert.equal(rows[1].cells[1].textContent,'8');
      assert.equal(rows[2].cells[2].textContent,'6.602');
    }else if(id===saved.cover)assert.equal(dialog.querySelector('img').getAttribute('src'),'/media/'+id);
    else{
      assert.ok(dialog.querySelector('pre').textContent.includes(id===saved.plan?'<img src=x>':'<字幕>'));
      assert.equal(dialog.querySelector('img'),null);
    }
    if(id===saved.csv)fireEvent(dialog,new dom.window.Event('cancel',{cancelable:true}));
    else await click(id===saved.mp4?'返回项目对话':'关闭',within(dialog));
    assert.equal(view.queryByRole('dialog'),null);
    assert.equal(select.value,'1');
    assert.equal(window.location.pathname,'/');
  }
  assert.ok(reads.every(r=>r.name==='short-video-media'&&r.projectId===base.projectId));
  assert.equal(calls.length,0);
  await click('打开所在文件夹');
  assert.deepEqual(calls,[['revealExport',{number:1}]]);
});

test('review: expired timing ticket retries with a fresh URL and browser users can still download a copy',async t=>{
  let attempts=0;
  t.mock.method(globalThis,'fetch',async()=>++attempts===1?new Response('',{status:404}):new Response('任务,耗时秒\n主镜,420'));
  const {view,click,reads,calls}=await openReview(t,{versions:[{...versions[0],saved}],final:1});
  fireEvent.click(view.getByText('查看导出文件与位置'));
  await click('生成耗时 CSV');
  const dialog=within(view.getByRole('dialog'));
  await click('重新载入',dialog);
  assert.equal(reads.filter(r=>r.id===saved.csv).length,2);
  assert.ok(dialog.getByRole('table'));
  assert.equal(dialog.getByRole('link',{name:'下载副本'}).download,assets.csv.name);
  assert.deepEqual(calls,[]);
});

test('review: retry a preview after player failure without regenerating a shot or a version',async t=>{
  const {view,calls,click,reads}=await openReview(t,{versions});
  const player=view.getByLabelText('第 2 版');
  assert.ok(player.controls);
  fireEvent.error(player);
  await click('重新载入');
  assert.equal(view.getByLabelText('第 2 版').getAttribute('src'),'/media/film2');
  assert.equal(reads.filter(r=>r.id==='film2').length,2);
  assert.equal(calls.length,0);
});

test('review: subtitle-only edits and resizing are staged until the next local compose',async t=>{
  const settings=[];
  const {view,change,click,calls}=await openReview(t,{versions},{onSettingsChange:state=>settings.push(state)});
  fireEvent.click(view.getByText('基础剪辑'));
  await click('1080p');
  await click('编辑字幕');
  const modal=within(view.getByRole('dialog',{name:'编辑字幕'}));
  const fields=modal.getAllByRole('textbox');
  change(fields[1],'第二镜新字幕');
  await click('应用到下次合成',modal);
  assert.equal(calls.length,0);
  await click('合成审阅版');
  assert.equal(calls[0][0],'compose');
  assert.equal(calls[0][1].quality,1080);
  assert.equal(calls[0][1].subtitles[1],'第二镜新字幕');
  assert.equal(settings.at(-1).subtitles[1],'第二镜新字幕');
});

function videoFixture(t){
  const frames=[],draws=[],pauses=[];
  const canvas=dom.window.HTMLCanvasElement.prototype;
  t.mock.method(canvas,'getContext',()=>({drawImage:(...args)=>draws.push(args)}));
  t.mock.method(canvas,'toBlob',function(callback,type){
    frames.push({width:this.width,height:this.height,type,finish:callback});
  });
  function ready(player,at,settings={}){
    for(const [name,value] of Object.entries({readyState:2,currentTime:at,videoWidth:1080,videoHeight:1920,...settings}))
      Object.defineProperty(player,name,{value,configurable:true});
    t.mock.method(player,'pause',()=>pauses.push(player));
    return player;
  }
  const complete=(i,blob=new Blob(['test'],{type:'image/jpeg'}))=>act(async()=>frames[i].finish(blob));
  return {frames,ready,draws,pauses,complete};
}

test('review: pauses the selected edition and attaches a scaled JPEG without sending or authorizing any work',async t=>{
  const feedback=[],f=videoFixture(t);
  const {view,button,click,calls,change}=await openReview(t,{versions,currentVersion:2,proposal},{onFrame:ref=>feedback.push(ref)});
  const comment='对此处提意见';
  const replay=view.getByText('回看已合成版本');
  assert.equal(replay.parentElement.open,false);
  assert.equal(view.getByText(/逐镜调整/).parentElement.open,false);
  fireEvent.click(replay);
  const player=f.ready(view.getByLabelText('第 2 版'),9);
  await click(comment);
  assert.deepEqual(f.pauses,[player]);
  assert.deepEqual(f.draws,[[player,0,0,900,1600]]);
  assert.equal(f.frames[0].type,'image/jpeg');
  assert.ok(button('正在取帧…').disabled);
  assert.equal(feedback.length,0);
  await f.complete(0);
  const {file,...target}=feedback[0];
  assert.deepEqual(target,{version:2,video:'film2',time:9,shotIndex:2});
  assert.equal(file.type,'image/jpeg');assert.equal(file.size,4);
  assert.equal(file.name,'第2版-第3镜-9.000秒.jpg');
  await act(async()=>change(view.getByRole('combobox',{name:'审阅版本'}),'1'));
  assert.ok(view.getByText(/仅供讨论.*先恢复/));
  f.ready(view.getByLabelText('第 1 版'),9,{videoWidth:1280,videoHeight:720});
  await click(comment);
  assert.deepEqual(f.draws[1].slice(1),[0,0,1280,720]);
  await f.complete(1);
  assert.equal(feedback[1].shotIndex,1);
  assert.equal(feedback[1].version,1);
  assert.equal(feedback[1].video,'film1');
  assert.equal(calls.length,0);
});

test('review: async capture cannot send a stale frame after switching versions, player failure or leaving the project',async t=>{
  const feedback=[],f=videoFixture(t);
  const {view,click,change,calls}=await openReview(t,{versions,currentVersion:2},{onFrame:ref=>feedback.push(ref)});
  f.ready(view.getByLabelText('第 2 版'),1);
  await click('对此处提意见');
  await act(async()=>change(view.getByRole('combobox',{name:'审阅版本'}),'1'));
  await f.complete(0);
  const old=f.ready(view.getByLabelText('第 1 版'),1.5);
  await click('对此处提意见');
  fireEvent.error(old);
  await click('重新载入');
  await f.complete(1);
  f.ready(view.getByLabelText('第 1 版'),1.5);
  await click('对此处提意见');
  view.unmount();
  await f.complete(2);
  assert.equal(feedback.length,0);assert.equal(calls.length,0);
});

test('review: unavailable or cross-origin media, encoding failures and incomplete legacy timelines never add a wrong screenshot',async t=>{
  const feedback=[],f=videoFixture(t);
  const {view,click,change,calls}=await openReview(t,{versions:[{...versions[0],shotSeconds:[]},versions[1]],
    currentVersion:2,unsavedCut:true},{onFrame:ref=>feedback.push(ref)});
  const comment='对此处提意见';
  assert.ok(view.getByText(/尚未包含当前修改.*仅供讨论/));
  const player=f.ready(view.getByLabelText('第 2 版'),3,{readyState:1});
  await click(comment);
  assert.match(view.getByRole('alert').textContent,/画面尚未就绪/);
  Object.defineProperties(player,{readyState:{value:2},seeking:{value:true,configurable:true}});
  await click(comment);assert.equal(f.draws.length,0);
  Object.defineProperties(player,{seeking:{value:false},currentSrc:{value:'https://example.org/media',configurable:true}});
  await click(comment);assert.equal(f.draws.length,0);
  assert.match(view.getByRole('alert').textContent,/来源已变化/);
  Object.defineProperty(player,'currentSrc',{value:player.src});
  await click(comment);await f.complete(0,null);
  assert.match(view.getByRole('alert').textContent,/未能保存/);
  await act(async()=>change(view.getByRole('combobox',{name:'审阅版本'}),'1'));
  assert.equal(view.queryByRole('alert'),null);
  f.ready(view.getByLabelText('第 1 版'),2.14);
  await click(comment);
  assert.match(view.getByRole('alert').textContent,/无法定位/);
  assert.equal(feedback.length,0);assert.equal(calls.length,0);
});

test('review: shot boundaries are half open, while the player endpoint targets the last visible frame',async()=>{
  const {framePosition}=await import('../web/short-video-frame.mjs');
  const v=versions[1];
  assert.deepEqual(framePosition(v,0),{shotIndex:0,time:0});
  assert.deepEqual(framePosition(v,4.9999),{shotIndex:0,time:4.999});
  assert.deepEqual(framePosition(v,5),{shotIndex:1,time:5});
  assert.deepEqual(framePosition(v,8.9999),{shotIndex:1,time:8.999});
  assert.deepEqual(framePosition(v,9),{shotIndex:2,time:9});
  assert.deepEqual(framePosition(v,13.99),{shotIndex:2,time:13.99});
  assert.deepEqual(framePosition(v,14),{shotIndex:2,time:13.958});
  assert.deepEqual(framePosition({...v,fps:30},14),{shotIndex:2,time:13.966});
  assert.throws(()=>framePosition(v,NaN));
  assert.throws(()=>framePosition({...v,seconds:1},1));
  assert.throws(()=>framePosition({...v,shotSeconds:[5,9,0]},1));
});


test('review: a resumed old cut keeps persisted feedback and delivered files collapsed without replaying any request',async t=>{
  const {view,calls,reads}=await openReview(t,{versions:[{...versions[0],saved},versions[1]],currentVersion:1,final:1,
    history:[{request:'旧版意见',summary:'以当前版本为准'}]});
  assert.equal(view.getByText('查看导出文件与位置').parentElement.open,false);
  assert.equal(view.getByText('对比最近两版').parentElement.open,false);
  assert.equal(view.getByText('旧版意见').closest('details').open,false);
  assert.ok(view.getByText('以当前版本为准'));
  assert.equal(calls.length,0);
  assert.deepEqual(reads.map(r=>r.id),['film1']);
});

test('review: independently edit dialogue, teaching and titles, preserve disabled old suggestions, and authorize only a local compose',async t=>{
  const settings=[];
  const storyboard=shots.map((s,i)=>i===1?{...s,prompt:'中景。教学字幕“少量补入第三份”。'}:s);
  const {view,w,calls,click,change}=await openReview(t,{versions,board:{shots:storyboard,looks:{}},music:true,canReuseScore:true},
    {onSettingsChange:state=>settings.push(state)});
  fireEvent.click(view.getByText('基础剪辑'));
  await click('编辑字幕');
  const modal=within(view.getByRole('dialog'));
  const dialogue='对白字幕 · 镜头 2 · 第 1 条';
  change(modal.getByLabelText(dialogue+' 开始'),'0.25');
  change(modal.getByLabelText(dialogue+' 结束'),'2');
  change(modal.getByLabelText(dialogue+' 位置'),'middle');
  await click('教学字幕',modal);
  const teaching='教学字幕 · 镜头 2 · 第 1 条';
  assert.equal(modal.getByLabelText(teaching).value,'少量补入第三份');
  assert.equal(modal.getByLabelText(teaching+' 开关').getAttribute('aria-pressed'),'false');
  await click(teaching+' 开关',modal);
  change(modal.getByLabelText(teaching),'少量加入');
  change(modal.getByLabelText(teaching+' 开始'),'2');
  change(modal.getByLabelText(teaching+' 结束'),'2.66');
  change(modal.getByLabelText(teaching+' 位置'),'bottom');
  await click('标题标注',modal);
  await click('添加标题标注',within(modal.getByRole('region',{name:'镜头 2 · 标题标注'})));
  const title='标题标注 · 镜头 2 · 第 1 条';
  change(modal.getByLabelText(title),'第三步');
  change(modal.getByLabelText(title+' 结束'),'7');
  assert.ok(modal.getByRole('alert'));
  assert.ok(modal.getByRole('button',{name:'应用到下次合成'}).disabled);
  change(modal.getByLabelText(title+' 结束'),'1.5');
  await click('全部关闭',modal);
  assert.equal(modal.getByLabelText(title+' 开关').getAttribute('aria-pressed'),'false');
  await click('全部开启',modal);
  await click('应用到下次合成',modal);
  assert.equal(calls.length,0);
  assert.deepEqual(w.board.shots,storyboard);
  assert.deepEqual(settings.at(-1).overlays,[null,[
    {kind:'dialogue',text:shots[1].dialogue,start:.25,end:2,position:'middle',enabled:true},
    {kind:'teaching',text:'少量加入',start:2,end:2.66,position:'bottom',enabled:true},
    {kind:'title',text:'第三步',start:0,end:1.5,position:'top',enabled:true},
  ],null]);
  await click('关闭');
  await click('合成审阅版');
  assert.deepEqual(calls,[['compose',{captions:false,music:true,overlays:settings.at(-1).overlays}]]);
});

test('review: local cancellation does not enable old extended captions or erase the original row',async t=>{
  const settings=[];
  const storyboard=shots.map((s,i)=>i===0?{...s,audit:{captionCandidates:[{start:.2,end:.7}]}}:s);
  const {view,calls,click}=await openReview(t,{versions,board:{shots:storyboard,looks:{}}},{onSettingsChange:state=>settings.push(state)});
  assert.ok(view.getByText(/冲突时段暂不重复叠字/));
  fireEvent.click(view.getByText('基础剪辑'));
  await click('编辑字幕');
  const modal=within(view.getByRole('dialog'));
  await click('对白字幕 · 镜头 1 · 第 1 条 开关',modal);
  await click('取消',modal);
  assert.deepEqual(settings,[]);
  await click('编辑字幕');
  const again=within(view.getByRole('dialog'));
  assert.equal(again.getByLabelText('对白字幕 · 镜头 1 · 第 1 条 开关').getAttribute('aria-pressed'),'true');
  await click('应用到下次合成',again);
  assert.equal(settings[0].overlays,undefined);
  assert.equal(calls.length,0);
});

const oldBoard={shots:[3,2,3,3,2,3,3,3,2,2,2,2].map((seconds,i)=>({...shots[1],seconds,title:'镜 '+(i+1)})),looks:{}};
const old={board:oldBoard,versions,currentVersion:2,final:1,captions:false};
const task={index:7,start:19,end:22,from:21,to:21.67,label:'局部补拍画面',method:'pickup',frame:'present',
  source:'suspect',oldConflict:true,post:[],replaceFrame:true};
const plan={id:'repair-one',base:2,tasks:[task],blocked:false,reused:[0,1,2,3,4,5,6,8,9,10,11]};
const repairProposal={shots:oldBoard.shots,captions:false,music:false,summary:'本次字幕处理',request:'去掉第22秒重复字幕',
  changed:[],repair:plan};

test('review: select the old eighth shot by time, reject crossing 22 s and ask for local analysis only',async t=>{
  const {view,change,calls,click,button}=await openReview(t,{...old,duplicates:[{number:2,sameAs:1}]});
  assert.ok(view.getByText(/历史成片内容相同，均已保留/));
  fireEvent.click(view.getByText('定位并检查重复字幕'));
  change(view.getByLabelText('目标镜头'),'7');
  const from=view.getByLabelText('成片起点（秒）'),to=view.getByLabelText('成片终点（秒）');
  assert.equal(from.value,'19');assert.equal(to.value,'22');
  change(from,'21');change(to,'22.01');
  assert.ok(button('检查并预览方案').disabled);
  change(to,'21.67');
  await click('检查并预览方案');
  assert.deepEqual(calls,[['planRepair',{index:7,from:21,to:21.67,strategy:'auto',request:'检查并移除重复字幕'}]]);
  change(view.getByLabelText('目标镜头'),'8');
  assert.equal(from.value,'22');
});

test('review: checks before approving a pickup, no unrelated controls, exact repair identifier',async t=>{
  const pickups=[{index:7,at:2,duration:.67,request:'补拍局部'}];
  const {view,calls,click,button}=await openReview(t,{...old,proposal:{...repairProposal,pickups}});
  assert.ok(view.getByText(/原首帧有文字风险/));
  assert.ok(view.getByText(/沿用镜头 1、2、3、4、5、6、7、9、10、11、12/));
  assert.ok(view.getByText(/仅替换本段画面，沿用主镜原声/));
  assert.ok(button('已选').disabled);
  assert.deepEqual(calls,[]);
  await click('确认补拍 1 段');
  assert.deepEqual(calls,[['confirmPickups',{indices:[7],allowGeneration:true,repairId:plan.id}]]);
});

for(const blocked of [false,true])test('review: local repair scope is bound and no generation is authorized, blocked = '+blocked,async t=>{
  const repair={...plan,blocked,tasks:[{...task,method:'local',label:'本地修复原片文字',replaceFrame:false,regions:[
    {x:.25,y:.8,w:.35,h:.06,start:2,end:2.67},
  ]}]};
  const {view,calls,click,button}=await openReview(t,{...old,proposal:{...repairProposal,repair}},
    {initialSettings:{captions:true,music:true,quality:1080}});
  assert.ok(view.getByText(/21–21.67 秒 · 横向/));
  assert.equal(view.queryByText('基础剪辑'),null);
  assert.equal(button('确认并合成').disabled,true);
  fireEvent.click(view.getByLabelText('修复镜头 8 区域 1'));
  assert.equal(button('确认并合成').disabled,blocked);
  await click('确认并合成');
  assert.deepEqual(calls,blocked?[]:[['compose',{captions:false,music:false,repairId:plan.id,repairRegions:[{index:7,keep:[0]}]}]]);
});

test('review: a pending pickup allows cancellation or the unchanged local settings, never a fresh generation',async t=>{
  const {view,calls,click,button}=await openReview(t,{...old,pendingRepair:plan},
    {initialSettings:{captions:true,music:true,quality:1080}});
  assert.ok(button('恢复此版').disabled);
  assert.ok(button('查看分镜').disabled);
  assert.equal(view.queryByText('基础剪辑'),null);
  await click('合成审阅版');
  await click('撤回本次补拍');
  assert.deepEqual(calls,[['compose',{captions:false,music:false}],['cancelRepair']]);
});

test('review: result card reports unresolved samples, unchanged pixels and an adjacent change without claiming success',async t=>{
  const verification={base:1,status:'unresolved',tasks:[{...task,status:'unchanged',
    frames:[{time:21.1,edge:false,changed:false,afterText:1},{time:22,edge:true,changed:true,afterText:0}]}]};
  const {view,calls}=await openReview(t,{...old,versions:[versions[0],{...versions[1],verification}]});
  assert.ok(view.getByText(/对比第 1 版 · 未解决/));
  assert.ok(view.getByText(/目标时段画面未变化/));
  assert.ok(view.getByText(/旧版文字检测待复核/));
  assert.ok(view.getByText(/相邻画面存在变化/));
  assert.equal(calls.length,0);
});

test('review: muting inherited narration survives an empty dialogue on save',async t=>{
  const narration='轻轻推动';
  const shot={...shots[1],dialogue:'',narration,audit:{embeddedText:'unknown'}};
  const {view,calls,click}=await openReview(t,{board:{shots:[shot],looks:{}}});
  assert.ok(view.getByText(/原片文字尚未判明/));
  fireEvent.click(view.getByText('基础剪辑'));
  await click('编辑字幕');
  const modal=within(view.getByRole('dialog'));
  await click('删除对白字幕 · 镜头 1 · 第 1 条',modal);
  await click('应用到下次合成',modal);
  assert.equal(view.queryByText(/原片文字尚未判明/),null);
  await click('合成审阅版');
  assert.deepEqual(calls,[['compose',{captions:true,music:false,overlays:[[
    {kind:'dialogue',text:narration,start:0,end:shot.seconds,position:'bottom',enabled:false},
  ]]}]]);
});

test('review: shortening a shot leaves overrunning title cues editable and blocks composition until fixed',async t=>{
  const shot={...shots[1],seconds:2,overlays:[{kind:'title',text:'第三步',start:1,end:3,enabled:true,position:'top'}]};
  const {view,calls,click,change,button}=await openReview(t,{board:{shots:[shot],looks:{}}});
  assert.ok(button('合成审阅版').disabled);
  fireEvent.click(view.getByText('基础剪辑'));
  await click('编辑字幕');
  const modal=within(view.getByRole('dialog'));
  assert.ok(button('应用到下次合成',modal).disabled);
  await click('标题标注',modal);
  change(modal.getByLabelText('标题标注 · 镜头 1 · 第 1 条 结束'),'2');
  await click('应用到下次合成',modal);
  await click('合成审阅版');
  assert.deepEqual(calls,[['compose',{captions:true,music:false,overlays:[[{...shot.overlays[0],end:2}]]}]]);
});

for(const method of ['pickup','redo']){
  test('review: changing a '+method+' repair must invalidate the visible confirmation until replanned',async t=>{
    const pickup=method==='pickup';
    const repair={...plan,tasks:[{...task,method,label:pickup?'局部补拍画面':'重做整镜'}]};
    const proposal={...repairProposal,repair,changed:pickup?[]:[7],
      ...(pickup?{pickups:[{index:7,at:2,duration:.67,request:'补拍局部'}]}:{})};
    const {view,calls,click,button,change}=await openReview(t,{...old,proposal});
    const confirm=pickup?'确认补拍 1 段':'确认并合成';
    assert.equal(button(confirm).disabled,false);
    fireEvent.click(view.getByText('调整时段与处理方式'));
    if(pickup)change(view.getByLabelText('处理方式'),'local');
    else change(view.getByLabelText('成片终点（秒）'),'21.42');
    assert.ok(button(confirm).disabled);
    await click(confirm);
    assert.deepEqual(calls,[]);
    await click('检查并预览方案');
    assert.deepEqual(calls,[['planRepair',{index:7,from:21,to:pickup?21.67:21.42,strategy:pickup?'local':'auto'}]]);
  });
}

test('review: a confirmed Seedance redo authorizes only this repair and the named provider',async t=>{
  const repair={...plan,tasks:[{...task,method:'redo',label:'重做整镜'}]};
  const shots=oldBoard.shots.map((shot,i)=>i===7?{...shot,method:'seedance',media:undefined}:shot);
  const {view,click,calls}=await openReview(t,{...old,proposal:{...repairProposal,shots,repair,changed:[7]}});
  assert.ok(view.getByText(/火山方舟，可能计费/));
  assert.ok(view.getByText(/整镜画面和原声将重新生成/));
  assert.deepEqual(calls,[]);
  await click('确认并合成');
  assert.deepEqual(calls,[['compose',{captions:false,music:false,repairId:plan.id,allowGeneration:true,allowSeedance:true}]]);
});

test('review: pending pickup feedback remains discussion-only until composed or cancelled',()=>{
  const w={...old,stage:'chat',status:'ready',revision:9};
  const ref={revision:w.revision,version:w.currentVersion};
  assert.equal(canPlanFromFeedback(w,ref),true);
  assert.equal(canPlanFromFeedback({...w,pendingRepair:plan},ref),false);
  assert.equal(canPlanFromFeedback({...w,proposal:repairProposal},ref),true);
  assert.equal(canPlanFromFeedback({...w,revision:10},ref),false);
});

test('review: inspection before the first cut needs explicit per-shot decisions, with no generation',async t=>{
  const board={shots:shots.map((s,i)=>({...s,audit:{embeddedText:i?'unknown':'suspect'}}))};
  const {view,calls,click,button,reads}=await openReview(t,{board,lastCheck:{status:'inspect',indices:[0,1]}});
  assert.equal(reads.length,0);
  assert.ok(button('合成审阅版').disabled);
  assert.ok(view.getByText(/镜头 1、2 有叠字风险，已暂停合成/));
  assert.ok(view.getByText(/请先在「镜头预览与单独重做」中解锁/));
  const shot=n=>within(view.getByRole('group',{name:'镜头 '+n+' · 复核片内文字'}));
  assert.ok(button('确认可加字幕',shot(1)).disabled);
  assert.ok(button('不重复叠字',shot(1)).disabled);
  await click('不重复叠字',shot(1));
  assert.deepEqual(calls,[]);
  await click('不重复叠字',shot(2));
  await click('确认可加字幕',shot(2));
  assert.deepEqual(calls,[['textMode',{index:1,mode:'embedded'}],['textMode',{index:1,mode:'overlay'}]]);
});

test('review: a post-only repair distinguishes physical signage from overlays',async t=>{
  const repair={...plan,tasks:[{...task,method:'post',label:'调整后期字幕',physical:true,post:['teaching'],replaceFrame:false}]};
  const {view,click,calls}=await openReview(t,{...old,proposal:{...repairProposal,repair}});
  assert.ok(view.getByText('原片实物标识已保留。'));
  await click('确认并合成');
  assert.deepEqual(calls,[['compose',{captions:false,music:false,repairId:plan.id}]]);
});

test('review: a local post repair cannot grant generation for a missing soundtrack',async t=>{
  const repair={...plan,tasks:[{...task,method:'post',label:'调整后期字幕',post:['teaching'],replaceFrame:false}]};
  const {view,click,calls,button}=await openReview(t,{...old,music:true,canReuseScore:false,
    proposal:{...repairProposal,repair,music:true}});
  assert.ok(view.getByText(/本次修复不能生成新配乐/));
  assert.equal(button('确认并合成').disabled,true);
  await click('确认并合成');
  assert.deepEqual(calls,[]);
  await click('放弃方案');
  assert.deepEqual(calls,[['discard']]);
});

test('review: a local repair can keep a printed label or one of two lines without accepting arbitrary coordinates',async t=>{
  const repair={...plan,tasks:[{...task,method:'local',label:'本地修复原片文字',regions:[
    {x:.1,y:.6,w:.42,h:.06,start:2,end:2.67},{x:.1,y:.8,w:.42,h:.06,start:2,end:2.67},
  ]}]};
  const {view,calls,click,button}=await openReview(t,{...old,proposal:{...repairProposal,repair}});
  const region=n=>fireEvent.click(view.getByLabelText('修复镜头 8 区域 '+n));
  assert.ok(button('确认并合成').disabled);
  assert.equal(view.getByLabelText('修复镜头 8 区域 1').checked,false);
  region(1);region(1);
  assert.ok(button('确认并合成').disabled);
  region(2);
  await click('确认并合成');
  assert.deepEqual(calls,[['compose',{captions:false,music:false,repairId:plan.id,repairRegions:[{index:7,keep:[1]}]}]]);
});

test('review: a one-line edit keeps narration, automatic cue timings and existing overrides in other shots',async t=>{
  const board={looks:{},shots:[
    {...shots[1],dialogue:'',narration:'加豆腐'},
    {...shots[1],dialogue:'加调料'},
    {...shots[1],dialogue:'轻轻推动',audit:{cues:[{text:'轻轻',start:.21,end:1.2},{text:'推动',start:1.43,end:3.5}]}},
    {...shots[1],dialogue:'文火',subtitle:'转小火'},
    {...shots[1],dialogue:'再等一会',narration:'收汁'},
  ]};
  const {view,click,calls,change}=await openReview(t,{board});
  fireEvent.click(view.getByText('基础剪辑'));
  await click('编辑字幕');
  const first=within(view.getByRole('dialog'));
  const label=(i,n=1)=>'对白字幕 · 镜头 '+i+' · 第 '+n+' 条';
  change(first.getByLabelText(label(2)),'加盐');
  await click('应用到下次合成',first);
  await click('已修改字幕');
  const modal=within(view.getByRole('dialog'));
  assert.deepEqual(modal.getAllByRole('textbox').map(el=>el.value),['加豆腐','加盐','轻轻','推动','转小火','再等一会','收汁']);
  assert.equal(modal.getByLabelText(label(3)+' 开始').value,'0.21');
  assert.equal(modal.getByLabelText(label(3,2)+' 结束').value,'3.5');
  await click('应用到下次合成',modal);
  await click('合成审阅版');
  assert.deepEqual(calls,[['compose',{captions:true,music:false,subtitles:['','加盐','轻轻推动','转小火','再等一会']}]]);
});

test('review: reverting a manual subtitle to dialogue restores speech timing before compose',async t=>{
  const shot={...shots[1],dialogue:'加调料',subtitle:'加盐',audit:{cues:[{text:'加调料',start:.8,end:2.4}]}};
  const {view,click,change}=await openReview(t,{board:{looks:{},shots:[shot]}});
  fireEvent.click(view.getByText('基础剪辑'));
  await click('编辑字幕');
  const first=within(view.getByRole('dialog'));
  const label='对白字幕 · 镜头 1 · 第 1 条';
  change(first.getByLabelText(label),'加调料');
  await click('应用到下次合成',first);
  await click('已修改字幕');
  const modal=within(view.getByRole('dialog'));
  assert.equal(modal.getByLabelText(label+' 开始').value,'0.8');
  assert.equal(modal.getByLabelText(label+' 结束').value,'2.4');
});

test('review explicitly separates updated downloadable files from a change to the picture',async t=>{
  const {view}=await openReview(t,{currentVersion:2,versions:[versions[0],
    {...versions[1],video:versions[0].video,attachments:{base:1,subtitles:true,cover:true}}]});
  assert.ok(view.getByText(/仅更新字幕文件（SRT）和封面，沿用第 1 版的视频和原声。画面没有变化/));
  assert.equal(view.queryByText(/修复成功|已修复|抽查处未再检出/),null);
});

test('old project eighth shot review identifies duplicates, maps to timeline and only drafts a scoped repair',async t=>{
  const board=structuredClone(oldBoard);
  const item={kind:'shot',index:7,image:'part1'};
  board.shots[7].audit={captionCandidates:[{start:2,end:2.67},{start:2,end:2.67}],visualReview:{
    status:'failed',checked:true,model:'mock',duplicates:true,texts:['少量补入第三份'],times:[2,2.5],
    reason:'两行字幕内容重合',issues:['影响画面'],suggestion:'移除多余的一行字幕。'}};
  const {view,click,calls}=await openReview(t,{...old,board});
  fireEvent.click(view.getByText(/镜头检查与单独重做/));
  const shot=within(view.getByLabelText('第 8 镜原片视觉审阅'));
  assert.ok(shot.getByText('发现重复字幕'));
  assert.ok(shot.getByText(/少量补入第三份/));
  assert.ok(view.getByText('片内文字 · 成片时间 21–21.67 秒'));
  await click('AI 重新审阅',shot);
  assert.deepEqual(calls,[]);
  await click('同意并审阅',shot);
  assert.deepEqual(calls,[['visualReview',{targets:[item],allowAnalysis:true}]]);
  await click('按建议修改',shot);
  const dialog=within(view.getByRole('dialog'));
  assert.equal(dialog.getByLabelText('修改要求').value,'第 8 镜，移除多余的一行字幕。');
  assert.equal(calls.length,1);
  await click('预览修改方案',dialog);
  assert.deepEqual(calls[1],['planRepair',{request:'第 8 镜，移除多余的一行字幕。',index:7,from:19,to:22,strategy:'auto'}]);
});

test('repair review is bound to current video and task, never a different version or untouched shot',async t=>{
  const verification={base:1,status:'unresolved',tasks:[{...task,status:'unresolved',applied:true,
    frames:[{time:21.1,changed:true}],reviewScope:{beforeStart:21,beforeEnd:21.67},visualReview:{status:'uncertain',reason:'原版无法辨认'}},
    {...task,index:8,status:'unchanged',frames:[]}]};
  const {view,click,calls,change}=await openReview(t,{...old,canReviewRepair:true,versions:[versions[0],{...versions[1],verification}]});
  const panel=within(view.getByLabelText('第 2 版 · 镜头 8 修复验收视觉审阅'));
  assert.ok(panel.getByText('原版无法辨认'));
  assert.ok(!view.queryByLabelText('第 2 版 · 镜头 9 修复验收视觉审阅'));
  await click('AI 重新审阅',panel);
  await click('同意并审阅',panel);
  await click('确认可用',panel);
  await click('我已核对，确认可用',panel);
  const targets=[{kind:'repair',index:7,image:'film2'}];
  assert.deepEqual(calls,[['visualReview',{targets,allowAnalysis:true}],['acceptVisual',{targets,confirmed:true}]]);
  assert.ok(view.getByText(/对比第 1 版 · 未解决/));
  await act(async()=>change(view.getByLabelText('审阅版本'),'1'));
  assert.ok(!view.queryByLabelText('第 2 版 · 镜头 8 修复验收视觉审阅'));
});

test('partial review limits consent to the eighth shot in local seconds and resets approval after a range change',async t=>{
  const {view,click,calls,button,change}=await openReview(t,{...old,visualModel:'mock'});
  fireEvent.click(view.getByText(/镜头检查与单独重做/));
  const shot=within(view.getByLabelText('第 8 镜原片视觉审阅').closest('details'));
  fireEvent.click(shot.getByText('8 · 镜 8',{exact:false}));
  fireEvent.click(shot.getByText('审阅指定时段'));
  const from=shot.getByLabelText('本镜起点（秒）'),to=shot.getByLabelText('本镜终点（秒）');
  const area=within(from.closest('details'));
  assert.ok(!area.queryByRole('button',{name:'确认可用'}));
  change(from,'2');change(to,'3.01');
  assert.ok(button('审阅这一段',area).disabled);
  change(to,'2.67');
  assert.ok(area.getByText(/成片 21–21.67 秒，不含终点/));
  await click('审阅这一段',area);
  change(to,'2.62');
  assert.ok(!area.queryByText('同意并审阅'));
  assert.deepEqual(calls,[]);
  change(to,'2.67');
  await click('审阅这一段',area);
  assert.ok(area.getByLabelText('仅检查画面文字，不附定妆参考').checked);
  fireEvent.click(area.getByLabelText('仅检查画面文字，不附定妆参考'));
  await click('同意并审阅',area);
  assert.deepEqual(calls,[['visualReview',{targets:[{kind:'shot',index:7,image:'part1',start:2,end:2.67}],allowAnalysis:true}]]);
});

test('local report neither clears whole shot nor expands the proposed repair to 22 seconds',async t=>{
  const board=structuredClone(oldBoard);
  board.shots[7].audit={visualReview:{status:'uncertain',reason:'整镜文字无法确认。'},windowStart:2,windowEnd:2.67,
    windowReview:{status:'failed',duplicates:true,suggestion:'去掉重复字幕。',texts:['少量补入第三份']}};
  const {view,click,calls}=await openReview(t,{...old,board});
  fireEvent.click(view.getByText(/镜头检查与单独重做/));
  assert.ok(view.getByText('整镜文字无法确认。'));
  assert.ok(view.getByText(/仅代表所选时段，不改变整镜结论/));
  await click('按此段建议修改');
  assert.deepEqual(calls,[]);
  await click('预览修改方案');
  assert.deepEqual(calls,[['planRepair',{index:7,from:21,to:21.67,request:'第 8 镜，21–21.67 秒，去掉重复字幕。',strategy:'auto'}]]);
});

test('an unrelated clear window keeps the previous duplicate visible and can refill, never submit, its exact time range',async t=>{
  const board=structuredClone(oldBoard);
  const clear={status:'passed',checked:true,embeddedText:'clear'};
  const prior={status:'failed',checked:true,duplicates:true,embeddedText:'present',suggestion:'去掉重复字幕。'};
  board.shots[7].audit={visualReview:clear,windowStart:0,windowEnd:1,windowReview:clear,
    windowReviews:[{start:2,end:2.67,review:prior}]};
  const {view,click,calls}=await openReview(t,{...old,board,visualModel:'mock'});
  fireEvent.click(view.getByText(/第 8 镜待复核/));
  assert.ok(view.getByText(/另有 1 段待复核/));
  assert.ok(view.getByText('发现重复字幕'));
  assert.ok(view.getByText('第 8 镜 · 本镜 2–2.67 秒 · 成片 21–21.67 秒'));
  const area=within(view.getByLabelText('第 8 镜原片视觉审阅').closest('details'));
  await click('审阅这一段',area);
  await click('选用此时段',area);
  assert.equal(area.queryByText('同意并审阅'),null);
  assert.equal(area.getByLabelText('本镜起点（秒）').value,'2');
  assert.equal(area.getByLabelText('本镜终点（秒）').value,'2.67');
  await click('审阅这一段',area);
  assert.deepEqual(calls,[]);
  await click('同意并审阅',area);
  assert.deepEqual(calls,[['visualReview',{targets:[{kind:'shot',index:7,image:'part1',start:2,end:2.67,textOnly:true}],allowAnalysis:true}]]);
  await click('按此段建议修改',area);
  await click('预览修改方案');
  assert.deepEqual(calls[1],['planRepair',{index:7,from:21,to:21.67,request:'第 8 镜，21–21.67 秒，去掉重复字幕。',strategy:'auto'}]);
});

test('a window from a replaced source cannot supply times or a repair suggestion for the replacement',async t=>{
  const board=structuredClone(oldBoard);
  const review={status:'failed',checked:true,duplicates:true,suggestion:'删除重复字幕。'};
  board.shots[7].audit={windowReview:review,windowStart:2,windowEnd:2.67,windowBinding:'old-source',
    windowReviews:[{start:2,end:2.67,review}]};
  const {view,calls}=await openReview(t,{...old,board});
  assert.equal(view.queryByText(/第 8 镜待复核/),null);
  assert.equal(view.queryByText('按此段建议修改'),null);
  assert.equal(view.queryByText(/成片 21–21.67 秒/),null);
  assert.deepEqual(calls,[]);
});

for(const partial of [false,true])test('editing a suggested repair drops the original shot and range before preview, window = '+partial,async t=>{
  const board=structuredClone(oldBoard);
  const review={status:'failed',checked:true,duplicates:true,suggestion:'去除重复字幕。'};
  board.shots[7].audit=partial?{windowReview:review,windowStart:2,windowEnd:2.67,
    windowReviews:[{start:2,end:2.67,review}]}:{visualReview:review};
  const {view,click,change,calls}=await openReview(t,{...old,board});
  fireEvent.click(view.getByText(/第 8 镜待复核/));
  assert.equal(view.getAllByText('发现重复字幕').length,1);
  await click(partial?'按此段建议修改':'按建议修改');
  const request='仅删除第9镜的重复字幕。';
  change(view.getByLabelText('修改要求'),request);
  assert.ok(view.getByText(/重新定位/));
  assert.deepEqual(calls,[]);
  await click('预览修改方案');
  assert.deepEqual(calls,[['planRepair',{request,strategy:'auto'}]]);
});

test('a partial read can suggest tighter sample bounds but never certifies duplicates or executes a repair',async t=>{
  const board=structuredClone(oldBoard);
  board.shots[7].audit={visualReview:{status:'uncertain',checked:false,partial:true,duplicates:true,
    reason:'只看清部分画面。',times:Array.from({length:9},(_,i)=>.81+(i+.5)/3),cells:[7,8],texts:['少量补入第三份']}};
  const {view,click,calls}=await openReview(t,{...old,board});
  assert.ok(view.getByText(/第 8 镜待复核/));
  fireEvent.click(view.getByText(/镜头检查与单独重做/));
  const scope=within(view.getByLabelText('第 8 镜原片视觉审阅').closest('details'));
  assert.ok(scope.getByText(/抽样提示可能重复/));
  assert.ok(!scope.queryByText('发现重复字幕'));
  assert.ok(scope.getByText(/本镜 2–2.67 秒 · 成片 21–21.67 秒/));
  assert.ok(!scope.queryByText('按此段建议修改'));
  await click('审阅这一段',scope);
  assert.deepEqual(calls,[]);
  await click('同意并审阅',scope);
  assert.deepEqual(calls,[['visualReview',{targets:[{kind:'shot',index:7,image:'part1',start:2,end:2.67,textOnly:true}],allowAnalysis:true}]]);
});

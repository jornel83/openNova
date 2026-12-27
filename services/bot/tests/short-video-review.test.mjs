import test,{after,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {build} from 'esbuild';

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
  assert.deepEqual(calls,[['compose',{captions:true,music:false,allowGeneration:true}]]);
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
  assert.deepEqual(calls,[['compose',{captions:true,music:false,allowGeneration:true}]]);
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

import test,{after,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {build} from 'esbuild';
import {workbenchRoute} from '../web/workbench-navigation.mjs';
import {sceneMeta,workflowModes} from '../web/workbench-workflows.mjs';

const root=resolve(import.meta.dirname,'../../..');
const require=createRequire(join(root,'engine/harness/packages/client/ui-primitives/package.json'));
const {JSDOM}=require('jsdom');
const dom=new JSDOM('<!doctype html><html><body></body></html>',{url:'http://localhost/',pretendToBeVisual:true});
Object.assign(globalThis,{window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,
  requestAnimationFrame:dom.window.requestAnimationFrame.bind(dom.window),IS_REACT_ACT_ENVIRONMENT:true});
const React=require('react');
const {render,fireEvent,act,cleanup}=require('@testing-library/react');
const directory=mkdtempSync(join(tmpdir(),'nova-short-video-ui-'));
afterEach(cleanup);
after(()=>{dom.window.close();rmSync(directory,{recursive:true,force:true});});
const bundle=await build({
  stdin:{contents:`export {ShortVideoStudio} from './services/bot/web/short-video-brief.jsx';
    export {api} from './services/bot/web/workbench-data.mjs';`,resolveDir:root},
  bundle:true,write:false,platform:'node',format:'cjs',jsx:'automatic',
  alias:{
    '@opennova/ds-bot':join(root,'engine/bot/ds-bot/src/client'),
    '@deepseek-ai/dsh-client-ui-primitives':join(root,'services/bot/web/harness-ui.jsx'),
  },
  loader:{'.css':'empty','.module.css':'empty','.wasm':'binary'},
  plugins:[{name:'shared-react',setup(builder){
    builder.onResolve({filter:/^react(?:-dom)?(?:\/.*)?$/},args=>({path:require.resolve(args.path),external:true}));
  }}],
});
writeFileSync(join(directory,'entry.cjs'),bundle.outputFiles[0].text);
const {ShortVideoStudio,api}=require(join(directory,'entry.cjs'));

const projectId='social-story',state={projectId:'previous-project',revision:7};
const expectedProject={projectId,revision:8};
const submit='开始调研';
function studio(t,{w,rejectOnce=false,received=false,pairVideo,research,webAccess={read:true,search:true}}={}){
  const creates=[],uploads=[],selections=[],requests=[],opened=[],reads=[],pairing=[];
  t.mock.method(api,'uploadProjectAsset',async upload=>{
    uploads.push(upload);
    return {reference:{id:'asset-'+uploads.length}};
  });
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='short-video-media')return {url:'/preview/'+body.id};
    if(name==='project-action'){creates.push(body);return {result:{id:projectId}};}
    if(name==='short-video-state'){
      if(body.researchOnly)return {webAccess:{...webAccess}};
      if(body.pairVideo){pairing.push(body);return pairVideo();}
      reads.push(body);
      return {workflow:received&&requests.length?{revision:1}:w??null};
    }
    if(name==='projects')return {state};
    if(name==='short-video-action'){
      requests.push(body);
      if(research)await research;
      if(rejectOnce&&requests.length===1)throw Error('short_video_plan_web');
      return {workflow:{revision:1}};
    }
    throw Error('Unexpected call '+name);
  });
  const selectProject=async(id,current)=>{selections.push({id,current});return expectedProject;};
  const view=render(React.createElement(ShortVideoStudio,{onCreated:id=>opened.push(id),selectProject,w}));
  const button=name=>view.getByRole('button',{name});
  const click=name=>act(async()=>{fireEvent.click(button(name));});
  const type=(label,value)=>fireEvent.change(view.getByLabelText(label),{target:{value}});
  const add=(multiple,...files)=>{
    const input=view.container.querySelector('input[type="file"]'+(multiple?'[multiple]':':not([multiple])'));
    assert.ok(input);
    fireEvent.change(input,{target:{files}});
    return input;
  };
  return {view,creates,uploads,selections,requests,opened,reads,button,click,type,add,pairing};
}

test('short video entry belongs to social, and uses vertical 720p with AI duration and no extra selectors',async t=>{
  assert.equal(workbenchRoute('#/work/new/social/short-video').mode,'short-video');
  assert.equal(workbenchRoute('#/work/new/film/short-video').mode,null);
  assert.ok(sceneMeta.social.cardKeys.includes('short-video'));
  assert.equal(workflowModes['short-video'].title,'短视频创作');
  const {view,button,type,click,creates,requests,selections,opened,reads}=studio(t);
  const back=view.getByRole('link',{name:'返回'});
  assert.equal(back.getAttribute('href'),'#/work/new/social');
  assert.equal(view.getByRole('navigation',{name:'短视频制作阶段'}).previousElementSibling,back);
  assert.deepEqual([...view.container.querySelectorAll('a[href="#/work/new/social"]')],[back]);
  assert.equal(view.getByLabelText('画面').value,'9:16');
  assert.equal(view.getByLabelText('时长').value,'auto');
  assert.equal(button('720p').getAttribute('aria-pressed'),'true');
  assert.ok(view.getByText('720 × 1280'));
  assert.equal(view.getAllByRole('combobox').length,2);
  assert.equal(view.queryByRole('checkbox'),null);
  assert.ok(button(submit).disabled);
  type('输入想法','雨夜里的一扇窗');
  await click(submit);
  assert.equal(creates.length,1);
  assert.equal(creates[0].sceneId,'social');
  assert.deepEqual(reads,[{projectId}]);
  assert.deepEqual(selections,[{id:projectId,current:state}]);
  assert.deepEqual(requests,[{action:'research',revision:0,expectedProject,actionId:requests[0].actionId,
    brief:{topic:'雨夜里的一扇窗',url:'',quality:720,ratio:'9:16',seconds:null,main:undefined,refs:[]}}]);
  assert.deepEqual(opened,[projectId]);
});

test('short video back link is unavailable until the pending project request settles',async t=>{
  const pending=Promise.withResolvers();
  const {view,type,click,requests}=studio(t,{research:pending.promise,rejectOnce:true});
  type('输入想法','海上的晨雾');
  await click(submit);
  const back=view.getByRole('link',{name:'返回'});
  assert.equal(back.getAttribute('aria-disabled'),'true');
  assert.ok(!back.hasAttribute('href'));
  await act(async()=>pending.resolve());
  assert.equal(back.getAttribute('href'),'#/work/new/social');
  assert.equal(requests.length,1);
});

test('link-only research accepts public web URLs, custom seconds and landscape delivery',async t=>{
  const {view,button,type,click,requests}=studio(t);
  await click('网页链接');
  const url='https://example.test/post?q=1';
  type('网页链接','file:///local');
  assert.ok(button(submit).disabled);
  type('网页链接',url);
  type('画面','16:9');
  await click('1080p');
  assert.ok(view.getByText('1920 × 1080'));
  type('时长','custom');
  for(const invalid of ['0','2.5','301','']){
    type(/秒数/,invalid);
    assert.ok(button(submit).disabled);
  }
  type(/秒数/,'300');
  assert.ok(!button(submit).disabled);
  type(/秒数/,'47');
  await click(submit);
  assert.deepEqual(requests[0].brief,{url,topic:'',quality:1080,ratio:'16:9',seconds:47,main:undefined,refs:[]});
});

const png=name=>new File(['fixture'],name,{type:'image/png'});
test('disabled link preflight blocks creation and uploads and lets the author keep their topic',async t=>{
  const {view,button,type,add,click,creates,uploads,requests}=studio(t,{webAccess:{read:false,search:false}});
  await click('网页链接');
  type('网页链接','https://example.org/video');
  type('输入想法','麻婆豆腐');
  add(true,png('reference.png'));
  assert.match(view.getByRole('alert').textContent,/无法读取网页/);
  assert.ok(button(submit).disabled);
  await click(submit);
  assert.equal(creates.length+uploads.length,0);
  await click('移除链接');
  assert.equal(view.getByLabelText('输入想法').value,'麻婆豆腐');
  assert.ok(button('插入图1'));
  await click(submit);
  assert.equal(requests[0].brief.url,'');
  assert.equal(uploads.length,1);
});

test('a public article can be submitted with web fetch alone without any Chrome pairing',async t=>{
  const {view,type,click,requests}=studio(t,{webAccess:{read:true,search:false,browser:{paired:false,connected:false,videoObserve:0}}});
  await click('网页链接');
  type('网页链接','https://example.org/food');
  assert.ok(view.getByText(/未启用主题搜索/));
  assert.ok(view.getByText(/读取网页正文/));
  assert.doesNotMatch(view.container.textContent,/Chrome|配对/);
  await click(submit);
  assert.equal(requests[0].brief.url,'https://example.org/food');
});
const videoUrl='https://www.xiaohongshu.com/explore/1234?xsec_token=private';
test('paired video links disclose the existing signed-in tab and frame-only analysis without extra controls',async t=>{
  const {view,type,click,requests,pairing}=studio(t,{webAccess:{read:true,search:true,browser:{paired:true,connected:true,videoObserve:1}}});
  await click('网页链接');
  type('网页链接',videoUrl);
  assert.ok(view.getByText(/当前 Chrome 的新标签页.*沿用已有登录状态.*视频画面拼图.*视觉模型.*不复制登录信息.*不录音/));
  assert.doesNotMatch(view.container.textContent,/检查连接|配对码|独立的 Chrome 窗口|导入观察图/);
  await click(submit);
  assert.equal(requests.length,1);assert.equal(requests[0].brief.url,videoUrl);
  assert.equal(pairing.length,0);
});

test('pair code only appears after a request and clears on reconnect without changing the brief',async t=>{
  const webAccess={read:true,search:true,browser:{paired:false,connected:false,videoObserve:0}};
  const {view,type,click,button,creates,requests,pairing}=studio(t,{webAccess,pairVideo:()=>({code:'fixture-secret',expiresAt:Date.now()+60000})});
  await click('网页链接');
  type('网页链接',videoUrl);type('输入想法','麻婆豆腐');
  assert.ok(button('获取配对码'));
  assert.ok(view.getByText(/授权小红书视频/));assert.equal(pairing.length,0);
  await click('获取配对码');
  assert.deepEqual(pairing,[{pairVideo:true}]);
  assert.ok(view.getByText('fixture-secret'));
  assert.ok(view.getByText(/60 秒内有效/));
  webAccess.browser={paired:true,connected:true,videoObserve:1};
  await click('检查连接');
  assert.doesNotMatch(view.container.textContent,/fixture-secret|配对码|检查连接/);
  assert.equal(view.getByLabelText('网页链接').value,videoUrl);
  assert.equal(view.getByLabelText('输入想法').value,'麻婆豆腐');
  assert.equal(creates.length+requests.length,0);
});

test('expired pairing and stale extensions show remedies without leaking credentials or blocking text research',async t=>{
  const webAccess={read:true,search:true,browser:{paired:false,connected:false,videoObserve:0}};
  const {view,type,click,button,requests,pairing}=studio(t,{webAccess,pairVideo:()=>({code:'fixture-expired',expiresAt:Date.now()-1})});
  await click('网页链接');
  type('网页链接','https://xhslink.com/a/123');
  await click('获取配对码');
  assert.equal(pairing.length,1);
  assert.match(view.getByRole('alert').textContent,/获取配对码失败/);
  assert.doesNotMatch(view.container.textContent,/fixture-expired/);
  webAccess.browser={paired:true,connected:false,videoObserve:0};
  await click('检查连接');
  assert.ok(view.getByText(/扩展已断开.*重新连接/));assert.equal(button('获取配对码').disabled,false);
  assert.doesNotMatch(view.container.textContent,/获取配对码失败/);
  webAccess.browser={paired:true,connected:true,videoObserve:0};
  await click('检查连接');
  assert.ok(view.getByText(/扩展不支持自动取帧.*重新加载/));
  assert.equal(button('获取配对码').disabled,false);
  type('输入想法','麻婆豆腐');
  assert.equal(button(submit).disabled,false);
  await click(submit);assert.equal(requests.length,1);
});

test('a previously issued code is removed when it expires',async t=>{
  const webAccess={read:true,search:true,browser:{paired:false,connected:false,videoObserve:0}};
  const {view,type,click,button}=studio(t,{webAccess,pairVideo:()=>({code:'fixture-temporary',expiresAt:Date.now()+80})});
  await click('网页链接');type('网页链接',videoUrl);
  await click('获取配对码');
  assert.ok(view.getByText('fixture-temporary'));
  await act(async()=>new Promise(resolve=>setTimeout(resolve,100)));
  assert.equal(view.queryByText('fixture-temporary'),null);
  assert.ok(button('获取配对码'));
});

test('Word manuscript and numbered images survive a failed research start without reuploading',async t=>{
  const {view,creates,uploads,requests,opened,click,add,type,reads,selections}=studio(t,{rejectOnce:true});
  await click('本地素材');
  const doc=new File(['fixture'],'猫的日记.docx',{type:'application/vnd.openxmlformats-officedocument.wordprocessingml.document'});
  const input=add(false,doc);
  for(const ext of ['.doc','.docx','.pdf','.txt','.md'])assert.ok(input.accept.split(',').includes(ext));
  assert.ok(view.getByText(doc.name));
  const [discard,cat,house]=['discard.png','cat.png','house.png'].map(png);
  add(true,discard,cat);
  await click('移除图1');
  add(true,house);
  assert.equal(view.queryByRole('button',{name:'插入图1'}),null);
  assert.equal(view.queryByRole('checkbox'),null);
  assert.equal(view.getAllByRole('combobox').length,2);
  await click('插入图2');
  const idea=view.getByLabelText('输入想法');
  assert.equal(idea.value,'图2');
  type('输入想法','图2是角色，图3是场景');
  await click(submit);
  assert.match(view.getByRole('alert').textContent,/联网调研/);
  assert.equal(opened.length,0);
  assert.equal(uploads.length,3);
  assert.deepEqual(uploads.map(u=>u.file.name),[doc.name,cat.name,house.name]);
  assert.ok(uploads.every(u=>u.projectId===projectId&&u.slot==='short-video'&&u.actionId));
  assert.equal(new Set(uploads.map(u=>u.actionId)).size,3);
  assert.equal(requests[0].brief.main,'asset-1');
  assert.deepEqual(requests[0].brief.refs,[{number:2,id:'asset-2'},{number:3,id:'asset-3'}]);
  assert.equal(requests[0].brief.topic,idea.value);
  await click(submit);
  assert.equal(view.queryByRole('alert'),null);
  assert.equal(creates.length,1);
  assert.equal(uploads.length,3);
  assert.equal(reads.length,2);
  assert.equal(selections.length,2);
  assert.equal(requests.length,2);
  assert.deepEqual(requests[1].brief,requests[0].brief);
  assert.deepEqual(opened,[projectId]);
});

test('existing receipt after a dropped reply opens the project without repeat research',async t=>{
  const {creates,selections,reads,requests,opened,click,type}=studio(t,{rejectOnce:true,received:true});
  type('输入想法','猫的日记');
  await click(submit);
  assert.deepEqual(opened,[]);
  await click(submit);
  assert.equal(creates.length,1);
  assert.deepEqual(reads,[{projectId},{projectId}]);
  assert.equal(selections.length,1);
  assert.equal(requests.length,1);
  assert.deepEqual(opened,[projectId]);
});

test('editing an existing project restores its imported manuscript and submits against the selected revision',async t=>{
  const w={projectId,revision:12,brief:{topic:'保留文稿里的结局',ratio:'16:9',quality:1080,seconds:27,
    files:[{id:'old-document',number:null,name:'原文.pdf',type:'application/pdf'}]}};
  const {view,button,creates,uploads,selections,requests,click}=studio(t,{w});
  assert.ok(view.getByText('原文.pdf'));
  assert.equal(view.getByLabelText('时长').value,'custom');
  assert.equal(view.getByLabelText(/秒数/).value,'27');
  assert.equal(button('1080p').getAttribute('aria-pressed'),'true');
  await click(submit);
  assert.equal(creates.length,0);
  assert.equal(uploads.length,0);
  assert.deepEqual(selections,[{id:projectId,current:state}]);
  assert.equal(requests[0].revision,w.revision);
  assert.equal(requests[0].brief.main,'old-document');
  assert.equal(requests[0].brief.seconds,27);
});

test('invalid and excessive reference batches stay local and never enable submission',async t=>{
  const {view,add,button,creates,uploads}=studio(t);
  await act(async()=>{});
  add(true,new File(['fixture'],'notes.txt',{type:'text/plain'}));
  assert.match(view.getByRole('alert').textContent,/JPG/);
  add(true,...Array.from({length:13},(_,i)=>png(i+'.png')));
  assert.match(view.getByRole('alert').textContent,/12/);
  assert.ok(button(submit).disabled);
  assert.deepEqual(creates,[]);
  assert.deepEqual(uploads,[]);
});

test('a pasted video link requires no manual evidence and keeps role references independent',async t=>{
  const {view,click,add,creates,requests,uploads}=studio(t);
  const el=view.getByLabelText('输入想法');
  const url='https://example.org/post?xsec_token=abc=&source=page';
  fireEvent.paste(el,{clipboardData:{getData:()=>('图1饰演主角 '+url)}});
  assert.equal(el.value,'图1饰演主角');
  assert.equal(view.getByLabelText('网页链接').value,url);
  add(true,png('hero.png'));
  assert.equal(view.container.querySelector('input[accept="image/jpeg"][multiple]'),null);
  assert.doesNotMatch(view.container.textContent,/导入观察图|扩展选项/);
  assert.equal(view.getAllByRole('button',{name:/插入图/}).length,1);
  assert.equal(uploads.length,0);
  await act(async()=>{});
  await click('开始调研');
  assert.doesNotMatch(creates[0].name,/xsec_token|https/);
  assert.deepEqual(uploads.map(u=>u.file.name),['hero.png']);
  assert.equal(requests[0].brief.url,url);
  assert.equal(requests[0].brief.observations,undefined);
  assert.deepEqual(requests[0].brief.refs,[{number:1,id:'asset-1'}]);
  assert.equal(requests[0].brief.main,undefined);
});

test('previously imported evidence can be kept or removed without new uploads',async t=>{
  const files=['a','b'].map(id=>({name:id+'.jpg',id,type:'image/jpeg',observation:true}));
  const assets=Object.fromEntries(files.map(f=>[f.id,f]));
  const w={projectId,revision:14,brief:{topic:'原创',files},assets};
  const {view,click,requests,uploads}=studio(t,{w});
  await act(async()=>{});
  assert.ok(view.getByText('1 · a.jpg'));
  await click('移除第 1 页');
  assert.ok(view.getByText('1 · b.jpg'));
  await click('开始调研');
  assert.deepEqual(requests[0].brief.observations,['b']);
  assert.equal(requests[0].brief.main,undefined);
  assert.equal(uploads.length,0);
});

test('pasting a shared post into the URL field retains the original creative requirements',async t=>{
  const {view,click,type,requests}=studio(t);
  type('输入想法','沿用图1的角色');
  await click('网页链接');
  const url='https://example.test/post?xsec_token=abc=&source=share';
  fireEvent.paste(view.getByLabelText('网页链接'),{clipboardData:{getData:()=>('麻婆豆腐 '+url)}});
  await click('开始调研');
  assert.equal(requests[0].brief.url,url);
  assert.equal(requests[0].brief.topic,'沿用图1的角色\n麻婆豆腐');
});

test('a restored idea containing a Markdown share uses its unescaped destination automatically',async t=>{
  const url='https://example.test/note?xsec_token=abc=&source=share';
  const topic='开场参考 ['+url+']('+url.replace('&','\\&')+')';
  const w={projectId,revision:8,brief:{topic,files:[]}};
  const {click,requests}=studio(t,{w});
  await act(async()=>{});
  await click(submit);
  assert.equal(requests[0].brief.topic,'开场参考');
  assert.equal(requests[0].brief.url,url);
});

test('manually typed links are covered by research preflight and can be removed without losing the idea',async t=>{
  const {view,button,type,click,requests}=studio(t,{webAccess:{read:false,search:false}});
  await act(async()=>{});
  type('输入想法','保留对白 https://example.test/watch');
  assert.ok(button(submit).disabled);
  await click('移除链接');
  assert.equal(view.getByLabelText('输入想法').value,'保留对白');
  await click(submit);
  assert.equal(requests[0].brief.url,'');
});

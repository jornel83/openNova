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
function studio(t,{w,rejectOnce=false,received=false,pairVideo,research,browser,analysis,webAccess={read:true,search:true}}={}){
  const creates=[],uploads=[],selections=[],requests=[],opened=[],reads=[],pairing=[],checks=[];
  t.mock.method(api,'uploadProjectAsset',async upload=>{
    uploads.push(upload);
    return {reference:{id:'asset-'+uploads.length}};
  });
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='browser-access'){
      checks.push(body);
      if(browser)return browser(body);
      const {read,search}=webAccess;
      return {read,search,state:read?(body.site?'ready':'readable'):'disabled',site:body.site};
    }
    if(name==='short-video-media')return {url:'/preview/'+body.id};
    if(name==='project-action'){creates.push(body);return {result:{id:projectId}};}
    if(name==='short-video-state'){
      if(body.researchOnly)return {webAccess:{...webAccess},...analysis};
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
  return {view,creates,uploads,selections,requests,opened,reads,button,click,type,add,pairing,checks};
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
  await flush();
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
  await flush();
  assert.ok(view.getByText(/未启用主题搜索/));
  assert.ok(view.getByText(/读取网页正文/));
  assert.doesNotMatch(view.container.textContent,/Chrome|配对/);
  await click(submit);
  assert.equal(requests[0].brief.url,'https://example.org/food');
});
const flush=()=>act(async()=>{});
const videoUrl='https://www.xiaohongshu.com/explore/1234?xsec_token=private';
test('paired video links disclose the existing signed-in tab and frame-only analysis without extra controls',async t=>{
  const {view,type,click,requests,pairing}=studio(t,{webAccess:{read:true,search:true,browser:{paired:true,connected:true,videoObserve:1}}});
  await click('网页链接');
  type('网页链接',videoUrl);
  await flush();
  assert.ok(view.getByText(/当前 Chrome 的新标签页.*沿用已有登录状态.*视频画面拼图.*视觉模型.*不复制登录信息.*不录音/));
  assert.doesNotMatch(view.container.textContent,/检查连接|配对码|独立的 Chrome 窗口|导入观察图/);
  await click(submit);
  assert.equal(requests.length,1);assert.equal(requests[0].brief.url,videoUrl);
  assert.equal(pairing.length,0);
});

const site='www.xiaohongshu.com';
const response=(state,host=site)=>({read:state!=='disabled',search:false,state,site:host});
async function more(view){
  const details=view.getByText('更多选项').closest('details');
  await act(async()=>{details.open=true;fireEvent(details,new window.Event('toggle'));});
}

test('pair code is opt-in and clears on reconnect without changing the brief',async t=>{
  let state='disconnected';
  const {view,type,click,creates,requests,pairing}=studio(t,{browser:()=>response(state),
    pairVideo:()=>({code:'fixture-secret',expiresAt:Date.now()+60000})});
  await click('网页链接');
  type('网页链接',videoUrl);type('输入想法','麻婆豆腐');
  await flush();
  assert.equal(view.queryByText('获取配对码'),null);
  assert.equal(pairing.length,0);
  await more(view);
  await click('获取配对码');
  assert.deepEqual(pairing,[{pairVideo:true}]);
  assert.ok(view.getByText('fixture-secret'));
  assert.ok(view.getByText(/60 秒内有效/));
  state='ready';
  await click('重新检查');
  assert.doesNotMatch(view.container.textContent,/fixture-secret|配对码/);
  assert.equal(view.getByLabelText('网页链接').value,videoUrl);
  assert.equal(view.getByLabelText('输入想法').value,'麻婆豆腐');
  assert.equal(creates.length+requests.length,0);
});

test('expired pairing and legacy extensions cannot authorize video research, but text still works',async t=>{
  let state='not_installed';
  const {view,type,click,button,requests,pairing,checks}=studio(t,{browser:body=>response(state,body.site),
    pairVideo:()=>({code:'fixture-expired',expiresAt:Date.now()-1})});
  await click('网页链接');
  type('网页链接','https://xhslink.com/a/123');
  await flush();await more(view);
  await click('获取配对码');
  assert.equal(pairing.length,1);
  assert.match(view.getByRole('alert').textContent,/获取配对码失败/);
  assert.doesNotMatch(view.container.textContent,/fixture-expired/);
  state='offline';
  await click('重新检查');
  assert.ok(view.getByText(/浏览器已离线/));assert.equal(button('重新连接').disabled,false);
  assert.doesNotMatch(view.container.textContent,/获取配对码失败/);
  state='legacy';
  await click('重新连接');
  assert.ok(view.getByText(/扩展版本过旧/));
  assert.equal(view.queryByText('获取配对码'),null);
  await click('查看更新指引');
  assert.deepEqual(checks.at(-1),{action:'install',site:'xhslink.com'});
  type('输入想法','麻婆豆腐');
  assert.ok(button(submit).disabled);
  await click(submit);assert.equal(requests.length,0);
  await click('移除链接');await click(submit);assert.equal(requests.length,1);
});

test('a previously issued code is removed when it expires',async t=>{
  const {view,type,click,button}=studio(t,{browser:()=>response('disconnected'),
    pairVideo:()=>({code:'fixture-temporary',expiresAt:Date.now()+80})});
  await click('网页链接');type('网页链接',videoUrl);
  await flush();await more(view);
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
  await flush();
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

test('pasted article enables only reading, can be disabled again, retains the draft and never opens Chrome',async t=>{
  let read=false;
  const {view,click,type,button,add,creates,checks,requests,uploads}=studio(t,{browser:({action})=>{
    if(action==='enableRead')read=true;
    if(action==='disableRead')read=false;
    return {read,search:false,state:read?'readable':'disabled'};
  }});
  const url='https://zhuanlan.zhihu.com/p/987?token=sensitive';
  type('时长','30');
  add(true,png('illustration.png'));
  fireEvent.paste(view.getByLabelText('输入想法'),{clipboardData:{getData:()=>('图1是主角 '+url)}});
  await flush();
  assert.ok(button(submit).disabled);
  await click('启用网页读取');
  assert.equal(button(submit).disabled,false);
  assert.doesNotMatch(view.container.textContent,/Chrome|配对|一键连接|sensitive/);
  await more(view);await click('关闭网页读取');
  assert.ok(button(submit).disabled);
  assert.equal(view.getByLabelText('时长').value,'30');
  assert.equal(view.getByLabelText('网页链接').value,url);
  assert.ok(button('插入图1'));
  await click('启用网页读取');
  assert.equal(creates.length+requests.length+uploads.length,0);
  await click(submit);
  assert.deepEqual(checks,['status','enableRead','disableRead','enableRead','status'].map(action=>({action})));
  assert.equal(requests[0].brief.url,url);
  assert.equal(requests[0].brief.topic,'图1是主角');
  assert.doesNotMatch(JSON.stringify(creates),/sensitive/);
});

test('one click recovery for an undetected extension or failed registration, permission and install are explicit',async t=>{
  let state='not_installed';
  const {view,click,button,creates,checks,requests,pairing}=studio(t,{browser:body=>response(state,body.site)});
  const url='http://XHSLink.COM/a/hero?xsec_token=not-for-probe#secret';
  fireEvent.paste(view.getByLabelText('输入想法'),{clipboardData:{getData:()=>('主角的故事 '+url+' 复制后打开小红书')}});
  await flush();
  assert.deepEqual(checks,[{action:'status',site:'xhslink.com'}]);
  assert.ok(button('查看安装指引'));
  assert.ok(button(submit).disabled);
  await click('一键连接浏览器');
  assert.equal(view.queryByText('一键连接浏览器'),null);
  assert.ok(view.getByText(/按指引检查安装/));
  state='unavailable';
  await click('查看安装指引');
  assert.ok(button('重新检查'));
  state='permission';await click('重新连接');
  assert.ok(button(submit).disabled);
  assert.ok(view.getByText(/确认此站点的访问权限/));
  state='denied';await click('前往扩展确认');
  assert.match(view.getByRole('alert').textContent,/已撤销/);
  state='connecting';await click('重新授权');
  assert.ok(button(submit).disabled);
  state='ready';await act(async()=>window.dispatchEvent(new window.Event('focus')));
  assert.equal(button(submit).disabled,false);
  assert.equal(creates.length+requests.length+pairing.length,0);
  await click(submit);
  assert.deepEqual(checks,['status','connect','install','connect','connect','connect','status','status']
    .map(action=>({action,site:'xhslink.com'})));
  assert.equal(requests.length,1);
  assert.equal(requests[0].brief.url,url);
  assert.doesNotMatch(requests[0].brief.topic,/http|xsec_token|secret/);
});

test('recheck on submit catches revoked permission before project creation, uploads or actions',async t=>{
  let state='ready';
  const {view,type,button,click,add,checks,requests,creates,uploads}=studio(t,{browser:()=>response(state)});
  type('输入想法','一段开场 '+videoUrl);
  add(true,png('role.png'));
  await flush();
  assert.equal(button(submit).disabled,false);
  state='denied';await click(submit);
  assert.ok(button(submit).disabled);
  assert.equal(view.getByLabelText('输入想法').value,'一段开场 '+videoUrl);
  assert.equal(creates.length+requests.length+uploads.length,0);
  assert.deepEqual(checks,[{action:'status',site},{action:'status',site}]);
});

test('late read probes never overrule a disable or allow a submit during the change',async t=>{
  const probe=Promise.withResolvers(),disable=Promise.withResolvers();
  let next=response('ready');
  const {type,button,click,view,checks,creates,requests}=studio(t,{browser:body=>
    body.action==='disableRead'?disable.promise:next});
  await click('网页链接');type('网页链接',videoUrl);
  await flush();await more(view);
  next=probe.promise;
  await act(async()=>window.dispatchEvent(new window.Event('focus')));
  await click('关闭网页读取');
  assert.ok(button(submit).disabled);
  await act(async()=>disable.resolve(response('disabled')));
  await act(async()=>probe.resolve(response('ready')));
  assert.ok(button(submit).disabled);
  assert.ok(button('启用网页读取'));
  assert.equal(creates.length+requests.length,0);
  assert.deepEqual(checks.map(c=>c.action),['status','status','disableRead']);
});

test('switching links, removing them and changing projects invalidate pending connect and status requests',async t=>{
  let delayed=Promise.withResolvers();
  const {type,click,view,button,checks,creates,requests}=studio(t,{browser:({action})=>action==='connect'?
    delayed.promise:response('disconnected')});
  await click('网页链接');type('网页链接',videoUrl);await flush();
  await click('一键连接浏览器');
  type('网页链接',videoUrl+'2');await flush();
  await act(async()=>delayed.resolve(response('ready')));
  assert.ok(button(submit).disabled);
  delayed=Promise.withResolvers();
  await click('一键连接浏览器');await click('移除链接');
  await act(async()=>delayed.resolve(response('ready')));
  assert.equal(view.queryByText(/浏览器已连接/),null);
  type('网页链接',videoUrl);await flush();
  delayed=Promise.withResolvers();
  await click('一键连接浏览器');
  const w={projectId:'another',brief:{topic:'另一项目',url:videoUrl,files:[]}};
  view.rerender(React.createElement(ShortVideoStudio,{w}));
  await act(async()=>delayed.resolve(response('ready')));
  assert.equal(view.getByLabelText('输入想法').value,'另一项目');
  assert.ok(button(submit).disabled);
  view.unmount();
  const count=checks.length;
  window.dispatchEvent(new window.Event('focus'));
  assert.equal(checks.length,count);
  assert.equal(creates.length+requests.length,0);
});

test('unsupported paths and spoofed sites have no extension actions, private or malformed URLs do not leave the form',async t=>{
  const {type,click,button,view,checks,requests,creates}=studio(t);
  await click('网页链接');
  for(const url of ['https://www.xiaohongshu.com/user/profile/1234','https://not.xhslink.com/a/123',
      'https://xhslink.com.example.org/a/123','https://www.xiaohongshu.com/explore/123/x']){
    type('网页链接',url+'?xsec_token=test');
    await flush();
    assert.equal(view.queryByText('一键连接浏览器'),null);
    assert.deepEqual(checks.at(-1),{action:'status'});
  }
  const count=checks.length;
  for(const url of ['https://127.0.0.1/watch','https://[::1]/watch','https://localhost/watch',
    'file:///Users/test','https://u:p@xhslink.com/a/1','https://xhslink.com:445/a/1',
    'https://xhslink.com:443/a/1','https://%78hslink.com/a/1']){
    type('网页链接',url);
    await flush();
    assert.ok(button(submit).disabled,url);
  }
  assert.equal(checks.length,count);
  await click('移除链接');
  for(const text of ['分享 https://a:b@xhslink.com/a/1','两个 '+videoUrl+' https://example.test/article',
      '分享 '+videoUrl+' &xsec_token=private']){
    type('输入想法',text);
    await flush();
    assert.ok(button(submit).disabled);
  }
  assert.equal(checks.length,count);
  assert.equal(creates.length+requests.length,0);
});

test('local video takes precedence explicitly without Chrome, removing it checks the same video link',async t=>{
  const {view,type,click,button,checks,add}=studio(t,{browser:({site})=>site?response('disconnected'):
    {state:'readable',read:true,search:false}});
  await click('本地素材');
  add(false,new File(['video'],'film.mp4',{type:'video/mp4'}));
  type('输入想法','抄录运镜 '+videoUrl);await flush();
  assert.ok(view.getByText(/将使用本地视频/));
  assert.equal(button(submit).disabled,false);
  await click('移除素材');
  assert.ok(button(submit).disabled);
  assert.ok(button('一键连接浏览器'));
  assert.deepEqual(checks,[{action:'status'},{action:'status',site}]);
});

test('waiting for extension confirmation refreshes by status only, expires, and can be rechecked',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:100000});
  let result=response('connecting');
  const {view,click,type,button,checks,requests}=studio(t,{browser:()=>result});
  await click('网页链接');type('网页链接',videoUrl);await flush();
  await act(async()=>t.mock.timers.tick(2000));
  assert.equal(checks.length,2);
  await act(async()=>t.mock.timers.tick(60000));
  assert.ok(view.getByText(/等待确认超时/));
  const count=checks.length;
  await act(async()=>t.mock.timers.tick(90000));
  assert.equal(checks.length,count);
  assert.ok(button(submit).disabled);
  result=response('ready');
  await click('重新检查');
  assert.equal(button(submit).disabled,false);
  assert.ok(checks.every(c=>c.action==='status'));
  assert.equal(requests.length,0);
  view.unmount();
});

test('stalled or malformed replies never grant access, reveal technical details or override a later decision',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:100000});
  const wait=Promise.withResolvers();
  let result=wait.promise;
  const {view,click,type,button,requests}=studio(t,{browser:()=>typeof result==='function'?result():result});
  await click('网页链接');type('网页链接',videoUrl);await flush();
  await act(async()=>t.mock.timers.tick(12001));
  assert.ok(button(submit).disabled);
  assert.ok(view.getByRole('alert'));
  for(result of [response('ready','xhslink.com'),{...response('ready'),read:false},response('surprise'),
    {state:'ready',read:true},()=>{throw Error('INTERNAL_KEY');}]){
    await click('重新检查');
    assert.ok(button(submit).disabled);
    assert.doesNotMatch(view.container.textContent,/xhslink|surprise|INTERNAL_KEY/);
  }
  result=response('denied');await click('重新检查');
  await act(async()=>wait.resolve(response('ready')));
  assert.ok(button(submit).disabled);
  assert.ok(button('重新授权'));
  assert.equal(requests.length,0);
  view.unmount();
});

test('a replacement URL waits for a pending space-wide read change and verifies its own site',async t=>{
  const stop=Promise.withResolvers();
  let read=true;
  const {view,click,type,button,checks,creates}=studio(t,{browser:async body=>{
    if(body.action==='disableRead'){await stop.promise;read=false;}
    return response(read?'ready':'disabled',body.site);
  }});
  await click('网页链接');type('网页链接',videoUrl);
  await flush();await more(view);await click('关闭网页读取');
  type('网页链接','https://xhslink.com/a/new');
  await flush();
  assert.equal(checks.length,2);
  assert.ok(button(submit).disabled);
  await act(async()=>stop.resolve());
  assert.deepEqual(checks.at(-1),{action:'status',site:'xhslink.com'});
  assert.ok(button('启用网页读取'));
  assert.ok(button(submit).disabled);
  assert.equal(creates.length,0);
});

test('pending submit is cancelled on unmount, including an already authorized link',async t=>{
  const wait=Promise.withResolvers();
  let result=response('ready');
  const {type,view,button,click,checks,creates,requests,uploads}=studio(t,{browser:()=>result});
  type('输入想法','保留取景 '+videoUrl);
  await flush();
  assert.equal(button(submit).disabled,false);
  result=wait.promise;
  await click(submit);
  assert.equal(checks.length,2);
  view.unmount();
  await act(async()=>wait.resolve(response('ready')));
  assert.equal(creates.length+requests.length+uploads.length,0);
});

test('research discloses the active image destination, binds it to submit, never to a browser probe',async t=>{
  const analysis={visualModel:'deepseek-flash',visualModelKey:'bound-token'};
  const {view,click,type,requests,checks}=studio(t,{analysis});
  type('输入想法','分析转场 '+videoUrl);
  await flush();
  assert.ok(view.getByText(/拼图发送给 deepseek-flash.*计费/));
  assert.equal(requests.length,0);
  await click(submit);
  assert.equal(requests[0].expectedVisualModel,analysis.visualModelKey);
  assert.equal(requests[0].allowAnalysis,true);
  assert.equal(requests[0].allowGeneration,undefined);
  assert.deepEqual(checks,[{action:'status',site},{action:'status',site}]);
});

test('text-only planning does not grant image analysis to the selected vision model',async t=>{
  const {view,click,type,requests}=studio(t,{analysis:{visualModel:'deepseek-flash',visualModelKey:'key'}});
  type('输入想法','夏日的厨房');await flush();
  assert.doesNotMatch(view.container.textContent,/deepseek-flash/);
  await click(submit);
  assert.equal(requests[0].allowAnalysis,undefined);
  assert.equal(requests[0].expectedVisualModel,undefined);
});

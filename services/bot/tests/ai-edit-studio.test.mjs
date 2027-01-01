import test, {after, afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {build} from 'esbuild';
import {mapAiNumbers, missingAiNumbers, sparkSpec} from '../images/ai-edit-spec.mjs';
import {readImages, mergePrevious} from '../web/ai-edit-draft.mjs';

const root = resolve(import.meta.dirname, '../../..');
const require = createRequire(join(root, 'engine/harness/packages/client/ui-primitives/package.json'));
const {JSDOM} = require('jsdom');
const dom = new JSDOM('<!doctype html><html><body></body></html>', {url:'http://localhost/'});
globalThis.window = dom.window;
globalThis.document = window.document;
globalThis.HTMLElement = window.HTMLElement;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
window.HTMLDialogElement.prototype.close = function () { this.open = false; };
globalThis.Image = class { naturalWidth = 627; naturalHeight = 627; async decode() {} };
const React = require('react');
const {render, cleanup, act, fireEvent, within} = require('@testing-library/react');
const folder = mkdtempSync(join(tmpdir(),'ai-edit-studio-'));
const bundle = await build({
  stdin:{
    contents:"export * from './ai-edit-studio.jsx'; export {api} from './workbench-data.mjs';",
    resolveDir:join(root,'services/bot/web'),
  },
  bundle:true, write:false, platform:'node', format:'cjs', jsx:'automatic',
  alias:{'@opennova/ds-bot':join(root,'engine/bot/ds-bot/src/client'),
    '@deepseek-ai/dsh-client-ui-primitives':join(root,'services/bot/web/harness-ui.jsx')},
  loader:{'.css':'empty','.module.css':'empty','.wasm':'binary'},
  plugins:[{name:'shared-react',setup(builder) {
    builder.onResolve({filter:/^react(?:-dom)?(?:\/.*)?$/},args=>({path:require.resolve(args.path),external:true}));
  }}],
});
writeFileSync(join(folder,'suite.cjs'),bundle.outputFiles[0].text);
const {AiEditStudio,AiEditForm,api} = require(join(folder,'suite.cjs'));
afterEach(cleanup);
after(() => { dom.window.close(); rmSync(folder,{recursive:true,force:true}); });

const file = name => new File(['image'], name+'.png', {type:'image/png'});
const asset = (path,width=627,height=627) => ({path,sha256:'f'.repeat(63)+path[0],name:path,width,height});
const button = (view,name) => view.getByRole('button',{name});
const click = async (view,name) => act(async () => fireEvent.click(button(view,name)));
const fill = (view,text) => fireEvent.change(view.getByRole('textbox',{name:'输入你的想法'}),{target:{value:text}});
const state = {projectId:'image',revision:4};
const selectProject = async id => ({...state,projectId:id});

test('reference numbers survive deletion and remap incoming history only', () => {
  assert.deepEqual(missingAiNumbers('把图１换成第二张，图 3 的头发用图二的颜色，去掉图十六的背景', [{number:3}]),[2,16]);
  assert.equal(mapAiNumbers('图1和第 ３ 张',n=>'图 '+(n === 3 ? 2 : n)),'图 1和图 2');
  const refs = [{...asset('a.png'),number:2}];
  const draft = {brief:'图 2 的背景',refs,parent:{brief:'图二的衣服',refs:[{...asset('b.png'),number:2}]}};
  const merged = mergePrevious(draft,true,true);
  assert.equal(merged.brief,'图 2 的背景\n图 3的衣服');
  assert.deepEqual(merged.refs.map(r=>r.number),[2,3]);
  assert.equal(draft.parent.brief,'图二的衣服');
  assert.equal(refs.length,1);
});

const nativeSizes=['1536x2048','2048x2048','2048x1536','1152x2048','2048x1152','864x1536'];
const h3Image={version:1,edit:nativeSizes,multi:nativeSizes,create:nativeSizes.slice(0,5)};

test('Spark locks the upright base ratio and validates native sizes per mode',()=>{
  const doc={base:asset('a',720,1280),quality:'1K',ratio:'auto'};
  const portrait={size:'864x1536',width:864,height:1536};
  assert.equal(sparkSpec(doc),null);
  assert.deepEqual(sparkSpec(doc,h3Image),portrait);
  assert.deepEqual(sparkSpec({...doc,quality:'2K'},h3Image),{size:'1152x2048',width:1152,height:2048});
  assert.equal(sparkSpec({...doc,ratio:'1:1'},h3Image),null);
  const refs=Array.from({length:15},(_,i)=>asset('r'+i,700,1050));
  assert.deepEqual(sparkSpec({...doc,refs},h3Image),portrait);
  assert.equal(sparkSpec({...doc,refs},{...h3Image,multi:[]}),null);
  assert.equal(sparkSpec({...doc,refs:[...refs,asset('extra')]},h3Image),null);
  assert.equal(sparkSpec({...doc,refs:[asset('bad',1,1)]},h3Image),null);
  assert.equal(sparkSpec({...doc,refs:[asset('wide',2400,800)]},h3Image),null);
  const medium={...doc,refs:[asset('grid',380,400)]};
  assert.equal(sparkSpec(medium,h3Image).size,'1152x2048');
  assert.equal(sparkSpec(medium,{...h3Image,multi:['864x1536']}),null);
  assert.equal(sparkSpec({...doc,refs:[asset('grid',500,520)]},h3Image),null);
  assert.equal(sparkSpec({...doc,quality:'4K'},h3Image),null);
  assert.equal(sparkSpec({...doc,base:asset('a',1280,720),ratio:'9:16'},h3Image),null);
  assert.equal(sparkSpec({...doc,base:asset('a',1280,854)},h3Image),null);
  for(const [w,h] of [[888,1184],[1184,888],[1024,1024],[864,1536],[1536,864]]){
    const spec=sparkSpec({...doc,base:asset('a',w,h)},h3Image);
    assert.deepEqual([spec.width,spec.height],[w,h]);
    const [x,y]=spec.size.split('x').map(Number);
    assert.equal(x*h,y*w);
    assert.ok(x>=w&&y>=h);
  }
});

test('Spark edit selects the requested native tier independently for single and multi-image references',()=>{
  const small=['960x1280','1024x1024','1280x960','864x1536','1536x864'];
  const all=[...small,...nativeSizes.slice(0,5)];
  const caps={version:1,create:all,edit:all,multi:all};
  for(const [i,size] of small.entries()){
    const [width,height]=size.split('x').map(Number);
    for(const refs of [[],[asset('ref',1024,1024)]]){
      const doc={base:asset('base',width,height),quality:'1K',ratio:'auto',refs};
      const limited={...caps,[refs.length?'multi':'edit']:small};
      for(const config of [caps,limited])assert.deepEqual(sparkSpec(doc,config),{size,width,height});
      assert.equal(sparkSpec({...doc,quality:'2K'},caps).size,nativeSizes[i]);
      assert.equal(sparkSpec({...doc,quality:'2K'},limited),null);
    }
  }
});

test('paste preserves order, rejects excess references and does not lose a valid photo on invalid replacement', async () => {
  const selection = await readImages({refs:[]},Array.from({length:17},(_,i)=>file('p'+i)),'paste');
  assert.equal(selection.base.name,'p0.png');
  assert.equal(selection.refs.length,15);
  assert.deepEqual(selection.refs.map(r=>r.number),Array.from({length:15},(_,i)=>i+2));
  assert.match(selection.error,/15 张/);
  const next = await readImages(selection,[{name:'huge.jpg',type:'image/jpeg',size:9*1024*1024}],3);
  assert.equal(next.refs,undefined);
  assert.match(next.error,/8 MiB/);
  const valid = await readImages(selection,[file('changed')],3);
  assert.equal(valid.refs[1].name,'changed.png');
  assert.equal(valid.refs[1].number,3);
});

test('AI studio locks preview framing and missing numbers, retries uploads and submissions without duplicating the project',async t=>{
  const creates=[],uploads=[],actions=[],opened=[];
  t.mock.method(api,'call',async(name,body)=>{
    if (name === 'ai-edit-config') return {cloud:true,h3Image};
    if (name === 'project-action') { creates.push(body); return {result:{id:'image'}}; }
    if (name === 'projects') return {state};
    if (name === 'project-directory-pick') return {directory:'/mock/output'};
    if (name === 'ai-edit-action') {
      actions.push(body);
      if (actions.length===1) throw Error('connection interrupted');
      return {workflow:{projectId:'image'}};
    }
    throw Error(name);
  });
  t.mock.method(api,'uploadProjectAsset',async input=>{
    uploads.push(input);
    if (uploads.length===2) throw Error('中断');
    return {relativePath:'inputs/'+input.file.name,sha256:'a'.repeat(64),originalName:input.file.name};
  });
  const view=render(React.createElement(AiEditStudio,{selectProject,onCreated:id=>opened.push(id)}));
  const base = view.container.querySelector('.ai-mat');
  const send = button(view,'生成');
  await act(async () => fireEvent.drop(base,{dataTransfer:{files:[file('face')]}}));
  await act(async () => fireEvent.drop(view.getByRole('region',{name:'参考图'}),{dataTransfer:{files:[file('hair'),file('top')]}}));
  await click(view,'选择目录');
  assert.equal(button(view,'智能').getAttribute('aria-pressed'),'true');
  assert.equal(button(view,'2K').getAttribute('aria-pressed'),'true');
  assert.equal(send.disabled,true);
  assert.equal(view.queryByRole('alert'),null);
  assert.match(view.container.textContent,/1 张底图 \+ 2 张参考图/);
  await click(view,'切换到云端');
  await click(view,'4K');
  assert.equal(button(view,'1 张').getAttribute('aria-pressed'),'true');
  const before=base.querySelector('.ai-framed').getAttribute('style');
  await click(view,'16:9');
  await click(view,'4 张');
  assert.equal(base.querySelector('.ai-framed').getAttribute('style'),before);
  assert.match(view.container.textContent,/5472 × 3072/);
  assert.equal(uploads.length,0);
  await click(view,'插入图 2 的编号');
  assert.equal(view.getByRole('textbox',{name:'输入你的想法'}).value,'图 2');
  await click(view,'移除图 2');
  assert.equal(send.disabled,true);
  assert.match(view.getByRole('status').textContent,/补图/);
  await click(view,'定位图号');
  const note = view.getByRole('textbox',{name:'输入你的想法'});
  assert.equal(note.value.slice(note.selectionStart,note.selectionEnd),'图 2');
  await click(view,'撤销移除');
  await click(view,'移除图 2');
  fill(view,'图 1 换图 3 的上衣');
  assert.equal(send.disabled,false);
  assert.equal(button(view,'插入图 3 的编号').textContent,'图 3');
  await click(view,'生成');
  assert.ok(view.getByRole('alert'));
  await click(view,'生成');
  await click(view,'生成');
  assert.equal(creates.length,1);
  assert.equal(creates[0].directory,'/mock/output');
  assert.deepEqual(uploads.map(u=>[u.slot,u.file.name]),[['ai-base','face.png'],['ai-ref','top.png'],['ai-ref','top.png']]);
  assert.equal(uploads[1].actionId,uploads[2].actionId);
  assert.equal(actions.length,2);
  assert.deepEqual(actions[0],actions[1]);
  assert.equal(actions[1].refs[0].number,3);
  assert.equal(actions[1].brief,'图 1 换图 3 的上衣');
  assert.equal(actions[1].provider,'cloud');
  assert.equal(actions[1].count,4);
  assert.equal(actions[1].ratio,'16:9');
  assert.deepEqual(opened,['image']);
});

test('inline restart and continue use the selected branch, carry earlier refs by choice, and do not reupload project files', async t=>{
  const actions=[],done=[];
  t.mock.method(api,'call',async(name,body)=>{
    if (name==='ai-edit-config') return {cloud:true,h3Image};
    if (name==='project-media-preview') return new Blob(['original']);
    if (name==='projects') return {state};
    if (name==='ai-edit-action') { actions.push(body); return {workflow:{revision:10,projectId:'image'}}; }
    throw Error(name);
  });
  const base = {...asset('a.jpg',5472,3072),ratio:'16:9'};
  const refs = [{...asset('c.jpg'),number:2}];
  const parent = {base,original:asset('b.jpg'),inherit:'保留图 2 的背景',brief:'图 2 的背景',refs,historyRefs:refs};
  const draft = {base,parent,assets:[parent.original,...refs],source:{kind:'continue',version:2,index:3},
    brief:'换衣服',ratio:'16:9'};
  const view = render(React.createElement(AiEditForm,{
    draft,projectId:'image',directory:'/mock/output',revision:9,selectProject,onComplete:w=>done.push(w),
  }));
  await click(view,'切换到云端');
  await view.findByText(/生成时发送/);
  const frame = () => view.container.querySelector('.ai-framed').style.getPropertyValue('--ai-aspect');
  assert.equal(Number(frame()),16/9);
  await click(view,'9:16');
  assert.equal(Number(frame()),16/9);
  await click(view,'用原图重做');
  assert.equal(frame(),'1');
  assert.ok(view.getByText('保留图 2 的背景'));
  assert.equal(button(view,'生成').disabled,true);
  await click(view,'带入历史参考图');
  assert.equal(button(view,'生成').disabled,false);
  await click(view,'接着改这版');
  assert.equal(Number(frame()),16/9);
  await click(view,'带入上次意见');
  const dlg = within(view.getByRole('dialog',{name:'带入上次意见'}));
  await click(dlg,'追加到末尾');
  assert.equal(view.getByRole('textbox',{name:'输入你的想法'}).value,'换衣服\n图 2 的背景');
  assert.equal(view.queryByRole('textbox',{name:/项目地址/}),null);
  await click(view,'生成');
  assert.equal(actions[0].revision,9);
  assert.equal(actions[0].ratio,'9:16');
  assert.equal(actions[0].base.path,'a.jpg');
  assert.deepEqual(actions[0].source,draft.source);
  assert.equal(actions[0].refs.length,1);
  assert.equal(done[0].revision,10);
});

test('a denied Spark image grant explains the unavailable edit without sending a cloud request',async t=>{
  const requests=[];
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='project-media-preview')return new Blob(['photo']);
    requests.push([name,body]);
    throw Object.assign(Error('private detail'),{code:'spark_api_image_not_granted'});
  });
  const draft={base:asset('d.png'),brief:'换成米色上衣'};
  const view=render(React.createElement(AiEditForm,{projectId:'image',directory:'/mock',draft,selectProject,onComplete:()=>{}}));
  await view.findByText(/未获 H3 Image 图片权限/);
  assert.equal(button(view,'生成').disabled,true);
  assert.doesNotMatch(view.container.textContent,/private detail/);
  assert.deepEqual(requests,[['ai-edit-config',{action:'h3'}]]);
});

test('cloud key setup cannot trigger generation or leak a key into the workflow', async t=>{
  const writes=[],actions=[];
  t.mock.method(api,'call',async(name,body)=>{
    if (name==='project-media-preview') return new Blob(['photo']);
    if (name==='projects') return {state};
    if (name==='ai-edit-config') {
      if (!body.action) return {cloud:false,h3Image};
      if(body.action==='h3')return {h3Image};
      writes.push(body);
      return {cloud:true,h3Image};
    }
    if (name==='ai-edit-action') { actions.push(body); return {workflow:{projectId:'image'}}; }
    throw Error(name);
  });
  const draft = {base:asset('d.png'),brief:'换成米色上衣',source:{kind:'split',index:0,piece:1,revision:7}};
  const view=render(React.createElement(AiEditForm,{projectId:'image',directory:'/mock',draft,selectProject,onComplete:()=>{}}));
  await view.findByText(/原生 2048 × 2048/);
  assert.equal(button(view,'生成').disabled,false);
  assert.equal(view.queryByRole('button',{name:'4K'}),null);
  await click(view,'切换到云端');
  await click(view,'4K');
  await click(view,'配置云端');
  fireEvent.change(view.getByLabelText('MiniMax API Key'),{target:{value:'fake-local-key'}});
  await click(view,'保存到本机');
  assert.deepEqual(writes,[{action:'set',apiKey:'fake-local-key'}]);
  assert.equal(actions.length,0);
  assert.equal(view.queryByRole('dialog'),null);
  await click(view,'生成');
  assert.equal(actions.length,1);
  assert.deepEqual(actions[0].source,draft.source);
  assert.equal(actions[0].provider,'cloud');
  assert.ok(!JSON.stringify(actions).includes('fake-local-key'));
});

for(const native of [false,true])test('landscape edits keep 4:3 for two local 1K outputs with '+(native?'native 1K':'legacy 2K')+' support', async t=>{
  const actions=[], routes=[];
  const capabilities=native?{...h3Image,edit:['1280x960',...nativeSizes]}:h3Image;
  t.mock.method(api,'call',async (name,body)=>{
    routes.push(name);
    if(name==='ai-edit-config'&&body.action==='h3')return {h3Image:capabilities};
    if (name==='project-media-preview') return new Blob(['photo']);
    if (name==='projects') return {state};
    if (name==='ai-edit-action') { actions.push(body); return {workflow:{projectId:'image'}}; }
    throw Error(name);
  });
  const draft={base:asset('后状态.png',1280,960),brief:'换个长发，半身照，背景换成酒店大堂'};
  const view=render(React.createElement(AiEditForm,{projectId:'image',directory:'/mock',draft,selectProject,onComplete:()=>{}}));
  const send=button(view,'生成');
  await view.findByRole('button',{name:'4:3'});
  assert.equal(send.disabled,false);
  const frame=view.container.querySelector('.ai-framed').getAttribute('style');
  assert.equal(view.queryByRole('button',{name:'1:1'}),null);
  await click(view,'4:3');
  await click(view,'1K');
  await click(view,'2 张');
  assert.equal(view.container.querySelector('.ai-framed').getAttribute('style'),frame);
  assert.match(view.container.textContent,native?/输出 1280 × 960 像素/:/输出 1184 × 888 像素/);
  assert.match(view.container.textContent,native?/原生 1280 × 960/:/原生 2048 × 1536/);
  assert.match(view.container.textContent,/依次生成 2 张/);
  assert.equal(send.disabled,false);
  await click(view,'生成');
  assert.equal(routes.filter(x=>x==='ai-edit-config').length,2);
  assert.equal(actions.length,1);
  const {provider,quality,ratio,count,refs}=actions[0];
  assert.deepEqual({provider,quality,ratio,count,refs},{provider:'spark',quality:'1K',ratio:'4:3',count:2,refs:[]});
});

test('a local follow-up keeps the selected candidate as the base and sends the dress as picture 2',async t=>{
  const actions=[],uploads=[];
  t.mock.method(api,'call',async(name,body)=>{
    if (name==='ai-edit-config') return {cloud:false,h3Image};
    if (name==='project-media-preview') return new Blob(['original']);
    if (name==='projects') return {state};
    if (name==='ai-edit-action') {actions.push(body);return {workflow:{revision:11,projectId:'image'}};}
    throw Error(name);
  });
  t.mock.method(api,'uploadProjectAsset',async input=>{
    uploads.push(input);
    return {relativePath:'inputs/dress.png',sha256:'e'.repeat(64),originalName:'dress.png'};
  });
  const draft={base:asset('a.png',1024,1024),refs:[],source:{kind:'continue',version:2,index:3},
    ratio:'1:1',quality:'1K',count:1,brief:'帮我将角色的服装改成图2里的角色服装'};
  const view=render(React.createElement(AiEditForm,{draft,projectId:'image',directory:'/mock',revision:10,
    selectProject,onComplete:()=>{}}));
  await view.findByText(/本地 Spark ·/);
  assert.equal(button(view,'生成').disabled,true);
  await act(async()=>fireEvent.drop(view.getByRole('region',{name:'参考图'}),{dataTransfer:{files:[file('dress')]}}));
  assert.equal(button(view,'生成').disabled,false);
  assert.match(view.container.textContent,/1024 × 1024/);
  assert.equal(view.queryByRole('button',{name:'4K'}),null);
  await click(view,'1K');
  await click(view,'生成');
  assert.equal(uploads.length,1);
  assert.equal(uploads[0].slot,'ai-ref');
  assert.equal(actions.length,1);
  assert.equal(actions[0].provider,'spark');
  assert.deepEqual(actions[0].source,draft.source);
  assert.equal(actions[0].base.path,'a.png');
  assert.deepEqual(actions[0].refs.map(x=>[x.number,x.path]),[[2,'inputs/dress.png']]);
});

test('stale Spark edit capability stops before saving inputs or creating a project',async t=>{
  let checks=0;
  const routes=[];
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='ai-edit-config'&&body.action==='h3')return {h3Image:++checks===1?h3Image:{...h3Image,edit:[]}};
    if(name==='project-media-preview')return new Blob(['photo']);
    routes.push(name);
    throw Error(name);
  });
  t.mock.method(api,'uploadProjectAsset',()=>routes.push('upload'));
  const draft={base:asset('人像.png',888,1184),brief:'只换衣服'};
  const view=render(React.createElement(AiEditForm,{projectId:'image',directory:'/mock',draft,selectProject,onComplete:()=>{}}));
  await view.findByRole('button',{name:'3:4'});
  assert.equal(view.queryByRole('button',{name:'9:16'}),null);
  await click(view,'生成');
  assert.equal(checks,3); // Initial read, preflight, refresh after failure.
  assert.ok(button(view,'生成').disabled);
  assert.deepEqual(routes,[]);
});

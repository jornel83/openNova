import test, {after,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {build} from 'esbuild';
import {workbenchRoute} from '../web/workbench-navigation.mjs';

const root = resolve(import.meta.dirname,'../../..');
const require = createRequire(join(root,'engine/harness/packages/client/ui-primitives/package.json'));
const {JSDOM} = require('jsdom');
const dom = new JSDOM('<!doctype html><html><body></body></html>',{url:'http://localhost/'});
dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
dom.window.HTMLDialogElement.prototype.close = function () { this.open = false; };
Object.assign(globalThis,{window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT:true});
const React = require('react');
const {render,fireEvent,act,cleanup,within} = require('@testing-library/react');
const directory = mkdtempSync(join(tmpdir(),'nova-music-ui-'));
const bundle = await build({
  stdin:{contents:`export {NewProject,ProjectPage} from './services/bot/web/workbench-projects.jsx';
    export {MusicCard} from './services/bot/web/music-studio.jsx';
    export {WorkbenchSettings} from './services/bot/web/workbench-settings.jsx';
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
writeFileSync(join(directory,'views.cjs'),bundle.outputFiles[0].text);
const {NewProject,ProjectPage,MusicCard,WorkbenchSettings,api} = require(join(directory,'views.cjs'));
afterEach(cleanup);
after(()=>{dom.window.close();rmSync(directory,{recursive:true,force:true});});

const projectId='test-social';
const state={projectId,revision:12,focus:'work'};
const base={projectId,revision:0,configured:true,versions:[]};
const first={id:'music_'+'a'.repeat(32),prompt:'明亮的木吉他',lyrics:'',seconds:60,seed:42,status:'succeeded',
  version:1,frames:48000*59.25,sha256:'b'.repeat(64)};
const entered=(field,value)=>fireEvent.change(field,{target:{value}});
const click=(view,name)=>act(async()=>{fireEvent.click(view.getByRole('button',{name}));});
const read=value=>({value,reload(){}});
const selected=async()=>({projectId,revision:state.revision});

test('the music creation route belongs to social and Spark settings list its distinct model name',async t=>{
  assert.equal(workbenchRoute('#/work/new/social/music').mode,'music');
  assert.equal(workbenchRoute('#/work/new/film/music').mode,null);
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='model-settings')return {providers:[]};
    if(name==='media-credentials')return {configured:body.provider==='spark',status:'configured',endpoint:'https://example.test'};
    if(name==='media-credential-check')return {check:'ok',models:['minimax-h3-image','minimax-h3-veda','ace-music-v1-flash'],vedaMemoryGiB:64,queued:0};
    throw Error(name);
  });
  const view=render(React.createElement(NewProject,{scene:'social',drafts:{social:''}}));
  assert.equal(view.getByRole('link',{name:/音乐生成/}).getAttribute('href'),'#/work/new/social/music');
  await act(async()=>view.rerender(React.createElement(WorkbenchSettings,{initialSection:'media',onClose(){}})));
  const card=within(view.getByRole('article',{name:'Spark'}));
  await click(card,'测试连接');
  assert.match(card.getByRole('status').textContent,/H3 Image、H3 Veda（64 GiB）、ACE Music 可用/);
});

test('new music project keeps the same confirmed request across a missing receipt and never calls chat',async t=>{
  const creations=[],sends=[],opened=[];
  const pending=Promise.withResolvers();
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='media-credentials')return {configured:true};
    if(name==='media-credential-check')return {check:'ok',models:['ace-music-v1-flash']};
    if(name==='project-action'){creations.push(body);return {result:{id:projectId}};}
    if(name==='projects')return {state};
    if(name==='music-state')return base;
    if(name==='music-action'){
      sends.push(body);
      if(sends.length===1){await pending.promise;throw Object.assign(Error('missing'),{code:'network'});}
      return {...base,revision:1,versions:[{...first,status:'queued'}]};
    }
    assert.fail(name);
  });
  const view=render(React.createElement(NewProject,{scene:'social',mode:'music',onCreated:id=>opened.push(id)}));
  await act(async()=>{});
  const back=view.getByRole('link',{name:'返回'});
  assert.equal(back.getAttribute('href'),'#/work/new/social');
  assert.equal(view.container.querySelector('a,button,input,textarea'),back);
  assert.deepEqual([...view.container.querySelectorAll('a[href="#/work/new/social"]')],[back]);
  const create=()=>view.getByRole('button',{name:'创建项目并生成'});
  assert.ok(create().disabled);
  entered(view.getByLabelText('音乐描述'),'🍊'.repeat(4095));
  await click(view,'歌曲');
  entered(view.getByLabelText('歌词'),'清风');
  assert.ok(create().disabled);
  assert.match(view.getByRole('alert').textContent,/4096/);
  entered(view.getByLabelText('歌词'),'光');
  assert.ok(!create().disabled);
  await click(view,'纯音乐');
  assert.equal(view.queryByLabelText('歌词'),null);
  await click(view,'歌曲');
  assert.equal(view.getByLabelText('歌词').value,'光');
  entered(view.getByLabelText('音乐描述'),'  晨风  ');
  entered(view.getByLabelText('目标时长（秒）'),'601');
  assert.ok(create().disabled);
  entered(view.getByLabelText('目标时长（秒）'),'10');
  entered(view.getByLabelText('种子（可选）'),'2147483648');
  assert.ok(create().disabled);
  entered(view.getByLabelText('种子（可选）'),'0');
  assert.equal(sends.length,0);
  await click(view,'创建项目并生成');
  assert.equal(back.getAttribute('aria-disabled'),'true');
  assert.ok(!back.hasAttribute('href'));
  await act(async()=>pending.resolve());
  assert.equal(back.getAttribute('href'),'#/work/new/social');
  assert.equal(creations[0].sceneId,'social');
  assert.deepEqual(sends[0],{action:'generate',actionId:sends[0].actionId,expectedProject:await selected(),
    revision:0,prompt:'晨风',lyrics:'光',seconds:10,seed:0});
  assert.ok(view.getByLabelText('音乐描述').matches(':disabled'));
  await click(view,'核对原请求');
  assert.equal(creations.length,1);
  assert.equal(sends.length,2);
  assert.deepEqual(sends[1],sends[0]);
  assert.deepEqual(opened,[projectId]);
});

test('music creation requires a verified ACE grant, keeps the draft offline and binds the confirmed identity',async t=>{
  const mediaBinding='b'.repeat(64),sends=[];
  let attempt=0;
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='media-credential-check'){
      assert.deepEqual(body,{provider:'spark'});
      attempt++;
      if(attempt===1)return {check:'ok',models:['minimax-h3-veda','minimax-h3-image']};
      if(attempt===2)throw Object.assign(Error('offline'),{code:'spark_api_unavailable'});
      return {check:'ok',models:['ace-music-v1-flash'],mediaBinding,channel:'funnel',role:'guest'};
    }
    if(name==='projects')return {state};
    if(name==='music-action'){sends.push(body);return {...base,revision:1,versions:[{...first,status:'queued'}]};}
    assert.fail(name);
  });
  const view=render(React.createElement(MusicCard,{projectId,selectProject:selected,drafts:new Map(),read:read(base)}));
  await click(view,'创作音乐');
  entered(view.getByLabelText('音乐描述'),'山谷里的鸟鸣');
  entered(view.getByLabelText('目标时长（秒）'),'120');
  const submit=()=>view.getByRole('button',{name:'生成音乐'});
  assert.match(view.getByRole('alert').textContent,/未获 ACE Music/);
  assert.ok(submit().disabled);
  await click(view,'重新核对授权');
  assert.ok(submit().disabled);
  assert.equal(sends.length,0);
  await click(view,'重新核对授权');
  assert.equal(view.getByLabelText('目标时长（秒）').value,'120');
  assert.match(view.getByRole('alert').textContent,/10～60/);
  assert.ok(submit().disabled);
  entered(view.getByLabelText('目标时长（秒）'),'60');
  assert.ok(!submit().disabled);
  await click(view,'生成音乐');
  assert.equal(sends.length,1);
  assert.equal(sends[0].mediaBinding,mediaBinding);
  assert.equal(sends[0].prompt,'山谷里的鸟鸣');
});

for(const profile of [{role:'guest',channel:'funnel',beta:true},{role:'guest'},{role:'owner'}]){
  test('music duration depends on the verified access policy '+JSON.stringify(profile),async t=>{
    t.mock.method(api,'call',async name=>{
      assert.equal(name,'media-credential-check');
      return {check:'ok',models:['ace-music-v1-flash'],...profile};
    });
    const view=render(React.createElement(MusicCard,{projectId,selectProject:selected,drafts:new Map(),read:read(base)}));
    await click(view,'创作音乐');
    entered(view.getByLabelText('音乐描述'),'溪水');
    entered(view.getByLabelText('目标时长（秒）'),'600');
    assert.ok(!view.getByRole('button',{name:'生成音乐'}).disabled);
  });
}

test('project music versions play local audio and save exactly the selected file without generating on reopen',async t=>{
  const reads=[],sends=[],drafts=new Map();
  const second={...first,version:2,id:'music_'+'c'.repeat(32),lyrics:'山风轻轻',sha256:'d'.repeat(64)};
  const data={...base,configured:false,revision:4,versions:[second,first]};
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='music-media'){reads.push(body);return {url:'/web/media/'+body.sha256};}
    if(name==='projects')return {state};
    if(name==='music-action'){sends.push(body);return {...data,saved:{name:'music.wav',path:'/copy/music.wav'}};}
    assert.fail(name);
  });
  const component=()=>React.createElement(MusicCard,{projectId,selectProject:selected,drafts,read:read(data)});
  const view=render(component());
  await act(async()=>{});
  assert.equal(view.getByLabelText('试听第 2 版').getAttribute('src'),'/web/media/'+second.sha256);
  assert.match(view.container.textContent,/实际 59.25 秒/);
  await act(async()=>entered(view.getByRole('combobox'),first.id));
  assert.equal(reads.length,2);
  assert.deepEqual(reads[1],{projectId,id:first.id,sha256:first.sha256});
  assert.equal(view.getByLabelText('试听第 1 版').getAttribute('src'),'/web/media/'+first.sha256);
  await click(view,'另存 WAV');
  assert.deepEqual(sends[0],{action:'save',actionId:sends[0].actionId,expectedProject:await selected(),revision:4,id:first.id,sha256:first.sha256});
  assert.match(view.container.textContent,/已另存到 .*music.wav/);
  await click(view,'复用设置');
  assert.equal(view.getByLabelText('音乐描述').value,first.prompt);
  assert.ok(view.getByRole('button',{name:'生成音乐'}).disabled);
  view.unmount();
  const reopened=render(component());
  await act(async()=>{});
  assert.ok(reopened.getByLabelText('试听第 2 版'));
  assert.equal(sends.length,1);
});

test('a paused project can query only its own job and manual refresh never submits a new generation',async t=>{
  const sends=[];
  const paused={...base,revision:2,versions:[{...first,status:'paused',phase:'manual_check',error:'spark_submit_unconfirmed'}]};
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='model-settings')return {providers:[]};
    if(name==='snapshot')return {messages:[]};
    if(name==='project-detail')return {project:{id:projectId,name:'音乐',sceneId:'social'}};
    if(name==='projects')return {state};
    if(name==='music-state')return paused;
    if(name==='music-action'){
      sends.push(body);
      return {...paused,revision:3,versions:[{...first,status:'running',phase:'song'}]};
    }
    assert.fail(name);
  });
  t.mock.method(api,'events',async()=>{});
  const view=render(React.createElement(ProjectPage,{id:projectId}));
  await act(async()=>{});
  assert.equal(view.queryByRole('button',{name:'生成音乐'}),null);
  await click(view,'刷新进度');
  assert.deepEqual(sends,[]);
  await click(view,'核对原任务');
  assert.deepEqual(sends,[{action:'resume',actionId:sends[0].actionId,id:first.id,expectedProject:await selected(),revision:2}]);
  assert.match(view.container.textContent,/正在生成音乐/);
});

test('retry after a failed song creates a separate instrumental with no hidden lyrics and rejects foreign URLs',async t=>{
  const editions=[];
  const failed={...base,revision:10,versions:[{...first,lyrics:'清风',status:'failed',error:'spark_music_preflight_failed'}]};
  t.mock.method(api,'call',async(name,body)=>{
    if(name==='projects')return {state};
    if(name==='music-media')return {url:'https://example.test/untrusted.wav'};
    if(name==='media-credential-check')return {check:'ok',models:['ace-music-v1-flash']};
    if(name==='music-action'){
      editions.push(body);
      return {...base,revision:11,versions:[{...first,id:'music_'+'d'.repeat(32),version:2},...failed.versions]};
    }
    assert.fail(name);
  });
  const view=render(React.createElement(MusicCard,{projectId,selectProject:selected,drafts:new Map(),read:read(failed)}));
  assert.match(view.container.textContent,/预检未通过/);
  await click(view,'复用设置');
  assert.equal(view.getByLabelText('歌词').value,'清风');
  await click(view,'纯音乐');
  await click(view,'生成音乐');
  assert.equal(editions.length,1);
  assert.equal(editions[0].lyrics,'');
  assert.equal(editions[0].revision,10);
  assert.equal(view.container.querySelector('audio'),null);
  assert.ok(view.getByRole('button',{name:'重新载入音频'}));
});

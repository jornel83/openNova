import test,{after,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {build} from 'esbuild';

const root=resolve(import.meta.dirname,'../../..');
const require=createRequire(join(root,'engine/harness/packages/client/ui-primitives/package.json'));
const {JSDOM}=require('jsdom');
const dom=new JSDOM('<!doctype html><html><body></body></html>',{url:'http://localhost/',pretendToBeVisual:true});
globalThis.window=dom.window;
globalThis.document=dom.window.document;
globalThis.HTMLElement=dom.window.HTMLElement;
globalThis.IS_REACT_ACT_ENVIRONMENT=true;
const dialog=window.HTMLDialogElement.prototype;
dialog.showModal ??= function(){this.open=true;};
dialog.close ??= function(){this.open=false;};
const React=require('react');
const {render,fireEvent,act,cleanup,waitFor}=require('@testing-library/react');
const dir=mkdtempSync(join(tmpdir(),'nova-recast-edition-'));
const viewFile=join(dir,'view.cjs');
const bundle=await build({
  stdin:{contents:[
    "export {RecastStoryboardContext,RecastStoryboardSession} from './recast-storyboard.jsx';",
    "export {api} from './workbench-data.mjs';",
  ].join('\n'),resolveDir:join(root,'services/bot/web')},
  platform:'node',format:'cjs',bundle:true,write:false,jsx:'automatic',loader:{'.css':'empty'},
  plugins:[{name:'shared-react',setup(builder){
    builder.onResolve({filter:/^react(?:\/.*)?$/},args=>({path:require.resolve(args.path),external:true}));
  }}],
});
writeFileSync(viewFile,bundle.outputFiles[0].text);
const {RecastStoryboardContext,RecastStoryboardSession,api}=require(viewFile);
afterEach(()=>cleanup());
after(()=>{dom.window.close();rmSync(dir,{recursive:true,force:true});});

const expectedProject={projectId:'demo',revision:3};
const current={taskId:'second',version:'v2',outputSha256:'a'.repeat(64)};
const previous={taskId:'first',version:'v1',outputSha256:'b'.repeat(64)};
const shots=[
  {id:'S01',label:'片头',template:true,templateStart:0,templateFrames:20,frames:20,caption:'旧字幕',overlay:true},
  {id:'S02',label:'侧脸',canMotion:true,templateStart:20,templateFrames:30,frames:30},
];
const options={...current,runId:'run',filmRevision:7,fps:25,shots,history:[current,previous],audioLabel:'模板音轨'};
const original={...current,stage:'started',canCreateEdition:true,projectId:expectedProject.projectId,
  manifestSha256:'c'.repeat(64),generateShots:['S02'],target:{width:480,height:864,fps:25,duration:2},
  previews:shots.map(s=>({...s,kind:s.canMotion?'generate':'local',duration:s.frames/25})),
  production:{...current,projectId:expectedProject.projectId,runId:'run',revision:7,taskStatus:'completed',outputStatus:'available'}};
const revised={...original,stage:'ready',edition:{parentTaskId:current.taskId,parentVersion:current.version},
  version:'v3',manifestSha256:'d'.repeat(64),taskId:undefined,production:undefined};

function Workflow() {return React.useContext(RecastStoryboardContext)?.workflow;}
function setup(t,initial,call) {
  const calls=[];
  let board=initial;
  t.mock.method(api,'call',async(name,body)=>{
    if (name==='recast-storyboard') return {...board};
    calls.push({name,body});
    return call(name,body,next=>{board=next;});
  });
  const show=projectId=>React.createElement(RecastStoryboardSession,{
    project:{id:projectId,sceneId:'film',recastMode:'fixed-template'},
    state:{...expectedProject,projectId,focus:'work'},online:true,Preview:()=>null,
  },React.createElement(Workflow));
  const view=render(show(expectedProject.projectId));
  const button=name=>view.getByRole('button',{name});
  const click=async name=>act(async()=>fireEvent.click(button(name)));
  const change=(name,value)=>fireEvent.change(view.getByLabelText(name),{target:{value}});
  const refresh=next=>act(async()=>{board=next;window.dispatchEvent(new window.Event('focus'));});
  return {view,calls,button,click,change,refresh,show};
}

test('a new cut submits only requested shots and retains the separate video confirmation',async t=>{
  const {view,calls,button,click,change,refresh}=setup(t,original,(name,body,setBoard)=>{
    if (name==='recast-edition-options') return options;
    if (name==='recast-edition-create') {
      setBoard({...original,editionRequest:{stage:'revising',completed:0,total:1,shotId:'S01'}});
      return {stage:'revising'};
    }
    throw Error(name);
  });
  await view.findByText('创建修订版');
  await click('创建修订版');
  assert.ok(button('准备新版分镜').disabled);
  assert.equal(view.queryByText('仅重做动态'),null);
  change('制作方式','frame');
  change('人物原照','after');
  change('模板帧号（选填）','0');
  change('首帧要求（选填）',' 白色上衣 ');
  change('剪辑字幕','');
  fireEvent.click(view.getByLabelText('移除原叠加图层'));
  await click('复制一镜');
  change('制作方式','template');
  change('时长（帧）','15');
  change('剪辑字幕','片头');
  await click('上移');
  await click(/S02 · 侧脸/);
  change('制作方式','motion');
  change('动态要求（选填）','慢慢转头');
  change('音轨','replace');
  assert.ok(button('生成 1 张首帧并准备分镜').disabled);
  change('项目内音轨路径','inputs/song.wav');
  assert.match(view.getByRole('dialog').textContent,/可能消耗额度/);
  await click('生成 1 张首帧并准备分镜');
  assert.deepEqual(calls,[
    {name:'recast-edition-options',body:{expectedProject,manifestSha256:original.manifestSha256}},
    {name:'recast-edition-create',body:{expectedProject,manifestSha256:original.manifestSha256,
      taskId:current.taskId,runId:'run',filmRevision:7,outputSha256:current.outputSha256,
      edits:{audio:'replace',audioPath:'inputs/song.wav',shots:[
        {id:'R1',from:'S01',mode:'template',frames:15,caption:'片头'},
        {id:'S01',from:'S01',mode:'frame',frames:20,portrait:'after',frameIndex:0,feedback:'白色上衣',caption:'',removeOverlay:true},
        {id:'S02',from:'S02',mode:'motion',frames:30,feedback:'慢慢转头'},
      ]}}},
  ]);
  await view.findByText(/正在准备新版分镜.*S01/);
  assert.equal(view.queryByRole('dialog'),null);
  await refresh(revised);
  assert.ok(button(/确认分镜，生成镜头/));
  assert.equal(calls.length,2);
});

test('selecting a previous export reloads its scope and safely discarding an unpublished cut restores its parent',async t=>{
  const {view,calls,click,change}=setup(t,revised,(name,body,setBoard)=>{
    if (name==='recast-edition-options') return body.taskId?{...options,...previous,runId:'old-run',filmRevision:4}:options;
    if (name==='background-film-production-preview') return new Blob(['mp4']);
    if (name==='recast-edition-create') throw Error('recast_media_short:audio');
    if (name==='recast-edition-discard') {setBoard(original);return original;}
    throw Error(name);
  });
  await view.findByText('历史版本');
  await click('历史版本');
  await click('预览 v1');
  assert.deepEqual(calls.at(-1).body,{id:'first',expectedProject,sha256:previous.outputSha256});
  await act(async()=>fireEvent.click(view.getAllByText('以此版修订')[1]));
  assert.deepEqual(calls.at(-1).body,{expectedProject,manifestSha256:revised.manifestSha256,taskId:'first'});
  change('音轨','mute');
  await click('删除此镜');
  await click('准备新版分镜');
  const request=calls.at(-1).body;
  assert.equal(request.taskId,'first');
  assert.equal(request.runId,'old-run');
  assert.equal(request.filmRevision,4);
  assert.deepEqual(request.edits,{audio:'mute',shots:[{id:'S02',from:'S02',mode:'keep',frames:30}]});
  assert.match(view.getByRole('alert').textContent,/音轨.*时长不足/);
  assert.equal(view.getByLabelText('音轨').value,'mute');
  await click('关闭');
  await click('放弃修订版');
  assert.equal(calls.length,4);
  await click('确认放弃');
  assert.deepEqual(calls.at(-1),{name:'recast-edition-discard',body:{expectedProject,manifestSha256:revised.manifestSha256}});
  await view.findByText('创建修订版');
});

test('failed edition restores the host draft, blocks invalid inputs and drops a stale project',async t=>{
  const initialEdits={audio:'mute',shots:[{id:'S01',from:'S01',mode:'frame',frames:15,portrait:'after',feedback:'保留发色'}]};
  const {view,click,change,button,calls,show}=setup(t,{...original,editionRequest:{stage:'failed',reason:'recast_image_failed'}},
    ()=>({...options,initialEdits}));
  await view.findByText('继续修订');
  await click('继续修订');
  assert.equal(view.getByLabelText('首帧要求（选填）').value,'保留发色');
  assert.equal(view.getByLabelText('音轨').value,'mute');
  assert.equal(view.getByLabelText('人物原照').value,'after');
  assert.ok(button('删除此镜').disabled);
  change('时长（帧）','376');
  assert.ok(button('生成 1 张首帧并准备分镜').disabled);
  view.rerender(show('other'));
  await waitFor(()=>assert.equal(view.queryByRole('dialog'),null));
  assert.equal(calls.length,1);
});

test('a new version in production keeps finished exports available for read-only playback',async t=>{
  const running={...original,edition:{parentVersion:'v1',parentTaskId:'first'},canCreateEdition:false,
    production:{...original.production,outputStatus:undefined,taskStatus:'running'}};
  const {view,click,calls}=setup(t,running,(name,body)=>{
    if(name==='recast-edition-options')return {history:[previous]};
    if(name==='background-film-production-preview')return new Blob(['mp4']);
    throw Error(name);
  });
  await view.findByText('历史版本');
  await click('历史版本');
  assert.deepEqual(calls[0].body,{expectedProject,manifestSha256:original.manifestSha256,historyOnly:true});
  assert.equal(view.queryByText('以此版修订'),null);
  await click('预览 v1');
  assert.deepEqual(calls.at(-1).body,{id:'first',expectedProject,sha256:previous.outputSha256});
});

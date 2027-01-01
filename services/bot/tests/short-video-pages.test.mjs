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
const directory=mkdtempSync(join(tmpdir(),'nova-short-video-pages-'));
afterEach(cleanup);
after(()=>{dom.window.close();rmSync(directory,{recursive:true,force:true});});
const bundle=await build({
  stdin:{contents:`export {Research,Directions,Board} from './services/bot/web/short-video-planning.jsx';
    export {Looks} from './services/bot/web/short-video-looks.jsx';
    export {api} from './services/bot/web/workbench-data.mjs';`,resolveDir:root},
  bundle:true,write:false,platform:'node',format:'cjs',jsx:'automatic',
  plugins:[{name:'shared-react',setup(builder){
    builder.onResolve({filter:/^react(?:-dom)?(?:\/.*)?$/},args=>({path:require.resolve(args.path),external:true}));
  }}],
});
writeFileSync(join(directory,'pages.cjs'),bundle.outputFiles[0].text);
const {Research,Directions,Board,Looks,api}=require(join(directory,'pages.cjs'));

const source=n=>({title:'科普资料'+n,excerpt:'观察记录'+n,url:'https://example.test/article/'+n});
const originalResearch={title:'雨从哪里来',summary:'跟随水滴看一场雨。',seconds:21,hasCharacters:true,
  sources:[source(1),source(2)]};
const research={...originalResearch,summary:'用水滴的自述讲水循环。',sources:[source(2)],seconds:18};
const brief={seconds:null,quality:720,ratio:'9:16',files:[]};
const option=title=>({title,format:'动画',synopsis:title+'的故事',hook:'你见过我吗？',reason:'画面清楚'});
const groups=[
  {options:['彩虹','水池','河流'].map(option),recommended:1,research:originalResearch},
  {options:['云朵','山谷','雨滴'].map(option),recommended:2,research},
];
const shots=['清晨','黄昏','夜晚'].map(title=>({title,prompt:title+'下雨',dialogue:'听雨声',seconds:6,offset:0,method:'h3',locked:false}));
const looks={
  role0:{name:'小蓝',description:'精灵耳、蓝色长发',history:[],image:'portrait',number:1},
  scene:{name:'场景',description:'雨后的屋顶',history:[],image:'rooftop'},
};
const metadata=Object.fromEntries(Object.entries(looks).map(([k,{name,description}])=>[k,{name,description}]));
const frames={
  frame0:{name:'开场',index:0,description:'雨滴落入水池',history:[],image:'pool',number:2},
  frame1:{name:'主体',index:1,description:'水面泛起波纹',history:[],image:'ripple'},
  frame2:{name:'收尾',index:2,description:'云朵散开',history:[],image:'cloud'},
};
const assets=Object.fromEntries(['portrait','rooftop','pool','ripple','cloud','candidate','previous'].map(id=>
  [id,{id,name:id+'.png',type:'image/png',upload:['pool','portrait'].includes(id)}]));
const base={projectId:'short-video-test',brief,originalResearch,research,groups,group:1,choice:2,
  direction:groups[1].options[2],board:{looks,shots},assets};

async function openPage(t,Component,patch={},props={},browser){
  const calls=[],navigation=[],reads=[],w=structuredClone({...base,...patch});
  t.mock.method(api,'call',async(name,body)=>{
    reads.push({name,...body});
    if(name==='browser-access')return browser?browser(body):{read:true,search:false,site:body.site,state:'ready'};
    return {url:'/preview/'+body.id};
  });
  const view=render(React.createElement(Component,{w,...props,act:(...args)=>calls.push(args),go:page=>navigation.push(page)}));
  await act(async()=>{});
  const button=(name,scope=view)=>scope.getByRole('button',{name});
  const click=(name,scope)=>act(async()=>{fireEvent.click(button(name,scope));});
  const change=(label,value,scope=view)=>fireEvent.change(scope.getByLabelText(label),{target:{value}});
  const dialog=()=>within(view.getByRole('dialog'));
  return {w,view,button,click,change,calls,navigation,reads,dialog};
}

test('research reviews sources, editable summary, model duration and valid manual limits',async t=>{
  const {view,change,button,click,calls,navigation}=await openPage(t,Research,{groups:[],
    originalResearch:{...originalResearch,webNotes:['指定链接未能读取。','仅使用搜索资料。']}});
  assert.match(view.getByRole('status').textContent,/指定链接未能读取。 仅使用搜索资料。/);
  const generate='生成创意方向';
  assert.ok(view.getByText(/AI 建议 21 秒/));
  assert.ok(view.getByText('角色与场景'));
  assert.equal(view.getByLabelText('采用来源 1').checked,false);
  assert.equal(view.getByLabelText('采用来源 2').checked,true);
  const link=view.getByRole('link',{name:/科普资料1/});
  assert.equal(link.getAttribute('href'),source(1).url);
  assert.equal(link.rel,'noopener noreferrer');
  fireEvent.click(view.getByLabelText('采用来源 2'));
  fireEvent.click(view.getByLabelText('采用来源 1'));
  change('调研结论与创作要求','   ');
  assert.ok(button(generate).disabled);
  change('调研结论与创作要求','跟随一朵云旅行');
  for(const n of [0,301,4.5]){
    change(/预计时长/,String(n));
    assert.ok(button(generate).disabled);
  }
  change(/预计时长/,'24');
  await click(generate);
  assert.deepEqual(calls,[['directions',{summary:'跟随一朵云旅行',seconds:24,selected:[0]}]]);
  await click('修改选题');
  assert.deepEqual(navigation,['brief']);
});

test('user can review model directions, edit and select a different direction before storyboarding',async t=>{
  const {view,button,click,change,calls,dialog,w}=await openPage(t,Directions);
  const cards=view.getAllByRole('article');
  assert.equal(cards.length,3);
  assert.ok(within(cards[2]).getByText('AI 推荐'));
  assert.equal(button(/雨滴/).getAttribute('aria-pressed'),'true');
  await click('编辑',within(cards[0]));
  const editor=dialog();
  change('标题','',editor);
  assert.ok(button('保存并选用',editor).disabled);
  const edits={title:'小云的旅行',format:'无对白动画',synopsis:'小云翻越高山',hook:'风吹来了'};
  for(const [key,label] of [['title','标题'],['format','表现形式'],['synopsis','故事梗概'],['hook','开场白']]){
    change(label,edits[key],editor);
  }
  await click('保存并选用',editor);
  assert.ok(!view.queryByRole('dialog'));
  assert.equal(button(/小云的旅行/).getAttribute('aria-pressed'),'true');
  assert.equal(button(/雨滴/).getAttribute('aria-pressed'),'false');
  assert.ok(view.getByText(/已修改/));
  assert.equal(calls.length,0);
  await click('生成剧本与分镜');
  const [[action,{group,choice,option}]]=calls;
  assert.equal(action,'storyboard');
  assert.equal(group,1);assert.equal(choice,0);
  for(const [key,value] of Object.entries(edits))assert.equal(option[key],value);
  assert.equal(w.groups[1].options[0].title,'云朵');
});

test('changing a group selects its own recommendation and regenerates against its original research',async t=>{
  const {button,click,change,calls}=await openPage(t,Directions);
  await click(/山谷/);
  assert.equal(button(/山谷/).getAttribute('aria-pressed'),'true');
  await click('重新生成');
  change('历史方案','0');
  assert.equal(button(/水池/).getAttribute('aria-pressed'),'true');
  await click('重新生成');
  assert.deepEqual(calls,[
    ['directions',{summary:research.summary,seconds:18,selected:[1]}],
    ['directions',{summary:originalResearch.summary,seconds:21,selected:[0,1]}],
  ]);
});

test('board validates shot duration, keeps dialogue and offset edits, and locks without generating',async t=>{
  const file={id:'clip',name:'影片.mp4',type:'video/mp4',number:null};
  const legacy=shots.map((s,i)=>i===0?{...s,method:'source'}:s);
  const {button,click,view,change,calls,navigation}=await openPage(t,Board,{brief:{...brief,files:[file]},board:{looks,shots:legacy}});
  assert.ok(view.getByText('3 个镜头 · 18 秒'));
  assert.ok(view.getByText(/当前沿用.*影片\.mp4/));
  assert.deepEqual(within(view.getByLabelText('制作方式')).getAllByRole('option').map(o=>o.value),['h3','happywan','seedance']);
  assert.equal(view.getByLabelText('制作方式').value,'');
  for(const n of [0,2.5,16]){
    change('时长（秒）',String(n));
    assert.ok(button('保存分镜').disabled);
  }
  change('时长（秒）','8');
  change('台词与声音','再听听清晨的雨。');
  change('素材起点（秒）','-1');
  assert.ok(button('保存分镜').disabled);
  change('素材起点（秒）','1.5');
  change('制作方式','seedance');
  await click('恢复本地制作方式');
  assert.equal(view.getByLabelText('素材起点（秒）').value,'1.5');
  await click('锁定镜头');
  assert.ok(view.getByLabelText('画面与动作').matches(':disabled'));
  assert.ok(view.getByText('3 个镜头 · 20 秒'));
  await click(/黄昏/);
  assert.ok(!view.getByLabelText('画面与动作').matches(':disabled'));
  change('画面与动作','低角度镜头接近屋顶');
  await click('保存分镜');
  const revised=[{...shots[0],seconds:8,method:'source',offset:1.5,dialogue:'再听听清晨的雨。',locked:true},
    {...shots[1],prompt:'低角度镜头接近屋顶'},shots[2]];
  assert.deepEqual(calls,[['saveBoard',{shots:revised}]]);
  await click('上一步');
  assert.deepEqual(navigation,['directions']);
});

test('board requests only missing look images',async t=>{
  const {click,calls}=await openPage(t,Board,{board:{looks:{...looks,scene:{...looks.scene,image:null}},shots}});
  await click('生成 1 张定妆图');
  assert.deepEqual(calls,[['looks',{shots,allowGeneration:true}]]);
});

test('render step reports only unrendered H3 work and preserves existing still images',async t=>{
  const renderShots=[{...shots[0],media:'previous'},{...shots[1],method:'still'},shots[2]];
  const {click,calls,view,navigation}=await openPage(t,Board,{board:{looks,shots:renderShots}},{shoot:true});
  assert.ok(view.getByLabelText('画面与动作').disabled);
  await click('生成 1 个镜头');
  assert.deepEqual(calls,[['render',{shots:renderShots,allowGeneration:true}]]);
  await click('上一步');
  assert.deepEqual(navigation,['looks']);
});

test('board without characters prompts for a fresh keyframe after changing the corresponding shot',async t=>{
  const {view,change,click,calls}=await openPage(t,Board,{board:{looks:frames,shots}});
  assert.deepEqual(within(view.getByLabelText('制作方式')).getAllByRole('option').map(o=>o.value),['h3','happywan','seedance']);
  change('画面与动作','开场图是已指定的参考图');
  assert.ok(view.getByRole('button',{name:'确认分镜，查看参考图'}));
  await click(/黄昏/);
  change('画面与动作','用慢镜头描绘水面波纹');
  await click('生成 1 张关键帧');
  assert.equal(calls[0][0],'looks');
  assert.equal(calls[0][1].shots[1].prompt,'用慢镜头描绘水面波纹');
});

test('new shots list just three video models even with a main clip and save Seedance duration without cloud authorization',async t=>{
  const file={id:'clip',name:'影片.mp4',type:'video/mp4',number:null};
  const {change,view,click,calls}=await openPage(t,Board,{brief:{...brief,files:[file],quality:1080,ratio:'16:9'}});
  const method=view.getByLabelText('制作方式');
  assert.equal(method.value,'h3');
  assert.deepEqual(Array.from(method.options,o=>o.textContent),['MiniMax H3','HappyWan · 阿里云百炼','Seedance']);
  assert.doesNotMatch(view.container.textContent,/图形动画|静帧|已有素材|影片\.mp4/);
  change('制作方式','seedance');
  change('时长（秒）','2');
  assert.ok(view.getByText(/火山方舟 Seedance 2.5.*16:9.*1080p.*4–15 秒/));
  fireEvent.click(view.getByText(/拍摄安排/));
  assert.equal(view.getByLabelText('拍摄秒数').value,'4');
  change('拍摄秒数','9');
  await click('保存分镜');
  assert.deepEqual(calls,[['saveBoard',{shots:[{...shots[0],method:'seedance',seconds:2,generationSeconds:9},...shots.slice(1)]}]]);
});

test('legacy local methods never turn into a model implicitly and an unsaved switch can be undone',async t=>{
  const local=shots.map((s,i)=>({...s,method:i?'still':'motion'}));
  const {view,change,click,calls}=await openPage(t,Board,{board:{looks,shots:local}},{shoot:true});
  assert.ok(view.getByText(/当前沿用原项目/));
  assert.equal(view.queryByRole('button',{name:/生成 .* 个镜头/}),null);
  change('制作方式','seedance');
  await click('生成 1 个镜头');
  await click('取消');
  await click('恢复本地制作方式');
  assert.deepEqual(calls,[]);
  await click('进入项目对话');
  assert.deepEqual(calls,[['render',{shots:local,allowGeneration:true}]]);
});

test('mixed render confirms providers and excludes completed shots from the Spark estimate',async t=>{
  const mixed=[{...shots[0],method:'seedance',seconds:2},{...shots[1],method:'happywan'},shots[2],{...shots[2],method:'seedance',media:'previous'}];
  const {view,click,calls}=await openPage(t,Board,{board:{looks,shots:mixed},timings:[{method:'h3',inference:20}]},{shoot:true});
  assert.ok(view.getByText(/本地 Spark.*预计推理 20 秒/));
  await click('生成 3 个镜头');
  const modal=within(view.getByRole('dialog'));
  assert.ok(modal.getByText(/1 个 Seedance 2.5.*火山方舟.*计费/));
  assert.ok(modal.getByText(/1 个 HappyWan.*阿里云百炼.*计费/));
  assert.ok(modal.getByText(/另有 1 个镜头使用本地 Spark/));
  assert.equal(calls.length,0);
  await click('确认并生成',modal);
  assert.deepEqual(calls,[['render',{shots:mixed,allowGeneration:true,allowCloud:true,allowSeedance:true}]]);
});

test('switching an existing clip to Seedance resets its trim and saving for frames does not authorize video generation',async t=>{
  const file={name:'片段.mp4',number:null,type:'video/mp4'};
  const source={...shots[0],method:'source',offset:7};
  const {change,click,calls,button}=await openPage(t,Board,{stage:'shots',brief:{...brief,files:[file]},board:{looks,shots:[source]}},{shoot:true});
  change('制作方式','seedance');
  assert.ok(button('Spark 生成 1 张首帧').disabled);
  await click('保存镜头设置');
  assert.deepEqual(calls,[['saveForFrames',{shots:[{...source,method:'seedance',offset:0}]}]]);
});

for(const [method,flag] of [['seedance','allowSeedance'],['happywan','allowCloud']]){
  test(method+' render confirms only the changed cloud shot and retains its first frame',async t=>{
    const current=[{...shots[0],method,media:'previous',keyframe:{image:'pool',locked:true}},
      {...shots[1],method:method==='seedance'?'happywan':'seedance',media:'previous'}];
    const {view,click,calls,change}=await openPage(t,Board,{board:{looks,shots:current}},{shoot:true});
    change('台词与声音','雨落下了。');
    await click('生成 1 个镜头');
    assert.ok(view.getByRole('dialog',{name:method==='seedance'?'确认使用 Seedance':'确认使用 HappyWan'}));
    assert.equal(calls.length,0);
    await click('确认并生成');
    assert.deepEqual(calls,[['render',{shots:[{...current[0],dialogue:'雨落下了。'},current[1]],allowGeneration:true,[flag]:true}]]);
  });
}

test('Seedance frames can be generated and uploaded with the same actions as H3',async t=>{
  const mixed=[{...shots[0],method:'seedance'},{...shots[1],method:'happywan'},shots[2]];
  const {view,click,calls}=await openPage(t,Board,{stage:'shots',board:{looks,shots:mixed}},{shoot:true});
  assert.ok(view.getByText(/Seedance.*首帧画幅.*9:16/));
  await click('Spark 生成 2 张首帧');
  assert.deepEqual(calls,[['frames',{indices:[0,2],allowGeneration:true}]]);
  await click(/设定首帧.*清晨/);
  const modal=view.getByRole('dialog');
  const file=new window.File(['png'],'frame.png',{type:'image/png'});
  fireEvent.change(modal.querySelector('input[type=file]'),{target:{files:[file]}});
  assert.deepEqual(calls[1],['frameUpload',{index:0},file]);
});

test('looks distinguish uploaded and generated art, both can be replaced, with no scene switch',async t=>{
  const {view,calls,reads,click,change}=await openPage(t,Looks);
  const cards=view.getAllByRole('article');
  assert.equal(cards.length,2);
  assert.ok(within(cards[0]).getByText('用户上传 · 图1'));
  assert.ok(within(cards[1]).getByText('AI 生成'));
  assert.ok(view.getByRole('heading',{name:'场景'}));
  assert.equal(view.queryByText(/场景与光线|可选|固定场景/),null);
  assert.equal(view.queryByRole('checkbox'),null);
  assert.equal(view.queryByRole('switch',{name:/场景/}),null);
  assert.equal(view.getByRole('switch',{name:'自动视觉审阅'}).getAttribute('aria-checked'),'false');
  assert.deepEqual(reads.map(({name,projectId,id})=>[name,projectId,id]),[
    ['short-video-media',base.projectId,'portrait'],['short-video-media',base.projectId,'rooftop'],
  ]);
  assert.equal(calls.length,0);
  change('场景描述','雾气笼罩的屋顶');
  const modified={...metadata,scene:{...metadata.scene,description:'雾气笼罩的屋顶'}};
  for(const [index,key] of ['role0','scene'].entries()){
    const input=cards[index].querySelector('input[type="file"]');
    assert.ok(within(cards[index]).getByRole('button',{name:'上传替换'}));
    assert.ok(input.accept.includes('image/png'));
    const file=new File(['fixture'],key+'.png',{type:'image/png'});
    fireEvent.change(input,{target:{files:[file]}});
    assert.equal(calls[index][0],'replace');
    assert.deepEqual(calls[index][1],{key,looks:modified});
    assert.equal(calls[index][2],file);
  }
  await click('确认定妆');
  assert.deepEqual(calls[2],['confirm',{looks:modified}]);
});

test('requests for hair edits retain free text, replace preset hints, and send exactly one generation request',async t=>{
  const {click,change,dialog,calls,w}=await openPage(t,Looks);
  await click('小蓝 · 重新生成');
  const prompt=dialog();
  assert.equal(prompt.getByRole('img',{name:'小蓝'}).getAttribute('src'),'/preview/portrait');
  assert.ok(prompt.getByText('用户上传 · 图1'));
  change('修改要求','只变发型，保留脸部特征。',prompt);
  await click('换高马尾',prompt);
  await click('换短发',prompt);
  const request=prompt.getByLabelText('修改要求').value;
  assert.match(request,/只变发型，保留脸部特征/);
  assert.match(request,/齐耳短发/);
  assert.doesNotMatch(request,/高马尾/);
  assert.equal(calls.length,0);
  await click('生成预览',prompt);
  assert.deepEqual(calls,[['regenerate',{key:'role0',request,looks:metadata,allowGeneration:true}]]);
  assert.equal(w.board.looks.role0.image,'portrait');
});

test('scene edits open from the enlarged art and use scene-specific suggestions',async t=>{
  const {click,dialog,calls}=await openPage(t,Looks);
  await click('查看场景大图');
  assert.equal(dialog().getByRole('img',{name:'场景'}).getAttribute('src'),'/preview/rooftop');
  await click('重新生成',dialog());
  await click('调整光线',dialog());
  const request=dialog().getByLabelText('修改要求').value;
  assert.match(request,/清晨/);
  await click('生成预览',dialog());
  assert.deepEqual(calls,[['regenerate',{key:'scene',request,looks:metadata,allowGeneration:true}]]);
});

const candidate={key:'role0',image:'candidate',request:'给小蓝换高马尾'};
test('preview compares distinct source labels and image URLs, then explicitly accepts the candidate',async t=>{
  const {dialog,click,calls,w}=await openPage(t,Looks,{candidate});
  const preview=dialog();
  assert.ok(preview.getByRole('heading',{name:'小蓝 · 对比预览'}));
  assert.equal(preview.getByRole('img',{name:'当前图'}).getAttribute('src'),'/preview/portrait');
  assert.equal(preview.getByRole('img',{name:'候选图'}).getAttribute('src'),'/preview/candidate');
  assert.ok(preview.getByText('用户上传 · 图1'));
  assert.ok(preview.getByText('AI 生成'));
  assert.ok(preview.getByText(/给小蓝换高马尾/));
  assert.equal(calls.length,0);
  await click('使用新图',preview);
  assert.deepEqual(calls,[['accept',{image:candidate.image}]]);
  assert.equal(w.board.looks.role0.image,'portrait');
});

test('editing a candidate request and cancelling returns to the existing comparison; retry uses the saved request',async t=>{
  const {dialog,click,change,calls}=await openPage(t,Looks,{candidate});
  await click('编辑要求',dialog());
  assert.equal(dialog().getByLabelText('修改要求').value,candidate.request);
  change('修改要求','取消这条修改',dialog());
  await click('取消',dialog());
  assert.ok(dialog().getByRole('img',{name:'候选图'}));
  assert.equal(calls.length,0);
  await click('再生成一张',dialog());
  assert.deepEqual(calls,[['regenerate',{key:'role0',request:candidate.request,looks:metadata,allowGeneration:true}]]);
});

test('cancelling a comparison discards only the pending art and preserves prior versions',async t=>{
  const old={...looks,role0:{...looks.role0,history:[{image:'previous'}]}};
  const {dialog,click,calls,w}=await openPage(t,Looks,{board:{looks:old,shots},candidate});
  await click('取消',dialog());
  assert.deepEqual(calls,[['discard']]);
  assert.deepEqual(w.board.looks,old);
});

test('shots without characters use keyframes instead of role styling and allow independent regeneration',async t=>{
  const {view,dialog,click,calls}=await openPage(t,Looks,{board:{looks:frames,shots}});
  assert.equal(view.queryByRole('heading',{name:/角色|场景/}),null);
  assert.equal(view.queryByLabelText('角色名'),null);
  assert.equal(view.getAllByLabelText('关键帧描述').length,3);
  assert.ok(view.getByText('开场 · 镜头 1'));
  assert.ok(view.getByText('主体 · 镜头 2'));
  assert.ok(view.getByText('收尾 · 镜头 3'));
  assert.ok(view.getByText('用户上传 · 图2'));
  assert.equal(view.getAllByText('AI 生成').length,2);
  await click('主体 · 重新生成');
  await click('拉近画面',dialog());
  const request=dialog().getByLabelText('修改要求').value;
  assert.match(request,/拉近主体/);
  await click('生成预览',dialog());
  assert.equal(calls[0][0],'regenerate');
  assert.equal(calls[0][1].key,'frame1');
  assert.equal(calls[0][1].request,request);
  assert.equal(calls[0][1].allowGeneration,true);
});

test('keyframes need descriptions and confirmation returns only editable metadata',async t=>{
  const {button,view,calls,click}=await openPage(t,Looks,{board:{looks:frames,shots}});
  assert.equal(button('确认关键帧').disabled,false);
  const description=view.getAllByLabelText('关键帧描述')[1];
  fireEvent.change(description,{target:{value:'   '}});
  assert.ok(button('确认关键帧').disabled);
  fireEvent.change(description,{target:{value:'向外扩散的涟漪'}});
  await click('确认关键帧');
  assert.equal(calls[0][0],'confirm');
  assert.deepEqual(calls[0][1].looks.frame1,{name:'主体',description:'向外扩散的涟漪'});
  assert.deepEqual(Object.keys(calls[0][1].looks),['frame0','frame1','frame2']);
});

test('restoring historical art targets the selected card and history position only',async t=>{
  const history=[{image:'previous'},{image:'candidate'}];
  const board={looks:{...looks,scene:{...looks.scene,history}},shots};
  const {view,calls}=await openPage(t,Looks,{board});
  const previous=view.getByText('历史图片 · 2');
  fireEvent.click(previous);
  const scene=within(view.getAllByRole('article')[1]);
  assert.equal(scene.getByRole('img',{name:'版本 2'}).getAttribute('src'),'/preview/candidate');
  fireEvent.click(scene.getAllByRole('button',{name:'恢复此图'})[1]);
  assert.deepEqual(calls,[['restoreImage',{key:'scene',index:1}]]);
});

test('board blocks submissions above the five-minute project limit and accepts exactly 300 seconds',async t=>{
  const longShots=Array.from({length:21},()=>({...shots[0],seconds:15}));
  longShots[1].seconds=2;
  const {button,change}=await openPage(t,Board,{board:{looks,shots:longShots}});
  assert.ok(button('保存分镜').disabled);
  assert.ok(button('确认分镜，查看参考图').disabled);
  change('时长（秒）','13');
  assert.equal(button('保存分镜').disabled,false);
  assert.equal(button('确认分镜，查看参考图').disabled,false);
});

test('video evidence reports the sampled scope and loads only requested project sheets',async t=>{
  const observation={status:'observed',message:'以可见字幕为准',duration:29.97,count:16,pages:2,sheets:['pool','ripple']};
  const videoNotes=[{id:'参考观察',text:'开场是慢动作',note:'画面可见'}];
  const {view,reads}=await openPage(t,Research,{brief:{...brief,url:'https://www.xiaohongshu.com/explore/1234'},
    research:{...research,observation},originalResearch:{...originalResearch,videoNotes}});
  assert.ok(view.getByText('已分析参考视频'));
  assert.ok(view.getByText(/视频时长 30 秒.*抽取 16 帧.*拼图 2 页.*仅分析画面/));
  assert.ok(view.getByText('开场是慢动作'));
  assert.equal(view.queryByRole('button',{name:'重试视频观察'}),null);
  assert.deepEqual(reads,[]);
  const details=view.getByText(/查看抽帧拼图/).closest('details');
  await act(async()=>{details.open=true;fireEvent(details,new window.Event('toggle'));});
  assert.deepEqual(reads,['pool','ripple'].map(id=>({name:'short-video-media',id,projectId:base.projectId})));
  assert.equal(view.getByRole('img',{name:'参考视频拼图 2'}).getAttribute('src'),'/preview/ripple');
});

test('blocked reference retries with the current edits and does not trigger directions',async t=>{
  const observation={status:'blocked',message:'需要登录后查看'};
  const {view,button,change,click,calls}=await openPage(t,Research,{groups:[],board:null,brief:{...brief,url:'https://www.xiaohongshu.com/explore/1234'},
    originalResearch:{...originalResearch,observation}});
  assert.ok(view.getByText('需要登录后查看'));
  change('调研结论与创作要求','');
  assert.ok(button('重试视频观察').disabled);
  change('调研结论与创作要求','保留我自己改的开场');
  change(/预计时长/,'27');
  fireEvent.click(view.getByLabelText('采用来源 1'));
  await click('重试视频观察');
  assert.deepEqual(calls,[['retryVideo',{summary:'保留我自己改的开场',seconds:27,selected:[1,0]}]]);
});

test('an older protected-player result remains retryable in the current Chrome after pairing',async t=>{
  const observation={status:'blocked',message:'播放器内容受保护，已停止观察。'};
  const {click,calls,view,reads}=await openPage(t,Research,{groups:[],board:null,
    brief:{...brief,url:'https://www.xiaohongshu.com/explore/1234'},research:{...research,observation}},
    {});
  assert.ok(view.getByText(/播放器内容受保护/));
  assert.ok(view.getByText(/保留当前调研文字.*当前 Chrome 的新标签页/));
  assert.doesNotMatch(view.container.textContent,/独立的 Chrome 窗口/);
  assert.deepEqual(reads,[{name:'browser-access',action:'status',site:'www.xiaohongshu.com'}]);
  await click('重试视频观察');
  assert.deepEqual(calls,[['retryVideo',{summary:research.summary,seconds:18,selected:[1]}]]);
});

test('observation rechecks access before retry and keeps the edited draft after a revocation',async t=>{
  let state='ready';
  const {click,change,calls,view,button,reads}=await openPage(t,Research,{groups:[],board:null,
    brief:{...brief,url:'https://xhslink.com/a/test?xsec_token=private'}},
    {},body=>{
      if(body.action==='connect')state='ready';
      return {read:true,search:false,site:body.site,state};
    });
  change('调研结论与创作要求','只借鉴运镜');
  state='denied';
  await click('用浏览器查看视频');
  assert.equal(calls.length,0);
  assert.ok(button('用浏览器查看视频').disabled);
  await click('重新授权');
  assert.equal(calls.length,0);
  await click('用浏览器查看视频');
  assert.equal(view.getByLabelText('调研结论与创作要求').value,'只借鉴运镜');
  assert.deepEqual(calls,[['retryVideo',{summary:'只借鉴运镜',seconds:18,selected:[1]}]]);
  assert.deepEqual(reads,['status','status','connect','status'].map(action=>({name:'browser-access',action,site:'xhslink.com'})));
});

test('article-only legacy research never prompts for Chrome or starts a video retry',async t=>{
  const {view,reads}=await openPage(t,Research,{groups:[],board:null,brief:{...brief,url:'https://example.test/video'}});
  assert.equal(view.queryByRole('button',{name:'用浏览器查看视频'}),null);
  assert.deepEqual(reads,[]);
});

test('saved observation sheets bypass Chrome checks when vision retries',async t=>{
  const observation={status:'failed',message:'视觉分析未完成',sheets:['pool']};
  const {click,calls,view,reads}=await openPage(t,Research,{groups:[],board:null,
    brief:{...brief,url:'https://www.xiaohongshu.com/explore/1234'},research:{...research,observation}});
  assert.ok(view.getByText(/复用已保存的拼图/));
  assert.deepEqual(reads,[]);
  assert.doesNotMatch(view.container.textContent,/配对|Chrome/);
  await click('重试视频观察');
  assert.deepEqual(calls,[['retryVideo',{summary:research.summary,seconds:18,selected:[1]}]]);
});

test('legacy text-only research can request a browser observation',async t=>{
  const {click,calls}=await openPage(t,Research,{groups:[],board:null,brief:{...brief,url:'https://www.xiaohongshu.com/explore/1234'}});
  await click('用浏览器查看视频');
  assert.deepEqual(calls,[['retryVideo',{summary:research.summary,seconds:18,selected:[1]}]]);
});

test('an inaccessible link without any text can retry in-place with optional requirements',async t=>{
  const waiting={...research,summary:'',needsVideo:true,sources:[],observation:{status:'blocked',message:'未能读取'}};
  const {button,click,calls,change,view}=await openPage(t,Research,{research:waiting,originalResearch:waiting,
    groups:[],board:null,brief:{...brief,url:'https://www.xiaohongshu.com/explore/1234'}});
  assert.equal(view.queryByRole('button',{name:'生成创意方向'}),null);
  assert.ok(!button('重试视频观察').disabled);
  change('补充创作要求','只参考运镜');
  await click('重试视频观察');
  assert.deepEqual(calls,[['retryVideo',{summary:'只参考运镜',seconds:18,selected:[]}]]);
});
test('existing direction groups protect later work from browser retries',async t=>{
  const {view}=await openPage(t,Research,{brief:{...brief,url:'https://www.xiaohongshu.com/explore/1234'},
    research:{...research,observation:{status:'failed',message:'浏览器未启动'}}});
  assert.ok(view.getByText('浏览器未启动'));
  assert.equal(view.queryByRole('button',{name:'重试视频观察'}),null);
});

test('refresh uses the edited brief and duration, retaining video analysis and exposing the search decisions',async t=>{
  const enriched=[1,2,3,4].map((n,i)=>({...source(n),reason:'依据 '+n,credibility:['high','medium','low','uncertain'][i]}));
  const searchPlan={subject:'雨从哪里来',questions:['水汽从哪里来？','云如何形成？'],queries:['降水 水汽','降水 成云']};
  const {view,click,button,change,calls,reads}=await openPage(t,Research,{groups:[],board:null,
    originalResearch:{...originalResearch,sources:enriched},
    research:{...research,searchPlan,videoNotes:[{id:'视频',text:'开场慢动作'}]}});
  assert.ok(view.getByText(/当前策划模型.*按需联网搜索和补查.*最多 4 组查询.*保留已有视频理解.*无需重新取帧/));
  const details=view.getByText('搜索方向').closest('details');
  assert.equal(details.open,false);
  fireEvent.click(view.getByText('搜索方向'));
  assert.equal(details.open,true);
  assert.match(details.textContent,/雨从哪里来/);
  for(const line of [...searchPlan.questions,...searchPlan.queries])assert.ok(within(details).getByText(line));
  for(const level of ['较高','中等','较低'])assert.ok(view.getByText('可信度'+level));
  assert.equal(view.getAllByText('入选理由').length,4);
  assert.equal(view.getAllByText(/可信度/).length,3);
  assert.doesNotMatch(view.container.textContent,/uncertain/);
  assert.equal(reads.length+calls.length,0);
  fireEvent.click(view.getByLabelText('采用来源 1'));
  change('调研结论与创作要求','   ');
  assert.ok(button('重新调研').disabled);
  change('调研结论与创作要求','只调研成云过程，保留开场');
  for(const n of [0,301,4.5]){
    change(/预计时长/,String(n));
    assert.ok(button('重新调研').disabled);
  }
  change(/预计时长/,'25');
  await click('重新调研');
  assert.deepEqual(calls,[['refreshResearch',{summary:'只调研成云过程，保留开场',seconds:25}]]);
  assert.deepEqual(reads,[]);
});

test('completed research preserves the task list and limitations separately from search directions',async t=>{
  const searchPlan={subject:'雨',queries:['水循环']};
  const researchPlan={tasks:[
    {id:'a',kind:'video',title:'分析参考片',status:'reused',detail:'沿用首次观察的拼图'},
    {id:'b',kind:'search',title:'补查雨滴大小',status:'done'},
    {id:'c',kind:'synthesis',title:'整理调研结论',status:'done'},
  ],conclusion:'用雨滴变化呈现水循环。',gaps:['局地数据缺失','年份待确认']};
  const {view,calls,reads}=await openPage(t,Research,{research:{...research,searchPlan,researchPlan}});
  const summary=view.getByText('调研清单').closest('summary');
  assert.equal(summary.parentElement.open,false);
  assert.match(summary.textContent,/已处理 3 \/ 3 项.*复用 1 项.*2 项待核实/);
  fireEvent.click(summary);
  const tasks=within(view.getByRole('list',{name:'调研任务'}));
  assert.ok(tasks.getByText('沿用首次观察的拼图'));
  assert.ok(tasks.getByText('补查雨滴大小'));
  assert.ok(view.getByText(researchPlan.conclusion));
  assert.ok(view.getByText(/局地数据缺失.*年份待确认/));
  assert.equal(view.getByText('搜索方向').closest('details').open,false);
  assert.equal(view.queryByRole('progressbar'),null);
  assert.equal(calls.length+reads.length,0);
});

test('saved task history is still available without web sources or a refresh action',async t=>{
  const empty={...research,sources:[]};
  const researchPlan={tasks:[{id:'local',kind:'material',title:'整理本地资料',status:'done'}]};
  const {view}=await openPage(t,Research,{research:empty,originalResearch:{...empty,researchPlan}});
  fireEvent.click(view.getByText('调研清单'));
  assert.ok(view.getByText('整理本地资料'));
  assert.equal(view.queryByRole('button',{name:'重新调研'}),null);
});

test('an older project without any sources still offers topic research and no unsupported directions',async t=>{
  const empty={...research,sources:[],summary:'',needsVideo:true};
  const {view,button,click,calls,change}=await openPage(t,Research,{groups:[],board:null,research:empty,originalResearch:empty});
  assert.ok(view.getByText('暂无调研资料。'));
  assert.equal(view.queryByText('搜索方向'),null);
  assert.equal(view.queryByText('调研清单'),null);
  assert.equal(view.queryByRole('button',{name:'生成创意方向'}),null);
  assert.ok(button('重新调研').disabled);
  change('补充创作要求','我想了解雨的形成');
  await click('重新调研');
  assert.deepEqual(calls,[['refreshResearch',{summary:'我想了解雨的形成',seconds:18}]]);
});

test('confirmed directions and boards do not expose refresh and legacy sources need no new metadata',async t=>{
  const {view}=await openPage(t,Research,{board:null});
  assert.equal(view.queryByRole('button',{name:'重新调研'}),null);
  assert.equal(view.queryByText(/可信度|入选理由|搜索方向/),null);
  assert.ok(view.getByRole('button',{name:'查看已有方向'}));
});

test('a local-only project requires a public subject and never substitutes a private summary',async t=>{
  const {view,button,change,click,calls}=await openPage(t,Research,{groups:[],board:null,brief:{...brief,topic:'',url:''}});
  assert.equal(view.getByLabelText('公开搜索主题').value,'');
  assert.ok(button('重新调研').disabled);
  change('公开搜索主题',' 水循环 ');
  await click('重新调研');
  assert.deepEqual(calls,[['refreshResearch',{summary:research.summary,seconds:research.seconds,subject:'水循环'}]]);
});

test('the storyboard separates camera, speech and sound from timed post text, keeps raw legacy wording and leaves generation unapproved',async t=>{
  const legacy={...shots[0],prompt:'窗上雨滴。运镜：缓慢推近。教学字幕“带伞出门”。标题“听雨”。'};
  const {view,click,change,calls,dialog}=await openPage(t,Board,{board:{looks,shots:[legacy]}});
  assert.equal(view.getByLabelText('画面与动作').value,'窗上雨滴');
  assert.equal(view.getByLabelText('运镜').value,'缓慢推近');
  assert.ok(view.getByText(legacy.prompt));
  change('运镜','向右平移');
  change('声音','屋檐滴水');
  change('旁白','窗外飘着小雨。');
  change('台词与声音','你听见了吗？');
  await click('编辑本镜字幕与标题');
  const box=dialog();
  await click('教学字幕',box);
  const line='教学字幕 · 镜头 1 · 第 1 条';
  assert.equal(box.getByLabelText(line).value,'带伞出门');
  await click(line+' 开关',box);
  change(line+' 开始','1.5',box);
  change(line+' 结束','4',box);
  change(line+' 位置','top',box);
  await click('应用到分镜',box);
  await click('保存分镜');
  assert.equal(calls.length,1);
  const [[name,body]]=calls,row=body.shots[0];
  assert.equal(name,'saveBoard');
  assert.equal(body.allowGeneration,undefined);
  assert.equal(row.prompt,legacy.prompt);
  assert.equal(row.camera,'向右平移');
  assert.equal(row.sound,'屋檐滴水');
  assert.equal(row.narration,'窗外飘着小雨。');
  assert.equal(row.dialogue,'你听见了吗？');
  assert.deepEqual(row.overlays.find(r=>r.kind==='teaching'),
    {kind:'teaching',text:'带伞出门',enabled:true,start:1.5,end:4,position:'top'});
  assert.equal(row.overlays.find(r=>r.kind==='title').enabled,false);
});

test('board: invalid shot duration blocks the subtitle editor even for an empty overlay array',async t=>{
  const {click,button,view,change,calls}=await openPage(t,Board,{board:{looks,shots:[{...shots[0],overlays:[]}]}});
  const edit='编辑本镜字幕与标题';
  for(const value of ['','1.5','0','16']){
    change('时长（秒）',value);
    assert.ok(button(edit).disabled);
    assert.ok(button('保存分镜').disabled);
    assert.match(view.getByRole('alert').textContent,/镜头 1.*1–15.*整数/);
    await click(edit);
    assert.equal(view.queryByRole('dialog'),null);
  }
  change('时长（秒）','1');
  assert.equal(view.queryByRole('alert'),null);
  await click(edit);
  assert.ok(view.getByRole('dialog',{name:'镜头 1 · 后期文字'}));
  assert.deepEqual(calls,[]);
});

test('board: a valid shortened shot still opens the editor to correct overlong captions',async t=>{
  const cue={kind:'teaching',text:'少量补入第三份',start:1,end:5,enabled:true,position:'top'};
  const {click,button,dialog,change,calls}=await openPage(t,Board,{board:{looks,shots:[{...shots[0],overlays:[cue]}]}});
  change('时长（秒）','2');
  assert.ok(button('保存分镜').disabled);
  await click('编辑本镜字幕与标题');
  const modal=dialog();
  assert.ok(button('应用到分镜',modal).disabled);
  await click('教学字幕',modal);
  const field='教学字幕 · 镜头 1 · 第 1 条 结束';
  assert.equal(modal.getByLabelText(field).value,'5');
  change(field,'2',modal);
  await click('应用到分镜',modal);
  await click('保存分镜');
  assert.deepEqual(calls,[['saveBoard',{shots:[{...shots[0],seconds:2,overlays:[{...cue,end:2}]}]}]]);
});

const lockedBoard={looks,shots:[3,2,3,3,2,3,3,3,2,2,2,2].map((seconds,i)=>({
  ...shots[0],title:'镜头'+(i+1),seconds,...([3,8].includes(i)?{
    keyframe:{image:i===3?'pool':'cloud',locked:true,textStatus:'suspect'},
  }:{media:'previous'}),
}))};
test('locked legacy frames can be reviewed on their existing assets with one explicit consent',async t=>{
  const {view,click,calls,dialog}=await openPage(t,Board,{stage:'shots',board:lockedBoard},{shoot:true});
  assert.ok(!view.queryByText(/疑似有字，请更换/));
  assert.equal(view.getAllByText('旧检测待复核').length,2);
  await click(/4 · 镜头4/);
  assert.ok(dialog().getByRole('button',{name:'Spark 生成 1 张'}).disabled);
  await click('AI 重新审阅',dialog());
  assert.ok(dialog().getByText(/定妆参考或原版对比.*云端.*计费/));
  assert.deepEqual(calls,[]);
  await click('同意并审阅',dialog());
  assert.deepEqual(calls,[['visualReview',{targets:[{kind:'frame',index:3,image:'pool'}],allowAnalysis:true}]]);
  assert.ok(lockedBoard.shots[3].keyframe.locked);
});

test('manual bulk acceptance does not send images for review or generate, and respects unselected frames',async t=>{
  const {view,click,calls}=await openPage(t,Board,{stage:'shots',board:lockedBoard},{shoot:true});
  await click('批量确认可用');
  fireEvent.click(view.getByLabelText('第 4 镜首帧'));
  assert.deepEqual(calls,[]);
  await click('我已核对，确认可用（1 项）');
  assert.deepEqual(calls,[['acceptVisual',{targets:[{kind:'frame',index:8,image:'cloud'}],confirmed:true}]]);
  await click('批量审阅首帧');
  await click('同意并审阅（2 项）');
  assert.deepEqual(calls[1],['visualReview',{targets:[{kind:'frame',index:3,image:'pool'},{kind:'frame',index:8,image:'cloud'}],allowAnalysis:true}]);
});

test('frame suggestions open a draft only, previous local flag cannot overwrite AI or human verdicts',async t=>{
  const board=structuredClone(lockedBoard);
  Object.assign(board.shots[3].keyframe,{locked:false,visualReview:{status:'failed',reason:'角落有标题',suggestion:'移除角落标题，保留实物字样。'}});
  board.shots[8].keyframe.visualReview={status:'accepted'};
  const {view,click,calls,dialog}=await openPage(t,Board,{stage:'shots',board},{shoot:true});
  assert.ok(view.getByText('已人工确认'));
  assert.ok(!view.queryByText('旧检测待复核'));
  await click(/4 · 镜头4/);
  await click('按建议修改',dialog());
  assert.equal(dialog().getByLabelText('调整要求').value,'移除角落标题，保留实物字样。');
  assert.deepEqual(calls,[]);
});

test('role and scene use their own review key; visual suggestions are editable before generation',async t=>{
  const role0={...looks.role0,visualReview:{status:'failed',reason:'发型不符',suggestion:'将发型改成马尾。',issues:['刘海遮眼']}};
  const scene={...looks.scene,visualReview:{status:'uncertain',reason:'审阅超时。'}};
  const {view,click,calls,dialog}=await openPage(t,Looks,{board:{looks:{role0,scene},shots}});
  const [person,room]=view.getAllByRole('article').map(v=>within(v));
  assert.ok(room.getByText('无法判断'));
  assert.ok(room.getByText('审阅超时。'));
  assert.ok(person.getByText('刘海遮眼'));
  await click('按建议修改',person);
  assert.equal(dialog().getByLabelText('修改要求').value,'将发型改成马尾。');
  await click('取消',dialog());
  assert.deepEqual(calls,[]);
  await click('AI 重新审阅',room);
  await click('同意并审阅',room);
  await click('确认可用',person);
  await click('我已核对，确认可用',person);
  assert.deepEqual(calls,[['visualReview',{targets:[{kind:'look',key:'scene',image:'rooftop'}],allowAnalysis:true}],
    ['acceptVisual',{targets:[{kind:'look',key:'role0',image:'portrait'}],confirmed:true}]]);
});

test('model unavailable keeps human approval open; a supported model is named before transmitting',async t=>{
  const {view,click,dialog,button,calls}=await openPage(t,Board,{stage:'shots',board:lockedBoard,visualModel:null},{shoot:true});
  assert.ok(view.getByRole('switch').disabled);
  assert.ok(button('批量审阅首帧').disabled);
  assert.ok(view.getByText(/未确认的首帧需手动审阅/));
  await click(/4 · 镜头4/);
  assert.ok(button('AI 重新审阅',dialog()).disabled);
  await click('确认可用',dialog());
  await click('我已核对，确认可用',dialog());
  assert.deepEqual(calls,[['acceptVisual',{confirmed:true,targets:[{kind:'frame',index:3,image:'pool'}]}]]);
});

test('batch model consent names the selected model and requires at least one target',async t=>{
  const {view,click,button,calls}=await openPage(t,Board,{stage:'shots',board:lockedBoard,visualModel:'mock-vision'},{shoot:true});
  await click('批量审阅首帧');
  assert.ok(view.getByText('本次审阅模型 · mock-vision'));
  for(const i of [4,9])fireEvent.click(view.getByLabelText('第 '+i+' 镜首帧'));
  assert.ok(button('同意并审阅（0 项）').disabled);
  assert.deepEqual(calls,[]);
});

test('text-only is explicit for stills, applies to selected targets only and cannot leak into manual approval',async t=>{
  const board=structuredClone(lockedBoard);
  board.shots[8].keyframe.visualReview={textOnly:true,status:'passed',reason:'没有叠字'};
  const {view,click,calls,dialog}=await openPage(t,Board,{stage:'shots',board},{shoot:true});
  const toggle='仅检查画面文字，不附定妆参考';
  assert.ok(view.getByText('文字检查通过'));
  await click('批量审阅首帧');
  assert.equal(view.getByLabelText(toggle).checked,false);
  fireEvent.click(view.getByLabelText(toggle));
  await click('同意并审阅（2 项）');
  const targets=[{kind:'frame',index:3,image:'pool'},{kind:'frame',index:8,image:'cloud'}];
  assert.deepEqual(calls,[['visualReview',{targets:targets.map(t=>({...t,textOnly:true})),allowAnalysis:true}]]);
  await click('批量确认可用');
  assert.ok(!view.queryByLabelText(toggle));
  await click('我已核对，确认可用（2 项）');
  assert.deepEqual(calls[1],['acceptVisual',{targets,confirmed:true}]);
  await click(/9 · 镜头9/);
  assert.ok(dialog().getByText('仅检查文字'));
  await click('AI 重新审阅',dialog());
  fireEvent.click(dialog().getByLabelText(toggle));
  await click('同意并审阅',dialog());
  assert.deepEqual(calls[2],['visualReview',{targets:[{...targets[1],textOnly:true}],allowAnalysis:true}]);
});

import test,{after,afterEach} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {build} from 'esbuild';

const root=resolve(import.meta.dirname,'../../..');
const require=createRequire(join(root,'engine/harness/packages/client/ui-primitives/package.json'));
const {JSDOM}=require('jsdom');
const dom=new JSDOM('<!doctype html><html><body></body></html>',{url:'http://localhost'});
Object.assign(globalThis,{window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true});
const {createElement:h}=require('react');
const {render,fireEvent,act,cleanup}=require('@testing-library/react');
const dir=mkdtempSync(join(tmpdir(),'nova-spark-quick-view-'));
afterEach(cleanup);
after(()=>{dom.window.close();rmSync(dir,{recursive:true,force:true});});
const bundle=await build({
  stdin:{contents:"export * from './web/spark-quick.jsx';export * from './web/spark-invite.jsx';export {api} from './web/workbench-data.mjs';",
    resolveDir:resolve(import.meta.dirname,'..')},
  bundle:true,write:false,platform:'node',format:'cjs',jsx:'automatic',loader:{'.css':'empty'},
  plugins:[{name:'shared-react',setup(builder){
    builder.onResolve({filter:/^react(?:\/.*)?$/},args=>({path:require.resolve(args.path),external:true}));
  }}],
});
const file=join(dir,'ui.cjs');
writeFileSync(file,bundle.outputFiles[0].text);
const {api,SparkQuick,SparkInvite}=require(file);
const models=['minimax-h3-image','minimax-h3-veda','ace-music-v1-flash'];
const titles=['图片','视频 · 4 秒','纯音乐 · 30 秒'];

test('all invitation profiles require their own host and sharing confirmation before activation',()=>{
  const code='ON6.spark.example.ts.net.'+'1'.repeat(32)+'.'+'2'.repeat(64);
  const calls=[];
  const view=render(h(SparkInvite,{clearError(){},activate:value=>calls.push(value)}));
  const edit=value=>fireEvent.change(view.getByLabelText('一次性邀请码'),{target:{value}});
  const submit=()=>fireEvent.click(view.getByRole('button',{name:'激活并连接'}));
  edit(code);
  assert.ok(view.getByText(/视频首帧和生成结果/));
  assert.ok(view.getByText(/7 天.*撤销访问/));
  assert.ok(view.getByText(/分别授权/));
  submit();
  fireEvent.click(view.getByRole('checkbox'));
  edit(code.slice(0,-1)+'3');
  submit();
  assert.deepEqual(calls,[]);
  fireEvent.click(view.getByRole('checkbox'));
  submit();
  assert.deepEqual(calls,[code.slice(0,-1)+'3']);
  assert.equal(view.getByLabelText('一次性邀请码').value,'');
});

async function quick(t,job){
  const calls=[];
  t.mock.method(api,'call',async(name,body)=>{
    assert.equal(name,'spark-quick');
    calls.push(body);
    return {binding:'test',job};
  });
  const page=(models,h3Image)=>h(SparkQuick,{models,h3Image,onBusy(){},daily:2});
  const view=render(page());
  const button=name=>view.queryByRole('button',{name});
  const click=name=>act(async()=>fireEvent.click(button(name)));
  await view.findByText(job?/暂未查到原任务/:/获取当前可用的模型/);
  return {view,button,click,calls,show:(...args)=>view.rerender(page(...args))};
}
test('quick controls expose only granted kinds, keep the draft during a permission change and require explicit reselection',async t=>{
  const {view,button,click,calls,show}=await quick(t);
  show([models[1]]);
  fireEvent.change(view.getByLabelText('创作提示词'),{target:{value:'草稿'}});
  for(let mask=1;mask<=7;mask++){
    const granted=models.filter((_,i)=>mask&(1<<i));
    show(granted,{create:['2048x2048']});
    for(const [i,title] of titles.entries()){
      assert.equal(!!button(title),granted.includes(models[i]));
      if(button(title))assert.equal(button(title).getAttribute('aria-pressed'),String(i===1));
    }
    assert.equal(button('开始生成').disabled,!granted.includes(models[1]));
    assert.equal(view.getByLabelText('创作提示词').value,'草稿');
  }
  show();
  assert.equal(button('开始生成'),null);
  show([models[0]]);
  assert.equal(button('图片'),null);
  assert.ok(view.getByText(/2048 × 2048/));
  show([models[0],models[2]],{create:['1024x1024']});
  assert.equal(button('图片'),null);
  assert.ok(view.getByText(/2048 × 2048/));
  assert.ok(view.getByText(/暂不可用.*保留提示词/));
  assert.deepEqual(calls,[{action:'state'}]);
  await click(titles[2]);
  await click('开始生成');
  assert.deepEqual(calls[1],{action:'start',kind:'music',binding:'test',prompt:'草稿'});
});

test('a missing receipt retains its read action but retry needs a verified matching grant and fresh consent',async t=>{
  const {view,button,calls,show}=await quick(t,{kind:'music',status:'missing',id:'test'});
  assert.ok(button('刷新进度'));
  assert.equal(button('按原编号重试'),null);
  show(models);
  fireEvent.click(view.getByRole('checkbox'));
  assert.equal(button('按原编号重试').disabled,false);
  show([models[0]]);
  assert.equal(button('按原编号重试'),null);
  show([models[2]]);
  assert.ok(button('按原编号重试').disabled);
  assert.deepEqual(calls,[{action:'state'}]);
});

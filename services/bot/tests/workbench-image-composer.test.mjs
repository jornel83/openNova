import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test, {after, afterEach} from 'node:test';
import {build} from 'esbuild';
import {CHAT_IMAGE_ACCEPT, CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_TOTAL_BYTES} from '../chat-image-spec.mjs';

const root=resolve(import.meta.dirname,'../../..');
const require=createRequire(join(root,'engine/harness/packages/client/ui-primitives/package.json'));
const {JSDOM}=require('jsdom');
const dom=new JSDOM('<!doctype html><html><body></body></html>',{url:'http://localhost'});
Object.assign(globalThis,{window:dom.window,document:dom.window.document,HTMLElement:dom.window.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true});
const React=require('react');
const {render,fireEvent,within,act,cleanup}=require('@testing-library/react');
const dir=mkdtempSync(join(tmpdir(),'nova-image-composer-'));
const bundle=await build({
  stdin:{contents:"export {WorkbenchComposer} from './services/bot/web/workbench-composer.jsx'; export {api} from './services/bot/web/workbench-data.mjs';",resolveDir:root},
  bundle:true, write:false,platform:'node',format:'cjs',jsx:'automatic',loader:{'.css':'empty'},
  plugins:[{name:'shared-react',setup(builder){
    builder.onResolve({filter:/^react(?:\/.*)?$/},args=>({path:require.resolve(args.path),external:true}));
  }}],
});
writeFileSync(join(dir,'composer.cjs'),bundle.outputFiles[0].text);
const {WorkbenchComposer,api}=require(join(dir,'composer.cjs'));
api.call=async()=>({providers:[]});
const previewUrls=new Set();
let urlId=0;
window.URL.createObjectURL=()=>{const url='blob:http://localhost/'+(++urlId);previewUrls.add(url);return url;};
window.URL.revokeObjectURL=url=>previewUrls.delete(url);
afterEach(()=>{cleanup();assert.equal(previewUrls.size,0);});
after(()=>{dom.window.close();rmSync(dir,{recursive:true,force:true});});

function Draft({send=()=>{},enable=true,disabled=false,pending=false,inputLocked=false,onStop,allowProjectFiles=false}){
  const [value,setValue]=React.useState(''),[images,setImages]=React.useState([]);
  return React.createElement(WorkbenchComposer,{value,onChange:setValue,pending,disabled,inputLocked,onStop,allowProjectFiles,
    images,onImagesChange:enable?setImages:null,onSubmit:text=>send({text,images})});
}
const photo=(name,type='image/png',size=1)=>{
  const file=new window.File(['a'],name,{type});
  Object.defineProperty(file,'size',{value:size});
  return file;
};

test('general picker, drop and audio preview use a separate budget from image references',async()=>{
  const sent=[],mib=1024*1024;
  const view=render(React.createElement(Draft,{allowProjectFiles:true,send:msg=>sent.push(msg)}));
  await act(async()=>{});
  const input=view.getByRole('textbox'),picker=view.getByLabelText('选择项目附件');
  let opened=false;
  picker.onclick=()=>{opened=true;};
  fireEvent.click(view.getByRole('button',{name:'添加附件'}));
  fireEvent.click(view.getByRole('menuitem',{name:'添加音频、视频或文档'}));
  assert.equal(opened,true);
  const audio=photo('原声.WAV','',200*mib),video=photo('录制.mp4','video/mp4',200*mib);
  const picture=photo('现场.png'),document=photo('分镜.pdf','application/pdf',20*mib);
  fireEvent.change(picker,{target:{files:[audio,video]}});
  assert.ok(previewUrls.has(view.getByLabelText('试听 原声.WAV').src));
  const drop=(...files)=>fireEvent.drop(input,{dataTransfer:{files}});
  drop(document,picture);
  assert.equal(view.getAllByRole('listitem').length,4);
  assert.equal(previewUrls.size,2);
  drop(photo('过大.csv','',20*mib+1),photo('过大.m4a','',200*mib+1),
    photo('过量.webm','',93*mib),photo('不支持.exe',''),photo('空文件.md','',0));
  const message=view.getByRole('alert').textContent;
  for(const hint of ['20 MB','200 MB','512 MB','格式不支持','空文件'])assert.ok(message.includes(hint),message);
  fireEvent.click(view.getByRole('button',{name:'移除 原声.WAV'}));
  assert.equal(previewUrls.size,1);
  fireEvent.click(view.getByRole('button',{name:'发送'}));
  assert.deepEqual(sent,[{text:'',images:[video,document,picture]}]);
  drop(...Array.from({length:9},(_,i)=>photo(i+'.txt','text/plain')));
  assert.match(view.getByRole('alert').textContent,/10 个文件/);
  assert.equal(view.getAllByRole('listitem').length,11);
});

test('a production lock keeps the draft and attachments intact without removing a foreground stop action',async()=>{
  const sent=[],stops=[];
  const page=(inputLocked=false,onStop)=>React.createElement(Draft,{inputLocked,onStop,send:msg=>sent.push(msg)});
  const view=render(page());
  await act(async()=>{});
  const input=view.getByRole('textbox'),picker=view.getByLabelText('选择参考图片');
  const original=photo('原图.png'),other=photo('追加.png');
  fireEvent.change(input,{target:{value:'未发送的要求'}});
  fireEvent.paste(input,{clipboardData:{files:[original]}});
  view.rerender(page(true));
  assert.equal(input.disabled,true);
  assert.equal(picker.disabled,true);
  for(const name of ['添加附件','移除 原图.png','发送'])assert.equal(view.getByRole('button',{name}).disabled,true);
  fireEvent.paste(input,{clipboardData:{files:[other]}});
  fireEvent.drop(input,{dataTransfer:{files:[other]}});
  fireEvent.change(picker,{target:{files:[other]}});
  fireEvent.keyDown(input,{key:'Enter'});
  fireEvent.keyDown(input,{key:'Enter',ctrlKey:true});
  fireEvent.keyDown(input,{key:'Enter',metaKey:true});
  fireEvent.click(view.getByRole('button',{name:'发送'}));
  assert.equal(view.queryByAltText('追加.png'),null);
  view.rerender(page(true,()=>stops.push(1)));
  fireEvent.click(view.getByRole('button',{name:'停止生成'}));
  assert.deepEqual(stops,[1]);
  view.rerender(page());
  assert.deepEqual(sent,[]);
  assert.equal(input.disabled,false);
  assert.equal(input.value,'未发送的要求');
  fireEvent.keyDown(input,{key:'Enter'});
  assert.deepEqual(sent,[{text:'未发送的要求',images:[original]}]);
});

test('project composer supports keyboard picker, ordered image-only messages and removal before sending',async()=>{
  const sent=[];
  const view=render(React.createElement(Draft,{send:msg=>sent.push(msg)}));
  await act(async()=>{});
  const add=view.getByRole('button',{name:'添加附件'}),picker=view.getByLabelText('选择参考图片');
  assert.equal(picker.accept,CHAT_IMAGE_ACCEPT);assert.ok(picker.multiple);
  fireEvent.keyDown(add,{key:'ArrowDown'});
  assert.equal(document.activeElement,view.getByRole('menuitem',{name:'添加图片'}));
  fireEvent.keyDown(document.activeElement,{key:'Escape'});
  assert.equal(view.queryByRole('menu'),null);assert.equal(document.activeElement,add);
  let opened=0;picker.onclick=()=>opened++;
  fireEvent.click(add);fireEvent.click(view.getByRole('menuitem',{name:'添加图片'}));
  assert.equal(opened,1);
  const send=view.getByRole('button',{name:'发送'}),text=view.getByRole('textbox',{name:'项目输入'});
  assert.equal(send.disabled,true);
  const first=photo('模板.png'),second=photo('镜头.webp','image/webp');
  fireEvent.change(picker,{target:{files:[first,second]}});
  assert.equal(document.activeElement,text);
  const list=view.getByRole('list',{name:'待发送参考图'});
  assert.deepEqual(within(list).getAllByRole('img').map(img=>img.alt),['模板.png','镜头.webp']);
  assert.equal(send.disabled,false);
  fireEvent.click(send);assert.deepEqual(sent,[{text:'',images:[first,second]}]);
  // The caller clears files only after the server accepts the message.
  assert.equal(within(list).getAllByRole('img').length,2);
  fireEvent.click(view.getByRole('button',{name:'移除 模板.png'}));
  fireEvent.change(text,{target:{value:'比较 S06 的光线'}});
  fireEvent.keyDown(text,{key:'Enter'});
  assert.deepEqual(sent.at(-1),{text:'比较 S06 的光线',images:[second]});
  assert.equal(previewUrls.size,1);
});

test('paste and drop respect image format and byte/count limits without intercepting pasted text',async()=>{
  const view=render(React.createElement(Draft));
  await act(async()=>{});
  const input=view.getByRole('textbox'),picker=view.getByLabelText('选择参考图片');
  assert.equal(fireEvent.paste(input,{clipboardData:{files:[],getData:()=> '文字'}}),true);
  const first=photo('样片.jpg','image/jpeg',CHAT_IMAGE_MAX_BYTES);
  fireEvent.paste(input,{clipboardData:{files:[first]}});
  assert.ok(view.getByAltText('样片.jpg'));
  fireEvent.change(picker,{target:{files:[photo('超限.png','image/png',CHAT_IMAGE_MAX_BYTES+1)]}});
  assert.match(view.getByRole('alert').textContent,/单张/);
  fireEvent.drop(input,{dataTransfer:{files:[photo('超总量.png','image/png',CHAT_IMAGE_TOTAL_BYTES-CHAT_IMAGE_MAX_BYTES+1)]}});
  assert.match(view.getByRole('alert').textContent,/总大小/);
  fireEvent.drop(input,{dataTransfer:{files:[photo('文件.svg','image/svg+xml')]}});
  assert.match(view.getByRole('alert').textContent,/格式不支持/);
  fireEvent.drop(input,{dataTransfer:{files:['2','3','4','5'].map(name=>photo(name+'.png'))}});
  assert.equal(view.getAllByRole('img').length,4);assert.match(view.getByRole('alert').textContent,/最多/);
});

test('attachments remain scoped to the project composer and cannot mutate while a send is in flight',async()=>{
  const view=render(React.createElement(Draft,{enable:false}));
  await act(async()=>{});
  assert.equal(view.queryByRole('button',{name:'添加附件'}),null);
  fireEvent.paste(view.getByRole('textbox'),{clipboardData:{files:[photo('不应添加.png')]}});
  assert.equal(view.queryByRole('img'),null);
  view.rerender(React.createElement(Draft,{enable:true}));
  fireEvent.drop(view.getByRole('textbox'),{dataTransfer:{files:[photo('参考.png')]}});
  view.rerender(React.createElement(Draft,{disabled:true,pending:true}));
  assert.equal(view.getByRole('button',{name:'移除 参考.png'}).disabled,true);
  assert.equal(view.getByRole('button',{name:'发送'}).disabled,true);
  fireEvent.drop(view.getByRole('textbox'),{dataTransfer:{files:[photo('另一版.png')]}});
  assert.equal(view.queryByAltText('另一版.png'),null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectWorkPage,cropBounds,samplePlayer,visiblePlayers,makeSheets,watchTarget} from '../short-video-observe.mjs';

function mock(){
  const player={key:'v',x:20,y:30,w:400,h:500,width:800,height:600,time:2,duration:80,playing:true,rate:1};
  const tab={id:3,windowId:2,url:'https://example.org/post?private=secret',status:'complete',active:true};
  const binding={bindingId:'abc',workTabId:3,workWindowId:2,chatWindowId:4};
  const api={storage:{session:{get:async()=>({activeScope:'test:','test:binding':binding})}},tabs:{get:async()=>tab},windows:{get:async()=>({state:'normal'})},
    scripting:{executeScript:async({target,func})=>{
      assert.deepEqual(target,{tabId:3,frameIds:[0]});assert.equal(func,visiblePlayers);
      return [{documentId:'top',frameId:0,result:[{...player}]}];
    }}};
  return {api,tab,player,binding};
}
async function sample(){
  const {api,tab,player,binding}=mock(),calls=[],controller=new AbortController();
  const original=await inspectWorkPage(api);
  let tick=100;
  async function wait(){tick+=750;player.time+=.75;}
  const captures=[];
  api.tabs.captureVisibleTab=async(id,opt)=>{
    assert.equal(id,2);assert.deepEqual(opt,{format:'png'});captures.push(player.time);return 'private browser data';
  };
  const options={api,original,chosen:original.players[0],seconds:15,signal:controller.signal,now:()=>tick,progress:()=>{},wait,
    decode:async(_image,rect)=>{calls.push(rect.time);return {picture:{safe:true},signature:Uint8Array.from([rect.time*25])};}};
  return {options,calls,controller,tab,player,binding,captures};
}
test('only explicitly bound active top documents with a visible video are observed',async()=>{
  for(const patch of [{active:false},{windowId:10},{url:'chrome://extensions'},{url:'http://127.0.0.1/'},{pendingUrl:'https://example.org/new'}]){
    const {api,tab}=mock();Object.assign(tab,patch);await assert.rejects(inspectWorkPage(api),/工作页/);
  }
  const {api,binding}=mock();binding.chatWindowId=2;await assert.rejects(inspectWorkPage(api),/工作页/);
});
test('target check before and after each capture rejects navigation before decoding',async()=>{
  for(const change of [(x)=>x.binding.bindingId='other',(x)=>x.tab.url='https://example.org/other',
    (x)=>x.player.x++,(x)=>x.player.key='new',(x)=>x.player.time+=2,(x)=>x.tab.active=false]){
    const state=await sample();
    state.options.api.tabs.captureVisibleTab=async()=>{change(state);return 'whole page';};
    await assert.rejects(samplePlayer(state.options),/工作页|播放位置/);
    assert.equal(state.calls.length,0);
  }
});
test('stop and pause never initiate further image requests',async()=>{
  const {options,calls,controller,captures}=await sample();
  options.wait=async()=>controller.abort();
  await assert.rejects(samplePlayer(options),{name:'AbortError'});
  assert.equal(calls.length,1);assert.equal(captures.length,1);
  const paused=await sample();
  paused.player.playing=false;
  await assert.rejects(samplePlayer(paused.options),/暂停/);
  assert.equal(paused.captures.length,0);
});
test('crop uses device scaling, rejects geometry changes and stays inside selection',()=>{
  const {player}=mock(),bitmap={width:1600,height:1200};
  assert.deepEqual(cropBounds(player,bitmap),[40,60,799,999]);
  assert.throws(()=>cropBounds({...player,x:500},bitmap));
  assert.throws(()=>cropBounds(player,{...bitmap,height:1000}));
});
test('allowed sample stays bounded, ordered, and never returns source URL or whole tab',async()=>{
  const {options,calls}=await sample(),frames=await samplePlayer(options);
  assert(calls.length>=15);assert.equal(frames.length,9);
  assert.deepEqual(frames.map(f=>f.time),frames.map(f=>f.time).sort((a,b)=>a-b));
  assert(frames.every(f=>f.time<=17&&f.picture.safe));
  assert.doesNotMatch(JSON.stringify(frames),/example|private|secret/);
});
test('contact sheets carry frame IDs and media times but no site or page data',t=>{
  const labels=[],draws=[];
  const old=globalThis.document;
  globalThis.document={createElement:()=>({getContext:()=>({fillRect(){},drawImage:pic=>draws.push(pic),fillText:text=>labels.push(text)})})};
  t.after(()=>{if(old===undefined)delete globalThis.document;else globalThis.document=old;});
  const frames=Array.from({length:27},(_,i)=>({picture:{width:234,height:416},time:i*5}));
  assert.equal(makeSheets(frames).length,3);assert.equal(draws.length,27);
  assert.equal(labels[0],'F01  00:00.0');assert.equal(labels[26],'F27  02:10.0');
});

test('changing work tabs during an in-flight capture cancels and removes all event listeners',()=>{
  const callbacks=new Set();
  const event=()=>({addListener:f=>callbacks.add(f),removeListener:f=>callbacks.delete(f)});
  const tabs={onActivated:event(),onRemoved:event(),onDetached:event(),onUpdated:event()};
  const api={tabs,webNavigation:{onBeforeNavigate:event()},storage:{onChanged:event()}};
  const current={windowId:2,tabId:3,binding:'abc'};
  let cancelled=0;
  const release=watchTarget(api,current,()=>cancelled++);
  const [changed,removed,detached,updated,nav,binding]=[...callbacks];
  changed({windowId:2,tabId:3});nav({tabId:3,frameId:2});binding({binding:{newValue:{bindingId:'abc'}}},'session');
  assert.equal(cancelled,0);
  changed({windowId:2,tabId:9});removed(3);detached(3);updated(3,{status:'loading'});
  nav({tabId:3,frameId:0});binding({binding:{newValue:{bindingId:'new'}}},'session');
  assert.equal(cancelled,6);
  release();assert.equal(callbacks.size,0);
});

test('isolated player lookup omits page data, protected streams, partial and occluded surfaces',t=>{
  const vid={duration:100,videoWidth:640,videoHeight:360,readyState:4,playbackRate:1,currentTime:3,paused:false,
    checkVisibility:()=>true,getBoundingClientRect:()=>({left:20,top:30,right:660,bottom:390,width:640,height:360}),
    addEventListener:()=>{},src:'hidden'};
  const globals={window:{visualViewport:{scale:1}},innerWidth:900,innerHeight:550,
    document:{visibilityState:'visible',querySelectorAll:()=>[vid],elementFromPoint:()=>vid},
    getComputedStyle:()=>({visibility:'visible',transform:'none',clipPath:'none',objectFit:'contain',objectPosition:'50% 50%'})};
  const old=Object.fromEntries(Object.keys(globals).map(k=>[k,globalThis[k]]));
  t.after(()=>{for(const [key,v] of Object.entries(old)){if(v===undefined)delete globalThis[key];else globalThis[key]=v;}delete globalThis.__openNovaPlayerIds;});
  Object.assign(globalThis,globals);
  const result=visiblePlayers();
  assert.equal(result.length,1);assert.equal(result[0].time,3);
  assert.equal(result[0].key,visiblePlayers()[0].key);
  assert(!JSON.stringify(result).includes('hidden'));
  vid.mediaKeys={};assert.deepEqual(visiblePlayers(),[]);vid.mediaKeys=null;
  globalThis.innerWidth=600;assert.deepEqual(visiblePlayers(),[]);globalThis.innerWidth=900;
  globals.document.elementFromPoint=()=>({});assert.deepEqual(visiblePlayers(),[]);
});

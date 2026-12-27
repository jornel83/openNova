import test from 'node:test';
import assert from 'node:assert/strict';
import {createContext,runInContext} from 'node:vm';
import {playerStep} from '../projects/short-video-player.mjs';

function box(width=640,height=360,left=10,top=20){
  return {width,height,left,top,right:left+width,bottom:top+height};
}
function player(){
  let time=0;
  const video=Object.assign(new EventTarget(),{
    paused:true, muted:false, isConnected:true, readyState:4, currentSrc:'https://example.invalid/video?secret',
    videoWidth:1280, videoHeight:720, duration:154.25,
    getBoundingClientRect:()=>box(),checkVisibility:()=>true,closest:()=>null,
    play(){assert.ok(this.muted);this.paused=false;return Promise.resolve();},
    pause(){assert.ok(this.muted);this.paused=true;},
    requestVideoFrameCallback(fn){this.frame=fn;return 1;},
    cancelVideoFrameCallback(){delete this.frame;},
    seek(value){
      this.seeking=true;
      setImmediate(()=>{
        time=value;
        this.seeking=false;
        this.dispatchEvent(new Event('seeked'));
        this.frame?.(0,{mediaTime:value});
      });
    },
  });
  return Object.defineProperty(video,'currentTime',{get(){return time;},set(value){this.seek(value);}});
}

// Evaluate from source each time, exactly as for separate isolated-world calls.
function fixture(){
  const video=player(),videos=[video];
  const page={
    visibilityState:'visible',
    querySelectorAll(selector){
      if(selector==='video')return videos;
      if(this.selector&&selector.includes(this.selector))return [this.modal];
      if(selector.includes('#noteContainer')&&!this.noNote)return [Object.assign(player(),{contains:v=>videos.includes(v)})];
      return [];
    },
    elementFromPoint:()=>video,
  };
  const context=createContext({
    document:page,location:{hostname:'www.xiaohongshu.com'},innerWidth:1280,innerHeight:800,
    crypto:globalThis.crypto,
    getComputedStyle:el=>({objectFit:'contain',objectPosition:'50% 50%',opacity:'1',filter:'none',...el.style}),
    requestAnimationFrame:setImmediate,cancelAnimationFrame:clearImmediate,
    setTimeout:fn=>setTimeout(fn,120),clearTimeout,
  });
  context.window=context;context.top=context;
  const step=args=>runInContext('('+playerStep.toString()+')',context)(args);
  return {video,videos,page,context,step};
}

test('isolated top page: stable opaque binding, letterbox crop, no source or page data',()=>{
  const {video,step,context}=fixture();
  video.getBoundingClientRect=()=>box(640,480);
  const result=step();
  assert.equal(result.state,'ready');
  assert.equal(result.duration,154.25);
  assert.equal(step().key,result.key);
  assert.deepEqual(JSON.parse(JSON.stringify(result.rect)),{x:10,y:80,width:640,height:360});
  assert.doesNotMatch(JSON.stringify(result),/secret|https|example/);
  context.top={};
  assert.equal(step().state,'changed');
});

test('challenge and login only report a state, hidden modals are ignored',()=>{
  const {step,video,page}=fixture();
  const {key}=step();
  page.modal=player();
  page.selector='.login-container';
  assert.deepEqual(Object.keys(step()),['state']);
  assert.equal(step({op:'play',key}).state,'login');
  page.selector='#captcha';
  assert.equal(step({op:'seek',key,time:15}).state,'challenge');
  assert.equal(video.muted,false);
  page.modal.checkVisibility=()=>false;
  assert.equal(step().state,'ready');
});

test('foreground XHS note wins over feed, competing active players fail closed',()=>{
  const {video,videos,step,page}=fixture();
  const other=player();
  videos.push(other);
  assert.equal(step().state,'ambiguous');
  page.selector='#noteContainer';
  page.modal=Object.assign(player(),{contains:v=>v===video});
  assert.equal(step().state,'ready');
  page.selector=null;
  other.getBoundingClientRect=()=>box(250,140);
  assert.equal(step().state,'ready');
  other.paused=false;
  assert.equal(step().state,'ambiguous');
  other.closest=selector=>selector.includes('.video-ad');
  assert.equal(step().state,'ready');
  video.getBoundingClientRect=()=>box(90,60);
  assert.equal(step().state,'no_video');
});

test('a visible feed must never stand in for an unopened or image-only XHS note',()=>{
  const {step,page}=fixture();
  page.noNote=true;
  assert.equal(step().state,'no_video');
  page.selector='#noteContainer';
  page.modal=Object.assign(player(),{contains:()=>false});
  assert.equal(step().state,'no_video');
  page.modal.contains=()=>true;
  const {key}=step();
  page.selector=null;
  assert.equal(step({key}).state,'changed');
});

test('rejects covered, clipped, inactive and protected content',()=>{
  const {step,page,video}=fixture();
  video.readyState=1;
  assert.equal(step().state,'loading');
  video.readyState=4;
  video.mediaKeys={};
  assert.equal(step().state,'protected');
  video.mediaKeys=null;
  page.visibilityState='hidden';
  assert.equal(step().state,'covered');
  page.visibilityState='visible';
  page.elementFromPoint=(x,y)=>x===330&&y===200?{}:video;
  assert.equal(step().state,'covered');
  page.elementFromPoint=()=>video;
  video.getBoundingClientRect=()=>box(640,360,-5);
  assert.equal(step().state,'covered');
});

test('binding cannot silently follow a new source, replaced element or reload',()=>{
  for(const mutate of [
    ({video})=>{video.currentSrc='blob:other';},
    ({video})=>video.dispatchEvent(new Event('emptied')),
    ({video,videos})=>{video.isConnected=false;videos[0]=player();},
  ]){
    const f=fixture(),{key}=f.step();
    mutate(f);
    assert.equal(f.step({op:'play',key}).state,'changed');
    assert.equal(f.video.muted,false);
  }
});

test('seek waits for decoded frame and mute, play falls back to ordinary muted playback',async()=>{
  const {video,step}=fixture();
  const {key}=step();
  assert.equal(step({op:'seek',time:3}).state,'changed');
  assert.equal(step({op:'seek',key,time:200}).state,'unseekable');
  assert.equal(video.muted,false);
  const result=await step({op:'seek',key,time:112.13});
  assert.equal(result.state,'ready');
  assert.equal(result.time,112.13);
  assert.equal(result.paused,true);
  assert.ok(video.muted);
  assert.equal(video.frame,undefined);
  video.seek=()=>{throw Error('not seekable');};
  assert.equal((await step({op:'seek',key,time:32})).state,'unseekable');
  assert.equal((await step({op:'play',key})).paused,false);
  assert.equal(step({key}).key,key);
  assert.equal(video.muted,true);
});

test('no success on stalled seek or source switch during seek',async()=>{
  const {video,step}=fixture();
  const {key}=step();
  video.seek=()=>{};
  assert.equal((await step({op:'seek',key,time:20})).state,'unseekable');
  video.seek=()=>{video.currentSrc='blob:unexpected';};
  assert.equal((await step({op:'seek',key,time:20})).state,'changed');
});

test('metadata without a frame permits muted startup but exposes no capture rect',async()=>{
  const {step,video}=fixture();
  video.readyState=1;
  const info=step();
  assert.equal(info.state,'loading');
  assert.ok(info.key);
  assert.equal(info.rect,undefined);
  video.play=()=>{assert.ok(video.muted);video.paused=false;video.readyState=3;};
  assert.equal((await step({op:'play',key:info.key})).state,'ready');
  video.dispatchEvent(new Event('encrypted'));
  assert.equal(step({key:info.key}).state,'protected');
});

test('verification redirect and overlapping non-interactive credential fields block sampling',()=>{
  const {step,page,context}=fixture();
  context.location.pathname='/website-login/verify';
  assert.equal(step().state,'challenge');
  context.location.pathname='/login';
  assert.equal(step().state,'login');
  context.location.pathname='/explore/reference';
  page.selector='iframe,input,textarea';
  page.modal=Object.assign(player(),{contains:()=>false});
  assert.equal(step().state,'covered');
});

function xgFixture(){
  const f=fixture();
  const {video,page}=f;
  const root={contains:()=>true,querySelectorAll:()=>[]};
  const mask={
    closest:()=>null,matches:s=>s.includes('.xgplayer-mask'),childNodes:[],childElementCount:0,
    style:{backgroundColor:'rgba(0, 0, 0, 0)',backgroundImage:'none',backdropFilter:'none',boxShadow:'none',content:'none'},
  };
  video.closest=s=>s.startsWith('.xgplayer,')?root:null;
  page.elementFromPoint=()=>mask;
  page.elementsFromPoint=()=>[mask,video,root];
  return {...f,mask,root};
}
test('xgplayer permits clear player event surfaces, excludes bottom controls and rejects opaque masks',()=>{
  const {step,root,mask,video,page}=xgFixture();
  root.querySelectorAll=()=>[Object.assign(player(),{getBoundingClientRect:()=>box(640,36,10,344)})];
  assert.equal(step().rect.height,324);
  mask.style.backgroundImage='linear-gradient(red,blue)';
  assert.equal(step().state,'covered');
  mask.style.backgroundImage='none';
  page.elementsFromPoint=()=>[mask,{closest:()=>null,matches:()=>false},video,root];
  assert.equal(step().state,'covered');
});
test('xgplayer central pause icon is never sampled; ordinary playback can remove it',async()=>{
  const {step,page,mask,video}=xgFixture();
  mask.closest=s=>s.includes('.xgplayer-start')?mask:null;
  const state=step();
  assert.equal(state.state,'covered');
  assert.ok(state.key);
  assert.equal(state.rect,undefined);
  page.elementFromPoint=()=>video.paused?mask:video;
  assert.equal((await step({op:'play',key:state.key})).state,'ready');
});

function frameFixture(){
  const f=fixture(),draws=[];
  const canvas={
    getContext(type){
      assert.equal(type,'2d');
      return {drawImage(...args){draws.push(args);}};
    },
    toDataURL(type){
      assert.equal(type,'image/jpeg');
      return 'data:image/jpeg;base64,/9j/2Q==';
    },
  };
  f.page.createElement=tag=>{assert.equal(tag,'canvas');return canvas;};
  return {...f,draws,canvas};
}

test('ordinary object sources can be read without currentSrc, but camera and unknown streams cannot',async()=>{
  for(const name of ['MediaSource','MediaSourceHandle','Blob']){
    const {context,video,step,draws}=frameFixture();
    context[name]=class {};
    video.srcObject=new context[name]();
    video.currentSrc='';
    const {key,state}=step();
    assert.equal(state,'ready');
    assert.equal((await step({op:'seek',key,time:21})).state,'ready');
    const frame=step({op:'frame',key});
    assert.equal(frame.jpeg,'/9j/2Q==');assert.equal(frame.key,key);assert.equal(frame.time,21);
    assert.equal(draws.length,1);
    assert.equal(draws[0][0],video);
    assert.deepEqual(draws[0].slice(1),[0,0,1280,720,0,0,640,360]);
    assert.doesNotMatch(JSON.stringify(frame),/secret|https|example|srcObject/);
    video.srcObject=new context[name]();
    assert.equal(step({op:'frame',key}).state,'changed');
    assert.equal(draws.length,1);
  }
  for(const stream of [new (class MediaStream {})(),{}, {constructor:{name:'MediaSourceHandle'}}]){
    const {video,step,draws}=frameFixture();
    video.srcObject=stream;
    assert.equal(step().state,'unsupported_stream');
    assert.equal(draws.length,0);
    video.mediaKeys={};assert.equal(step().state,'protected');
  }
});

test('encrypted events before metadata and key attachments block reads and playback',async()=>{
  for(const event of ['encrypted','webkitneedkey']){
    const {video,step,draws}=frameFixture();
    video.readyState=0;assert.equal(step().state,'loading');
    video.dispatchEvent(new Event(event));video.readyState=4;
    assert.equal(step().state,'protected');assert.equal(draws.length,0);
  }
  for(const prop of ['mediaKeys','webkitKeys']){
    const {video,step,draws}=frameFixture(),{key}=step();
    video[prop]={};
    for(const op of ['frame','seek','play']){
      assert.equal((await step({op,key,time:20})).state,'protected');
    }
    assert.equal(draws.length,0);assert.equal(video.muted,false);
  }
});

test('a frame needs a bound, visible, unchanged player and never includes login or background content',()=>{
  for(const [expected,mutate] of [
    ['login',f=>{f.page.modal=player();f.page.selector='.login-container';}],
    ['covered',f=>{f.page.elementFromPoint=()=>({});}],
    ['changed',f=>{f.video.currentSrc='blob:other';}],
    ['changed',f=>{f.page.noNote=true;}],
    ['protected',f=>{f.video.dispatchEvent(new Event('encrypted'));}],
  ]){
    const f=frameFixture();
    assert.equal(f.step({op:'frame'}).state,'changed');
    const {key}=f.step();
    mutate(f);
    const denied=f.step({op:'frame',key});
    assert.equal(denied.state,expected);
    assert.equal(denied.jpeg,undefined);assert.equal(f.draws.length,0);
  }
  const f=frameFixture(),{key}=f.step();
  f.canvas.toDataURL=()=>{f.video.currentSrc='blob:new';return 'data:image/jpeg;base64,/9j/2Q==';};
  assert.equal(f.step({op:'frame',key}).state,'changed');
});

test('unreadable cross-origin or oversized frame never returns raw errors, URLs or image data',()=>{
  const {step,canvas,draws}=frameFixture(),{key}=step();
  canvas.toDataURL=()=>{throw Error('SecurityError: https://private.invalid/?token=private');};
  const blocked=step({op:'frame',key});
  assert.deepEqual({...blocked},{state:'unreadable'});assert.equal(draws.length,1);
  canvas.toDataURL=()=>('data:image/jpeg;base64,'+'A'.repeat(120*1024));
  assert.deepEqual({...step({op:'frame',key})},{state:'unreadable'});
  assert.equal(draws.length,2);
  assert.ok(draws.every(args=>Math.max(...args.slice(-2))<=640));
});

test('portrait and cover video frames preserve their visible region and transport byte limit',()=>{
  const {video,step,canvas,draws}=frameFixture();
  video.videoWidth=1080;video.videoHeight=1920;
  video.getBoundingClientRect=()=>box(324,576);
  const {key}=step();
  const frame=step({op:'frame',key});
  assert.equal(frame.jpeg,'/9j/2Q==');assert.equal(video.muted,false);
  assert.equal(canvas.width,360);assert.equal(canvas.height,640);
  video.getBoundingClientRect=()=>box(324,324);
  video.style={objectFit:'cover'};
  assert.equal(step({op:'frame',key}).state,'changed');
  video.dispatchEvent(new Event('emptied'));
  const replacement=step();
  canvas.toDataURL=(_,quality)=>('data:image/jpeg;base64,'+(quality>.5?'A'.repeat(115*1024):'/9j/2Q=='));
  assert.equal(step({op:'frame',key:replacement.key}).jpeg,'/9j/2Q==');
  assert.deepEqual(draws.at(-1).slice(1),[0,420,1080,1080,0,0,640,640]);
  video.videoWidth=720;video.videoHeight=1280;
  assert.equal(step({op:'frame',key:replacement.key}).jpeg,'/9j/2Q==');
  assert.deepEqual(draws.at(-1).slice(1),[0,280,720,720,0,0,640,640]);
});

test('canvas-only reads can ignore bounded player controls, while display crops remain strict',()=>{
  const {video,step,page,root}=xgFixture();
  const icon={getBoundingClientRect:()=>box(70,70,295,165),closest:s=>s.includes('.xgplayer-start')?icon:null};
  const bar={checkVisibility:()=>true,getBoundingClientRect:()=>box(640,40,10,340),closest:s=>s.includes('.xgplayer-controls')?bar:null};
  root.querySelectorAll=()=>[bar];
  function overlay(x,y){return y>=340?bar:Math.abs(x-330)<35&&Math.abs(y-200)<35?icon:video;}
  page.elementFromPoint=overlay;
  page.elementsFromPoint=(x,y)=>[overlay(x,y),video,root];
  const strict=step();assert.equal(strict.state,'covered');
  const {key}=strict;
  const direct=step({key,pixelsOnly:true});
  assert.equal(direct.state,'ready');assert.equal(direct.rect.height,360);
  const draws=[];
  page.createElement=()=>({getContext:()=>({drawImage:(...args)=>draws.push(args)}),
    toDataURL:()=> 'data:image/jpeg;base64,/9j/2Q=='});
  assert.equal(step({op:'frame',key,pixelsOnly:true}).jpeg,'/9j/2Q==');
  assert.deepEqual(draws[0].slice(1),[0,0,1280,720,0,0,640,360]);
  assert.equal(step({op:'frame',key,pixelsOnly:false}).state,'covered');
  icon.getBoundingClientRect=()=>box();
  assert.equal(step({op:'frame',key,pixelsOnly:true}).state,'covered');
  icon.getBoundingClientRect=()=>box(70,70,295,165);
  page.modal=player();page.selector='.login-container';
  assert.equal(step({op:'frame',key,pixelsOnly:true}).state,'login');
  page.selector=null;
  page.elementsFromPoint=()=>[icon,{closest:()=>null,matches:()=>false},video,root];
  assert.equal(step({op:'frame',key,pixelsOnly:true}).state,'covered');
  assert.equal(draws.length,1);
});

test('only exempt a verified background header field behind an XHS note',()=>{
  const {video,step,page}=frameFixture();
  const header=Object.assign(player(),{matches:sel=>sel==='header input.search-input',contains:()=>false});
  page.selector='textarea';page.modal=header;
  page.elementsFromPoint=()=>[video,header];
  assert.equal(step({pixelsOnly:true}).state,'ready');
  assert.equal(step().state,'covered');
  page.elementsFromPoint=()=>[header,video];
  assert.equal(step({pixelsOnly:true}).state,'covered');
  page.elementsFromPoint=()=>[video];
  assert.equal(step({pixelsOnly:true}).state,'covered');
});

function generatedNote(){
  const f=frameFixture(),{video,context}=f;
  context.MediaStreamTrackGenerator=class {
    kind='video';readyState='live';getSettings(){return {};}
  };
  context.MediaStream=class {
    track=new context.MediaStreamTrackGenerator();
    getVideoTracks(){return [this.track];}
    getAudioTracks(){return [];}
  };
  const elapsed={textContent:'00:46'},end={textContent:'02:00'};
  const clock={querySelector:s=>s==='span:last-child'?end:elapsed};
  const fill={getBoundingClientRect:()=>box(186,2)};
  const bar={getBoundingClientRect:()=>box(480,2),querySelector:()=>fill};
  const root={querySelector:s=>s.includes('xg-time')?clock:bar,querySelectorAll:()=>[]};
  video.closest=s=>s.startsWith('.xgplayer,')?root:null;
  video.duration=Infinity;video.currentSrc='';video.srcObject=new context.MediaStream();
  const inspect=(args={})=>f.step({...args,pixelsOnly:true});
  return {...f,inspect,end,elapsed,root,fill};
}

test('XHS generated track uses the finite visible clock, never seeks or exposes track data',()=>{
  const {inspect,draws,video}=generatedNote(), info=inspect(),{key}=info;
  assert.equal(info.state,'ready');
  assert.equal(info.duration,120);
  assert.equal(info.time,46.5);
  assert.equal(info.realtime,true);
  assert.equal(inspect({op:'seek',key,time:30}).state,'unseekable');
  assert.ok(inspect({op:'frame',key}).jpeg);
  assert.equal(draws.length,1);
  video.srcObject.track={};
  assert.equal(inspect({op:'frame',key}).state,'unsupported_stream');
  assert.equal(draws.length,1);
});

test('no generated-track reads off site, on live players, after track changes or on protected players',()=>{
  for(const [mutate,expected] of [
    [f=>{f.context.location.hostname='example.com';},'unsupported_stream'],
    [f=>{f.video.srcObject.getAudioTracks=()=>[{}];},'unsupported_stream'],
    [f=>{f.video.srcObject.track.getSettings=()=>({displaySurface:'monitor'});},'unsupported_stream'],
    [f=>{f.video.srcObject.track=new f.context.MediaStreamTrackGenerator();},'changed'],
    [f=>{f.video.dispatchEvent(new Event('encrypted'));},'protected'],
    [f=>{f.end.textContent='直播';},'loading'],
    [f=>{f.elapsed.textContent='00:01';},'loading'],
    [f=>{f.root.querySelector=()=>null;},'loading'],
    [f=>{f.end.textContent='02:01';},'changed'],
  ]){
    const f=generatedNote(),{key}=f.inspect();
    mutate(f);
    assert.equal(f.inspect({op:'frame',key}).state,expected);
    assert.equal(f.draws.length,0);
  }
});

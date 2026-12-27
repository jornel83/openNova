import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {canObserveVideo,observeVideo} from '../projects/short-video-browser.mjs';
import {openVideoBrowser} from '../projects/short-video-chrome.mjs';

const link='https://www.xiaohongshu.com/explore/1234?xsec_token=private';
const signal=()=>AbortSignal.timeout(24000);
test('observe only detail and share URLs and bind short links to the first target',async()=>{
  for(const url of [link,'http://xhslink.com/a/xxxx','https://www.xiaohongshu.com/discovery/item/123',
    'https://v.douyin.com/xxx/','https://www.douyin.com/video/123','https://www.bilibili.com/video/BVabc123',
    'https://www.youtube.com/watch?v=AB1','https://www.kuaishou.com/short-video/def'])assert.ok(canObserveVideo(url));
  for(const url of ['file:///foo','https://localhost/','https://example.org/story','https://www.xiaohongshu.com/',
    'https://evil.xiaohongshu.com/explore/1234','https://xiaohongshu.com:444/explore/1234',
    'https://u:p@www.xiaohongshu.com/explore/1234','https://www.xiaohongshu.com.invalid/explore/1234'])assert.ok(!canObserveVideo(url));
  let allowed,closed;
  await observeVideo({url:'http://xhslink.com/a/xxx',signal:signal()},async()=>({
    async navigate(_,policy){allowed=policy;throw Error('browser_navigation');},async close(){closed=true;}}));
  assert.ok(closed);
  assert.ok(allowed('https://xhslink.com/a/xxx'));
  assert.ok(allowed(link));
  assert.ok(allowed('https://www.xiaohongshu.com/website-login/verify'));
  for(const url of ['http://127.0.0.1','file:///x','https://www.xiaohongshu.com/explore/5678',
    'https://www.douyin.com/video/123','https://xhslink.com/a/xxx'])assert.ok(!allowed(url));
});

test('refuse a changed document, a protected player or login wall before any shot leaves Chrome',async()=>{
  for(const state of ['protected','changed','login']){
    const ctl=new AbortController();let closed=false,captures=0,seen='';
    const input={url:link,signal:ctl.signal,onProgress:label=>{seen=label;if(label.includes('登录'))ctl.abort();}};
    const result=observeVideo(input,async()=>({
      async navigate(){},async close(){closed=true;},
      async frame(){return {id:'top',url:link,loaderId:'doc'};},
      async call(name){
        if(name==='Page.captureScreenshot')captures++;
        if(name==='Runtime.evaluate')return {result:{value:{state}}};
        return {executionContextId:1};
      }
    }));
    if(state==='login'){await assert.rejects(result);assert.match(seen,/登录/);}
    else assert.equal((await result).status,'blocked');
    assert.equal(captures,0);assert.equal(closed,true);
  }
});

const bin=name=>process.env.OPENNOVA_BIN_DIR?join(process.env.OPENNOVA_BIN_DIR,name):name;
const chrome=existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
test('offline Chrome decodes real moving frames, samples only the player, labels a 3x3 sheet and discards the profile',
  {skip:!chrome,timeout:30000},async()=>{
    // No external requests: an in-memory test document and a synthetic embedded video.
    const sample=execFileSync(bin('ffmpeg'),['-loglevel','error','-f','lavfi','-i','testsrc2=size=240x320:rate=20',
      '-t','8','-c:v','libx264','-pix_fmt','yuv420p','-preset','veryfast','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1']);
    const html='<body style="background:magenta;margin:0;padding:65px"><video width="240" height="320" muted playsinline preload="auto" src="data:video/mp4;base64,'+sample.toString('base64')+'"></video></body>';
    const clips=[],progress=[];let closed=false;
    const result=await observeVideo({url:link,signal:signal(),onProgress:m=>progress.push(m)},async options=>{
      const c=await openVideoBrowser({...options,headless:true});
      return {
        async close(){await c.close();closed=true;},
        async navigate(){await c.navigate('data:text/html;base64,'+Buffer.from(html).toString('base64'),()=>true);},
        async frame(){return {...await c.frame(),url:link};},
        async call(name,params){if(name==='Page.captureScreenshot')clips.push(params.clip);return c.call(name,params);},
      };
    });
    assert.ok(closed);
    assert.equal(result.status,'captured',JSON.stringify({status:result.status,message:result.message,progress,clips:clips.length}));
    assert.equal(clips.length,10);
    for(const c of clips)assert.ok(c.x>=65&&c.y>=65&&c.width<=240&&c.height<=320);
    assert.equal(result.images.length,1);assert.equal(result.count,9);
    const size=execFileSync(bin('ffprobe'),['-v','error','-show_entries','stream=width,height','-of','csv=p=0','pipe:0'],{input:result.images[0].bytes});
    assert.equal(String(size).trim(),'1092,1356');
    assert.doesNotMatch(progress.join(''),/private|xsec_token/u);
  });

test('changing the note ID after a screenshot invalidates the entire collection',async()=>{
  let clips=0;
  const result=await observeVideo({url:link,signal:signal()},async()=>({
    async navigate(){},async close(){},
    async frame(){return {id:'top',url:clips?link.replace('1234','9876'):link,loaderId:'doc'};},
    async call(name){
      if(name==='Runtime.evaluate')return {result:{value:{state:'ready',key:'key',duration:30,time:.35,
        rect:{x:100,y:100,width:400,height:240},paused:true}}};
      if(name==='Page.getLayoutMetrics')return {cssVisualViewport:{scale:1,pageX:0,pageY:0,clientWidth:900,clientHeight:600}};
      if(name==='Page.captureScreenshot'){clips++;return {data:'AAAA'};}
      return {executionContextId:1};
    }
  }));
  assert.equal(clips,1);assert.equal(result.status,'blocked');assert.equal(result.images,undefined);
});

test('a static black poster is not evidence of visible motion',async()=>{
  const {browserContactSheets}=await import('../projects/short-video-sampling.mjs');
  const black=execFileSync(bin('ffmpeg'),['-v','error','-f','lavfi','-i','color=black:size=256x256',
    '-frames:v','1','-c:v','mjpeg','-f','image2pipe','pipe:1']);
  const frames=[.1,1.2,2.7].map(time=>({time,bytes:black}));
  await assert.rejects(browserContactSheets({frames,duration:3,signal:signal()}),/static_video/);
});

function chromeBridge(step,status={paired:true,connected:true,videoObserve:1}){
  const calls=[];
  const bridge={status:()=>status,async execute(cmd){
    assert.equal(cmd.method,'video.observe');
    const {args}=cmd;
    calls.push(args.op);
    if(args.op==='open')assert.equal(args.url,link);
    else assert.equal(args.url,undefined);
    const video=args.op==='open'?{state:'opened'}:args.op==='close'?{state:'closed'}:await step(args);
    return {status:'completed',video};
  }};
  return {calls,run:opts=>observeVideo({url:link,signal:signal(),bridge,...opts})};
}

test('missing, disconnected and legacy Chrome never launch another profile',async()=>{
  for(const [status,reason] of [[{},/配对/],[{paired:true},/连接/],[{paired:true,connected:true},/重新加载/]]){
    const {calls,run}=chromeBridge(()=>assert.fail('unexpected video operation'),status);
    const result=await run();
    assert.equal(result.status,'unavailable');
    assert.match(result.message,reason);
    assert.deepEqual(calls,[]);
  }
});

test('watch from a resumed XHS time, skip an overlay and order the opening first after one loop',async()=>{
  const frames=['red','blue','green','yellow'].map(color=>execFileSync(bin('ffmpeg'),[
    '-v','error','-f','lavfi','-i','color='+color+':size=360x640','-frames:v','1','-c:v','mjpeg','-f','image2pipe','pipe:1',
  ]).toString('base64'));
  const times=[1.28,1.84,'covered',.16,.72],key='test-player',captured=[];
  let time;
  const {run,calls}=chromeBridge(args=>{
    if(args.op==='inspect'){
      time=times.shift();
      if(time==='covered')return {state:time};
      assert.ok(Number.isFinite(time));
    }else{
      assert.equal(args.op,'frame');assert.equal(args.key,key);captured.push(time);
    }
    return {state:'ready',key,duration:2,time,paused:false,realtime:true,
      ...(args.op==='frame'?{jpeg:frames[captured.length-1]}:{})};
  });
  const result=await run();
  assert.equal(result.status,'captured',result.message);
  assert.equal(result.count,4);
  assert.equal(result.images.length,1);
  assert.deepEqual(captured,[1.28,1.84,.16,.72]);
  assert.equal(calls.at(-1),'close');
});

test('the bridge discards changed or protected video and closes its own session even after cancellation',async()=>{
  for(const state of ['protected','changed','inactive','login','unsupported_stream','unreadable']){
    const controller=new AbortController();
    const {run,calls}=chromeBridge(()=>({state}));
    const result=run({signal:controller.signal,onProgress:text=>{
      if(/登录|切回/.test(text))controller.abort();
    }});
    if(['login','inactive'].includes(state))await assert.rejects(result,{name:'AbortError'});
    else{
      const data=await result;
      assert.equal(data.status,['protected','changed'].includes(state)?'blocked':'failed');
      assert.equal(data.images,undefined);
      assert.doesNotMatch(data.message,/xsec_token|private/);
    }
    assert.deepEqual(calls,['open','inspect','close']);
  }
});

test('resumed video cannot jump backwards mid-scene and pass as the start of a new loop',async()=>{
  const times=[4,2];
  const {run,calls}=chromeBridge(()=>({state:'ready',time:times.shift(),duration:120,key:'fixed',paused:false,realtime:true}));
  const result=await run();
  assert.equal(result.status,'blocked');
  assert.deepEqual(calls,['open','inspect','inspect','close']);
});

import {setTimeout as wait} from 'node:timers/promises';
import {randomUUID} from 'node:crypto';
import {playerStep} from './short-video-player.mjs';
import {browserContactSheets} from './short-video-sampling.mjs';

import {browserPolicy,canObserveVideo} from '../../../extensions/browser/video-site.mjs';
export {canObserveVideo};

const retryable=new Set(['login','challenge','loading','covered','no_video','ambiguous']);
const stop=reason=>{throw Error(reason);};
async function bind(browser,classify,signal,progress){
  let document,contextId,playing=false;
  const started=Date.now();
  let until=started+16000,wall;
  while(true){
    signal.throwIfAborted();
    const frame=await browser.frame();
    const type=classify(frame.url);
    let current;
    if(type==='login')current={state:'login'};
    else if(type==='target'){
      try{
        if(document!==frame.loaderId){
          const context=await browser.call('Page.createIsolatedWorld',{frameId:frame.id,worldName:'OpenNova reference video'});
          document=frame.loaderId;contextId=context.executionContextId;playing=false;
        }
        const step=async args=>{
          const {result,exceptionDetails}=await browser.call('Runtime.evaluate',{contextId,
            expression:'('+playerStep.toString()+')('+JSON.stringify(args)+')',awaitPromise:true,returnByValue:true});
          if(exceptionDetails||!result?.value?.state)stop('changed');
          return result.value;
        };
        current=await step({});
        if(current.state==='ready')return {step,frame,current};
        if(!playing&&current.key&&['covered','loading'].includes(current.state)){
          playing=true;
          await step({op:'play',key:current.key});
        }
      }catch(e){
        signal.throwIfAborted();
        if(e.message!=='browser_command')throw e;
        document=null;current={state:'loading'};
      }
    }else if(type==='short'||frame.url==='about:blank')current={state:'loading'};
    else stop('changed');
    if(!retryable.has(current.state))stop(current.state);
    if(['login','challenge'].includes(current.state)){
      wall=current.state;
      until=started+85000;
      progress('请在独立 Chrome 窗口完成'+(wall==='login'?'登录':'验证')+'，完成后会自动继续');
    }else if(current.state==='covered')progress('请让视频在独立 Chrome 窗口完整显示，正在等待可播放画面');
    else progress('正在识别链接中的视频播放器');
    if(Date.now()>=until)stop(wall||current.state);
    await wait(wall?700:300,null,{signal});
  }
}
async function capture(browser,binding,info){
  const {step,frame,current}=binding;
  const {key,duration}=current;
  const check=async view=>{
    const now=await browser.frame();
    if(view.state!=='ready'||view.key!==key||Math.abs(view.duration-duration)>.2||now.loaderId!==frame.loaderId||
      now.id!==frame.id||now.url!==frame.url||JSON.stringify(view.rect)!==JSON.stringify(info.rect))stop('changed');
  };
  await check(info);
  const {cssVisualViewport:v}=await browser.call('Page.getLayoutMetrics');
  const {x,y,width,height}=info.rect;
  if(v.scale!==1||x<0||y<0||x+width>v.clientWidth+1||y+height>v.clientHeight+1)stop('covered');
  const clip={x:Math.ceil(v.pageX+x),y:Math.ceil(v.pageY+y),width:Math.floor(width)-1,height:Math.floor(height)-1,scale:1};
  const {data}=await browser.call('Page.captureScreenshot',{format:'jpeg',quality:85,clip,fromSurface:true,captureBeyondViewport:false});
  const after=await step({key});
  await check(after);
  const {cssVisualViewport:end}=await browser.call('Page.getLayoutMetrics');
  if(v.pageX!==end.pageX||v.pageY!==end.pageY||v.scale!==end.scale||
    Math.abs(after.time-info.time)>(info.paused ? .10 : .6))stop('changed');
  return {bytes:Buffer.from(data,'base64'),time:info.time};
}

// The site may resume a note in the middle. Follow one natural pass over
// its timeline, accepting a wrap only at the end of the same bound player.
// This never changes site storage, playback rate, or any existing tab.
async function collectPlayback({step,current,capture},signal,progress,targets){
  const {key,duration}=current;
  if(duration>300)stop('unseekable');
  let view=current;
  if(view.paused)view=await step({op:'play',key});
  const frames=[];
  let prev=null,advanced=Date.now(),cycle=0;
  const start=current.time;
  const ordered=targets.map(t=>t<start-.5?t+duration:t).sort((a,b)=>a-b);
  for(const [i,goal] of ordered.entries()){
    progress('按播放器进度取帧 · '+(i+1)+' / '+ordered.length);
    for(;;){
      signal.throwIfAborted();
      // The control strip may briefly animate over the frame. Wait for
      // the same player to be clear again and never use covered pixels.
      if(['covered','loading'].includes(view.state)&&Date.now()-advanced<4500){
        await wait(130,null,{signal});
        view=await step({key});
        continue;
      }
      if(view.state!=='ready')stop(view.state);
      if(!view.realtime||view.key!==key||view.duration!==duration||!Number.isFinite(view.time)||
        view.time<0||view.time>duration)stop('changed');
      if(prev!==null&&view.time<prev-.25){
        if(cycle||prev<duration-.95||view.time>1)stop('changed');
        cycle=duration;
      }
      if(prev==null||prev!==view.time)advanced=Date.now();
      if(Date.now()-advanced>9000||view.paused)stop('unseekable');
      prev=view.time;
      const left=goal-cycle-view.time;
      if(left<=.06){
        if(left>=-.55){
          let shot;
          try{shot=await capture(view);}
          catch(e){
            if(!['covered','loading'].includes(e.message))throw e;
            view={state:e.message};
            continue;
          }
          if(!frames.some(f=>Math.abs(f.time-shot.time)<.04))frames.push(shot);
        }
        break;
      }
      // Poll close to the requested time and near a possible loop boundary.
      const delay=Math.min(900,Math.max(80,(Math.min(left,duration-view.time)-.12)*900));
      await wait(delay,null,{signal});
      view=await step({key});
    }
    if(i+1<ordered.length)view=await step({key});
  }
  frames.sort((a,b)=>a.time-b.time);
  const edge=Math.min(duration*.22,targets[0]+.7);
  const gap=(targets[1]-targets[0])*2+.8;
  if(frames.length<Math.max(3,Math.ceil(targets.length*.75))||
    frames[0].time>edge||frames.at(-1).time<duration-edge||
    frames.some((shot,i)=>i&&shot.time-frames[i-1].time>gap))stop('unseekable');
  return {frames,duration};
}

async function collect(browser,binding,signal,progress){
  const {step,current:{key,duration}}=binding;
  if(duration<.6||duration>3600)stop('unseekable');
  const total=Math.min(45,Math.max(4,Math.ceil(duration*1.2)));
  const margin=Math.min(.35,duration*.08),frames=[];
  const targets=Array.from({length:total},(_,i)=>margin+(duration-2*margin)*i/(total-1));
  if(binding.current.realtime)return collectPlayback(binding,signal,progress,targets);
  let playing=false;
  for(const [i,time] of targets.entries()){
    signal.throwIfAborted();
    progress('浏览器取帧 · '+(i+1)+' / '+total);
    let info=playing?await step({key}):await step({op:'seek',key,time});
    const overlay=info.state==='covered'&&info.key===key;
    if(!playing&&(info.state==='unseekable'||overlay)){
      // A normal pause icon can hide a successful seek. Let it disappear
      // through playback, then seek again for the next sample.
      playing=!overlay;
      if(playing&&duration-time>70)stop('unseekable');
      info=await step({op:'play',key});
    }
    if(playing||overlay){
      // Some players present a central overlay on pause or cannot seek.
      // Only use real playback times, never fabricate a missing frame.
      while((info.state==='ready'&&info.time<time-.06)||(['loading','covered'].includes(info.state)&&info.key===key)){
        await wait(65,null,{signal});info=await step({key});
      }
      if(info.state==='ready'&&(info.time>time+.55||info.time<=frames.at(-1)?.time))continue;
    }
    if(info.state!=='ready')stop(info.state);
    if(!playing&&!overlay&&Math.abs(info.time-time)>.15)stop('unseekable');
    frames.push(binding.capture?await binding.capture(info):await capture(browser,binding,info));
  }
  if(frames.length<3||frames[0].time>duration*.22||frames.at(-1).time<duration*.78)stop('unseekable');
  return {frames,duration};
}

const failures={
  browser_missing:['unavailable','未找到 Google Chrome。请安装 Chrome 后重试。'],
  browser_closed:['blocked','视频标签页已关闭，请重试。'],
  unpaired:['unavailable','请在当前 Chrome 中配对 OpenNova Browser Bridge，再重试视频观察。'],
  disconnected:['unavailable','Chrome 扩展尚未连接，请在扩展选项中重新连接。'],
  outdated:['unavailable','请在 Chrome 扩展管理页重新加载新版 OpenNova Browser Bridge。'],
  inactive:['blocked','请保持参考视频标签页可见，已停止本次取帧。'],
  permission:['blocked','请在扩展选项中授权该视频站点，再重试。'],
  busy:['unavailable','Chrome 正在观察另一条参考视频，完成后可以重试。'],
  unsupported_stream:['failed','此播放器使用暂不支持的实时流或媒体源，未取帧。'],
  unreadable:['failed','浏览器未允许读取该视频画面。请核对播放器和扩展的站点权限。'],
  frame_failed:['failed','浏览器未返回可用视频帧，已停止观察。'],
  browser_navigation:['blocked','视频页面打不开或跳转受限，请核对分享链接后重试。'],
  login:['blocked','未完成网站登录。请在当前 Chrome 登录后重试。'],
  challenge:['blocked','未完成网站验证。请在当前 Chrome 完成验证后重试。'],
  protected:['blocked','播放器报告了加密或密钥保护，已停止观察。'],
  ambiguous:['blocked','页面同时显示多个视频，无法确认目标，请使用视频详情页链接。'],
  covered:['blocked','视频画面有遮挡或没有完整显示，未使用这些画面。'],
  changed:['blocked','页面或播放器已更换，已放弃本次取帧。'],
  no_video:['no_video','没有找到可播放的视频，请检查链接是否指向视频详情页。'],
  unseekable:['failed','无法稳定定位视频开场和结尾，未使用不完整的取帧。'],
  static_video:['failed','未能确认播放器画面有变化，请检查视频能否正常播放。'],
  loading:['failed','等待视频加载超时，请检查网络或重试。'],
};
export async function observeVideo({url,signal:parent,onProgress=()=>{},bridge},launch){
  const signal=AbortSignal.any([parent,AbortSignal.timeout(390000)]);
  let browser,last;
  const progress=label=>{signal.throwIfAborted();if(last!==label){last=label;onProgress(label);}};
  try{
    const policy=browserPolicy(url);
    let result;
    if(launch){
      // Injected offline test browsers only. Never silently start another profile.
      browser=await launch({signal});
      try{
        await browser.navigate(url.replace(/^http:/iu,'https:'),policy);
        const binding=await bind(browser,policy,signal,progress);
        result=await collect(browser,binding,signal,progress);
      }finally{await browser.close();}
    }else result=await observeInChrome({url,bridge,signal,progress});
    progress('正在筛选画面并按时码拼图');
    const data=await browserContactSheets({...result,signal});
    return {status:'captured',...data};
  }catch(e){
    parent.throwIfAborted();
    const [status,message]=failures[signal.aborted?'loading':e.message]??['failed','浏览器未能完成视频观察，请重试。'];
    return {status,message};
  }
}

async function observeInChrome({url,bridge,signal,progress}){
  const status=bridge?.status();
  if(!status?.paired)stop('unpaired');
  if(!status.connected)stop('disconnected');
  if(status.videoObserve!==1)stop('outdated');
  const session=randomUUID();
  async function step(args){
    const cleanup=args.op==='close';
    if(!cleanup)signal.throwIfAborted();
    const result=await bridge.execute({id:randomUUID(),method:'video.observe',args:{session,op:'inspect',...args},
      deadlineAt:Date.now()+(cleanup?3000:10000)},cleanup?{}:{signal});
    if(!cleanup)signal.throwIfAborted();
    if(result?.status!=='completed'||!result.video?.state)stop(result?.error==='browser_video_unsupported'?'outdated':'disconnected');
    return result.video;
  }
  let current;
  try{
    progress('正在当前 Chrome 中打开参考视频');
    const opened=await step({op:'open',url});
    if(opened.state!=='opened')stop(opened.state);
    let until=Date.now()+20000,playing=false,assisted=false;
    for(;;){
      current=await step({});
      if(current.state==='ready')break;
      if(!retryable.has(current.state)&&!['permission','inactive'].includes(current.state))stop(current.state);
      const msg={
        login:'请在当前 Chrome 中登录，完成后将自动继续',
        challenge:'请在当前 Chrome 中完成网站验证',
        inactive:'请切回刚打开的参考视频标签页',
        permission:'请在扩展选项中授权该站点，或点击视频页上的 OpenNova 扩展图标',
        covered:'请保持播放器完整可见，移开覆盖视频的弹窗',
      }[current.state];
      progress(msg||'正在识别当前 Chrome 中的播放器');
      if(msg&&!assisted){until=Date.now()+75000;assisted=true;}
      if(Date.now()>=until)stop(current.state);
      if(!playing&&current.key&&['loading','covered'].includes(current.state)){
        playing=true;
        current=await step({op:'play',key:current.key});
        if(current.state==='ready')break;
      }
      await wait(msg?650:300,null,{signal});
    }
    const {key,duration}=current;
    if(!key||typeof key!=='string'||!Number.isFinite(duration))stop('frame_failed');
    const capture=async info=>{
      const view=await step({op:'frame',key});
      if(view.state!=='ready')stop(view.state);
      if(view.key!==key||!Number.isFinite(view.time)||Math.abs(view.duration-duration)>.2||
        Math.abs(view.time-info.time)>(info.paused ? .12 : .7))stop('changed');
      if(typeof view.jpeg!=='string'||view.jpeg.length>112*1024||!/^\/9j\/[a-zA-Z0-9+/]+=*$/u.test(view.jpeg))stop('frame_failed');
      const bytes=Buffer.from(view.jpeg,'base64');
      if(bytes.length<128||bytes.readUInt16BE(bytes.length-2)!==0xffd9)stop('frame_failed');
      return {time:view.time,bytes};
    };
    return await collect(null,{step,current,capture},signal,progress);
  }finally{
    // Even a cancelled request has its own tab to release. The extension
    // matches the session and refuses to close user-owned or repurposed tabs.
    await step({op:'close'}).catch(()=>{});
  }
}

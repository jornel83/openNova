/** Visible, bound player only. No messages, storage writes, network, audio or playback controls.
 * The options page opens the observer as its own window so switching focus cannot
 * replace the work tab. Only JPEG contact sheets explicitly saved by the user leave it. */
const changed=()=>{throw Error('工作页、播放器或可见范围已改变。请回到原页面重新选择。');};

// Serialized into the extension's isolated world in the top document.
// No URLs, titles, page text, cookies or media bytes leave this function.
export function visiblePlayers(){
  if(document.visibilityState!=='visible'||document.pictureInPictureElement||
      window.visualViewport?.scale!==1)return [];
  const state=globalThis.__openNovaPlayerIds??=new WeakMap();
  const players=[];
  for(const video of document.querySelectorAll('video')){
    if(!Number.isFinite(video.duration)||video.duration<=0||!video.videoWidth||!video.videoHeight||
      video.readyState<2||video.mediaKeys||video.seeking||video.ended)continue;
    const rect=video.getBoundingClientRect(),s=getComputedStyle(video);
    if(rect.width<128||rect.height<96||rect.left<0||rect.top<0||rect.right>innerWidth||rect.bottom>innerHeight||
      !video.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})||
      s.visibility!=='visible'||s.transform!=='none'||s.clipPath!=='none')continue;
    let x=rect.left,y=rect.top,w=rect.width,h=rect.height;
    if(s.objectFit==='contain'||s.objectFit==='scale-down'){
      if(s.objectPosition!=='50% 50%')continue;
      const k=Math.min(w/video.videoWidth,h/video.videoHeight,s.objectFit==='contain'?Infinity:1);
      w=k*video.videoWidth;h=k*video.videoHeight;x+=(rect.width-w)/2;y+=(rect.height-h)/2;
    }else if(!['cover','fill'].includes(s.objectFit))continue;
    if(w<128||h<96)continue;
    // Avoid edge controls and reject obstructing foreground panels, including login walls.
    x+=w*.02;y+=h*.025;w*=.96;h*=.9;
    const grid=[.03,.25,.5,.75,.97];
    if(grid.some(i=>grid.some(j=>document.elementFromPoint(x+i*w,y+j*h)!==video)))continue;
    if(!state.has(video)){
      state.set(video,crypto.randomUUID());
      video.addEventListener('emptied',()=>state.delete(video),{once:true});
    }
    players.push({key:state.get(video),x,y,w,h,width:innerWidth,height:innerHeight,
      duration:video.duration,time:video.currentTime,playing:!video.paused,rate:video.playbackRate});
  }
  return players;
}
function site(tab){
  const u=new URL(tab.url);
  const host=u.hostname.toLowerCase().replace(/\.$/u,'');
  if(!['https:','http:'].includes(u.protocol)||u.username||u.password||!host.includes('.')||
    /(?:^|\.)(?:localhost|local|lan|internal|home\.arpa)$/i.test(host)||
    /^\d+\.\d+\.\d+\.\d+$/.test(host))changed();
  return host;
}
export async function inspectWorkPage(api){
  const {activeScope}=await api.storage.session.get('activeScope');
  if(!activeScope)changed();
  const key=activeScope+'binding';
  const b=(await api.storage.session.get(key))[key];
  if(!b?.bindingId||!Number.isInteger(b.workTabId)||!Number.isInteger(b.workWindowId)||b.workWindowId===b.chatWindowId)changed();
  const tab=await api.tabs.get(b.workTabId);
  if(tab.id!==b.workTabId||tab.pendingUrl||tab.status!=='complete'||!tab.active||tab.discarded||
     tab.windowId!==b.workWindowId||(await api.windows.get(tab.windowId)).state==='minimized')changed();
  const host=site(tab);
  if((await api.storage.session.get('activeScope')).activeScope!==activeScope)changed();
  const [result]=await api.scripting.executeScript({target:{tabId:tab.id,frameIds:[0]},func:visiblePlayers});
  if(!result?.documentId||result.frameId!==0||!Array.isArray(result.result))changed();
  return {host,tabId:tab.id,windowId:tab.windowId,binding:b.bindingId,documentId:result.documentId,
    // Kept in the popup's memory for navigation checks only. Never shown, exported or sent.
    url:tab.url,players:result.result};
}
function samePlayer(original,page,chosen){
  if(!['tabId','windowId','binding','documentId','url'].every(k=>page[k]===original[k]))changed();
  const current=page.players.find(p=>p.key===chosen.key);
  if(!current||!['x','y','w','h','width','height','duration','rate'].every(k=>Number.isFinite(current[k])&&current[k]===chosen[k])||
     current.rate<=0||current.rate>3||!Number.isFinite(current.time)||current.time<0||current.time>current.duration)changed();
  return current;
}
export function cropBounds(rect,bitmap){
  const sx=bitmap.width/rect.width,sy=bitmap.height/rect.height;
  if(!Number.isFinite(sx+sy)||Math.abs(sx-sy)>.02||sx<=0||sy<=0||
      rect.x<0||rect.y<0||rect.w<96||rect.h<64||rect.x+rect.w>rect.width||rect.y+rect.h>rect.height)changed();
  return [Math.ceil(rect.x*sx),Math.ceil(rect.y*sy),Math.floor(rect.w*sx)-1,Math.floor(rect.h*sy)-1];
}
function canvas(w,h){
  const c=document.createElement('canvas');c.width=w;c.height=h;return c;
}
async function crop(data,rect){
  // Decode locally without adding an entire page image to the DOM or a workbench log.
  const binary=atob(data.slice(data.indexOf(',')+1));
  const bytes=new Uint8Array(binary.length);
  for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
  const bitmap=await createImageBitmap(new Blob([bytes],{type:'image/png'}));
  try{
    const src=cropBounds(rect,bitmap);
    const scale=Math.min(1,544/Math.max(rect.w,rect.h));
    const picture=canvas(Math.round(rect.w*scale),Math.round(rect.h*scale));
    picture.getContext('2d').drawImage(bitmap,...src,0,0,picture.width,picture.height);
    const ctx=canvas(24,24).getContext('2d');
    ctx.drawImage(picture,0,0,24,24);
    const pixels=ctx.getImageData(0,0,24,24).data,signature=new Uint8Array(576);
    for(let i=0;i<signature.length;i++)signature[i]=(pixels[4*i]+pixels[4*i+1]+pixels[4*i+2])/3;
    if(Math.max(...signature)<14)throw Error('未取得可见视频画面，已停止观察。');
    return {picture,signature};
  }finally{bitmap.close();}
}
export function frameDelta(a,b){
  if(!a)return Infinity;
  let sum=0;
  for(let i=0;i<a.length;i++)sum+=Math.abs(a[i]-b[i]);
  return sum/a.length;
}
// Stop even when a switch and a switch back occur within a single capture.
export function watchTarget(api,work,abort){
  const events=[
    [api.tabs.onActivated,event=>{if(event.windowId===work.windowId&&event.tabId!==work.tabId)abort();}],
    [api.tabs.onRemoved,tab=>{if(tab===work.tabId)abort();}],
    [api.tabs.onDetached,tab=>{if(tab===work.tabId)abort();}],
    [api.tabs.onUpdated,(tab,change)=>{if(tab===work.tabId&&(change.url||change.status==='loading'))abort();}],
    [api.webNavigation.onBeforeNavigate,event=>{if(event.tabId===work.tabId&&event.frameId===0)abort();}],
    [api.storage.onChanged,(changes,area)=>{
      if(area==='session'&&(changes.activeScope||Object.entries(changes).some(([key,value])=>
        /(^|:)binding$/.test(key)&&value.newValue?.bindingId!==work.binding)))abort();
    }],
  ];
  for(const [event,handler] of events)event.addListener(handler);
  return ()=>{for(const [event,handler] of events)event.removeListener(handler);};
}
export async function samplePlayer({api,original,chosen,seconds,signal,progress,
  inspect=inspectWorkPage,decode=crop,wait=()=>new Promise(resolve=>setTimeout(resolve,720)),now=()=>performance.now()}){
  if(![15,30,60,120,180].includes(seconds)||!original.players.includes(chosen))changed();
  const invalid=()=>{throw Error('视频发生跳转或播放位置不可靠，已停止观察。');};
  const frames=[],limit=seconds<=30?9:seconds<=60?18:27;
  let start,previous,last,stamp,until,bufferStart;
  const began=now();
  for(;;){
    signal.throwIfAborted();
    if(now()-began>(seconds*4+30)*1000)invalid();
    const before=samePlayer(original,await inspect(api),chosen);
    signal.throwIfAborted();
    if(!before.playing||before.time===previous){
      bufferStart??=now();
      progress({count:frames.length,time:before.time,paused:true});
      if(now()-bufferStart>15_000)throw Error('暂停或缓冲超过 15 秒，请重新选择。');
      await wait();continue;
    }
    bufferStart=undefined;
    const current=now();
    if(previous!==undefined&&(before.time<previous||before.time-previous>(current-stamp)*before.rate/1000+.55))invalid();
    if(start!==undefined&&before.time>=until)break;
    const image=await api.tabs.captureVisibleTab(original.windowId,{format:'png'});
    signal.throwIfAborted();
    const after=samePlayer(original,await inspect(api),chosen);
    if(!after.playing||after.time<before.time||after.time-before.time>1.25)invalid();
    signal.throwIfAborted();
    const {picture,signature}=await decode(image,before);
    signal.throwIfAborted();
    start??=before.time;until??=Math.min(start+seconds,before.duration);
    const time=(before.time+after.time)/2;
    if(time>until)break;
    const score=frameDelta(last,signature);
    // Each interval contributes its strongest transition. Keep an initial and a final view.
    const slot=Math.min(limit-1,1+Math.floor((time-start)/Math.max(.1,until-start)*(limit-1)));
    const prior=frames.at(-1),first=!prior;
    if(first||score>.8||time-prior.time>2){
      const frame={picture,slot:first?0:slot,time,score};
      if(!first&&slot===prior.slot){
        if(score>prior.score||slot===limit-1)frames[frames.length-1]=frame;
      }else frames.push(frame);
    }
    last=signature;previous=after.time;stamp=now();
    progress({count:frames.length,time});
    if(until-after.time<.85*before.rate)break;
    await wait();
  }
  signal.throwIfAborted();
  return frames;
}
export function makeSheets(frames){
  const sheets=[];
  for(let start=0;start<frames.length;start+=9){
    const group=frames.slice(start,start+9);
    const {width,height}=group[0].picture;
    const scale=Math.min(1,464/Math.max(width,height));
    const w=Math.max(192,Math.round(width*scale)),h=Math.round(height*scale),label=32;
    const sheet=canvas((w+6)*3,(h+label+6)*Math.ceil(group.length/3)),ctx=sheet.getContext('2d');
    ctx.fillStyle='#131a27';ctx.fillRect(0,0,sheet.width,sheet.height);
    ctx.fillStyle='#ffffff';ctx.font='bold 18px monospace';
    group.forEach(({picture,time},i)=>{
      const left=i%3*(w+6)+3,top=Math.floor(i/3)*(h+label+6)+3;
      const n=String(start+i+1).padStart(2,'0'),sec=Math.floor(time);
      const ts=String(Math.floor(sec/60)).padStart(2,'0')+':'+String(sec%60).padStart(2,'0')+'.'+Math.floor(time*10)%10;
      const fw=Math.round(width*scale);
      ctx.drawImage(picture,left+(w-fw)/2,top,fw,h);ctx.fillText('F'+n+'  '+ts,left+5,top+h+23);
    });
    sheets.push(sheet);
  }
  return sheets;
}

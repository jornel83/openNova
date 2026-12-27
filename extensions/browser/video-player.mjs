/**
 * Serialized into a dedicated Chrome isolated world. Keep bindings in that
 * world only. Only a validated frame request can return video pixels. Never
 * return page text, source URLs or DOM handles.
 */
export function playerStep({op='inspect',key,time,pixelsOnly=false}={}){
  // An extension rendering the video into its own canvas never includes HTML
  // controls. A screen capture must always re-inspect with pixelsOnly false.
  const direct=pixelsOnly===true;
  const slot='__openNovaObservedPlayer';
  const previous=globalThis[slot];
  const changed={state:'changed'},unseekable={state:'unseekable'};
  if(window!==window.top)return changed;
  const visible=node=>{
    const r=node.getBoundingClientRect();
    return r.width>0&&r.height>0&&r.left<innerWidth&&r.top<innerHeight&&r.right>0&&r.bottom>0&&
      node.checkVisibility({checkOpacity:true,checkVisibilityCSS:true});
  };
  const shown=selector=>Array.from(document.querySelectorAll(selector)).some(visible);
  const matches=(binding,video)=>binding&&binding.video===video&&binding.doc===document&&
    !binding.expired&&binding.source===video.currentSrc&&binding.object===video.srcObject;

  // An encrypted event can arrive before metadata, while the player still has
  // no usable frame. Remember that evidence across calls in this isolated world.
  const protection=globalThis.__openNovaPlayerProtection??=new WeakMap();
  function isProtected(video){
    if(!protection.has(video)){
      protection.set(video,false);
      const mark=()=>protection.set(video,true);
      video.addEventListener('encrypted',mark,{once:true});
      video.addEventListener('webkitneedkey',mark,{once:true});
    }
    return !!(video.mediaKeys||video.webkitKeys||protection.get(video));
  }
  // srcObject may represent an ordinary MediaSourceHandle with empty currentSrc.
  // Do not sample camera/screen streams or unknown sources, even if they claim
  // a finite duration. Do not infer encryption from the delivery mechanism.
  function supportedObject(source){
    // A dedicated worker can attach its handle in a Window which exposes
    // no MediaSourceHandle constructor. Inspect only the isolated-world
    // native prototype of the object returned by the video element.
    if(typeof globalThis.MediaSourceHandle!=='function'&&
       Object.getPrototypeOf(source)?.[Symbol.toStringTag]==='MediaSourceHandle'&&
       Object.prototype.toString.call(source)==='[object MediaSourceHandle]')return true;
    return [globalThis.MediaSource,globalThis.MediaSourceHandle,globalThis.Blob]
      .some(ctor=>typeof ctor==='function'&&source instanceof ctor);
  }
  // On XHS the finite clip can be rendered by a generated track with an
  // infinite HTMLMediaElement duration. Only follow the public player clock
  // on the detail page. Never seek a stream or inspect its raw track data.
  function noteClock(root,stream,bound){
    const unsupported={state:'unsupported_stream'},loading={state:'loading'};
    if(!direct||!root||location.hostname!=='www.xiaohongshu.com'||
       typeof globalThis.MediaStream!=='function'||!(stream instanceof globalThis.MediaStream)||
       typeof globalThis.MediaStreamTrackGenerator!=='function')return unsupported;
    const [track,...others]=stream.getVideoTracks();
    if(!(track instanceof globalThis.MediaStreamTrackGenerator)||others.length||stream.getAudioTracks().length||
       track.readyState!=='live'||track.kind!=='video'||track.getSettings().displaySurface)return unsupported;
    if(bound&&bound.track!==track)return changed;
    const clock=root.querySelector('xg-time.xgplayer-time');
    const bar=root.querySelector('xg-progress .xgplayer-progress-outer');
    const fill=bar?.querySelector('.xgplayer-progress-played');
    if(!clock||!bar||!fill)return loading;
    function seconds(el){
      const m=/^(\d{1,3}):([0-5]\d)$/.exec(el?.textContent?.trim());
      return m?Number(m[1])*60+Number(m[2]):NaN;
    }
    const current=seconds(clock.querySelector('.xgplayer-time-current'));
    const duration=seconds(clock.querySelector('span:last-child'));
    const width=bar.getBoundingClientRect().width;
    const time=fill.getBoundingClientRect().width/width*duration;
    if(!Number.isFinite(time)||!Number.isFinite(current)||duration<1||width<80||
       time<0||time>duration+.1||Math.abs(current-time)>1.5)return loading;
    if(bound&&(bound.clock!==clock||bound.bar!==bar||bound.duration!==duration))return changed;
    return {track,clock,bar,duration,time:Math.min(time,duration)};
  }
  let crop;
  function inspect(token){
    if(/\/(?:captcha|challenge|website-login\/verify|verify)(?:\/|$)/i.test(location.pathname)||
       shown('iframe[src*="captcha" i],iframe[src*="challenge" i],#captcha,.captcha,.verify-modal,.verify-container,[class*="captcha-" i]'))
      return {state:'challenge'};
    if(/\/(?:website-login|login|signin)(?:\/|$)/i.test(location.pathname)||
       shown('.login-modal,.login-container,.login-mask,.login-dialog,#login-container,[role="dialog"] input[type="password"],[class*="login-wall" i]'))
      return {state:'login'};
    const bound=globalThis[slot];
    if(token!=null&&(!bound||bound.key!==token||!matches(bound,bound.video)||!bound.video.isConnected))return changed;
    if(document.visibilityState!=='visible'||document.pictureInPictureElement||(window.visualViewport?.scale??1)!==1)return {state:'covered'};

    const isNote=/(^|\.)xiaohongshu\.com$/i.test(location.hostname);
    const note=isNote&&Array.from(document.querySelectorAll(
      '#noteContainer,.note-detail-mask,.note-detail-container,.note-detail,[data-type="note-detail"]')).find(visible);
    // An XHS feed can keep playing behind an unopened note, including image-only notes.
    if(isNote&&!note)return token!=null?changed:{state:'no_video'};
    const videos=[];
    for(const video of document.querySelectorAll('video')){
      if(!visible(video)||(note&&!note.contains(video)))continue;
      if(video.closest('[aria-hidden="true"],[data-ad],.ad,.ads,.advertisement,.video-ad,.xgplayer-ad,.xgplayer-ad-playing,.background-video,.video-background,[role="presentation"]'))continue;
      const box=video.getBoundingClientRect();
      if(box.width<144||box.height<96||box.width*box.height<32000)continue;
      videos.push({video,box,area:box.width*box.height});
    }
    if(!videos.length)return token!=null?{state:'covered'}:{state:'no_video'};
    videos.sort((a,b)=>b.area-a.area);
    const {video,box,area}=videos[0];
    if(videos.slice(1).some(v=>v.area*3>=area||!v.video.paused))return {state:'ambiguous'};
    if(token!=null&&!matches(bound,video))return changed;
    if(isProtected(video))return {state:'protected'};
    const root=video.closest('.xgplayer,.xgplayer-container');
    let timeline;
    if(video.srcObject!=null&&!supportedObject(video.srcObject)){
      if(!note)return {state:'unsupported_stream'};
      timeline=noteClock(root,video.srcObject,token!=null?bound:null);
      if(timeline.state)return timeline;
    }
    const duration=timeline?.duration??video.duration,time=timeline?.time??video.currentTime;
    if(video.error||duration===Infinity)return unseekable;
    if((!video.currentSrc&&video.srcObject==null)||video.readyState<1||!Number.isFinite(duration)||duration<=0||
       !Number.isFinite(time)||!video.videoWidth||!video.videoHeight)return {state:'loading'};

    // Reject clipped players, non-centred letterboxing and foreign overlays.
    // Never dismiss dialogs or hide controls to obtain a frame.
    const css=getComputedStyle(video);
    if(box.left<0||box.top<0||box.right>innerWidth||box.bottom>innerHeight||
       css.objectPosition!=='50% 50%'||css.opacity!=='1'||css.filter!=='none'||
       ['Top','Bottom','Left','Right'].some(side=>parseFloat(css['padding'+side])||parseFloat(css['border'+side+'Width'])))
      return {state:'covered'};
    let {width,height}=box;
    if(css.objectFit==='contain'||css.objectFit==='scale-down'){
      const scale=Math.min(width/video.videoWidth,height/video.videoHeight,css.objectFit==='contain'?Infinity:1);
      width=video.videoWidth*scale;
      height=video.videoHeight*scale;
    }else if(!['fill','cover'].includes(css.objectFit))return {state:'covered'};
    if(width<128||height<96||width*height<24000)return {state:'covered'};
    const x=box.left+(box.width-width)/2,y=box.top+(box.height-height)/2,fullHeight=height;
    // Omit the transport strip for screen crops. Direct reads use a stable
    // source rectangle even when pause makes the controls reappear.
    if(root&&!direct){
      for(const bar of root.querySelectorAll('xg-controls,.xgplayer-controls,.xgplayer-progress')){
        if(!visible(bar))continue;
        const r=bar.getBoundingClientRect();
        if(r.left<x+width&&r.right>x&&r.top>=y+height*.78&&r.top<y+height)height=r.top-y;
      }
      if(height<96)return {state:'covered'};
    }
    // Pointer-events:none is common on modal backdrops. Independently reject
    // overlapping input surfaces even when hit-testing would see the video.
    for(const panel of document.querySelectorAll('iframe,input,textarea,[contenteditable="true"],[role="dialog"],[aria-modal="true"]')){
      if(panel.contains(video)||!visible(panel))continue;
      const r=panel.getBoundingClientRect();
      if(r.left>=x+width||r.right<=x||r.top>=y+height||r.bottom<=y)continue;
      // The site header remains laid out behind the XHS note. Only exempt a
      // search field if the hit stack explicitly places it below this video.
      if(direct&&note&&!note.contains(panel)&&panel.matches?.('header input.search-input')){
        const stack=document.elementsFromPoint((Math.max(x,r.left)+Math.min(x+width,r.right))/2,
          (Math.max(y,r.top)+Math.min(y+height,r.bottom))/2);
        if(stack.indexOf(video)>=0&&stack.indexOf(panel)>stack.indexOf(video))continue;
      }
      return {state:'covered'};
    }
    let playbackOverlay=false;
    const checked=new Set();
    function playerSurface(px,py){
      if(document.elementFromPoint(px,py)===video)return true;
      if(!root)return false;
      // Accept only a known transparent player event surface. Check the stack
      // below it as a separate modal may still occlude the actual video.
      for(const el of document.elementsFromPoint(px,py)){
        if(el===video)return true;
        if(!root.contains(el))return false;
        if(el===root)return css.pointerEvents==='none';
        if(checked.has(el))continue;
        const controls=direct&&el.closest('xg-controls,.xgplayer-controls,.xgplayer-progress');
        const start=direct&&el.closest('xg-start,.xgplayer-start,.xgplayer-play');
        // Never ignore posters, fullscreen controls or foreign overlays.
        // Require an actual control inside this player at its expected position.
        if(controls&&root.contains(controls)){
          const r=controls.getBoundingClientRect();
          if(r.top<y+height*.78||r.bottom>y+height+2)return false;
        }else if(start&&root.contains(start)&&!start.closest('.xgplayer-poster')){
          const r=start.getBoundingClientRect();
          if(r.width>width*.45||r.height>height*.45||
            Math.abs(r.left+r.width/2-x-width/2)>width*.15||
            Math.abs(r.top+r.height/2-y-height/2)>height*.15)playbackOverlay=true;
        }else if(el.closest('xg-start,.xgplayer-start,.xgplayer-poster,.xgplayer-play')){
          playbackOverlay=true;
        }else{
          if(!el.matches('xg-video-container,.xg-video-container,.xgplayer-screen,.xgplayer-mask,.xgplayer-video,.xgplayer-video-container'))return false;
          const s=getComputedStyle(el);
          if(s.backgroundColor!=='rgba(0, 0, 0, 0)'||s.backgroundImage!=='none'||s.filter!=='none'||
            s.backdropFilter!=='none'||s.boxShadow!=='none'||el.childNodes.length!==el.childElementCount||
            ['::before','::after'].some(p=>getComputedStyle(el,p).content!=='none'))return false;
        }
        checked.add(el);
      }
      return false;
    }
    for(const u of [.02,.16,.33,.5,.67,.84,.98]){
      for(const v of [.02,.16,.33,.5,.67,.84,.98]){
        if(!playerSurface(x+width*u,y+height*v))return {state:'covered'};
      }
    }
    if(!matches(bound,video)){
      const binding={...timeline,video,doc:document,source:video.currentSrc,object:video.srcObject,
        key:Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')};
      video.addEventListener('emptied',()=>{binding.expired=true;},{once:true});
      globalThis[slot]=binding;
    }
    // A poster or unresolved pause overlay requires ordinary playback.
    if(playbackOverlay)return {state:'covered',key:globalThis[slot].key};
    // Metadata-only players can require playback before decoding frame zero.
    // Give the caller a binding for muted play, never a crop for capture.
    if(video.readyState<2||video.seeking)return {state:'loading',key:globalThis[slot].key};
    if(op==='frame'){
      // Canvas reads the underlying video. Restrict it to the same visible
      // source area as the player, including a centred cover crop and controls.
      const vw=video.videoWidth,vh=video.videoHeight;
      const scale=Math.max(width/vw,fullHeight/vh);
      const sw=css.objectFit==='cover'?width/scale:vw;
      const sh=css.objectFit==='cover'?fullHeight/scale:vh;
      crop=[(vw-sw)/2,(vh-sh)/2,sw,sh*height/fullHeight];
    }
    return {state:'ready',key:globalThis[slot].key,duration,time,...(timeline?{realtime:true}:{}),
      rect:{x,y,width,height},videoWidth:video.videoWidth,videoHeight:video.videoHeight,paused:video.paused};
  }

  if(op==='inspect')return inspect(key);
  if(!previous||previous.key!==key||!['seek','play','frame'].includes(op))return changed;
  const current=inspect(key);
  if(current.state!=='ready'&&!(op==='play'&&['loading','covered'].includes(current.state)&&current.key===key))return current;
  const video=previous.video;
  if(op==='frame'){
    const unreadable={state:'unreadable'};
    try{
      const canvas=document.createElement('canvas');
      const ctx=canvas.getContext('2d',{alpha:false});
      // Keep a single resolution per player so a detail-heavy JPEG does not
      // reset the contact-sheet decoder midway through a sequence.
      const scale=Math.min(1,640/Math.max(crop[2],crop[3]));
      const size=previous.size??={
        width:Math.max(1,Math.round(crop[2]*scale)),
        height:Math.max(1,Math.round(crop[3]*scale)),
        aspect:crop[2]/crop[3],
      };
      if(Math.abs(crop[2]/crop[3]/size.aspect-1)>.02)return changed;
      canvas.width=size.width;
      canvas.height=size.height;
      ctx.drawImage(video,...crop,0,0,canvas.width,canvas.height);
      // Keep the base64 result below the 128 KiB bridge packet limit.
      for(const quality of [.78,.60,.38,.18]){
        const prefix='data:image/jpeg;base64,';
        const data=canvas.toDataURL('image/jpeg',quality);
        if(!data.startsWith(prefix)||data.length<=prefix.length)return unreadable;
        if(data.length-prefix.length>112*1024)continue;
        const end=inspect(key);
        if(end.state!=='ready')return end;
        if(end.videoWidth!==current.videoWidth||end.videoHeight!==current.videoHeight||
          end.duration!==current.duration||Math.abs(end.time-current.time)>.55||
          Object.keys(current.rect).some(k=>current.rect[k]!==end.rect[k]))return changed;
        return {...current,jpeg:data.slice(prefix.length)};
      }
      return unreadable;
    }catch{
      // A cross-origin player can display a video that refuses pixel reads.
      // Never request additional privileges or disclose the canvas exception.
      return isProtected(video)?{state:'protected'}:unreadable;
    }
  }
  if(op==='seek'&&(current.realtime||!Number.isFinite(time)||time<0||time>=video.duration))return unseekable;
  video.muted=true;
  if(op==='play'){
    return new Promise(resolve=>{
      const timer=setTimeout(()=>resolve(unseekable),2800);
      let playback;
      try{playback=video.play();}catch{clearTimeout(timer);resolve(unseekable);return;}
      Promise.resolve(playback).then(()=>{
        clearTimeout(timer);
        resolve(video.muted&&!video.paused?inspect(key):unseekable);
      },()=>{clearTimeout(timer);resolve(unseekable);});
    });
  }

  video.pause();
  return new Promise(resolve=>{
    let raf,frame,done=false,seeked=false,presented=false,paints=0;
    const finish=state=>{
      if(done)return;
      done=true;
      clearTimeout(timer);
      if(raf!=null)cancelAnimationFrame(raf);
      if(frame!=null)video.cancelVideoFrameCallback(frame);
      video.removeEventListener('seeked',onSeeked);
      resolve(state);
    };
    const onSeeked=()=>{seeked=true;};
    const timer=setTimeout(()=>{
      const last=inspect(key);
      finish(['ready','loading'].includes(last.state)?unseekable:last);
    },2800);
    function check(){
      if(done)return;
      if(!matches(previous,video)||!video.isConnected||globalThis[slot]!==previous)return finish(changed);
      if(isProtected(video))return finish({state:'protected'});
      if(!video.paused||!video.muted)return finish(unseekable);
      if(!video.seeking&&video.readyState>=2&&Math.abs(video.currentTime-time)<.12&&(seeked||presented)){
        // A paused player may not present a new frame for a same-frame seek.
        // Require actual seek completion and two paint ticks in that case.
        if(++paints>=2)return finish(inspect(key));
      }else paints=0;
      raf=requestAnimationFrame(check);
    }
    try{
      video.addEventListener('seeked',onSeeked);
      if(video.requestVideoFrameCallback){
        frame=video.requestVideoFrameCallback((_,meta)=>{
          presented=Number.isFinite(meta.mediaTime)&&Math.abs(meta.mediaTime-time)<.12;
        });
      }
      video.currentTime=time;
      raf=requestAnimationFrame(check);
    }catch{finish(unseekable);}
  });
}

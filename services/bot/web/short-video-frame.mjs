import {CHAT_IMAGE_MAX_BYTES} from '../chat-image-spec.mjs';

// Use the selected cut's clock, never the editable storyboard. Floors avoid
// rounding a frame just before a cut into the next shot.
export function framePosition(version,position){
  const {shotSeconds,seconds,fps}=version;
  if(!Array.isArray(shotSeconds)||!shotSeconds.length||
    !shotSeconds.every(s=>Number.isSafeInteger(s)&&s>0)||
    shotSeconds.reduce((n,s)=>n+s,0)!==seconds)throw Error('无法定位此版本的镜头，请刷新后重试。');
  if(!Number.isFinite(position)||position<0)throw Error('无法读取播放位置，请重新播放后取帧。');
  const last=seconds-1/(fps===24?24:30);
  const time=Math.floor((position>=seconds?last:position)*1000)/1000;
  let end=0;
  const shotIndex=shotSeconds.findIndex(s=>{end+=s;return time<end;});
  return {time,shotIndex};
}

export async function captureFrame(player,version,url){
  player.pause();
  if(player.seeking||player.readyState<2||!player.videoWidth||!player.videoHeight||player.error)
    throw Error('画面尚未就绪，请等视频加载后重试。');
  const source=new URL(url,window.location.href);
  if(source.origin!==window.location.origin||!['http:','https:'].includes(source.protocol)||
    (player.currentSrc||player.src)!==source.href)throw Error('播放来源已变化，请重新载入成片。');
  const {time,shotIndex}=framePosition(version,player.currentTime);
  const canvas=document.createElement('canvas');
  const scale=Math.min(1,1600/Math.max(player.videoWidth,player.videoHeight));
  canvas.width=Math.max(1,Math.round(player.videoWidth*scale));
  canvas.height=Math.max(1,Math.round(player.videoHeight*scale));
  let blob;
  try{
    canvas.getContext('2d').drawImage(player,0,0,canvas.width,canvas.height);
    blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',.9));
  }catch{
    throw Error('无法读取这一帧，请重新载入成片，或粘贴截图。');
  }finally{
    canvas.width=canvas.height=0;
  }
  if(!blob?.size||blob.type!=='image/jpeg'||blob.size>CHAT_IMAGE_MAX_BYTES)
    throw Error('未能保存这一帧，请重试或粘贴截图。');
  const name='第'+version.number+'版-第'+(shotIndex+1)+'镜-'+time.toFixed(3)+'秒.jpg';
  const file=new File([blob],name,{type:blob.type});
  return {file,version:version.number,video:version.video,time,shotIndex};
}

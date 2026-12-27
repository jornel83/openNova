import {inspectWorkPage,samplePlayer,makeSheets,watchTarget} from './short-video-observe.mjs';

const $=id=>document.getElementById(id);
const show=text=>{$('info').textContent=text;};
let work,controller;
function lock(busy){
  for(const id of ['player','length','inspect','start'])$(id).disabled=busy;
  $('stop').disabled=!busy;
}
function clear(){
  $('sheets').replaceChildren();$('review').hidden=true;
}
function reset(){
  clear();work=null;$('controls').hidden=true;$('player').replaceChildren();
}
$('inspect').onclick=async e=>{
  if(!e.isTrusted||controller)return;
  reset();$('inspect').disabled=true;
  try{
    work=await inspectWorkPage(chrome);
    if(!work.players.length)return show('未发现完整可见的播放器。请绑定普通网页、移开遮挡，或改用本地视频。');
    show('工作页 · '+work.host);
    work.players.forEach((v,i)=>{
      const desc='播放器 '+(i+1)+' · 左上角 ('+Math.round(v.x)+', '+Math.round(v.y)+') · '+v.duration.toFixed(1)+' 秒';
      $('player').add(new Option(desc,i));
    });
    $('controls').hidden=false;
  }catch{show('未能查看工作页。请重新绑定可播放的 HTTP(S) 页面。');}
  finally{$('inspect').disabled=false;}
};
$('start').onclick=async e=>{
  if(!e.isTrusted||controller||!work)return;
  lock(true);clear();
  const original=work,chosen=original.players[Number($('player').value)];
  controller=new AbortController();
  const signal=controller.signal;
  const release=watchTarget(chrome,original,()=>controller?.abort());
  try{
    const frames=await samplePlayer({api:chrome,original,chosen,seconds:Number($('length').value),signal,
      progress:({count,time,paused})=>show((paused?'请开始播放或等待缓冲':'观察中')+' · '+time.toFixed(1)+' 秒 · 已选 '+count+' 帧')});
    if(!frames.length)throw Error('no_frames');
    const pages=makeSheets(frames),tag=Date.now();
    pages.forEach((sheet,i)=>{
      const button=document.createElement('button');
      button.textContent='保存第 '+(i+1)+' 页';
      button.onclick=event=>{
        if(!event.isTrusted)return;
        const a=document.createElement('a');
        a.download='OpenNova-'+tag+'-'+(i+1)+'.jpg';
        a.href=sheet.toDataURL('image/jpeg',.89);a.click();
      };
      $('sheets').append(sheet,button);
    });
    show('已结束 · '+frames.length+' 帧 · '+pages.length+' 页，未上传');
    $('review').hidden=false;$('controls').hidden=true;
  }catch(error){
    reset();show(signal.aborted?'已停止，画面已丢弃。':
      /^(工作页|视频发生|暂停或|未取得)/u.test(error.message)?error.message:
      '观察中断。请检查页面是否仍可播放并重新绑定，或改用本地视频。');
  }finally{release();controller=null;lock(false);}
};
$('stop').onclick=()=>controller?.abort();
$('discard').onclick=()=>{reset();show('已丢弃。已另存的文件不会自动删除。');};
window.addEventListener('pagehide',()=>{controller?.abort();reset();});

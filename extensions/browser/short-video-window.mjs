// A separate window keeps the original, explicitly bound video tab active.
document.getElementById('watch').addEventListener('click',event=>{
  if(!event.isTrusted)return;
  event.preventDefault();
  chrome.windows.create({url:chrome.runtime.getURL('short-video.html'),type:'popup',width:438,height:730});
});

import {observationSite} from './video-site.mjs';

const $=id=>document.getElementById(id);
const profiles={main:'主空间',beta:'Beta 空间',test:'测试空间'};
const show=value=>{$('result').textContent=value;};
let current,updating=false,revision=0,timer;
async function send(message){
  const response=await chrome.runtime.sendMessage(message);
  if(!response||response.error)throw Error();
  return response;
}
function display(data){
  if(current?.profile!==data.profile||current?.base!==data.base){
    $('base').value=data.base||'';$('code').value='';$('host').value='';show('');
  }
  $('state').textContent=[profiles[data.profile],data.state].filter(Boolean).join(' · ');
  $('fallback').hidden=!data.manual;
  const prompt=data.prompt;
  const pending=!!prompt&&prompt.until>Date.now()&&prompt.target===observationSite(prompt.site);
  $('approval').hidden=!pending;
  $('site').textContent=pending?prompt.target:'';
  $('redirect').hidden=!pending||prompt.site===prompt.target;
  if(current?.prompt?.id!==prompt?.id)show('');
  if(!current||current.profile!==data.profile||JSON.stringify(current.granted)!==JSON.stringify(data.granted)){
    $('grants').textContent=data.granted?.length?'':'当前空间暂无已授权站点。';
    for(const site of data.granted||[]){
      const row=document.createElement('div'),button=document.createElement('button');
      row.textContent=site;button.textContent='撤销';
      action(button,async()=>{await send({type:'revoke',profile:data.profile,site});return '已撤销此空间的站点授权。';});
      row.append(button);$('grants').append(row);
    }
  }
  current=data;
}
async function refresh(){
  const id=++revision;
  try{
    const data=await send({type:'status'});
    if(id===revision)display(data);
  }catch{if(id===revision)$('state').textContent='暂时无法读取连接状态，请重试。';}
}
function action(button,run){
  button.addEventListener('click',async event=>{
    if(!event.isTrusted||updating)return;
    updating=true;button.disabled=true;++revision;
    try{
      const result=await run();
      await refresh();show(result);
    }catch{
      await refresh();show('操作未完成。请核对当前空间和站点，返回工作台重新连接，或使用手动配对。');
    }finally{updating=false;button.disabled=false;}
  });
}
async function decide(allow){
  const {profile,prompt}=current;
  if(!prompt||prompt.until<=Date.now()||observationSite(prompt.site)!==prompt.target)throw Error();
  const site=prompt.target;
  // Keep this call in the original user gesture. No worker round trip first.
  const consent=allow&&await chrome.permissions.request({origins:['https://'+site+'/*']}).catch(()=>false);
  const result=await send({type:'site-decision',id:prompt.id,site,allow:consent,profile});
  return result.approved?'已授权。请返回工作台继续。':'未授权。可从工作台重新发起连接。';
}
action($('allow'),()=>decide(true));
action($('deny'),()=>decide(false));
action($('pair'),async()=>{
  const code=$('code').value.trim();$('code').value='';
  await send({type:'pair',base:$('base').value.trim(),code});
  return '已配对，正在确认连接。';
});
action($('confirm'),async()=>{
  const site=$('host').value.trim();
  if(!observationSite(site))return '请输入受支持的视频域名。';
  const data=await send({type:'manual-site',profile:current.profile,site});
  return data.prompt?'请在上方确认站点权限。':'此站点已获授权。';
});
action($('unpair'),async()=>{await send({type:'unpair',profile:current?.profile});return '已断开配对。';});
action($('reconnect'),async()=>{await send({type:'reconnect'});return '正在重新检查当前空间。';});
action($('status'),async()=>'');
for(const [id,method] of [['windows','windows.ensure'],['read','read']]){
  action($(id),async()=>{
    const data=await send({type:'local-command',method,args:{}});
    return data.snapshot?.text||'操作已完成。';
  });
}
function watch(){
  window.clearInterval(timer);
  const until=Date.now()+65000;
  if(!updating)void refresh();
  timer=window.setInterval(()=>{
    if(Date.now()>=until||document.hidden)window.clearInterval(timer);
    if(!updating&&!document.hidden)void refresh();
  },850);
}
window.addEventListener('focus',watch);
document.addEventListener('visibilitychange',watch);
chrome.storage.onChanged.addListener((changes,area)=>{
  if(area==='session'&&(changes.approvalRevision||changes.activeScope))watch();
});
watch();

import React,{useLayoutEffect,useMemo,useRef,useState} from 'react';
import {api} from './workbench-data.mjs';
import {researchLink} from './short-video-reference.mjs';
import {Btn,PairVideoBrowser} from './short-video-shared.jsx';

const videoStates=new Set(['not_installed','disconnected','connecting','permission','denied','ready','legacy','offline','unavailable']);
const allowed=(site,result)=>result?.read===true&&result.state===(site?'ready':'readable');
function checked(value,site){
  if(typeof value?.read!=='boolean'||typeof value.search!=='boolean'||value.site!==undefined&&value.site!==site||
    !(value.state==='disabled'||value.state==='unavailable'||(site?videoStates.has(value.state):value.state==='readable'))||
    value.state==='disabled'&&value.read||!value.read&&!['disabled','unavailable'].includes(value.state))throw Error();
  return {read:value.read,search:value.search,state:value.state};
}

// A fresh scope for each edit (even A -> B -> A). Never send the input, a
// project identifier or a sharing token to the connection or status routes.
export function useLinkAccess(projectId,url,{local=false,videoOnly=false}={}){
  const scope=useMemo(()=>{
    const {site,invalid}=researchLink(url);
    return {site:local?undefined:site,local:!!site&&local,invalid:invalid||videoOnly&&!site,empty:!url.trim()};
  },[projectId,url,local,videoOnly]);
  const controller=useRef(null),setting=useRef(null);
  const [snapshot,show]=useState(null);
  const current=snapshot?.scope===scope?snapshot:null;
  useLayoutEffect(()=>{
    if(scope.empty||scope.invalid)return;
    const {site}=scope;
    let closed=false,inflight,next,deadline=0,last,attempted=false;
    function schedule(){
      if(!site||closed||inflight||document.hidden||!last?.read)return;
      const waiting=['connecting','permission'].includes(last?.state);
      if(waiting&&!deadline)deadline=Date.now()+60000;
      if(waiting&&Date.now()>=deadline){
        show({scope,...last,attempted,expired:true});
        return;
      }
      next=setTimeout(()=>request('status',true),waiting?2000:15000);
    }
    async function request(action,silent=false){
      // A background probe must not swallow a click or complete over a
      // later permission change. Explicit actions are single-flight.
      if(closed||inflight&&(silent||!inflight.silent))return false;
      if(action==='enableRead'&&last?.state!=='disabled')return false;
      if(action==='disableRead'&&!last?.read)return false;
      if(['connect','install'].includes(action)&&(!site||!last?.read))return false;
      clearTimeout(next);
      inflight?.cancel();
      const op=inflight={silent};
      if(action==='connect')attempted=true;
      if(!silent){
        deadline=0;
        show({scope,...last,attempted,busy:action});
      }
      try{
        const timeout=new Promise((_,reject)=>{
          op.cancel=reject;
          op.timer=setTimeout(reject,12000);
        });
        // The setting belongs to this data space, not the edited URL. If
        // the author pastes a new link during a change, check its own site
        // only after that change settles. Never reuse the old site's reply.
        if(setting.current){
          await Promise.race([setting.current,timeout]);
          if(closed||op!==inflight)return false;
        }
        const body=site?{action,site}:{action};
        const call=api.call('browser-access',body);
        if(action==='enableRead'||action==='disableRead'){
          const pending=setting.current=Promise.resolve(call);
          const done=()=>{if(setting.current===pending)setting.current=null;};
          pending.then(done,done);
        }
        const value=await Promise.race([call,timeout]);
        if(closed||op!==inflight)return false;
        last=checked(value,site);
        if(action==='disableRead'&&last.read||action==='enableRead'&&!last.read)throw Error();
        if(!['connecting','permission'].includes(last.state))deadline=0;
        show({scope,...last,attempted});
        return allowed(site,last);
      }catch{
        if(!closed&&op===inflight){
          last={state:'error',settingError:['enableRead','disableRead'].includes(action)};
          show({scope,...last});
        }
        return false;
      }finally{
        clearTimeout(op.timer);
        if(op===inflight){
          inflight=null;
          schedule();
        }
      }
    }
    const refresh=()=>{
      clearTimeout(next);
      if(!document.hidden)void request('status',true);
    };
    controller.current={scope,request};
    void request('status');
    document.addEventListener('visibilitychange',refresh);
    window.addEventListener('focus',refresh);
    return ()=>{
      closed=true;
      controller.current=null;
      clearTimeout(next);
      inflight?.cancel();
      document.removeEventListener('visibilitychange',refresh);
      window.removeEventListener('focus',refresh);
    };
  },[scope]);
  return {...scope,...current,ready:allowed(scope.site,current)&&!current.busy,
    request:action=>controller.current?.scope===scope&&controller.current.request(action)};
}

const states={
  disabled:['当前无法读取网页。启用后仅读取当前数据空间中用户提供的链接，主题搜索设置不变。','启用网页读取','enableRead'],
  readable:['开始调研时将读取网页正文。'],
  not_installed:['尚未检测到扩展，已安装也可以直接连接。','一键连接浏览器','connect'],
  disconnected:['尚未连接当前 Chrome。','一键连接浏览器','connect'],
  connecting:['正在连接 Chrome，请在浏览器中确认。'],
  permission:['请在 Chrome 的 OpenNova 扩展中确认此站点的访问权限。','前往扩展确认','connect'],
  denied:['站点权限未授予或已撤销。','重新授权','connect'],
  ready:['浏览器已连接'],
  legacy:['当前扩展版本过旧，请更新后重新检查。','查看更新指引','install'],
  offline:['浏览器已离线，请打开 Chrome。','重新连接','connect'],
  unavailable:['浏览器连接暂不可用。','重新连接','connect'],
  error:['未能确认读取或连接状态，请稍后重试。'],
};
const progress={connect:'正在连接…',install:'正在打开指引…',enableRead:'正在启用…',disableRead:'正在关闭…',status:'正在检查…'};
function MoreAccess({access}){
  const {site,request,busy,state}=access;
  const [open,toggle]=useState(false);
  const manual=site&&['not_installed','disconnected','offline','unavailable'].includes(state);
  return <details onToggle={e=>toggle(e.currentTarget.open)}>
    <summary>更多选项</summary>
    <div className="sv-row">
      <small className="sv-grow">关闭后，当前数据空间将停止读取用户提供的链接。草稿、主题搜索和浏览器站点权限保留，可随时重新启用。</small>
      <Btn disabled={!!busy} onClick={()=>request('disableRead')}>{busy==='disableRead'?progress.disableRead:'关闭网页读取'}</Btn>
    </div>
    {open&&manual&&<div className="sv-row">
      <small className="sv-grow">若扩展支持手动配对，可在此获取配对码。完成后仍需核对站点权限。</small>
      <PairVideoBrowser key={state}/>
    </div>}
  </details>;
}

export function LinkAccess({access,clear,edit,retry=false}){
  const {site,invalid,local,state,expired,request,busy,attempted}=access;
  const [label,actionLabel,action]=state==='not_installed'&&attempted&&busy!=='connect'?
    ['还未检测到扩展。请按指引检查安装情况，完成后重新检查。','查看安装指引','install']:
    states[state]??['正在检查链接…'];
  const message=invalid?'请使用有效的公开网页链接，不包含用户名、密码或端口。':
    access.settingError?'未能确认网页读取设置是否生效，请重新检查。':
    expired?'等待确认超时。完成浏览器操作后，请重新检查。':
    local&&state==='readable'?'将使用本地视频或已保存的画面。若要查看链接中的视频，请先移除这些素材。':label;
  const guide=site&&action!=='install'&&['not_installed','disconnected','offline','unavailable','connecting'].includes(state);
  return <div className="sv-browser sv-tip" data-state={state}>
    <div className="sv-row">
      <span className="sv-grow" role={invalid||['disabled','denied','error'].includes(state)?'alert':'status'}>
        {site&&<strong>{site} · </strong>}{message}
      </span>
      {action&&(action!=='connect'||site&&access.read)&&
        <Btn soft disabled={!!busy} onClick={()=>request(action)}>{busy===action?progress[action]:actionLabel}</Btn>}
      {guide&&<Btn disabled={!!busy} onClick={()=>request('install')}>{busy==='install'?progress.install:'查看安装指引'}</Btn>}
      {!invalid&&(site||['error','unavailable'].includes(state))&&
        <Btn disabled={!!busy} onClick={()=>request('status')}>{busy==='status'?progress.status:'重新检查'}</Btn>}
      {edit&&<Btn onClick={edit}>单独编辑链接</Btn>}
      {clear&&<Btn onClick={clear}>移除链接</Btn>}
    </div>
    {site&&state==='ready'?<small>{retry?'保留当前调研文字。':''}调研时将在当前 Chrome 的新标签页打开视频，沿用已有登录状态。请保持标签页可见。只将视频画面拼图发送给视觉模型，不复制登录信息，不录音。</small>:
      (invalid||site||state!=='readable')&&<small>{site&&'连接时只核对站点，不会启动调研。'}{clear?'也可移除链接，粘贴正文或使用本地素材。':'可返回修改选题，改用正文或本地素材。'}</small>}
    {access.read&&<MoreAccess access={access}/>}
  </div>;
}

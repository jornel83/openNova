// Private per-connection session. The host can request a supported public
// video, never an arbitrary tab, page script, crop or browser storage value.
import {playerStep} from './video-player.mjs';
import {browserPolicy,canObserveVideo} from './video-site.mjs';

const changed={state:'changed'};
export function createVideoSession(api,allowed=async()=>true){
  let session=null;
  const ownsTab=id=>Number.isInteger(id)&&session?.tab===id;
  async function close(){
    const s=session;
    if(!s)return;
    session=null;clearTimeout(s.timer);
    if(!Number.isInteger(s.tab))return;
    try{
      const tab=await api.tabs.get(s.tab);
      const url=tab.pendingUrl||tab.url;
      // Don't close a tab repurposed by the user, even during cancellation.
      if(tab.windowId===s.window&&(s.policy(url)||url==='about:blank'&&!s.document))
        await api.tabs.remove(s.tab);
    }catch{} // It may already have been closed by its owner.
  }
  const keepAlive=s=>{
    clearTimeout(s.timer);
    s.timer=setTimeout(()=>{if(session===s)void close();},30000);
  };
  async function open({session:id,url},cancelled){
    if(session)return {state:'busy'};
    if(!canObserveVideo(url)||url.length>2048)return changed;
    const s=session={id,policy:browserPolicy(url)};
    try{
      const win=await api.windows.getLastFocused({windowTypes:['normal']});
      if(!Number.isInteger(win?.id)||win.incognito||win.state==='minimized'||session!==s||cancelled())throw Error();
      s.window=win.id;
      const tab=await api.tabs.create({windowId:win.id,url:'about:blank',active:false});
      if(session!==s||cancelled()){
        await api.tabs.remove(tab.id);throw Error();
      }
      s.tab=tab.id;keepAlive(s);
      await api.tabs.update(s.tab,{muted:true});
      if(session!==s||cancelled())throw Error();
      await api.tabs.update(s.tab,{url:url.replace(/^http:/iu,'https:'),active:true});
      return {state:'opened'};
    }catch{
      if(session===s)await close();
      return {state:'browser_navigation'};
    }
  }
  async function execute(args,cancelled=()=>false){
    if(!args||typeof args.session!=='string'||!/^[-\w]{16,80}$/u.test(args.session)||cancelled())return changed;
    if(args.op==='open')return open(args,cancelled);
    const s=session;
    if(!s||s.id!==args.session)return changed;
    if(args.op==='close'){await close();return {state:'closed'};}
    if(!['inspect','seek','play','frame'].includes(args.op)||!Number.isInteger(s.tab))return changed;
    if(s.key&&args.key!==s.key||!s.key&&args.op!=='inspect'&&!(args.op==='play'&&s.starting&&args.key===s.starting))return changed;
    keepAlive(s);
    const tab=await api.tabs.get(s.tab).catch(()=>null);
    if(!tab||tab.windowId!==s.window||tab.discarded)return {state:'browser_closed'};
    if(!tab.active)return {state:'inactive'};
    if(tab.pendingUrl||tab.url==='about:blank')return s.key?changed:{state:'loading'};
    const type=s.policy(tab.url);
    if(type==='login')return {state:'login'};
    if(type==='short')return {state:'loading'};
    if(type!=='target'||s.url&&tab.url!==s.url||cancelled())return changed;
    // Check the document that actually loaded, not a redirector or activeTab.
    if(!await allowed(new URL(tab.url).hostname))return {state:'permission'};
    if(session!==s||cancelled())return changed;
    const target=s.document?{tabId:s.tab,documentIds:[s.document]}:{tabId:s.tab,frameIds:[0]};
    const input={op:args.op,key:args.key,time:args.time,pixelsOnly:true};
    let item;
    try{
      [item]=await api.scripting.executeScript({target,world:'ISOLATED',func:playerStep,args:[input]});
    }catch{
      if(s.document)return changed;
      if(tab.status!=='complete')return {state:'loading'};
      const granted=await api.permissions.contains({origins:[new URL(tab.url).origin+'/*']});
      return {state:granted?'browser_navigation':'permission'};
    }
    if(!item?.documentId||item.frameId!==0||s.document&&s.document!==item.documentId||!item.result?.state)return changed;
    const check=await api.tabs.get(s.tab).catch(()=>null);
    if(s!==session||cancelled()||!check?.active||check.windowId!==s.window||check.pendingUrl||check.url!==tab.url)return changed;
    const view=item.result;
    if(view.key){
      if(s.key&&view.key!==s.key)return changed;
      if(view.state==='ready'){s.key=view.key;s.document=item.documentId;s.url=tab.url;}
      else if(!s.key)s.starting=view.key;
    }
    if(view.state==='ready'&&!s.key)return changed;
    return view;
  }
  return {close,ownsTab,execute};
}

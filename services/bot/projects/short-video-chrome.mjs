// Only the app's temporary Chrome process is reachable over these two child
// pipes. No listening port, profile reuse, tab discovery in the user's browser,
// shell, or URL on the command line.
import {spawn} from 'node:child_process';
import {mkdtemp,rm,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const executable='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const closed=()=>Error('browser_closed');

export async function openVideoBrowser({signal,headless=false}){
  signal.throwIfAborted();
  try{await access(executable);}catch{throw Error('browser_missing');}
  const profile=await mkdtemp(join(tmpdir(),'opennova-player-'));
  const {HOME,PATH,TMPDIR,LANG}=process.env;
  const child=spawn(executable,[
    '--user-data-dir='+profile,'--remote-debugging-pipe','--no-first-run','--no-default-browser-check',
    '--disable-extensions','--disable-sync','--disable-background-networking','--disable-component-update',
    '--disable-default-apps','--disable-notifications','--disable-save-password-bubble','--mute-audio',
    '--window-size=1160,880',...(headless?['--headless=new','--host-resolver-rules=MAP * ~NOTFOUND']:[]),'about:blank',
  ],{stdio:['ignore','ignore','ignore','pipe','pipe'],env:{HOME,PATH,TMPDIR,LANG}});
  const [, , ,writer,reader]=child.stdio;
  let serial=0,buffer='',ended=false,sessionId,handleDocument;
  const pending=new Map();
  function end(){
    ended=true;
    for(const p of pending.values()){clearTimeout(p.timer);p.reject(closed());}
    pending.clear();
  }
  const exit=new Promise(resolve=>{
    child.once('exit',resolve);
    child.once('error',()=>{end();resolve();});
  });
  child.once('exit',end);
  writer.on('error',end);reader.on('error',end);reader.on('end',end);
  reader.setEncoding('utf8');
  reader.on('data',chunk=>{
    if(ended)return;
    buffer+=chunk;
    if(buffer.length>8*1024*1024)return end();
    for(let n;(n=buffer.indexOf('\0'))!==-1;){
      let m;
      try{m=JSON.parse(buffer.slice(0,n));}catch{return end();}
      buffer=buffer.slice(n+1);
      if(m.id){
        const p=pending.get(m.id);
        if(p)m.error?p.reject(Error('browser_command')):p.resolve(m.result);
      }else if(m.sessionId===sessionId&&m.method==='Fetch.requestPaused'){
        // Do not expose headers, response bodies or browser storage to callers.
        const {requestId,request,frameId}=m.params;
        handleDocument({requestId,url:request.url,frameId}).catch(end);
      }else if(m.method==='Target.detachedFromTarget'&&m.params.sessionId===sessionId)end();
    }
  });
  function call(method,params={},session=sessionId){
    if(ended||signal.aborted)return Promise.reject(closed());
    const id=++serial;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('browser_timeout')),12000);
      pending.set(id,{resolve,reject,timer});
      writer.write(JSON.stringify({id,method,params,sessionId:session})+'\0');
    }).finally(()=>{clearTimeout(pending.get(id)?.timer);pending.delete(id);});
  }
  function cancel(){
    end();
    if(writer.writable&&!writer.writableEnded)writer.end(JSON.stringify({id:++serial,method:'Browser.close'})+'\0');
  }
  async function close(){
    signal.removeEventListener('abort',cancel);
    cancel();
    const wait=()=>Promise.race([exit.then(()=>true),delay(1500,false,{ref:false})]);
    if(!await wait()){child.kill('SIGTERM');if(!await wait()){child.kill('SIGKILL');await exit;}}
    await rm(profile,{recursive:true,force:true,maxRetries:3,retryDelay:100});
  }
  signal.addEventListener('abort',cancel,{once:true});
  try{
    await call('Browser.setDownloadBehavior',{behavior:'deny'});
    const {targetInfos}=await call('Target.getTargets');
    const page=targetInfos.find(t=>t.type==='page'&&t.url==='about:blank');
    const targetId=page?.targetId??(await call('Target.createTarget',{url:'about:blank'})).targetId;
    sessionId=(await call('Target.attachToTarget',{targetId,flatten:true})).sessionId;
    await call('Page.enable');
    await call('Emulation.setDeviceMetricsOverride',{width:1140,height:760,deviceScaleFactor:1,mobile:false});
    const frame=async()=>(await call('Page.getFrameTree')).frameTree.frame;
    async function navigate(url,allowed){
      const top=(await frame()).id;
      handleDocument=async({requestId,url,frameId})=>{
        if(allowed(url,frameId===top))await call('Fetch.continueRequest',{requestId});
        else await call('Fetch.failRequest',{requestId,errorReason:'BlockedByClient'});
      };
      await call('Fetch.enable',{patterns:[{resourceType:'Document',requestStage:'Request'}]});
      const result=await call('Page.navigate',{url});
      if(result.errorText||result.isDownload)throw Error('browser_navigation');
    }
    return {call,frame,navigate,close};
  }catch(e){await close();throw e;}
}

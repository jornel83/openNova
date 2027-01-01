import {WebSocketServer,WebSocket} from 'ws';
import {randomBytes,randomUUID,createHash,timingSafeEqual} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {VERSION,MAX_PACKET,METHODS,extensionOrigin,id,pageContext,result,videoCommand} from './protocol.mjs';
import {createAccessBroker} from './browser-access.mjs';
import {observationSite,secureVideoUrl,videoHost} from '../../../extensions/browser/video-site.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex');
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.length===b.length&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
export function createBrowserBridge({server,home,onContext=()=>{},now=Date.now,authTimeoutMs=5000,browserNative}) {
 mkdirSync(home,{recursive:true,mode:0o700});
 const credentialPath=join(home,'browser-credential.json'),journalPath=join(home,'browser-commands.json');
 const read=(path,fallback)=>{try{return JSON.parse(readFileSync(path,'utf8'));}catch(e){if(e.code==='ENOENT')return fallback;throw e;}};
 const write=(path,value)=>{writeFileSync(path+'.tmp',JSON.stringify(value),{mode:0o600});renameSync(path+'.tmp',path);};
 let credential=read(credentialPath,null),pair=null,active=null,closed=false;
 const journal=new Map(read(journalPath,[]).map(([key,value])=>[key,{...value,result:{id:key,status:'unknown',error:'host_restarted'}}]));
 const pending=new Map(),sockets=new Set(),videoIds=new Map();
 const access=createAccessBroker({server,home,now,native:browserNative,active:()=>active,credential:()=>credential,
   onRevoked(site){
     if(active?.observation?.site===site)active.observation=null;
     for(const [key,p] of pending)if(p.site===site){
       active.send(JSON.stringify({type:'cancel',id:key}));
       settle(key,{id:key,status:'completed',video:{state:'permission'}});
     }
   }});
 const persist=()=>{
   const entries=[...journal].map(([key,v])=>[key,{fingerprint:v.fingerprint,deadlineAt:v.deadlineAt,confirmed:v.confirmed}]);
   try{write(journalPath,entries);}catch(error){
     // The temporary file can disappear between write and rename. Retry only
     // the same journal snapshot once, never the WebSocket command.
     if(error.code!=='ENOENT'||error.syscall!=='rename')throw error;
     write(journalPath,entries);
   }
 };
 const wss=new WebSocketServer({noServer:true,maxPayload:MAX_PACKET,perMessageDeflate:false});
 function settle(key,value){
   const p=pending.get(key);if(!p)return;
   pending.delete(key);clearTimeout(p.timer);p.signal?.removeEventListener('abort',p.abort);
   if(p.video){
     if(p.open&&active?.observation===p.open&&value.status==='completed'&&value.video?.state!=='opened')
       active.observation=null;
     p.resolve(value);return;
   }
   const entry=journal.get(key);entry.result=value;entry.confirmed=value.status==='completed';
   // The original reservation is already durable. If completion cannot be
   // saved, retain that uncertain tombstone but still deliver the known result.
   try{persist();}catch{entry.confirmed=false;}
   p.resolve(value);
 }
 function lost(ws){if(active!==ws)return;active=null;for(const key of pending.keys())settle(key,{id:key,status:'unknown',error:'browser_disconnected_after_send'});onContext({page:null,selection:null},{disconnected:true});}
 function attach(ws,req){
   sockets.add(ws);ws.on('error',()=>lost(ws));let authenticated=false,lastSeen=now();
   let timeout=setTimeout(()=>ws.close(1008,'authentication_required'),authTimeoutMs);
   const heartbeat=setInterval(()=>{if(now()-lastSeen>60000)return ws.terminate();if(authenticated&&ws.readyState===WebSocket.OPEN)ws.send(JSON.stringify({type:'ping'}));},20000);heartbeat.unref();
   ws.on('close',()=>{clearTimeout(timeout);clearInterval(heartbeat);sockets.delete(ws);lost(ws);});
   ws.on('message',raw=>{try{
     const m=JSON.parse(raw);lastSeen=now();
     if(!authenticated){
       if(m.type!=='auth'||typeof m.token!=='string'||m.token.length>200||!credential||req.headers.origin!==credential.origin||
          access.profile&&m.profile!==undefined&&m.profile!==access.profile||
          credential.profile&&(credential.profile!==access.profile||m.profile!==access.profile&&!(credential.manual&&!m.access&&!m.profile))||
          !equal(hash(m.token),credential.hash))return ws.close(1008,'unauthorized');
       // Upgrade an old manual record only after a matching native discovery
       // and proof of the original browser token on this very listener.
       if(!credential.profile&&m.access===1&&m.profile===access.profile&&access.canUpgrade(req.headers.origin)){
         const next={...credential,profile:access.profile,manual:true};
         write(credentialPath,next);credential=next;
       }
       clearTimeout(timeout);authenticated=true;if(active){const old=active;lost(old);old.close(1000,'replaced');}active=ws;
       ws.videoObserve=m.videoObserve===1;
       access.authenticate(ws,m,req.headers.origin);
       if(ws.access)timeout=setTimeout(()=>ws.close(1008,'site_status_required'),authTimeoutMs);
       ws.send(JSON.stringify({type:'ready',version:VERSION,...(ws.videoObserve?{videoObserve:1}:{}),
         ...(ws.access?{access:1,profile:access.profile}:{})}));return;
     }
     // A replaced socket may still deliver frames while its close handshake is pending.
     if(active!==ws)return;
     if(m.type==='pong')return;
     if(m.type==='site-status'){access.report(ws,m);clearTimeout(timeout);return;}
     if(m.type==='unpair'&&ws.access){
       write(credentialPath,null);credential=null;access.reset();lost(ws);ws.close(1000,'unpaired');return;
     }
     if(m.type==='result'){
       const request=pending.get(m.result?.id);
       if(!request&&m.result?.video!==undefined)return; // Late chunk after cancellation.
       const r=result(m.result,request?.video);settle(r.id,r);return;
     }
     if(m.type==='context'){onContext(pageContext(m.context),{activate:m.activate===true});return;}
     throw Error('invalid_message');
   }catch{ws.close(1008,'invalid_message');}});
 }
 const upgrade=(req,socket,head)=>{
   if(req.url!=='/browser/bridge')return socket.destroy();
   if(closed||!validHost(req)||!extensionOrigin(req.headers.origin)||credential&&credential.origin!==req.headers.origin){socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');return socket.destroy();}
   wss.handleUpgrade(req,socket,head,ws=>attach(ws,req));
 };
 server.on('upgrade',upgrade);
 function validHost(req){return req.headers.host===`127.0.0.1:${server.address()?.port}`;}
 async function handleHttp(req,res){
   if(req.url!=='/browser/pair')return false;
   const reply=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(value));return true;};
   if(!validHost(req)||!extensionOrigin(req.headers.origin))return reply(403,{error:'unauthorized'});
   res.setHeader('Access-Control-Allow-Origin',req.headers.origin);res.setHeader('Vary','Origin');
   if(req.method==='OPTIONS'){res.setHeader('Access-Control-Allow-Methods','POST');res.setHeader('Access-Control-Allow-Headers','Content-Type');return reply(204,{});}
   if(req.method!=='POST')return reply(405,{error:'method_not_allowed'});
   try{
     let raw='',length=0;for await(const chunk of req){length+=chunk.length;if(length>2048)return reply(413,{error:'request_too_large'});raw+=chunk;}
     const body=JSON.parse(raw),origin=req.headers.origin;
     let profile;
     if(Object.hasOwn(body,'ticket')){
       if(!access.redeem(body,origin))return reply(403,{error:'pairing_code_invalid_or_expired'});
       profile=access.profile;
     }else{
       profile=await access.manualProfile(origin);
       if(closed||Object.keys(body).length!==1||!pair||now()>=pair.expiresAt||!equal(body.code,pair.code))
         return reply(403,{error:'pairing_code_invalid_or_expired'});
       access.reset();
     }
     pair=null;const token=randomBytes(32).toString('hex');
     const next={origin,hash:hash(token),...(profile?{profile,manual:!body.ticket}:{})};
     write(credentialPath,next);credential=next;
     if(active){const old=active;lost(old);old.close(1000,'paired_again');}
     return reply(200,{token,version:VERSION,...(profile?{profile}:{})});
   }catch{return reply(400,{error:'invalid_request'});}
 }
 function execute(command,{signal}={}){
   const fail=error=>Promise.resolve({id:command?.id||'',status:'failed',error});
   const video=videoCommand(command);
   if(!command||!id(command.id)||!video&&!METHODS.has(command.method))return fail('invalid_command');
   // Video transfer IDs are short-lived, single-use and never cached with their payload.
   for(const [key,until] of videoIds)if(until<now()&&!pending.has(key))videoIds.delete(key);
   if(videoIds.has(command.id))return fail('command_id_conflict');
   const fingerprint=video?null:hash(JSON.stringify({method:command.method,args:command.args||{},page:command.page||null,requestId:command.requestId||null}));
   if(journal.has(command.id)){const old=journal.get(command.id);return old.fingerprint!==fingerprint?fail('command_id_conflict'):old.promise||Promise.resolve(old.result);}
   if(signal?.aborted)return Promise.resolve({id:command.id,status:'cancelled'});
   if(!active||active.readyState!==WebSocket.OPEN)return fail('browser_disconnected');
   if(video&&!active.videoObserve)return fail('browser_video_unsupported');
   let site,opening;
   if(video&&access.profile){
     if(!active.access)return fail('browser_video_unsupported');
     const {session,op,url}=command.args;
     if(typeof session!=='string'||!/^[-\w]{16,80}$/.test(session))return fail('invalid_command');
     site=op==='open'?observationSite(videoHost(url)):active.observation?.id===session?active.observation.site:null;
     if(!site||!active.sites?.has(site))return Promise.resolve({id:command.id,status:'completed',video:{state:'permission'}});
     if(op==='open'){
       if(active.observation&&active.observation.until>now())
         return Promise.resolve({id:command.id,status:'completed',video:{state:'busy'}});
       command={...command,args:{...command.args,url:secureVideoUrl(url)}};
       opening={id:session,site};
     }
   }
   let deadlineAt=command.deadlineAt??now()+15000;
   if(!Number.isFinite(deadlineAt))return fail('invalid_command');
   if(video)deadlineAt=Math.min(deadlineAt,now()+30000);
   if(deadlineAt<=now())return Promise.resolve({id:command.id,status:'cancelled',error:'deadline_exceeded'});
   const frame=JSON.stringify({type:'command',command:{...command,args:command.args||{},deadlineAt}});
   if(Buffer.byteLength(frame)>MAX_PACKET)return fail('command_too_large');
   let resolve;const promise=new Promise(r=>resolve=r);
   if(video){
     if(videoIds.size>=2048)return fail('too_many_video_commands');
     if(site){
       if(opening)active.observation=opening;
       active.observation.until=now()+30000;
       if(command.args.op==='close')active.observation=null;
     }
     videoIds.set(command.id,deadlineAt);
   }else{
     // Retire only confirmed completions after their immutable deadline. Unknown
     // deliveries (including old-format records) remain tombstones, never replayed.
     for(const [key,entry] of journal)if(entry.confirmed&&entry.deadlineAt<now()&&!pending.has(key))journal.delete(key);
     if(journal.size>=2048)return fail('command_journal_full');
     journal.set(command.id,{fingerprint,promise,deadlineAt,confirmed:false});
     // Nothing was sent. Do not strand subsequent attempts on an unresolved promise.
     try{persist();}catch(error){journal.delete(command.id);throw error;}
   }
   const abort=()=>{if(active?.readyState===WebSocket.OPEN)active.send(JSON.stringify({type:'cancel',id:command.id}));settle(command.id,{id:command.id,status:'unknown',error:'cancelled_after_send'});};
   const timer=setTimeout(()=>{if(active?.readyState===WebSocket.OPEN)active.send(JSON.stringify({type:'cancel',id:command.id}));settle(command.id,{id:command.id,status:'unknown',error:'deadline_exceeded_after_send'});},Math.min(deadlineAt-now(),30000));
   pending.set(command.id,{resolve,timer,abort,signal,video,site,open:opening});signal?.addEventListener('abort',abort,{once:true});
   active.send(frame,error=>{if(error)settle(command.id,{id:command.id,status:'unknown',error:'send_failed'});});return promise;
 }
 return {handleHttp,execute,browserAccess:access.browserAccess,discover:access.discover,
   pairing(){pair={code:randomBytes(24).toString('hex'),expiresAt:now()+60000};return {...pair};},
   ensureWindows:options=>execute({id:randomUUID(),method:'windows.ensure',args:options}),
   status:()=>({paired:!!credential,connected:active?.readyState===WebSocket.OPEN,extensionOrigin:credential?.origin||null,pending:pending.size,
     ...(active?.videoObserve&&(!access.profile||active.access)&&active.readyState===WebSocket.OPEN?{videoObserve:1}:{})}),
   async close(){closed=true;access.close();server.off('upgrade',upgrade);if(active)lost(active);for(const ws of sockets)ws.terminate();await new Promise(r=>wss.close(r));},
 };
}

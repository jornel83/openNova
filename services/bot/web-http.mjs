/** Browser access is separate from the CLI bearer API and stays on loopback. */
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {constants} from 'node:fs';
import {open,readFile,realpath} from 'node:fs/promises';
import {pipeline} from 'node:stream/promises';
import {resolve,extname,sep} from 'node:path';
import {modelSettingsRoutes} from './model-settings-controls.mjs';
import {authorizationFailure} from '../agent/authorization-failure.mjs';
import {friendsBeta,betaRestricted} from './friends-beta.mjs';
import {mediaCredentialRoutes} from './images/ark-credentials.mjs';

const routes=new Set(['team','team-member','desktop-open','voice-control','snapshot','context-clear','document-open','ask','result','cancel','approvals','approve','reject']);
routes.add('computer-use');
routes.add('app-version');
routes.add('developer-mode');
routes.add('browser-access');
routes.add('computer-summary');
routes.add('computer-retry');
routes.add('project-delivery-inbox');
routes.add('delivery-media');
routes.add('spark-access');
routes.add('spark-quick');
for(const name of ['media-image-model','project-image-action','social-image-config','social-image-state','social-image-action','social-image-media','social-image-save',
  'music-state','music-action','music-media','short-video-state','short-video-action','short-video-media'])routes.add(name);
routes.add('recast-storyboard');
routes.add('recast-edition-options');
routes.add('recast-edition-create');
routes.add('recast-edition-discard');
routes.add('recast-preparation-control');
routes.add('recast-production-control');
routes.add('recast-storyboard-revise');
routes.add('recast-storyboard-confirm');
routes.add('recast-storyboard-retry');
routes.add('recast-storyboard-regenerate');
routes.add('recast-storyboard-restore');
routes.add('recast-storyboard-prepare');
routes.add('project-delivery-seen');
routes.add('document-proposal');
routes.add('document-proposal-action');
for(const name of ['delivery-preview','delivery-open','delivery-accept','delivery-apply','delivery-answer','delivery-cancel','delivery-review-run'])routes.add(name);
for(const name of ['voice-devices','voice-device-settings','voice-devices-select'])routes.add(name);
for(const name of modelSettingsRoutes)routes.add(name);
for(const name of mediaCredentialRoutes)routes.add(name);
for(const name of ['background-video-preview','image-preview','image-select','image-open','gif-open','project-media-preview','project-chat-image-preview'])routes.add(name);
for(const name of ['background-film-production-status','background-film-production-review','background-film-production-preview','background-film-production-compose','background-film-model-switch','background-film-planned-model'])routes.add(name);
for(const name of ['projects','project-detail','project-deliveries','project-action','project-reference','project-record','project-directory-pick','project-development-open'])routes.add(name);
routes.add('ai-edit-config');
routes.add('ai-edit-state');
routes.add('ai-edit-action');
routes.add('beauty-state');
routes.add('beauty-action');
routes.add('image-edit-state');
routes.add('image-edit-action');
for(const name of ['project-edition','project-edition-file','project-experiments','experiment-evidence'])routes.add(name);
for(const name of ['skills','skill-action','skill-history','skill-candidate'])routes.add(name);
for(const name of ['team-board','team-board-item','team-overview','team-watch','team-watch-policy','team-watch-ack'])routes.add(name);
for(const name of ['background-task-close','background-task-reopen'])routes.add(name);
for(const name of ['background-tasks','background-task','background-task-start','background-task-cancel','background-task-retry','background-task-read','background-task-log','background-task-open','background-task-message','background-task-pause','background-task-continue','background-task-diff','background-task-apply','background-task-rule','background-task-rule-toggle','background-task-automation'])routes.add(name);
for(const name of ['tasks/review','tasks/management','tasks/reassign','tasks/dependencies','tasks/report-artifact'])routes.add(name);
routes.add('background-task-feature-upgrade');
const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.woff2':'font/woff2','.woff':'font/woff','.ttf':'font/ttf','.svg':'image/svg+xml'};
const equal=(a,b)=>typeof a==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const json=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));};
export function sendArtifactBytes(res,result){
  res.writeHead(200,{'Content-Type':result.contentType,'Content-Length':result.bytes.length,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
  res.end(result.bytes);
}

// Native players request byte ranges without custom CSRF headers. A validated
// POST mints a short-lived URL scoped to this browser session and saved version.
const mediaTTL=30*60*1000;
function mediaRange(header,size){
  if(header===undefined)return {start:0,end:size-1};
  const match=/^bytes=(\d*)-(\d*)$/i.exec(header);
  if(!match||(!match[1]&&!match[2]))return;
  const start=match[1]?Number(match[1]):Math.max(0,size-Number(match[2]));
  const end=match[1]&&match[2]?Math.min(size-1,Number(match[2])):size-1;
  if(Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&start<=end&&start<size)return {start,end};
}
async function sendMedia(req,res,file){
  const {size,contentType,version}=file;
  const range=mediaRange(req.headers.range,size);
  res.setHeader('Accept-Ranges','bytes');
  res.setHeader('Cross-Origin-Resource-Policy','same-origin');
  res.setHeader('Cache-Control','private, no-store');
  if(!range){res.writeHead(416,{'Content-Range':'bytes */'+size});res.end();return;}
  const {start,end}=range;
  let handle;
  async function verify(){
    const stat=await handle.stat();
    if(!stat.isFile()||['dev','ino','size','mtimeMs','ctimeMs'].some(key=>stat[key]!==version[key]))
      throw Error('delivery_version_changed');
  }
  async function* chunks(){
    for(let position=start;position<=end;){
      const bytes=Buffer.allocUnsafe(Math.min(512*1024,end-position+1));
      const {bytesRead}=await handle.read(bytes,0,bytes.length,position);
      if(!bytesRead)throw Error('delivery_version_changed');
      await verify();
      position+=bytesRead;
      yield bytes.subarray(0,bytesRead);
    }
  }
  try{
    if(await realpath(file.path)!==file.path)throw Error('delivery_version_changed');
    handle=await open(file.path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    await verify();
    const headers={'Content-Type':contentType,'Content-Length':end-start+1};
    if(req.headers.range)headers['Content-Range']=`bytes ${start}-${end}/${size}`;
    res.writeHead(req.headers.range?206:200,headers);
    if(req.method==='HEAD')res.end();
    else await pipeline(chunks(),res);
  }catch{
    if(res.headersSent||res.destroyed)res.destroy();
    else json(res,409,{error:'delivery_version_changed'});
  }finally{await handle?.close().catch(()=>{});}
}

export function browserHandler({assets,events,computerUse,computerSummary,computerRetry},handle) {
  const cookie=randomBytes(32).toString('hex'),csrf=randomBytes(32).toString('hex');
  const media=new Map();
  const root=resolve(assets);
  return async(req,res)=>{
    const path=req.url?.split('?')[0];
    const workbench=path==='/workbench'||path==='/workbench/';
    if(path!=='/'&&!workbench&&!path?.startsWith('/assets/')&&!path?.startsWith('/web/'))return false;
    const host=req.headers.host,port=req.socket.localPort;
    if(![`127.0.0.1:${port}`,`localhost:${port}`].includes(host)){json(res,403,{error:'unauthorized'});return true;}
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if(req.method==='GET'&&(path==='/'||workbench||path.startsWith('/assets/'))){
      const file=resolve(root,workbench?'workbench.html':path==='/'?'index.html':'.'+path);
      if(!file.startsWith(root+sep)||!/^\/[\w./-]*$/.test(path)||path.split('/').includes('..')){json(res,404,{error:'not_found'});return true;}
      try{const data=await readFile(file);res.writeHead(200,{'Content-Type':types[extname(file)]||'application/octet-stream'});res.end(data);}
      catch{json(res,404,{error:'web_assets_unavailable'});}
      return true;
    }
    // Browsers share cookies across ports. Each local Bot needs its own session.
    const cookiePrefix=`opennova_web_${port}=`;
    const supplied=req.headers.cookie?.split(';').map(s=>s.trim()).find(s=>s.startsWith(cookiePrefix))?.slice(cookiePrefix.length);
    if((req.method==='GET'||req.method==='HEAD')&&path.startsWith('/web/media/')){
      if(!equal(supplied,cookie)){json(res,401,{error:'web_session_expired'});return true;}
      if((req.headers.origin&&req.headers.origin!==`http://${host}`)||
          (req.headers['sec-fetch-site']&&req.headers['sec-fetch-site']!=='same-origin')){
        json(res,403,{error:'unauthorized'});return true;
      }
      const entry=media.get(req.url);
      if(!entry||entry.expires<=Date.now()){media.delete(req.url);json(res,404,{error:'delivery_preview_unavailable'});return true;}
      entry.expires=Date.now()+mediaTTL;
      await sendMedia(req,res,entry.file);
      return true;
    }
    const isChatUpload=path==='/web/upload/project-chat-image';
    const isUpload=isChatUpload||path==='/web/upload/project-asset';
    if(req.method!=='POST'||req.headers.origin!==`http://${host}`||req.headers['x-opennova-web']!=='1'
      ||(req.headers['sec-fetch-site']&&req.headers['sec-fetch-site']!=='same-origin')
      ||(!isUpload&&!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))
      ||(isUpload&&!/^(?:application\/octet-stream|image\/[\w.+-]+|video\/[\w.+-]+)(?:;|$)/i.test(req.headers['content-type']||''))){
      json(res,403,{error:'unauthorized'});return true;
    }
    if(path==='/web/session'){
      res.setHeader('Set-Cookie',`${cookiePrefix}${cookie}; HttpOnly; SameSite=Strict; Path=/web/`);
      json(res,200,{csrf});return true;
    }
    if(!equal(supplied,cookie)){json(res,401,{error:'web_session_expired'});return true;}
    if(!equal(req.headers['x-opennova-csrf'],csrf)){json(res,403,{error:'unauthorized'});return true;}
    if(isUpload){
      try{
        const decodeHeader=raw=>{if(typeof raw!=='string')return '';try{return decodeURIComponent(raw);}catch{throw Error('invalid_project_asset_name');}};
        const result=await handle(isChatUpload?'/project-chat-image-upload':'/project-asset-upload',{
          projectId:req.headers['x-opennova-project-id'],
          actionId:req.headers['x-opennova-action-id'],
          slot:req.headers['x-opennova-slot']||'asset',
          filename:decodeHeader(req.headers['x-opennova-filename']),
          purpose:decodeHeader(req.headers['x-opennova-purpose']),
          stream:req,
          webClient:true,
        },!isChatUpload&&['short-video','social-image'].includes(req.headers['x-opennova-slot']));
        json(res,200,result);
      }catch(error){
        req.resume();
        json(res,400,{error:String(error.message||'bot_error').slice(0,300)});
      }
      return true;
    }
    const name=path.slice('/web/api/'.length);
    if(name==='browser-access'&&req.url!==path){json(res,400,{error:'invalid_browser_access'});return true;}
    if(path!=='/web/events'&&(!path.startsWith('/web/api/')||!routes.has(name))){json(res,404,{error:'unknown_route'});return true;}
    try{
      const chunks=[];let bytes=0;for await(const chunk of req){bytes+=chunk.length;if(bytes>(name==='short-video-action'?512000:100000))throw Error('request_too_large');chunks.push(chunk);}
      const raw=Buffer.concat(chunks).toString('utf8');
      let body;
      try{body=JSON.parse(raw||'{}');}catch{throw Error('invalid_request');}
      if(!body||typeof body!=='object'||Array.isArray(body))throw Error('invalid_request');
      if(friendsBeta&&(name==='voice-device-settings'||betaRestricted('/'+name,body))){
        json(res,403,{error:'unknown_route'});return true;
      }
      if(path==='/web/events'){if(!events)throw Error('events_not_enabled');streamEvents(events,body.cursor,res);return true;}
      if(name==='ask')body.source='web';
      if(['ask','background-task-start'].includes(name))body.webClient=true;
      // Only a cookie + CSRF authenticated visible controller can answer a live prompt.
      // Never accept an approval or a controller heartbeat from the generic bearer API.
      if(name==='computer-use'){
        if(!computerUse)throw Error('computer_unavailable');
        json(res,200,await computerUse.control(body));return true;
      }
      if(name==='computer-summary'){
        if(!computerSummary)throw Error('computer_summary_unavailable');
        json(res,200,await computerSummary(body));return true;
      }
      if(name==='computer-retry'){
        if(!computerRetry)throw Error('computer_retry_unavailable');
        json(res,200,await computerRetry(body));return true;
      }
      if(name==='delivery-media'||name==='music-media'||name==='short-video-media'){
        const file=await handle('/'+name,body,true);
        const url='/web/media/'+randomBytes(32).toString('hex');
        const now=Date.now();
        for(const [key,entry] of media)if(entry.expires<=now)media.delete(key);
        if(media.size>=128)media.delete(media.keys().next().value);
        media.set(url,{file,expires:now+mediaTTL});
        json(res,200,{url});return true;
      }
      const activation=name==='media-credential-save'&&body?.provider==='spark'&&Object.hasOwn(body,'inviteCode');
      const sparkControl=name==='spark-access'||name==='spark-quick'||activation;
      const uploadDraft=name==='project-detail'&&body?.uploadDraft===true;
      if(sparkControl||uploadDraft||modelSettingsRoutes.includes(name))res.setHeader('Cache-Control','no-store');
      const interactive=name==='browser-access'||name==='developer-mode'||sparkControl||name==='media-image-model'||name==='project-image-action'||name.startsWith('social-image-')||name==='short-video-state'||name==='short-video-action'||name==='ask'||name==='music-state'||name==='music-action'||name==='background-task-feature-upgrade'||
        uploadDraft||(name==='project-action'&&['prepare-delete','delete'].includes(body?.action));
      const result=await handle('/'+name,body,interactive);
      if(['delivery-preview','background-video-preview','image-preview','project-edition-file','experiment-evidence','project-media-preview','project-chat-image-preview','background-film-production-preview'].includes(name))sendArtifactBytes(res,result);
      else json(res,200,result);
    }catch(error){
      const reply=name==='model-oauth-start'?authorizationFailure(error):{error:String(error.message||'bot_error').slice(0,300)};
      if(name==='computer-use'&&reply.error==='computer_expired'&&['allow','deny'].includes(error.acceptedDecision)){
        reply.acceptedDecision=error.acceptedDecision;
      }
      json(res,error.message==='cursor_reset'?409:400,reply);
    }
    return true;
  };
}

/** Backpressure closes this stream; reconnect obtains a snapshot, never replays work. */
export function streamEvents(events,cursor,res) {
 let started=false,stopped=false,off,heartbeat;
 const stop=()=>{if(stopped)return;stopped=true;clearInterval(heartbeat);off?.();res.off('close',stop);};
 const write=frame=>{
  if(stopped||res.destroyed)return false;
  if(!started){started=true;res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store','X-Accel-Buffering':'no'});}
  if(!res.write(frame)){stop();res.destroy();return false;}return true;
 };
 res.once('close',stop);
 try{off=events.subscribe(cursor,event=>write('data: '+JSON.stringify(event)+'\n\n'));}
 catch(error){stop();throw error;}
 if(stopped){off();return;}
 if(!write(': connected\n\n'))return;
 heartbeat=setInterval(()=>write(': heartbeat\n\n'),15000);heartbeat.unref();
}

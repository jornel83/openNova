/** Browser access is separate from the CLI bearer API and stays on loopback. */
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {resolve,extname,sep} from 'node:path';
import {modelSettingsRoutes} from './model-settings-controls.mjs';
import {mediaCredentialRoutes} from './images/ark-credentials.mjs';

const routes=new Set(['team','team-member','desktop-open','voice-control','snapshot','context-clear','document-open','ask','result','cancel','approvals','approve','reject']);
routes.add('computer-use');
routes.add('computer-summary');
routes.add('computer-retry');
routes.add('project-delivery-inbox');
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
for(const name of ['projects','project-detail','project-deliveries','project-action','project-reference','project-record','project-directory-pick'])routes.add(name);
for(const name of ['project-edition','project-edition-file','project-experiments','experiment-evidence'])routes.add(name);
for(const name of ['skills','skill-action','skill-history','skill-candidate'])routes.add(name);
for(const name of ['team-overview','team-watch','team-watch-policy','team-watch-ack'])routes.add(name);
for(const name of ['background-task-close','background-task-reopen'])routes.add(name);
for(const name of ['background-tasks','background-task','background-task-start','background-task-cancel','background-task-retry','background-task-read','background-task-log','background-task-open','background-task-message','background-task-pause','background-task-continue','background-task-diff','background-task-apply','background-task-rule','background-task-rule-toggle','background-task-automation'])routes.add(name);
for(const name of ['tasks/review','tasks/management','tasks/reassign','tasks/dependencies','tasks/report-artifact'])routes.add(name);
const types={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.woff2':'font/woff2','.woff':'font/woff','.ttf':'font/ttf','.svg':'image/svg+xml'};
const equal=(a,b)=>typeof a==='string'&&Buffer.byteLength(a)===Buffer.byteLength(b)&&timingSafeEqual(Buffer.from(a),Buffer.from(b));
const json=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));};
export function sendArtifactBytes(res,result){
  res.writeHead(200,{'Content-Type':result.contentType,'Content-Length':result.bytes.length,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
  res.end(result.bytes);
}

export function browserHandler({assets,events,computerUse,computerSummary,computerRetry},handle) {
  const cookie=randomBytes(32).toString('hex'),csrf=randomBytes(32).toString('hex');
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
    const isChatUpload=path==='/web/upload/project-chat-image';
    const isUpload=isChatUpload||path==='/web/upload/project-asset';
    if(req.method!=='POST'||req.headers.origin!==`http://${host}`||req.headers['x-opennova-web']!=='1'
      ||(req.headers['sec-fetch-site']&&req.headers['sec-fetch-site']!=='same-origin')
      ||(!isUpload&&!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))
      ||(isUpload&&!/^(?:application\/octet-stream|image\/[\w.+-]+|video\/[\w.+-]+)(?:;|$)/i.test(req.headers['content-type']||''))){
      json(res,403,{error:'unauthorized'});return true;
    }
    // Browsers share cookies across ports. Each local Bot needs its own session.
    const cookiePrefix=`opennova_web_${port}=`;
    if(path==='/web/session'){
      res.setHeader('Set-Cookie',`${cookiePrefix}${cookie}; HttpOnly; SameSite=Strict; Path=/web/`);
      json(res,200,{csrf});return true;
    }
    const supplied=req.headers.cookie?.split(';').map(s=>s.trim()).find(s=>s.startsWith(cookiePrefix))?.slice(cookiePrefix.length);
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
        });
        json(res,200,result);
      }catch(error){
        req.resume();
        json(res,400,{error:String(error.message||'bot_error').slice(0,300)});
      }
      return true;
    }
    const name=path.slice('/web/api/'.length);
    if(path!=='/web/events'&&(!path.startsWith('/web/api/')||!routes.has(name))){json(res,404,{error:'unknown_route'});return true;}
    try{
      const chunks=[];let bytes=0;for await(const chunk of req){bytes+=chunk.length;if(bytes>100000)throw Error('request_too_large');chunks.push(chunk);}
      const raw=Buffer.concat(chunks).toString('utf8');
      let body;
      try{body=JSON.parse(raw||'{}');}catch{throw Error('invalid_request');}
      if(!body||typeof body!=='object'||Array.isArray(body))throw Error('invalid_request');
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
      const result=await handle('/'+name,body,name==='ask');
      if(['delivery-preview','background-video-preview','image-preview','project-edition-file','experiment-evidence','project-media-preview','project-chat-image-preview','background-film-production-preview'].includes(name))sendArtifactBytes(res,result);
      else json(res,200,result);
    }catch(error){
      const reply={error:String(error.message||'bot_error').slice(0,300)};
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

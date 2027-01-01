import {createServer} from 'node:http';
import {timingSafeEqual} from 'node:crypto';
import {browserHandler,streamEvents,sendArtifactBytes} from './web-http.mjs';
import {authorizationFailure} from '../agent/authorization-failure.mjs';
export function createBridge({token,handle,web,extension,events,taskRuntime}) {
  const browser=web?browserHandler(web,handle):null;
  return createServer(async(req,res)=>{
    res.setHeader('Content-Type','application/json; charset=utf-8');res.setHeader('Cache-Control','no-store');
    if(extension&&await extension(req,res))return;
    if(browser&&await browser(req,res))return;
    if(taskRuntime&&await taskRuntime(req,res))return;
    const reply=(status,value)=>{res.writeHead(status);res.end(JSON.stringify(value));};
    const given=Buffer.from(req.headers.authorization||''),wanted=Buffer.from('Bearer '+token);
    if(req.method!=='POST'||req.headers.origin||given.length!==wanted.length||!timingSafeEqual(given,wanted))return reply(403,{error:'unauthorized'});
    try {
      const chunks=[];let bytes=0;for await(const chunk of req){bytes+=chunk.length;if(bytes>100000)throw Error('request_too_large');chunks.push(chunk);}
      const raw=Buffer.concat(chunks).toString('utf8');
      let body;
      try{body=JSON.parse(raw||'{}');}catch{throw Error('invalid_request');}
      if(!body||typeof body!=='object'||Array.isArray(body))throw Error('invalid_request');
      if(req.url==='/events'){if(!events)throw Error('events_not_enabled');streamEvents(events,body.cursor,res);return;}
      const result=await handle(req.url,body);
      if(['/delivery-preview','/background-video-preview','/project-edition-file','/experiment-evidence'].includes(req.url))sendArtifactBytes(res,result);
      else reply(200,result);
    }catch(error){reply(error.message==='cursor_reset'?409:400,req.url==='/model-oauth-start'
      ? authorizationFailure(error) : {error:String(error.message||'bot_error').slice(0,300)});}
  });
}

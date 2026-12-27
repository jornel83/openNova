/** MiniMax cloud image editing. One billable POST per invocation, never a Spark job. */
import {randomUUID} from 'node:crypto';
import {request as httpsRequest} from 'node:https';
import {isIP} from 'node:net';
import {createPinnedLookup,resolvePublicAddresses} from '../../agent/web-http-network.mjs';

// https://platform.minimax.cn/docs/api-reference/image-generation-h3-edits
// Only this fixed endpoint receives the key, prompt and uploaded files.
const endpoint='https://api.minimax.cn/v1/images/edits';
const ratios=['auto','21:9','16:9','4:3','1:1','3:4','9:16','4:5','5:4','9:21'];
const extensions=new Map([['image/jpeg','jpg'],['image/png','png'],['image/webp','webp']]);
const MiB=1024*1024;

// Errors cross the host boundary. Do not forward provider text, source names, signed URLs or credentials.
class MinimaxError extends Error {
  constructor(code,definitive=false,index){
    super(code);
    this.definitive=definitive;
    if(index!==undefined)this.index=index;
  }
}

function multipart({images,prompt,ratio,quality,size,count=1}){
  if(size!==undefined){
    const exact=typeof size==='string'&&/^([1-9]\d{0,4})x([1-9]\d{0,4})$/.exec(size);
    const w=Number(exact?.[1]),h=Number(exact?.[2]);
    if(!exact||ratio!==undefined||quality!==undefined||w*h<655360||w*h>20000000||w>3*h||h>3*w)
      throw new MinimaxError('minimax_invalid_request',true);
  }
  if(ratio===undefined)ratio='auto';
  if(quality===undefined)quality='4K';
  if(typeof prompt!=='string'||!prompt.trim()||Array.from(prompt.trim()).length>32000||
      !Array.isArray(images)||images.length<1||images.length>16||!ratios.includes(ratio)||
      !['1K','2K','4K'].includes(quality)||!Number.isInteger(count)||count<1||count>4)
    throw new MinimaxError('minimax_invalid_request',true);
  const boundary='OpenNova-'+randomUUID(),parts=[];
  const field=name=>'--'+boundary+'\r\nContent-Disposition: form-data; name="'+name+'"';
  const fields={model:'MiniMax-H3-Image',prompt:prompt.trim(),n:count,...(size?{size}:{aspect_ratio:ratio,area:quality}),
    response_format:'url',output_format:'jpeg',stream:true};
  for(const [key,value] of Object.entries(fields))parts.push(Buffer.from(field(key)+'\r\n\r\n'+value+'\r\n'));
  for(const [index,image] of images.entries()){
    const {bytes,mime,width,height}=image??{};
    if(!extensions.has(mime)||!(bytes instanceof Uint8Array)||!bytes.length||
      ![width,height].every(n=>Number.isInteger(n)&&n>=128&&n<=8192)||Math.max(width,height)>4*Math.min(width,height))
      throw new MinimaxError('minimax_invalid_image',true,index);
    const name='picture-'+(index+1)+'.'+extensions.get(mime);
    parts.push(Buffer.from(field('image[]')+'; filename="'+name+'"\r\nContent-Type: '+mime+'\r\n\r\n'),bytes,Buffer.from('\r\n'));
  }
  parts.push(Buffer.from('--'+boundary+'--\r\n'));
  const bodyBytes=parts.reduce((n,part)=>n+part.length,0);
  if(bodyBytes>64*MiB)throw new MinimaxError('minimax_request_too_large',true);
  return {parts,bodyBytes,boundary};
}

// Includes every multipart delimiter and UTF-8 byte without allocating a second copy of every file.
export function preflightMinimaxEdit(input){
  return {bodyBytes:multipart(input).bodyBytes};
}

function deadline(parent,ms){
  const timeout=AbortSignal.timeout(ms);
  return parent?AbortSignal.any([parent,timeout]):timeout;
}

function send(request,url,options,parts=[]){
  return new Promise((resolve,reject)=>{
    // A single connection, no automatic redirects, retries or inherited auth on asset downloads.
    const req=request(url,{agent:false,...options},resolve);
    req.on('error',reject);
    for(const part of parts)req.write(part);
    req.end();
  });
}

function assetUrl(input){
  let url;
  if(typeof input==='string'&&input.length<=8192&&!/[\s\\]/u.test(input))url=URL.parse(input);
  if(!url||url.protocol!=='https:'||url.port||url.username||url.password||url.hash||
      !url.hostname.includes('.')||isIP(url.hostname)||url.hostname.startsWith('[')||/\.(?:local|localhost)\.?$/.test(url.hostname))
    throw new MinimaxError('minimax_download_failed');
  return url;
}

// MiniMax documents expiring asset URLs without a fixed CDN hostname. Only use
// provider receipts here. Validate and pin public DNS answers on every retrieval.
export async function downloadMinimaxImage({url,signal:parent},{request=httpsRequest,resolver}={}){
  const signal=deadline(parent,120_000);
  let response;
  try{
    signal.throwIfAborted();
    const target=assetUrl(url);
    const addresses=await resolvePublicAddresses(target.hostname,signal,resolver);
    signal.throwIfAborted();
    response=await send(request,target,{method:'GET',signal,lookup:createPinnedLookup(addresses),headers:{Accept:'image/jpeg'}});
    const type=response.headers['content-type']?.split(';')[0].trim().toLowerCase();
    const max=30*MiB,length=response.headers['content-length'];
    if(response.statusCode!==200||(type&&!['image/jpeg','image/jpg','application/octet-stream'].includes(type))||
      (length!==undefined&&!(Number(length)>0&&Number(length)<=max)))throw Error();
    const chunks=[];
    let size=0;
    for await(const chunk of response){
      signal.throwIfAborted();
      size+=chunk.length;
      if(size>max)throw Error();
      chunks.push(chunk);
    }
    const bytes=Buffer.concat(chunks,size);
    if((length!==undefined&&Number(length)!==size)||bytes[0]!==255||bytes[1]!==216||bytes[2]!==255)throw Error();
    return bytes;
  }catch{
    throw new MinimaxError('minimax_download_failed');
  }finally{response?.destroy();}
}

// https://platform.minimax.cn/docs/api-reference/image-generation-h3-streaming
// URL-only SSE is bounded independently of image downloads. Keepalives are comments.
async function* events(response,signal){
  const decoder=new TextDecoder('utf-8',{fatal:true});
  let pending='',type='',data=[],total=0;
  for await(const chunk of response){
    signal.throwIfAborted();
    total+=chunk.length;
    if(total>2*MiB)throw new MinimaxError('minimax_invalid_event');
    const lines=(pending+decoder.decode(chunk,{stream:true})).split(/\r?\n/);
    pending=lines.pop();
    for(const line of lines){
      if(line.startsWith('event:'))type=line.slice(6).trim();
      else if(line.startsWith('data:'))data.push(line.slice(5).trimStart());
      else if(!line){
        if(data.length){
          const event=JSON.parse(data.join('\n'));
          if(!event?.type||(type&&event.type!==type))throw new MinimaxError('minimax_invalid_event');
          yield event;
        }
        type='';data=[];
      }
    }
  }
  throw new MinimaxError('minimax_interrupted');
}

function summary(event){
  const requestId=typeof event.request_id==='string'&&/^[\w-]{1,128}$/.test(event.request_id)?event.request_id:undefined;
  const usage={};
  for(const name of ['generated_images','input_tokens','output_tokens','total_tokens']){
    const n=event.usage?.[name];
    if(Number.isSafeInteger(n)&&n>=0)usage[name]=n;
  }
  return {requestId,usage};
}

function refusal(status){
  switch(Number(status)){
    case 401: case 403: return 'minimax_auth_failed';
    case 402: return 'minimax_quota_exceeded';
    case 413: return 'minimax_request_too_large';
    case 422: return 'minimax_content_rejected';
    case 429: return 'minimax_rate_limited';
    default: return 'minimax_rejected';
  }
}

async function deliver(event,input,transport){
  const {onAsset,onImage,onFailure,signal}=input,index=event.image_index;
  let code='minimax_download_failed';
  try{
    const asset={index,url:assetUrl(event.url).href};
    if(event.output_format!==undefined&&!['jpeg','jpg'].includes(event.output_format))throw Error();
    if(event.size!==undefined){
      const match=/^([1-9]\d{0,4})x([1-9]\d{0,4})$/.exec(event.size);
      if(!match)throw Error();
      asset.width=Number(match[1]);asset.height=Number(match[2]);
    }
    await onAsset?.(asset);
    const bytes=await downloadMinimaxImage({url:asset.url,signal},transport);
    code='minimax_save_failed';
    await onImage({index,bytes,width:asset.width,height:asset.height});
  }catch(error){
    if(error?.message==='beauty_output_invalid')code='beauty_output_invalid';
    await onFailure({index,code,definitive:false});
  }
}

export async function runMinimaxEdit(input,transport={}){
  const {apiKey,count=1,onImage,onFailure,signal:parent}=input;
  if(typeof apiKey!=='string'||!/^[!-~]{1,16384}$/.test(apiKey))throw new MinimaxError('minimax_key_missing',true);
  if(typeof onImage!=='function'||typeof onFailure!=='function')throw new MinimaxError('minimax_invalid_request',true);
  const {parts,bodyBytes,boundary}=multipart(input);
  const signal=deadline(parent,660_000);
  if(signal.aborted)throw new MinimaxError('minimax_cancelled',true);
  const seen=new Set(),downloads=[];
  let response,successes=0;
  try{
    response=await send(transport.request??httpsRequest,endpoint,{method:'POST',signal,headers:{
      Authorization:'Bearer '+apiKey,Accept:'text/event-stream','Content-Type':'multipart/form-data; boundary='+boundary,
      'Content-Length':bodyBytes,
    }},parts);
    const status=response.statusCode;
    if(status!==200){
      if([400,401,402,403,404,413,415,422,429].includes(status))throw new MinimaxError(refusal(status),true);
      throw new MinimaxError('minimax_interrupted');
    }
    if(!/^text\/event-stream(?:\s*;|$)/i.test(response.headers['content-type']))throw new MinimaxError('minimax_invalid_event');
    for await(const event of events(response,signal)){
      if(event.type==='error'){
        if(successes||!event.error||typeof event.error!=='object')throw new MinimaxError('minimax_invalid_event');
        for(let index=0;index<count;index++)if(!seen.has(index))
          await onFailure({index,code:refusal(event.error?.http_code),definitive:true});
        return summary(event);
      }
      if(event.type==='image_edit.completed'){
        if(!successes||seen.size!==count)throw new MinimaxError('minimax_interrupted');
        if(event.usage?.generated_images!==undefined&&event.usage.generated_images!==successes)
          throw new MinimaxError('minimax_invalid_event');
        return summary(event);
      }
      const index=event.image_index;
      if(!Number.isInteger(index)||index<0||index>=count||seen.has(index))throw new MinimaxError('minimax_invalid_event');
      seen.add(index);
      if(event.type==='image_edit.partial_failed'){
        const code=event.code==='1004'?'minimax_auth_failed':event.code==='1008'?'minimax_quota_exceeded':
          ['1026','1027'].includes(event.code)?'minimax_content_rejected':'minimax_rejected';
        await onFailure({index,code,definitive:true});
      }else if(event.type==='image_edit.partial_succeeded'){
        successes++;
        // A slow GET must not prevent subsequent URL receipts being recorded.
        downloads.push(deliver(event,input,transport).then(()=>true,()=>false));
      }else throw new MinimaxError('minimax_invalid_event');
    }
  }catch(error){
    throw error instanceof MinimaxError?error:new MinimaxError('minimax_interrupted');
  }finally{
    response?.destroy();
    const recorded=await Promise.all(downloads);
    if(recorded.includes(false))throw new MinimaxError('minimax_save_failed');
  }
}

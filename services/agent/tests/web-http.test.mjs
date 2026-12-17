import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {HttpFetchProvider,apply} from '../web-http.mjs';
import {resolvePublicAddresses,createPinnedLookup} from '../web-http-network.mjs';

const limits={maxResponseBytes:800,maxBodyChars:500,timeoutMs:2000,maxRedirects:2,userAgent:'opennova-test'};
const gb=Buffer.from([0xb9,0xe2,0xd1,0xb8,0xbf,0xc6,0xbc,0xbc]);
async function fixture(t){
 const requests=[],resolutions=[];
 const server=createServer((req,res)=>{
  requests.push(req.url);
  switch(req.url){
   case '/meta':
    res.writeHead(200,{'content-type':'text/html'});
    return res.end(Buffer.concat([Buffer.from('<meta charset="gb2312"><p>'),gb,Buffer.from('</p>')]));
   case '/no-type':res.writeHead(403);return res.end('forbidden');
   case '/bad-charset':
    res.writeHead(403,{'content-type':'text/html'});
    return res.end('<meta charset="bogus"><p>Forbidden</p>');
   case '/malformed':
    res.writeHead(200,{'content-type':'text/html; charset=not-a-charset'});
    return res.end(gb);
   case '/script':
    res.writeHead(req.headers.referer==='https://finance.example/'?200:403,{'content-type':'application/javascript; charset=GB18030'});
    return res.end('var quote="52.98";');
   case '/same':res.writeHead(302,{location:'/meta'});return res.end();
   case '/other':res.writeHead(302,{location:'https://another.invalid/meta'});return res.end();
   case '/cap':res.writeHead(200,{'content-type':'text/plain','content-length':901});return res.end('x'.repeat(901));
   default:res.writeHead(404);return res.end('missing');
  }
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>{server.closeAllConnections();server.close();});
 const url=path=>({url:'http://fixture.invalid:'+server.address().port+path});
 const provider=new HttpFetchProvider(limits,async host=>{
  resolutions.push(host);
  return [{address:'127.0.0.1',family:4}];
 });
 return {provider,url,requests,resolutions};
}

test('anonymous HTTP decodes legacy HTML meta, explicit GB18030 and inert script responses',async t=>{
 const {provider,url}=await fixture(t);
 const meta=await provider.fetch(url('/meta'));
 assert.deepEqual(meta.body,{kind:'html',content:'<meta charset="gb2312"><p>光迅科技</p>'});
 const override=await provider.fetchWithOptions(url('/malformed'),{encoding:'GB18030'});
 assert.equal(override.body.content,'光迅科技');
 const script=await provider.fetchWithOptions(url('/script'),{headers:{Referer:'https://finance.example/'},allowScriptText:true});
 assert.equal(script.statusCode,200);
 assert.deepEqual(script.body,{kind:'text',content:'var quote="52.98";'});
 assert.equal(script.encoding,'gb18030');assert.equal(script.replacementCount,0);
});

test('HTTP failures retain status and text even without a content type or with a bad HTML declaration',async t=>{
 const {provider,url}=await fixture(t);
 assert.equal((await provider.fetch(url('/no-type'))).statusCode,403);
 const denied=await provider.fetchWithOptions(url('/bad-charset'),{});
 assert.equal(denied.statusCode,403);assert.equal(denied.encoding,'utf-8');assert.match(denied.body.content,/Forbidden/);
 await assert.rejects(provider.fetch(url('/malformed')),{code:'WEB_UNSUPPORTED_CONTENT_TYPE'});
 await assert.rejects(provider.fetch(url('/cap')),{code:'WEB_FETCH_TOO_LARGE'});
});

test('HTTP options reject credential headers and invalid overrides before any request',async t=>{
 const {provider,url,requests,resolutions}=await fixture(t);
 for(const headers of [{Cookie:'x=y'},{Authorization:'bearer x'},{Accept:'text/plain\r\nX: 1'}])
  await assert.rejects(provider.fetchWithOptions(url('/meta'),{headers}),{code:'WEB_BLOCKED_URL'});
 await assert.rejects(provider.fetchWithOptions(url('/meta'),{encoding:'not-a-charset'}),{code:'WEB_UNSUPPORTED_CONTENT_TYPE'});
 assert.deepEqual(requests,[]);assert.deepEqual(resolutions,[]);
});

test('each same-origin hop resolves again and cross-origin redirects never dispatch',async t=>{
 const {provider,url,requests,resolutions}=await fixture(t);
 await provider.fetch(url('/same'));
 await assert.rejects(provider.fetch(url('/other')),{code:'WEB_REDIRECT_BLOCKED'});
 assert.deepEqual(requests,['/same','/meta','/other']);
 assert.deepEqual(resolutions,['fixture.invalid','fixture.invalid','fixture.invalid']);
});

test('native HTTP plugin blocks local, mapped and metadata addresses, including mixed DNS answers',async()=>{
 let provider;
 apply({web:{registerFetchProvider:p=>provider=p}});
 assert.equal(provider.id,'http');
 for(const host of ['127.0.0.1','192.168.0.1','169.254.169.254','[::1]','[::ffff:127.0.0.1]'])
  await assert.rejects(provider.fetch({url:'http://'+host+'/'}),{code:'WEB_BLOCKED_URL'});
 const signal=AbortSignal.timeout(1000);
 await assert.rejects(resolvePublicAddresses('mixed.invalid',signal,async()=>[
  {address:'1.1.1.1',family:4},{address:'192.168.1.8',family:4},
 ]),{code:'WEB_BLOCKED_URL'});
 await assert.rejects(resolvePublicAddresses('v6.invalid',signal,async host=>[
  {address:host==='ipv4only.arpa'?'2606:4700:4700::c000:aa':'2606:4700:4700::7f00:1',family:6},
 ]),{code:'WEB_BLOCKED_URL'});
 const validated=await resolvePublicAddresses('public.invalid',signal,async()=>[{address:'1.1.1.1',family:4}]);
 const lookup=createPinnedLookup(validated);
 lookup('public.invalid',{all:true},(error,addresses)=>{assert.ifError(error);assert.deepEqual(addresses,validated);});
 lookup('public.invalid',{family:6},error=>assert.equal(error.code,'ENOTFOUND'));
});

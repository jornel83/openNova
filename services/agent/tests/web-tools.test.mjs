import test from 'node:test';import assert from 'node:assert/strict';
import {mountWeb} from './web-fixture.mjs';
import {ExaSearchProvider} from '../web-exa.mjs';
import {HttpFetchProvider} from '../web-http.mjs';
const exa=()=>new ExaSearchProvider({apiKey:'synthetic-exa',baseURL:'https://api.exa.ai',searchType:'auto',highlightsPerResult:1,numResults:5});
test('actual Web plugin registers exactly the two allowed tools',async t=>{
 const {tools}=await mountWeb(t,{search:assert.fail,fetch:assert.fail,config:{searchMaxResults:5,searchMaxQueries:1,searchTimeoutMs:15000,fetchTimeoutMs:10000,fetchMaxOutputChars:12000}});
 assert.deepEqual(tools.map(t=>t.name),['web_search','web_fetch']);assert.deepEqual(tools.map(t=>t.timeoutMs),[15000,10000]);
});
test('Exa empty result and 401/429 failures stay structured; caller signal reaches fetch',async t=>{
 const signal=new AbortController().signal;
 t.mock.method(globalThis,'fetch',async(url,options)=>{assert.equal(options.signal,signal);assert.equal(options.redirect,'error');assert.equal(JSON.parse(options.body).numResults,5);return Response.json({results:[]});});
 assert.deepEqual(await exa().search({query:'test',maxResults:5},signal),{sources:[],truncated:false});
 for(const status of [401,429]){globalThis.fetch=async()=>Response.json({error:'synthetic failure'},{status});await assert.rejects(exa().search({query:'test'}),e=>e.code==='WEB_PROVIDER_ERROR');}
 globalThis.fetch=async()=>{throw new DOMException('aborted','AbortError');};await assert.rejects(exa().search({query:'test'},signal),e=>e.code==='WEB_ABORTED');
});
test('HTTP fetch rejects private and loopback URLs with production policy',async()=>{
 const p=new HttpFetchProvider({maxResponseBytes:1000,maxBodyChars:500,timeoutMs:100,maxRedirects:1,userAgent:'opennova-test'});
 for(const url of ['http://127.0.0.1/','http://192.168.1.1/','http://[::1]/','file:///etc/passwd'])await assert.rejects(p.fetch({url}));
 const c=new AbortController();c.abort();await assert.rejects(p.fetch({url:'https://example.com'},c.signal),e=>e.code==='WEB_ABORTED');
});
test('HTTP 403 remains explicit in the actual tool result; cancellation passes through',async t=>{
 const signal=new AbortController().signal;
 let fail=false;
 const {agent,tools}=await mountWeb(t,{fetch:async({url},s)=>{
  assert.equal(s,signal);if(fail)throw new DOMException('aborted','AbortError');
  return {url,statusCode:403,body:{kind:'text',content:'denied'},truncated:false};
 }});
 const tool=tools[0],value=await tool.execute({url:'https://example.com'},{agent,signal});
 assert.equal(tool.output.presentationMeta({},value).statusCode,403);assert.match(tool.output.render({},value)[0].text,/HTTP 403/);
 fail=true;
 await assert.rejects(tool.execute({url:'https://example.com'},{agent,signal}),e=>e.name==='AbortError');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setImmediate as flush} from 'node:timers/promises';
import {discover} from '../access.mjs';

test('fixed native discovery rejects unexpected fields, non-loopback bases, wrong extension and malformed site',async()=>{
  const identity={EXTENSION_ID:'a'.repeat(32),NATIVE_HOST:'local.opennova.browser'};
  const base='http://127.0.0.1:19760',valid={version:1,base,profile:'main'};
  let reply=valid;
  const api={runtime:{id:identity.EXTENSION_ID,sendNativeMessage:async(host,request)=>{
    assert.equal(host,identity.NATIVE_HOST);assert.deepEqual(request,{version:1,action:'discover'});
    return reply;
  }}};
  assert.deepEqual(await discover(api,identity),valid);
  for(const fields of [{profile:'unknown'},{token:'x'},{ticket:'b'.repeat(64)},{site:'xhslink.com/a'},
    {site:'https://www.xiaohongshu.com'},{site:'xhslink.com',ticket:'bad'},
    ...[base+'/',base+'?q=test',base+'/workbench','http://localhost:19760','https://127.0.0.1:19760',
      'http://user@127.0.0.1:19760','http://127.0.0.1:80'].map(base=>({base}))]){
    reply={...valid,...fields};await assert.rejects(discover(api,identity));
  }
  reply=valid;api.runtime.id='b'.repeat(32);await assert.rejects(discover(api,identity));
});

test('options displays the latest target, requests permission only synchronously in a trusted click and reports denial',async t=>{
  const html=readFileSync(new URL('../options.html',import.meta.url),'utf8');
  const element=()=>({addEventListener(k,fn){this[k]=fn;},append(){}});
  const elements=Object.fromEntries([...html.matchAll(/id="([\w-]+)"/g)].map(m=>[m[1],element()]));
  const site='www.xiaohongshu.com';
  const current={state:'已连接',profile:'main',base:'http://127.0.0.1:19001',granted:[]};
  const replies=[],requests=[];
  let changed,insideGesture=false;
  globalThis.window={...element(),setInterval:()=>1,clearInterval(){}};
  globalThis.document={...element(),getElementById:k=>elements[k],createElement:element};
  globalThis.chrome={
    storage:{onChanged:{addListener:fn=>{changed=fn;}}},
    permissions:{request:async data=>{assert.equal(insideGesture,true);requests.push(data);return true;}},
    runtime:{sendMessage:async data=>{
      if(data.type==='status')return structuredClone(current);
      replies.push(data);current.prompt=null;
      return {approved:data.allow};
    }},
  };
  t.after(()=>{delete globalThis.chrome;delete globalThis.document;delete globalThis.window;});
  await import('../options.mjs');await flush();
  assert.ok(elements.approval.hidden);
  async function show(id,host,target){
    current.prompt={id,site:host,target,until:Date.now()+60000};
    changed({approvalRevision:{}},'session');await flush();
    assert.equal(elements.approval.hidden,false);assert.equal(elements.site.textContent,target);
  }
  await show('first','xhslink.com',site);assert.equal(elements.redirect.hidden,false);
  await elements.allow.click({isTrusted:false});assert.deepEqual(requests,[]);assert.deepEqual(replies,[]);
  const other='www.douyin.com';
  await show('next',other,other);assert.equal(elements.redirect.hidden,true);
  await elements.deny.click({isTrusted:true});
  assert.deepEqual(requests,[]);
  assert.deepEqual(replies[0],{type:'site-decision',id:'next',site:other,profile:'main',allow:false});
  await show('new','xhslink.com',site);
  insideGesture=true;
  const answer=elements.allow.click({isTrusted:true});
  insideGesture=false;
  await answer;
  assert.deepEqual(requests,[{origins:['https://www.xiaohongshu.com/*']}]);
  assert.deepEqual(replies[1],{type:'site-decision',id:'new',site,allow:true,profile:'main'});
  assert.ok(elements.approval.hidden);
});

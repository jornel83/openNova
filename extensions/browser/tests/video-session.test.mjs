import test from 'node:test';
import assert from 'node:assert/strict';
import {createVideoSession} from '../video-session.mjs';
const url='https://www.xiaohongshu.com/explore/abc?xsec_token=private';
const session='isolated-test-video';
function fixture(){
 const removed=[],injections=[],tab={id:42,windowId:7,active:false,url:'about:blank'};
 const api={
   windows:{getLastFocused:async()=>({id:7})},
   tabs:{create:async cfg=>{assert.equal(cfg.active,false);assert.equal(cfg.url,'about:blank');return tab;},
    update:async(id,cfg)=>{assert.equal(id,42);if(cfg.url)assert.ok(tab.muted);return Object.assign(tab,cfg);},
    get:async id=>{assert.equal(id,42);return {...tab};},remove:async id=>removed.push(id)},
   scripting:{executeScript:async input=>{
    injections.push(input);
    return [{frameId:0,documentId:'doc1',result:{state:'ready',key:'a',duration:13,time:1}}];
   }},permissions:{contains:async()=>false}
 };
 const video=createVideoSession(api);
 return {tab,removed,injections,api,video,step:(op,args={})=>video.execute({session,op,...args})};
}
test('only a newly-created, muted public detail tab is used, never the caller’s tab or snippet',async()=>{
 const {step,injections,tab,removed,video}=fixture();
 assert.equal((await step('open',{url:'http://localhost/'})).state,'changed');
 assert.equal((await step('open',{url})).state,'opened');
 assert.equal(tab.url,url);assert.ok(tab.muted&&tab.active&&video.ownsTab(tab.id));
 assert.equal((await step('open',{url})).state,'busy');
 await step('inspect');await step('seek',{key:'a',time:2,tabId:99,script:'x'});
 assert.deepEqual(injections[1].target,{tabId:42,documentIds:['doc1']});
 assert.equal(injections[1].world,'ISOLATED');
 assert.equal(injections[1].args[0].script,undefined);
 assert.equal((await step('close',{session:'wrong-session-id'})).state,'changed');
 await step('close');assert.deepEqual(removed,[42]);assert.ok(!video.ownsTab(42));
});
test('login, switched tabs and repurposed tabs are not sampled',async()=>{
 const {step,injections,tab,removed}=fixture();
 await step('open',{url});tab.url='https://www.xiaohongshu.com/website-login/verify';
 assert.equal((await step('inspect')).state,'login');
 tab.url=url;tab.active=false;assert.equal((await step('inspect')).state,'inactive');
 tab.active=true;tab.url='https://www.xiaohongshu.com/explore/def';
 assert.equal((await step('inspect')).state,'changed');
 await step('close');assert.deepEqual(removed,[]);assert.deepEqual(injections,[]);
});
test('permissions, changed documents and attempts to read other tabs fail closed',async()=>{
 const {step,api,tab}=fixture();await step('open',{url});
 const original=api.scripting.executeScript;
 tab.status='complete';api.scripting.executeScript=async()=>{throw Error('not permitted');};
 assert.equal((await step('inspect')).state,'permission');
 api.scripting.executeScript=original;await step('inspect');
 api.scripting.executeScript=async()=>[{frameId:0,documentId:'doc2',result:{state:'ready',key:'a',jpeg:'wrong'}}];
 assert.deepEqual(await step('frame',{key:'a'}),{state:'changed'});
 await step('close');
});

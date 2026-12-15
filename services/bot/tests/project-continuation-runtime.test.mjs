import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {lifecycleHost} from './fixtures/lifecycle-host.mjs';
import {PROJECT_CONTINUATION_TEXT} from '../projects/continuation.mjs';

test('project continuation after a gateway timeout and cold restart retains the original request and tool receipt once', {timeout:60000}, async t=>{
  const original='请检查 proof.txt。读取后仅汇报，等我确认再生成视频。';
  const marker='SAVED_READ_RESULT_7291';
  const calls=[];
  const provider=createServer(async(req,res)=>{
    const parts=[];
    for await(const part of req)parts.push(part);
    const {messages}=JSON.parse(Buffer.concat(parts));
    calls.push(messages);
    const resumed=messages.at(-1).content.includes(PROJECT_CONTINUATION_TEXT);
    if(calls.length>1&&!resumed){res.writeHead(504);res.end();return;}
    const choice=resumed?{delta:{content:'已沿用文件检查结果。'},finish_reason:'stop'}:
      {delta:{tool_calls:[{index:0,id:'read-before-timeout',type:'function',function:{name:'read',arguments:JSON.stringify({file_path:'proof.txt'})}}]},finish_reason:'tool_calls'};
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end('data: '+JSON.stringify({choices:[{index:0,...choice}]})+'\n\ndata: [DONE]\n\n');
  });
  provider.listen(0,'127.0.0.1');await once(provider,'listening');
  t.after(()=>new Promise(resolve=>provider.close(resolve)));
  const h=await lifecycleHost(t,{foregroundProvider:null,canonicalHome:true});
  await h.start();
  await h.api('/model-provider-save',{id:'compatible',model:'offline-gateway',active:true,apiKey:'fixture',baseUrl:'http://127.0.0.1:'+provider.address().port+'/v1'});
  writeFileSync(join(h.workspace,'proof.txt'),marker);
  const {projectId,revision}= (await h.api('/projects')).state;
  const scope={expectedProject:{projectId,revision},projectScoped:true,source:'web'};
  const wait=id=>h.until(async()=>{
    const r=await h.api('/result',{id});
    return ['completed','failed','cancelled'].includes(r.status)&&r;
  });
  await h.api('/ask',{...scope,id:'inspect',text:original});
  const failed=await wait('inspect');
  assert.equal(failed.status,'failed',JSON.stringify(failed));
  assert.equal(failed.diagnostic.code,'model_endpoint_timeout');
  assert.equal(failed.diagnostic.status,504);
  assert.equal(failed.diagnostic.modelStep,2);
  assert.equal(failed.modelRetry.startedRetries,2);
  assert.equal(calls.length,4,'the completed tool step is followed by three model attempts');
  await h.stop();await h.start();
  const resume={...scope,id:'resume',text:PROJECT_CONTINUATION_TEXT,continuationOf:failed.id};
  await h.api('/ask',resume);
  const result=await wait('resume');
  assert.equal(result.status,'completed',JSON.stringify(result.diagnostic));
  assert.equal(result.continuationOf,failed.id);
  assert.equal(result.sessionId,failed.sessionId);
  const history=calls.at(-1);
  assert.equal(history.filter(m=>m.role==='user'&&m.content.includes(original)).length,1);
  assert.deepEqual(history.filter(m=>m.role==='tool'&&m.content.includes(marker)).map(m=>m.tool_call_id),['read-before-timeout']);
  const receipts=(await h.api('/operations')).filter(o=>o.tool==='read');
  assert.deepEqual(receipts.map(o=>[o.requestId,o.status]),[['inspect','completed']]);
  const count=calls.length;
  assert.equal(count,5);
  assert.equal((await h.api('/ask',resume)).duplicate,true);
  assert.equal((await h.api('/ask',{...resume,id:'stale-resume'},400)).error,'project_continuation_unavailable');
  assert.equal((await h.api('/ask',{...resume,continuationOf:'different'},400)).error,'request_conflict');
  assert.equal(calls.length,count);
});

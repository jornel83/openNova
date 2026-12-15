import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {lifecycleHost} from './fixtures/lifecycle-host.mjs';

const evidence='OUTPUT_LIMIT_FIXTURE_BLUE';
const finished=record=>['completed','failed','cancelled'].includes(record.status);
const systemOf=body=>body.messages.filter(m=>m.role==='system').map(m=>m.content).join('\n');

async function setup(t,mode){
  const foreground=[],routing=[];
  const provider=createServer(async(req,res)=>{
    const parts=[];
    for await(const part of req)parts.push(part);
    const body=JSON.parse(Buffer.concat(parts));
    let choice;
    if(systemOf(body).includes('话题与项目路由器')){
      routing.push(body);
      const projectId=JSON.parse(body.messages.at(-1).content).context.projectId;
      choice={delta:{content:JSON.stringify({focus:'work',projectId})},finish_reason:'stop'};
    }else{
      foreground.push(body);
      const step=foreground.length;
      if(step===1){
        choice={delta:{tool_calls:[{index:0,id:'read-proof',type:'function',function:{
          name:'read',arguments:JSON.stringify({file_path:'proof.txt'}),
        }}]},finish_reason:'tool_calls'};
      }else if(step===2 || (step===3 && mode==='exhaust')){
        choice={delta:{content:'尚未完成的片段',tool_calls:[{index:0,id:'incomplete-read',type:'function',function:{
          name:'read',arguments:'{"file_path":"unused',
        }}]},finish_reason:'length'};
      }else choice={delta:{content:step===3?'背景证据已核对。':'下一条已收到。'},finish_reason:'stop'};
    }
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end('data: '+JSON.stringify({choices:[{index:0,...choice}]})+'\n\ndata: [DONE]\n\n');
  });
  provider.listen(0,'127.0.0.1'); await once(provider,'listening');
  t.after(()=>new Promise(resolve=>provider.close(resolve)));
  const host=await lifecycleHost(t,{foregroundProvider:null,canonicalHome:true});
  await host.start();
  await host.api('/model-provider-save',{id:'compatible',model:'offline-output-limit',active:true,apiKey:'fixture',
    baseUrl:'http://127.0.0.1:'+provider.address().port+'/v1'});
  const directory=join(host.home,'film');mkdirSync(directory);
  writeFileSync(join(directory,'proof.txt'),evidence);
  const {result}=await host.api('/project-action',{action:'create',actionId:'create',name:'隔离调查',directory});
  const {state}=await host.api('/project-action',{action:'select',actionId:'select',projectId:result.id});
  const expectedProject={projectId:result.id,revision:state.revision};
  const submit=(id,text)=>host.api('/ask',{id,text,source:'web',expectedProject});
  const wait=(id,condition)=>host.until(async()=>{
    const record=await host.api('/result',{id});return condition(record)&&record;
  });
  return {host,foreground,routing,submit,wait};
}

for(const mode of ['recover','exhaust','cancel']){
  test('a model output limit after a real project file read: '+mode,{timeout:30000},async t=>{
    const {host,foreground,routing,submit,wait}=await setup(t,mode);
    await submit('investigation','请读取本地证据并说明原因。');
    const pending=await wait('investigation',r=>r.modelRetry?.status==='waiting'||finished(r));
    assert.equal(pending.modelRetry?.diagnostic.code,'model_output_recovery_requested',JSON.stringify(pending.diagnostic));
    if(mode==='cancel')await host.api('/cancel',{id:'investigation'});
    const result=await wait('investigation',finished);
    const reads=(await host.api('/operations')).filter(row=>row.requestId==='investigation'&&row.tool==='read');
    assert.deepEqual(reads.map(row=>row.status),['completed']);
    assert.match(reads[0].output,new RegExp(evidence));
    assert.equal(result.modelRetry.step,2);
    if(mode==='cancel'){
      assert.equal(result.status,'cancelled');
      assert.equal(result.modelRetry.startedRetries,0);
      await delay(pending.modelRetry.delayMs+50);
      assert.equal(foreground.length,2);
      return;
    }
    assert.equal(foreground.length,3,'only one additional provider call, for the failed model step');
    assert.equal(result.modelRetry.startedRetries,1);
    const [ ,original,recovery]=foreground;
    assert.equal(original.max_tokens,4096);
    assert.equal(recovery.max_tokens,original.max_tokens);
    assert.deepEqual(recovery.tools,original.tools);
    assert.ok(recovery.tools.some(tool=>tool.function.name==='read'));
    const conversation=body=>body.messages.filter(m=>m.role!=='system');
    assert.deepEqual(conversation(recovery),conversation(original));
    assert.ok(recovery.messages.some(m=>m.role==='tool'&&m.tool_call_id==='read-proof'&&m.content.includes(evidence)));
    assert.doesNotMatch(JSON.stringify(recovery),/incomplete-read|尚未完成的片段/);
    const directive=systemOf(recovery).split('\n').find(line=>line.includes('简短')&&!systemOf(original).includes(line));
    assert.ok(directive,'the retry receives a new, concise-answer instruction');
    if(mode==='exhaust'){
      assert.equal(result.status,'failed');
      assert.deepEqual([result.diagnostic.code,result.diagnostic.modelStep],['model_output_limit',2]);
      assert.equal(result.modelRetry.status,'failed');
      return;
    }
    assert.equal(result.status,'completed');assert.equal(result.text,'背景证据已核对。');
    assert.equal(result.modelRetry.status,'recovered');
    await submit('next-request','继续讨论项目。');
    assert.equal((await wait('next-request',finished)).text,'下一条已收到。');
    assert.equal(foreground.length,4);
    assert.ok(!systemOf(foreground[3]).includes(directive));
    assert.ok(routing.length>=1);
    assert.ok(routing.every(body=>!systemOf(body).includes(directive)));
  });
}

import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtempSync,rmSync,writeFileSync,mkdirSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {lifecycleHost} from './fixtures/lifecycle-host.mjs';
import {PROJECT_CONTINUATION_TEXT} from '../projects/continuation.mjs';

test('a project resumes after a network outage and host restart while another project stays selected', {timeout:90000},async t=>{
  const directory=mkdtempSync(join(tmpdir(),'nova-offline-gate-')),flag=join(directory,'offline');
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const original='用 ffprobe 检查音轨，核对项目名称，再给我结果，等我确认才生成视频。';
  const calls=[],probes=[];
  const received=Promise.withResolvers(),release=Promise.withResolvers();
  t.after(()=>release.resolve());
  const provider=createServer(async(req,res)=>{
    if(req.method==='HEAD'){probes.push(req.headers);res.writeHead(405);res.end();return;}
    const parts=[];
    for await(const part of req)parts.push(part);
    const {messages,tools}=JSON.parse(Buffer.concat(parts));
    calls.push({messages,tools});
    const resuming=messages.some(m=>m.role==='user'&&m.content?.includes(PROJECT_CONTINUATION_TEXT));
    let choice;
    if(calls.length===1){
      writeFileSync(flag,'offline');
      choice=call('inspect-audio','bash',{command:'ffprobe -v error -show_entries stream=codec_name -of default=nw=1 sample.wav',description:'检查音轨'});
    }else if(resuming&&!messages.some(m=>m.tool_call_id==='check-project')){
      received.resolve();
      await release.promise;
      choice=call('check-project','project_context',{});
    }else choice={delta:{content:'已收到项目检查结果。'},finish_reason:'stop'};
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end('data: '+JSON.stringify({choices:[{index:0,...choice}]})+'\n\ndata: [DONE]\n\n');
  });
  function call(id,name,args){
    return {delta:{tool_calls:[{index:0,id,type:'function',function:{name,arguments:JSON.stringify(args)}}]},finish_reason:'tool_calls'};
  }
  provider.listen(0,'127.0.0.1');await once(provider,'listening');
  t.after(()=>new Promise(resolve=>provider.close(resolve)));
  const url='http://127.0.0.1:'+provider.address().port+'/v1';
  const h=await lifecycleHost(t,{canonicalHome:true,foregroundProvider:'network-outage-provider.mjs',
    hostEnv:{NOVA_TEST_MODEL_URL:url,NOVA_TEST_OFFLINE_FILE:flag}});
  await h.start();await h.api('/model-provider-save',{id:'compatible',model:'offline-test',active:true,apiKey:'fixture',baseUrl:url});
  const a=(await h.api('/projects')).state;
  const workspaceB=join(h.home,'second');mkdirSync(workspaceB);
  const b=(await h.api('/project-action',{action:'create',actionId:'make-other',name:'乙项目',directory:workspaceB})).result;
  execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','anullsrc','-t','0.05',join(h.workspace,'sample.wav')]);
  async function waitFor(id,status){
    return h.until(async()=>{
      const result=await h.api('/result',{id});
      if(['completed','failed','cancelled','interrupted'].includes(result.status))assert.equal(result.status,status,JSON.stringify(result.diagnostic));
      return result.status===status&&result;
    });
  }
  await h.api('/ask',{id:'inspect',expectedProject:{projectId:a.projectId,revision:a.revision},projectScoped:true,source:'web',text:original});
  const parked=await waitFor('inspect','waiting_network');
  assert.equal(parked.networkWait.step,2);
  await h.until(async()=>!(await h.api('/snapshot')).busy);
  const {state}=await h.api('/project-action',{action:'select',actionId:'select-other',projectId:b.id});
  await h.stop();await h.start();
  assert.equal((await h.api('/result',{id:'inspect'})).status,'waiting_network');
  rmSync(flag);
  await received.promise;
  try{
    const snapshot=await h.api('/snapshot',{projectId:b.id});
    assert.equal(snapshot.projects.state.projectId,b.id);
    assert.equal(snapshot.activeRecoveryProject.id,a.projectId);
    assert.ok(!snapshot.messages.some(message=>message.id==='inspect'));
    assert.equal(snapshot.replyStream,null);
  }finally{release.resolve();}
  const restored=await waitFor('inspect','completed');
  assert.equal(restored.sessionId,parked.sessionId);assert.equal(restored.networkResumeCount,1);
  assert.equal((await h.api('/projects')).state.projectId,b.id);
  assert.equal(probes.length,1);assert.equal(probes[0].authorization,undefined);
  const history=calls.at(-1).messages;
  assert.equal(history.filter(x=>x.role==='user'&&x.content.includes(original)).length,1);
  assert.ok(history.some(x=>x.role==='tool'&&x.tool_call_id==='inspect-audio'&&x.content.includes('codec_name=pcm_s16le')));
  assert.ok(history.some(x=>x.role==='tool'&&x.tool_call_id==='check-project'&&x.content.includes(a.projectId)));
  const recoveredCall=calls.find(c=>c.messages.some(m=>m.role==='user'&&m.content?.includes(PROJECT_CONTINUATION_TEXT)));
  assert.ok(recoveredCall);assert.ok(!recoveredCall.tools.some(tool=>tool.function.name==='browser_open'));
  const operations=await h.api('/operations');
  assert.deepEqual(operations.filter(o=>o.tool==='bash').map(o=>[o.projectId,o.requestId,o.status]),[[a.projectId,'inspect','completed']]);
  await h.api('/ask',{id:'other',expectedProject:{projectId:b.id,revision:state.revision},projectScoped:true,source:'web',text:'返回当前项目名称。'});
  const other=await waitFor('other','completed');
  assert.equal(other.projectId,b.id);assert.notEqual(other.sessionId,restored.sessionId);
  assert.ok(!calls.at(-1).messages.some(x=>x.content?.includes(original)));
});

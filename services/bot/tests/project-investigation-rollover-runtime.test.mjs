import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {lifecycleHost} from './fixtures/lifecycle-host.mjs';

const query='调查这两张参考图和本地素材的背景差异。', nextQuery='新项目只核对自己的素材。';
const evidence='OLDER_TOOL_COLOR_PROOF_6aadf';
const samples=[
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
];
function images(body){
  return body.messages.flatMap(m=>Array.isArray(m.content)?m.content.filter(c=>c.type==='image_url').map(c=>c.image_url.url):[]);
}

test('a running project investigation carries ordered image pixels and completed tool evidence across a hard rollover with two failed notes', {timeout:60000}, async t=>{
  const foreground=[],notes=[];
  const provider=createServer(async(req,res)=>{
    const parts=[];for await(const p of req)parts.push(p);
    const body=JSON.parse(Buffer.concat(parts));
    let choice;
    if(body.messages.some(m=>m.role==='system'&&typeof m.content==='string'&&m.content.includes('话题与项目路由器'))){
      const scope=JSON.parse(body.messages.at(-1).content).context;
      choice={delta:{content:JSON.stringify({focus:'work',projectId:scope.projectId})},finish_reason:'stop'};
    }else if(JSON.stringify(body.messages.at(-1)).includes('writing a handoff note')){
      notes.push(body);choice={delta:{},finish_reason:notes.length%2===1?'length':'stop'};
    }else{
      foreground.push(body);
      const n=foreground.length;
      if(n===1||n===2){
        const file=n===1?'color-proof.md':'render-proof.md';
        choice={delta:{tool_calls:[{index:0,id:'read-'+n,type:'function',function:{name:'read',arguments:JSON.stringify({file_path:file})}}]},finish_reason:'tool_calls'};
      }else choice={delta:{content:'核对完成。'},finish_reason:'stop'};
    }
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end('data: '+JSON.stringify({choices:[{index:0,...choice}]})+'\n\ndata: [DONE]\n\n');
  });
  provider.listen(0,'127.0.0.1');await once(provider,'listening');
  t.after(()=>new Promise(resolve=>provider.close(resolve)));
  const host=await lifecycleHost(t,{foregroundProvider:'investigation-rollover-provider.mjs',canonicalHome:true});
  const {webUrl,botId}=await host.start();
  await host.api('/model-provider-save',{id:'compatible',model:'offline-vision',active:true,apiKey:'fixture',baseUrl:'http://127.0.0.1:'+provider.address().port+'/v1'});
  const scope=async name=>{
    const directory=join(host.home,name);mkdirSync(directory);
    const {result}=await host.api('/project-action',{action:'create',actionId:'create-'+name,name,directory});
    const {state}=await host.api('/project-action',{action:'select',actionId:'select-'+name,projectId:result.id});
    return {directory,projectId:result.id,revision:state.revision};
  };
  const project=await scope('alpha');
  writeFileSync(join(project.directory,'color-proof.md'),evidence);
  writeFileSync(join(project.directory,'render-proof.md'),'SECOND_READ_AFTER_ROLLOVER');
  const origin=new URL(webUrl).origin;
  const web={'X-OpenNova-Web':'1','Content-Type':'application/json',Origin:origin};
  const session=await fetch(origin+'/web/session',{method:'POST',headers:web,body:'{}'});
  const headers={...web,Cookie:session.headers.get('set-cookie').split(';')[0],'X-OpenNova-CSRF':(await session.json()).csrf};
  const ids=[];
  for(const [i,img] of samples.entries()){
    const response=await fetch(origin+'/web/upload/project-chat-image',{method:'POST',headers:{...headers,
      'Content-Type':'image/png','X-OpenNova-Project-Id':project.projectId,'X-OpenNova-Filename':'frame-'+i+'.png'},body:Buffer.from(img,'base64')});
    const value=await response.json();assert.equal(response.status,200,JSON.stringify(value));ids.push(value.id);
  }
  async function ask(id,text,{projectId,revision},imageIds){
    await host.api('/ask',{id,text,source:'web',expectedProject:{projectId,revision},imageIds});
    const done=await host.until(async()=>{
      const result=await host.api('/result',{id});return ['completed','failed','cancelled'].includes(result.status)&&result;
    });
    assert.equal(done.status,'completed',JSON.stringify(done.diagnostic));return done;
  }
  await ask('background-analysis',query,project,ids);
  assert.equal(notes.length,2,'the native note writer attempted both the initial and the shorter note');
  const team=JSON.parse(readFileSync(join(host.home,'bot/state.json'),'utf8'));
  const binding=team.opennovaProjectSessions[botId].scopes['project:'+project.projectId];
  assert.ok(binding.segments.some(segment=>segment.tokens>=60000),'the native session crossed its hard token line');
  assert.equal(foreground.length,3);
  const trace=readFileSync(join(host.home,'rollover-trace.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  const steps=trace.filter(step=>step.purpose==='foreground'&&step.sessionId);
  assert.equal(steps.length,3,JSON.stringify(trace));
  assert.notEqual(steps[0].sessionId,steps[1].sessionId,JSON.stringify(trace));
  assert.equal(steps[1].handoff,true);
  assert.equal(steps[1].sessionId,steps[2].sessionId);
  const original=images(foreground[0]);
  assert.equal(original.length,2);assert.notEqual(original[0],original[1]);
  for(const body of foreground.slice(1)){
    assert.deepEqual(images(body),original,'the first and subsequent steps in the new session receive the same ordered pixels');
    const carried=body.messages.find(m=>typeof m.content==='string'&&m.content.includes('"kind":"turn_tool_evidence"'));
    assert.ok(carried,'the model receives the completed read from the old segment');
    assert.ok(JSON.parse(carried.content).receipts.some(row=>row.tool==='read'&&row.target==='color-proof.md'&&row.excerpt.includes(evidence)));
    assert.ok(JSON.stringify(body.messages).includes(query),'the resumed model can read the original user request');
  }
  assert.match(JSON.stringify(foreground[2].messages),/SECOND_READ_AFTER_ROLLOVER/);
  await ask('separate-request','另一个问题，仅核对本次的内容。',project);
  assert.ok(!JSON.stringify(foreground.at(-1).messages).includes('turn_tool_evidence'),'a later request in the same project does not receive synthetic receipts for the earlier request');
  const next=await scope('beta');await ask('another-project',nextQuery,next);
  const separate=foreground.at(-1);
  assert.deepEqual(images(separate),[]);
  assert.ok(JSON.stringify(separate.messages).includes(nextQuery));
  assert.doesNotMatch(JSON.stringify(separate.messages),new RegExp(evidence));
  assert.ok(!JSON.stringify(separate.messages).includes(query));
});

import {test} from 'node:test';
import assert from 'node:assert/strict';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {getAntigravityExecutable, runAntigravityTask} from '../antigravity.mjs';

const id='b9a0eef5-2137-42a8-8f36-297e8a09f605';
function fixture(t, script) {
  const home=mkdtempSync(join(tmpdir(),'nova-agy-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const dir=join(home,'.local','bin');
  mkdirSync(dir,{recursive:true});
  const prefsDir=join(home,'.gemini','antigravity-cli');
  mkdirSync(prefsDir,{recursive:true});
  const executable=join(dir,'agy');
  writeFileSync(executable,'#!'+process.execPath+'\n'+
    "const fs=require('fs');\n"+script);
  chmodSync(executable,0o700);
  const env={PATH:'',GEMINI_API_KEY:'fixture-api-key',AGY_ADC_AUTH:'true',GOOGLE_CLOUD_PROJECT:'example',
    AGY_LLM_GATEWAY_URL:'https://fixture.invalid',OPENNOVA_TOKEN:'fixture'};
  return {home,env,executable,prefs:join(prefsDir,'settings.json'),
    run:(opts={},limits={})=>runAntigravityTask({prompt:'hello',cwd:home,...opts},{env,home,verifySubscription:async()=>{},...limits})};
}

test('discovers agy for desktop launches, sends literal stdin, preserves identity and enforces per-run controls',async t=>{
  const fixtureScript = `
    const args=process.argv.slice(2);
    const chunks=[];
    process.stdin.on('data',chunk=>chunks.push(chunk)).on('end',()=>{
      const request=JSON.parse(Buffer.concat(chunks).toString());
      fs.writeFileSync('capture',JSON.stringify({args,request,env:Object.keys(process.env)}));
      console.log(JSON.stringify({event:'step_update',step_update:{text_delta:'hi'}}));
      console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:'你好',conversation_id:'${id}'}}));
    });`;
  const f=fixture(t,fixtureScript);
  assert.equal(getAntigravityExecutable(f.env,f.home),f.executable);
  const progress=[];
  const prompt='/model\n$USER';
  assert.deepEqual(await f.run({prompt,conversationId:id,onProgress:e=>progress.push(e)}),{text:'你好',conversationId:id});
  const captured=JSON.parse(readFileSync(join(f.home,'capture'),'utf8'));
  assert.deepEqual(captured.request,{event:'user',message:{content:prompt}});
  assert.ok(!captured.args.includes(prompt) && !captured.args.includes('--dangerously-skip-permissions'));
  assert.equal(captured.args[captured.args.indexOf('--conversation')+1],id);
  const settings=JSON.parse(captured.args[captured.args.indexOf('--settings')+1]);
  assert.equal(settings.useG1Credits,false);
  assert.equal(settings.toolPermission,'strict');
  for(const name of ['GEMINI_API_KEY','GOOGLE_CLOUD_PROJECT','AGY_ADC_AUTH','AGY_LLM_GATEWAY_URL','OPENNOVA_TOKEN']) assert.ok(!captured.env.includes(name));
  assert.deepEqual(progress,[{type:'model-progress',progressChars:2}]);
});

test('blocks paid and unreadable configurations before starting CLI',async t=>{
  const f=fixture(t,"fs.writeFileSync('invoked','yes')");
  for (const [json,error] of [
    ['{"modelProvider":"gemini"}','antigravity_subscription_required'],
    ['{"gcp":{"project":"foo"}}','antigravity_subscription_required'],
    ['{','antigravity_subscription_required'],
    ['{"useG1Credits":true}','antigravity_credits_enabled'],
  ]) {
    writeFileSync(f.prefs,json);
    await assert.rejects(f.run(),{message:error});
  }
  assert.equal(existsSync(join(f.home,'invoked')),false);
});

test('bounds a stuck process and stops it on caller cancellation',async t=>{
  const f=fixture(t,'setInterval(()=>{},10000)');
  await assert.rejects(f.run({},{timeoutMs:100}),{message:'antigravity_timeout'});
  const controller=new AbortController();
  const pending=f.run({signal:controller.signal});
  controller.abort();
  await assert.rejects(pending,{message:'cancelled'});
});

test('discards CLI diagnostic contents and requires a valid final result',async t=>{
  const f=fixture(t,'console.log(JSON.stringify({event:"init"}))');
  await assert.rejects(f.run(),{message:'antigravity_invalid_response'});
  writeFileSync(f.executable,'#!'+process.execPath+'\nconsole.error("authentication required: private-diagnostic");process.exit(1)');
  await assert.rejects(f.run(),{message:'antigravity_account_required'});
  writeFileSync(f.executable,'#!'+process.execPath+"\nprocess.stdout.write('x'.repeat(9*1024*1024))");
  await assert.rejects(f.run(),{message:'response_too_large'});
});

test('checks the current CLI tier before disclosing a prompt',async t=>{
  const f=fixture(t,`
    const args=process.argv.slice(2);
    const prefs=JSON.parse(args[args.indexOf('--settings')+1]);
    if (prefs.statusLine) {
      const {spawnSync}=require('node:child_process');
      const tier=fs.readFileSync(process.env.HOME+'/plan','utf8');
      spawnSync('/bin/sh',['-c',prefs.statusLine.command],{input:JSON.stringify({plan_tier:tier})});
      setInterval(()=>{},10000);
    } else {
      fs.writeFileSync('generated','yes');
      console.log(JSON.stringify({event:'result',result:{status:'SUCCESS',response:'ok',conversation_id:'${id}'}}));
    }
  `);
  writeFileSync(join(f.home,'plan'),'Enterprise');
  await assert.rejects(f.run({},{verifySubscription:undefined}),{message:'antigravity_subscription_required'});
  assert.ok(!existsSync(join(f.home,'generated')));
  writeFileSync(join(f.home,'plan'),'Google AI Pro');
  const result=await f.run({},{verifySubscription:undefined});
  assert.equal(result.text,'ok');
});

test('reports a regional denial from the structured CLI result',async t=>{
  const f=fixture(t,`console.log(JSON.stringify({event:'result',result:{status:'ERROR',
    error:'FAILED_PRECONDITION: User location is not supported for the API use.'}}));process.exitCode=1;`);
  await assert.rejects(f.run(),{message:'antigravity_location_unsupported'});
});

test('exhausted subscription quota ends the task after one generation attempt', async t => {
  const f = fixture(t,`fs.appendFileSync('attempts','1');
    console.log(JSON.stringify({event:'result',result:{status:'ERROR',error:'RESOURCE_EXHAUSTED: quota limit'}}));`);
  await assert.rejects(f.run(), {message:'antigravity_quota_exhausted'});
  assert.equal(readFileSync(join(f.home,'attempts'),'utf8'),'1');
});

function streamFixture(t,steps,result,diagnostic='') {
  const events=steps.map(step=>({event:'step_update',step_update:{conversation_id:id,...step}}));
  if (result) events.push({event:'result',result:{status:'SUCCESS',response:'',conversation_id:id,...result}});
  const script = `for(const event of ${JSON.stringify(events)}) console.log(JSON.stringify(event));
    ${diagnostic}`;
  return fixture(t,script);
}

const deniedNotice = `process.stderr.write('jetski: no output produced — a tool required the "command" permission that headless ');
  setTimeout(()=>process.stderr.write('mode cannot prompt for, so it was auto-denied.'+'x'.repeat(16000)),20);`;

test('retains a split denial notice from late stderr, returning successful answers when available',async t=>{
  await assert.rejects(streamFixture(t,[],{},deniedNotice).run(),{message:'antigravity_tool_approval_required'});
  await assert.rejects(streamFixture(t,[],null,deniedNotice).run(),{message:'antigravity_tool_approval_required'});
  await assert.rejects(streamFixture(t,[],{denied_actions:[{action:'command'}]}).run(),{message:'antigravity_tool_approval_required'});
  assert.equal((await streamFixture(t,[],{response:'answer'},deniedNotice).run()).text,'answer');
});

test('preserves protocol errors and rejects CLI early termination even with nonempty text',async t=>{
  await assert.rejects(streamFixture(t,[],{conversation_id:'bad'},deniedNotice).run(),{message:'antigravity_invalid_response'});
  await assert.rejects(streamFixture(t,[],{response:{}},deniedNotice).run(),{message:'antigravity_invalid_response'});
  await assert.rejects(streamFixture(t,[],{}).run(),{message:'antigravity_empty_response'});
  for(const [reason,message] of [['print_timeout','antigravity_timeout'],['interrupted','cancelled'],['error','antigravity_cli_failed']]) {
    await assert.rejects(streamFixture(t,[],{finished_reason:reason,response:'partial'}).run(),{message});
  }
});

test('recovers only the completed final assistant step in the current turn and conversation',async t=>{
  const user={step_type:'user_input',state:'DONE',step_index:5};
  const delta={step_type:'agent_response',state:'ACTIVE',step_index:6,text_delta:'先'};
  const done={...delta,state:'DONE',text_delta:'后'};
  const tool={step_type:'tool',state:'DONE',step_index:7};
  const result=await streamFixture(t,[user,delta,done,{step_type:'checkpoint',state:'DONE',step_index:7}],{}).run({conversationId:id});
  assert.equal(result.text,'先后');
  for(const steps of [[done],[user,delta],[user,done,tool],[user,tool,done],
    [user,{...done,conversation_id:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'}]]) {
    await assert.rejects(streamFixture(t,steps,{}).run(),{message:'antigravity_empty_response'});
  }
  await assert.rejects(streamFixture(t,[user,delta,done,tool],{},deniedNotice).run(),{message:'antigravity_tool_approval_required'});
});

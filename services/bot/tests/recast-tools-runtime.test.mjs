import assert from 'node:assert/strict';
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {composeRecastKickoffPrompt,composeRecastResumePrompt} from '../web/workbench-workflows.mjs';
import {createModelProviderStore} from '../model-providers.mjs';
import {lifecycleHost} from './fixtures/lifecycle-host.mjs';

async function webSession(host) {
  const {webUrl} = await host.start();
  const origin = new URL(webUrl).origin;
  const auth = {Origin:origin,'X-OpenNova-Web':'1'};
  const send = async (path, body={}, headers={}) => {
    const file = Buffer.isBuffer(body);
    const response = await fetch(origin + '/web/' + path,{method:'POST',signal:AbortSignal.timeout(10000),
      headers:{...auth,'Content-Type':file?'application/octet-stream':'application/json',...headers},
      body:file ? body : JSON.stringify(body)});
    const data = await response.json();
    assert.equal(response.status,200,JSON.stringify(data));
    if (path==='session') {
      auth.Cookie = response.headers.get('set-cookie').split(';')[0];
      auth['X-OpenNova-CSRF'] = data.csrf;
    }
    return data;
  };
  await send('session');
  const api = (route,body)=>send('api/'+route,body);
  const select = async projectId => {
    const {state} = await api('projects');
    const selected = await api('project-action',{action:'select',actionId:'select-'+projectId,projectId,
      focus:'work',revision:state.revision});
    return {projectId,revision:selected.state.revision};
  };
  const ask = async (id, expectedProject, text) => {
    await api('ask',{id,text,source:'web',projectScoped:true,expectedProject});
    return host.until(async()=>{
      const r = await api('result',{id});
      return ['completed','failed','cancelled'].includes(r.status) && r;
    });
  };
  const upload = (projectId,slot,data) => send('upload/project-asset',data,{'X-OpenNova-Project-Id':projectId,
    'X-OpenNova-Slot':slot,'X-OpenNova-Filename':slot+(slot==='template'?'.mp4':'.png')});
  return {api,select,ask,upload};
}

test('a saved fixed-template project survives a missing-tool failure and publishes its first board through the Web host',
  {timeout:60000}, async t=>{
    const hostEnv={OPENNOVA_TEST_RECAST_LEGACY:'1'};
    const host=await lifecycleHost(t,{canonicalHome:true,foregroundProvider:'recast-offline-provider.mjs',hostEnv});
    const patchFile=join(host.home,'fixture.patch.json');
    const patch=JSON.parse(readFileSync(patchFile));
    const bot=patch.flatMap(row=>row.insert??[]).find(plugin=>plugin.id==='opennova-bot');
    bot.name=join(import.meta.dirname,'fixtures/recast-offline-bot.mjs');
    writeFileSync(patchFile,JSON.stringify(patch));
    const media=join(host.home,'recast-media.log');
    hostEnv.OPENNOVA_TEST_RECAST_TRACE=media;
    const model=join(host.home,'recast-transport.jsonl');
    const trace=()=>readFileSync(media,'utf8').trim().split('\n');
    const messages=()=>readFileSync(model,'utf8').trim().split('\n').map(row=>JSON.parse(row));
    createModelProviderStore(host.home).save({id:'chatgpt',active:true,model:'gpt-6.3-astra'});
    const initial=await webSession(host);
    assert.deepEqual(trace(),['mock-installed']);
    const title='医美离线练习',source='合成素材';
    const {result:project}=await initial.api('project-action',
      {action:'create',actionId:'create-recast',name:title,sceneId:'film',recastMode:'fixed-template'});
    const projectId=project.id;
    const uploaded={};
    for (const slot of ['template','before','after']) {
      const bytes=Buffer.from(slot==='template'?'000000186674797069736f6d00000000':'89504e470d0a1a0a01020304','hex');
      uploaded[slot]=await initial.upload(projectId,slot,bytes);
    }
    const expectedProject=await initial.select(projectId);
    const prepared=await initial.api('recast-storyboard-prepare',{expectedProject});
    assert.equal(prepared.stage,'unsupported_template');
    const old=await initial.ask('legacy-kickoff',expectedProject,composeRecastKickoffPrompt({title,source,uploaded}));
    assert.equal(old.status,'failed',JSON.stringify(old));
    assert.equal(old.error,'unsupported_tools');
    assert.equal(old.diagnostic.modelStep,1);
    assert.deepEqual(old.diagnostic.missingTools?.toSorted(),['recast_first_frame','recast_plan']);
    assert.ok(!existsSync(model));
    assert.deepEqual(trace(),['mock-installed','identify']);
    await host.stop();

    hostEnv.OPENNOVA_TEST_RECAST_LEGACY='0';
    const restored=await webSession(host);
    assert.deepEqual(trace(),['mock-installed','identify','mock-installed']);
    const {state}=await restored.api('projects');
    assert.equal(state.projectId,projectId);
    const resumed={projectId,revision:state.revision};
    const resume=await restored.api('recast-storyboard-prepare',{expectedProject:resumed});
    assert.equal(resume.stage,'unsupported_template');
    assert.ok(!existsSync(model));
    const inputPaths=Object.fromEntries(Object.entries(uploaded).map(([slot,asset])=>[slot,asset.relativePath]));
    assert.deepEqual(prepared.inputPaths,inputPaths);
    assert.deepEqual(resume.inputPaths,inputPaths);
    const text=composeRecastResumePrompt({title,inputPaths:resume.inputPaths});
    for (const path of Object.values(inputPaths)) assert.ok(text.includes(path));
    const reply=await restored.ask('resume',resumed,text);
    assert.equal(reply.status,'completed',JSON.stringify(reply));
    assert.equal(reply.text,'已发布，等待确认');
    assert.deepEqual(trace(),['mock-installed','identify','mock-installed','inspect','frame:special','prepare','frame:S01','draft']);
    const requests=messages();
    assert.equal(requests.length,5);
    for (const r of requests) {
      assert.equal(r.model,'gpt-6.3-astra');
      assert.deepEqual(r.exposed.sort(),['recast_first_frame','recast_plan']);
    }
    assert.deepEqual(requests.slice(1).map(r=>r.result.stage),['observed','ready','review','ready']);
    const board=await restored.api('recast-storyboard',{expectedProject:resumed});
    assert.equal(board.stage,'ready');
    assert.deepEqual(board.generateShots,['S01']);
    assert.equal(board.version,requests[3].result.version);
    assert.equal(requests[4].result.manifestPath,'analysis/recast-storyboard.json');
    assert.equal(requests[2].result.shotId,'special');
    assert.equal(requests[2].result.purpose,'state');
    assert.equal(requests[2].result.portrait,'after');
    assert.equal((await restored.api('project-detail',{projectId})).references.length,3);
    assert.equal((await restored.api('result',{id:'legacy-kickoff'})).error,'unsupported_tools');
    assert.equal((await restored.api('background-tasks')).tasks.length,0);

    const {result:ordinary}=await restored.api('project-action',{action:'create',actionId:'create-ordinary',name:'普通项目'});
    const normal=await restored.ask('general',await restored.select(ordinary.id),'查看项目情况');
    assert.equal(normal.text,'普通项目');
    assert.deepEqual(messages().at(-1).exposed,[]);
  });

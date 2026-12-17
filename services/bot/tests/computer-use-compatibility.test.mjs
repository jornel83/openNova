import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtempSync, readFileSync, writeFileSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadResearchConfig, RESEARCH_TOOLS} from '../research/config.mjs';
import {lifecycleHost} from './fixtures/lifecycle-host.mjs';

const key = 'offline-test-key';
const marker = 'private-example-window-fixture';
const answer = content => ({finish_reason:'stop', delta:{content}});
const tool = (id, args) => ({finish_reason:'tool_calls', delta:{tool_calls:[{
  index:0, id, type:'function', function:{name:'computer_use', arguments:JSON.stringify(args)},
}]}});

// Exercise both the classifier and foreground adapter over loopback. Never
// delegate a tool call to the machine running the test.
async function localModel(t) {
  const model = {calls:[], focus:'work', respond:null};
  const server = createServer(async (req, res) => {
    if (req.method === 'HEAD') {res.writeHead(405);res.end();return;}
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const routing = body.messages.some(m => m.role === 'system' && m.content.includes('话题与项目路由器'));
    const tools = (body.tools ?? []).map(t => t.function.name).sort();
    const hasArguments = body.messages.some(m => m.tool_calls?.some(call =>
      call.function.name === 'computer_use' && call.function.arguments !== '{}'));
    model.calls.push({routing, tools, hasArguments, path:req.url, authorized:req.headers.authorization === 'Bearer ' + key,
      model:body.model, hasWindow:JSON.stringify(body.messages).includes(marker)});
    let choice;
    if (routing) {
      const {context} = JSON.parse(body.messages.at(-1).content);
      choice = answer(JSON.stringify({focus:model.focus, projectId:model.focus === 'work' ? context.projectId : null}));
    } else choice = model.respond?.(body.messages) ?? answer('本地回复 ' + body.model);
    res.writeHead(200, {'content-type':'text/event-stream'});
    res.end('data: ' + JSON.stringify({choices:[{index:0, ...choice}]}) + '\n\ndata: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return Object.assign(model, {baseUrl:'http://127.0.0.1:' + server.address().port + '/v1'});
}

async function session(webUrl) {
  const origin = new URL(webUrl).origin;
  const headers = {Origin:origin, 'X-OpenNova-Web':'1', 'Content-Type':'application/json'};
  const send = (route, body) => fetch(origin + '/web/' + route, {
    method:'POST', headers, body:JSON.stringify(body), signal:AbortSignal.timeout(10000),
  });
  const login = await send('session', {});
  assert.equal(login.status, 200);
  headers.Cookie = login.headers.get('set-cookie').split(';')[0];
  headers['X-OpenNova-CSRF'] = (await login.json()).csrf;
  return async (route, body, status = 200) => {
    const response = await send('api/' + route, body);
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  };
}

async function fixture(t, mode = 'native') {
  const model = await localModel(t);
  const hostEnv = {};
  const directory = mkdtempSync(join(tmpdir(), 'opennova-legacy-settings-'));
  t.after(() => rmSync(directory, {recursive:true, force:true}));
  const configFile = join(directory, 'voice.local.json'), secretsFile = join(directory, 'secrets.local.json');
  // Check an absent web block and a legacy explicit opt-out, even with a key.
  writeFileSync(configFile, JSON.stringify(mode === 'legacy' ? {web:{mode, enabled:false}} : {}));
  const research = loadResearchConfig({env:{DEEPSEEK_API_KEY:key}, configFile, secretsFile});
  assert.equal(research.mode, mode);
  assert.equal(research.reason, 'disabled');
  assert.deepEqual(research.childEnv, {});
  const host = await lifecycleHost(t, {foregroundProvider:'network-outage-provider.mjs', canonicalHome:true, hostEnv, research});
  const path = file => join(host.home, file);
  const patchPath = path('fixture.patch.json');
  const patch = JSON.parse(readFileSync(patchPath));
  const bot = patch.flatMap(row => row.insert ?? []).find(p => p.id === 'opennova-bot');
  bot.name = join(import.meta.dirname, 'fixtures/computer-offline-bot.mjs');
  Object.assign(bot.config, {trackOpenDocuments:false, videoKeyPath:path('missing.ark'), githubTokenPath:path('missing.github')});
  writeFileSync(patchPath, JSON.stringify(patch));
  const trace = path('fake-native.log'), offline = path('offline');
  Object.assign(hostEnv, {HOME:host.home, OPENNOVA_CONFIG:configFile, OPENNOVA_SECRETS_FILE:secretsFile,
    OPENNOVA_TEST_COMPUTER_TRACE:trace, OPENNOVA_TEST_COMPUTER_TREE:marker, DEEPSEEK_API_KEY:'',
    NOVA_TEST_MODEL_URL:model.baseUrl, NOVA_TEST_OFFLINE_FILE:offline});
  const calls = () => readFileSync(trace, 'utf8').trim().split('\n');
  // A pre-Computer Use installation has no desktop fields or version marker.
  const settings = path('model-providers.json');
  const saved = {activeProvider:'compatible', entries:{chatgpt:{model:'legacy-default'},
    compatible:{model:'first-model', apiKey:key, baseUrl:model.baseUrl}}};
  writeFileSync(settings, JSON.stringify(saved), {mode:0o600});
  let web;
  async function start() {
    web = await session((await host.start()).webUrl);
    assert.equal(calls().at(-1), 'created');
  }
  await start();
  const {result:project} = await host.api('/project-action', {action:'create', actionId:'create-old', name:'原有项目'});
  await host.api('/project-action', {action:'select', actionId:'select-old', projectId:project.id});
  const command = (action, fields, status) => web('computer-use', {action, ...fields}, status);
  async function ask(id, text = '请给一句简短的话。') {
    const {state:{projectId, revision}} = await host.api('/projects');
    return web('ask', {id, text, expectedProject:{projectId, revision}});
  }
  const done = id => host.until(async () => {
    const result = await host.api('/result', {id});
    return ['completed','failed','cancelled','interrupted','waiting_network'].includes(result.status) && result;
  });
  const pending = () => host.until(async () => {
    const state = await command('status');
    return state.question && state;
  });
  return {model, host, calls, command, ask, done, pending, start, offline, saved, settings};
}

function assertDisabled(state) {
  assert.equal(state.enabled, false);
  assert.equal(state.active, false);
  assert.equal(state.permission, '');
  for (const field of ['review', 'runId', 'question', 'previewId']) assert.equal(state[field], null, field);
}

test('old settings keep disabled research, ordinary Web chat and model routing across Computer Use toggles',
  {timeout:60000}, async t => {
    const {model, host, calls, command, ask, done, saved, settings} = await fixture(t, 'legacy');
    const first = await command('status');
    assertDisabled(first);
    assert.equal(first.model, 'first-model');
    assert.ok(first.provider.endsWith(new URL(model.baseUrl).host));
    async function chat(id, expectedModel) {
      const start = model.calls.length;
      await command('status');
      await ask(id, model.focus === 'daily' ? '今天天气不错。' : '给项目想一句宣传语。');
      const result = await done(id);
      assert.equal(result.status, 'completed', JSON.stringify(result));
      assert.equal(result.text, '本地回复 ' + expectedModel);
      const issued = model.calls.slice(start);
      assert.ok(issued.some(c => c.routing));
      assert.ok(issued.some(c => !c.routing));
      for (const call of issued) {
        assert.equal(call.model, expectedModel);
        assert.equal(call.authorized, true);
        assert.equal(call.path, '/v1/chat/completions');
        assert.ok(!call.tools.some(tool => RESEARCH_TOOLS.includes(tool)));
        if (call.routing) assert.deepEqual(call.tools, []);
      }
      return issued.find(c => !c.routing).tools;
    }
    const standard = await chat('off', 'first-model');
    assert.ok(standard.includes('project_context'));
    assert.ok(standard.includes('research_sources'));
    assert.ok(!standard.includes('computer_use'));
    assert.equal((await command('enable')).enabled, true);
    assert.deepEqual(await chat('on', 'first-model'), ['computer_use']);
    assert.deepEqual(JSON.parse(readFileSync(settings)), saved);
    await host.api('/model-provider-save', {id:'compatible', model:'edited-model'});
    assert.equal((await command('status')).model, 'edited-model');
    assert.deepEqual(await chat('switched', 'edited-model'), ['computer_use']);
    assertDisabled(await command('disable'));
    assert.deepEqual(await chat('off-again', 'edited-model'), standard);
    await command('enable');
    model.focus = 'daily';
    assert.ok(!(await chat('route-daily', 'edited-model')).includes('computer_use'));
    assert.equal((await host.api('/projects')).state.focus, 'daily');
    const daily = await chat('daily', 'edited-model');
    assert.ok(daily.includes('project_context'));
    assert.ok(!daily.includes('computer_use'));
    assert.deepEqual(calls(), ['created']);
  });

test('restart preserves provider settings but drops the live read grant and outstanding approval',
  {timeout:60000}, async t => {
    const {model, host, calls, command, ask, done, pending, start} = await fixture(t);
    const enabled = await command('enable');
    model.respond = messages => {
      const read = messages.find(m => m.tool_call_id === 'read-example');
      if (!read) return tool('read-example', {action:'read', app:'Example'});
      return tool('capture-example', {action:'screenshot', observation:JSON.parse(read.content).observation});
    };
    await ask('live', '读取 Example 的窗口并截图。');
    const read = await pending();
    assert.equal(read.question.kind, 'read');
    await command('answer', {runId:read.runId, questionId:read.question.questionId, decision:'allow'});
    const capture = await pending();
    assert.equal(capture.question.kind, 'screenshot');
    assert.ok(capture.permission);
    assert.equal(model.calls.at(-1).hasWindow, true);
    assert.equal(model.calls.at(-1).hasArguments, true);
    await host.stop();
    const before = calls();
    const startAt = model.calls.length;
    model.respond = null;
    await start();
    const restarted = await command('status');
    assertDisabled(restarted);
    assert.notEqual(restarted.instanceId, enabled.instanceId);
    assert.equal(restarted.model, 'first-model');
    const prior = {runId:capture.runId, questionId:capture.question.questionId, decision:'allow'};
    assert.equal((await command('answer', prior, 400)).error, 'computer_disabled');
    const interrupted = await done('live');
    assert.equal(interrupted.computerOnly, true);
    assert.ok(['interrupted','cancelled'].includes(interrupted.status));
    await ask('after-restart');
    const resumed = await done('after-restart');
    assert.equal(resumed.status, 'completed', JSON.stringify(resumed));
    assert.equal(resumed.text, '本地回复 first-model');
    const after = model.calls.slice(startAt);
    assert.ok(after.every(c => !c.hasWindow && !c.hasArguments && !c.tools.includes('computer_use')));
    assert.ok(after.every(c => !c.tools.some(name => RESEARCH_TOOLS.includes(name))));
    assert.ok(after.some(c => c.tools.includes('research_sources')));
    await command('enable');
    const late = await command('answer', prior, 400);
    assert.equal(late.error, 'computer_expired');
    assert.deepEqual(calls(), [...before, 'created']);
    assert.ok(!calls().includes('screenshot'));
  });

test('an interrupted model connection cannot queue an approved desktop read for replay',
  {timeout:60000}, async t => {
    const {model, calls, command, ask, done, pending, offline} = await fixture(t);
    model.respond = () => {
      writeFileSync(offline, 'disconnected');
      return tool('read-once', {action:'read', app:'Example'});
    };
    await command('enable');
    await ask('outage', '读取 Example 的窗口。');
    const read = await pending();
    await command('answer', {runId:read.runId, questionId:read.question.questionId, decision:'allow'});
    const failed = await done('outage');
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, 'model_network_unavailable');
    assert.equal(failed.networkWait, undefined);
    assert.equal((await command('status')).active, false);
    const before = calls();
    assert.ok(before.includes('getState'));
    model.respond = null;
    rmSync(offline);
    await command('disable');
    await ask('online-again');
    assert.equal((await done('online-again')).text, '本地回复 first-model');
    assert.equal((await done('outage')).status, 'failed');
    assert.deepEqual(calls(), before);
  });

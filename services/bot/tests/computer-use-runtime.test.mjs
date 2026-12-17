import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {constants, zstdCompressSync, zstdDecompressSync} from 'node:zlib';
import {requireBuiltHarness} from '../../runtime/sources.mjs';
import {lifecycleHost} from './fixtures/lifecycle-host.mjs';
import {imageFromWindow} from '../desktop/computer-native.mjs';

test('the native screenshot adapter checks window, format and dimensions before sending bounded JPEGs',async()=>{
  const {harnessRoot}=requireBuiltHarness();
  const sharp=createRequire(join(harnessRoot,'packages/attachment/attachment-local/package.json'))('sharp');
  const png=await sharp({create:{width:1800,height:900,channels:3,background:'#336699'}}).png().toBuffer();
  const response={mimeType:'image/png',windowId:'42',pixelWidth:1800,pixelHeight:900,data:png.toString('base64')};
  const result=await imageFromWindow(harnessRoot,response,'42');
  assert.equal(result.mediaType,'image/jpeg');
  const {width,height,format}=await sharp(result.data).metadata();
  assert.deepEqual([width,height,format],[1440,720,'jpeg']);
  for(const change of [{windowId:'41'},{mimeType:'image/jpeg'},{pixelWidth:900},{data:result.data.toString('base64')}]){
    await assert.rejects(imageFromWindow(harnessRoot,{...response,...change},'42'),/computer_invalid_window_image/);
  }
});

function receipt(body, id) {
  const message = body.messages.find(m => m.tool_call_id === id);
  try { return JSON.parse(message?.content); } catch { return null; }
}

async function localModel(t) {
  // The input is proposed by the model and never appears in the user's prompt.
  const phrase = '春日小雨' + randomBytes(4).toString('hex');
  const requests = [];
  let turn;
  const tool = (id, args) => ({finish_reason:'tool_calls', delta:{tool_calls:[{
    index:0, id, type:'function', function:{name:'computer_use', arguments:JSON.stringify(args)},
  }]}});
  const text = content => ({finish_reason:'stop', delta:{content}});
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    let choice;
    if (body.messages.some(m => m.role === 'system' && m.content.includes('话题与项目路由器'))) {
      const {context} = JSON.parse(body.messages.at(-1).content);
      choice = text(JSON.stringify({focus:'work', projectId:context.projectId}));
    } else {
      requests.push(body);
      const read = body.messages.find(m => m.tool_call_id === 'read-' + turn);
      const capture = body.messages.find(m => m.tool_call_id === 'capture-' + turn);
      if (turn === 'ordinary-summary' && !body.tools?.length) choice = text('已确认输入，点击效果请核对。');
      else if (turn === 'disabled' || turn === 'bearer') choice = text('无电脑工具');
      else if (!read) choice = tool('read-' + turn, {action:'read', app:turn === 'missing-practice' ? 'OpenNova Practice' : 'Example'});
      else if (turn.startsWith('ordinary-')) {
        const filled = body.messages.some(m => m.tool_call_id === 'fill-' + turn);
        const clicked = body.messages.some(m => m.tool_call_id === 'click-' + turn);
        if (clicked && turn === 'ordinary-summary') {
          res.writeHead(400, {'content-type':'application/json'});
          res.end(JSON.stringify({error:{message:'private service error'}}));
          return;
        }
        const action = filled ? 'click' : 'fill';
        const view = receipt(body, (filled ? 'fill-' : 'read-') + turn);
        const target = view?.targets?.find(entry => entry.action === action);
        if (!clicked && target && view.observation) {
          choice = tool(action + '-' + turn, {action, observation:view.observation, targetId:target.targetId,
            ...(filled ? {} : {text:phrase})});
        } else choice = text('本轮结束');
      } else if (turn === 'allow' && !capture) {
        const observation = /"observation"\s*:\s*"([^"]+)"/.exec(read.content)?.[1];
        choice = observation ? tool('capture-' + turn, {action:'screenshot', observation}) : text('读取失败');
      } else choice = text(capture ? '已查看示例图像' : '本轮结束');
    }
    res.writeHead(200, {'content-type':'text/event-stream'});
    res.end('data: ' + JSON.stringify({choices:[{index:0, ...choice}]}) + '\n\ndata: [DONE]\n\n');
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(() => new Promise(resolve => provider.close(resolve)));
  return {baseUrl:'http://127.0.0.1:' + provider.address().port + '/v1', requests, phrase, begin:id => {turn = id;}};
}

async function webSession(webUrl) {
  const origin = new URL(webUrl).origin;
  const headers = {Origin:origin, 'X-OpenNova-Web':'1', 'Content-Type':'application/json'};
  const send = (path, body) => fetch(origin + '/web/' + path, {
    method:'POST', headers, body:JSON.stringify(body), signal:AbortSignal.timeout(10000),
  });
  const login = await send('session', {});
  assert.equal(login.status, 200);
  headers.Cookie = login.headers.get('set-cookie').split(';')[0];
  const noCsrf = await send('api/computer-use', {action:'enable'});
  assert.equal(noCsrf.status, 403);
  await noCsrf.body.cancel();
  headers['X-OpenNova-CSRF'] = (await login.json()).csrf;
  return async (route, body, expectedStatus=200) => {
    const response = await send('api/' + route, body);
    const data = await response.json();
    assert.equal(response.status, expectedStatus, JSON.stringify(data));
    return data;
  };
}

async function computerRuntime(t, hostEnv = {}) {
  const model = await localModel(t);
  const host = await lifecycleHost(t, {foregroundProvider:null, canonicalHome:true, hostEnv});
  const patchPath = join(host.home, 'fixture.patch.json');
  const patch = JSON.parse(readFileSync(patchPath));
  const bot = patch.flatMap(row => row.insert ?? []).find(p => p.id === 'opennova-bot');
  bot.name = join(import.meta.dirname, 'fixtures/computer-offline-bot.mjs');
  writeFileSync(patchPath, JSON.stringify(patch));
  const sharp = createRequire(join(requireBuiltHarness().harnessRoot, 'packages/attachment/attachment-local/package.json'))('sharp');
  const jpeg = await sharp(randomBytes(16 * 16 * 3), {raw:{width:16, height:16, channels:3}}).jpeg().toBuffer();
  const tree = 'example-tree-' + randomUUID();
  const trace = join(host.home, 'fake-computer.trace');
  Object.assign(hostEnv, {OPENNOVA_TEST_COMPUTER_TRACE:trace, OPENNOVA_TEST_COMPUTER_TREE:tree,
    OPENNOVA_TEST_COMPUTER_JPEG:jpeg.toString('base64')});
  writeFileSync(trace, '');
  const calls = () => readFileSync(trace, 'utf8').trim().split('\n');
  const {webUrl} = await host.start();
  assert.ok(calls().includes('created'), 'the child process installed the in-memory desktop fixture');
  await host.api('/model-provider-save', {id:'compatible', active:true, model:'offline-vision',
    baseUrl:model.baseUrl, apiKey:'fixture'});
  const {result:project} = await host.api('/project-action', {action:'create', actionId:'create-example', name:'示例项目'});
  await host.api('/project-action', {action:'select', actionId:'select-example', projectId:project.id});
  const web = await webSession(webUrl);
  const command = (action, fields) => web('computer-use', {action, ...fields});
  const answer = ({runId, question}, decision) => command('answer', {runId, questionId:question.questionId, decision});
  const ask = async id => {
    model.begin(id);
    const {state:{projectId, revision}} = await host.api('/projects');
    assert.equal(projectId, project.id);
    const text = id === 'missing-practice' ? '请读取 OpenNova Practice 的窗口，填入「春天」并点击本地预览。'
      : id.startsWith('ordinary-') ? '请读取 Example 的短句窗口，拟一句简短的话填入练习短句，再点击本地预览。'
      : '请读取 Example 窗口，并查看这个窗口的图像。';
    const body = {id, text, expectedProject:{projectId, revision}};
    await web('ask', body);
    return body;
  };
  const settled = async id => {
    const value = await host.api('/result', {id});
    return ['completed', 'failed', 'cancelled'].includes(value.status) && value;
  };
  const question = id => host.until(async () => {
    const status = await command('status');
    if (status.question) return status;
    const done = await settled(id);
    assert.ok(!done, 'request finished before approval: ' + JSON.stringify(done));
  });
  const done = id => host.until(() => settled(id));
  const available = () => model.requests.at(-1).tools?.some(t => t.function.name === 'computer_use') ?? false;
  return {model, host, web, webUrl, command, answer, ask, question, done, available, tree, jpeg, calls, project};
}

test('a missing practice app reaches the model as a safe reason and survives a completed reply and upgrade',
  {timeout:60000}, async t => {
    const {host, web, command, ask, done, calls, model, tree, project, available} = await computerRuntime(t);
    const id = 'missing-practice';
    await command('enable');
    await ask(id);
    const reply = await done(id);
    assert.equal(reply.status, 'completed');
    assert.equal(model.requests.length, 2);
    const next = model.requests.at(-1).messages;
    const failure = next.find(m => m.tool_call_id === 'read-' + id);
    assert.equal(available(), false, 'a failed read disarms the desktop tool');
    assert.match(failure.content, /未找到/);
    assert.match(failure.content, /打开/);
    assert.doesNotMatch(failure.content, /结果已隐藏|APP_UNAVAILABLE|private native failure/);
    assert.ok(!JSON.stringify(next).includes(tree));
    const call = next.flatMap(m => m.tool_calls ?? []).find(c => c.id === 'read-' + id);
    assert.equal(call.function.arguments, '{}');
    const expected = {status:'not_executed', reason:'app_unavailable', practice:true};
    assert.deepEqual(reply.computerOutcome, expected);
    assert.equal(reply.computerSummary, undefined);
    assert.ok(!reply.computerReceipts?.length);
    const readOnly = ['created', 'connected', 'getCapabilities', 'getApp', 'closed'];
    assert.deepEqual(calls(), readOnly);
    assert.equal((await command('status')).question, null);
    assert.equal((await web('computer-summary', {id, attempt:0}, 400)).error, 'computer_summary_unavailable');

    // Opening the bundled practice app is a separate, explicit action. It
    // cannot resend the user request or make a second attempt to inspect it.
    const open = await command('practice');
    assert.equal(open.practiceOpened, true);
    assert.match(open.notice, /已打开/);
    assert.deepEqual(calls(), [...readOnly, 'open-practice']);
    assert.equal(model.requests.length, 2);
    await host.stop();
    // Recreate the Build 40 tool error in this stopped fixture's session.
    // The original model reply and pinned destination must remain untouched.
    const log = readdirSync(join(host.home, 'harness'), {recursive:true, withFileTypes:true})
      .find(e => e.name === 'session.v4.jsonl.zstd' && e.parentPath.includes(reply.sessionId));
    assert.ok(log, 'the isolated Host persisted the practice turn');
    const path = join(log.parentPath, log.name);
    const lines = zstdDecompressSync(readFileSync(path)).toString().split('\n');
    const index = lines.findIndex(line => line && JSON.parse(line).type === 'tool/result');
    assert.notEqual(index, -1);
    const event = JSON.parse(lines[index]);
    assert.equal(event.data.message.toolCallId, 'read-' + id);
    event.data.message.content[0].text = 'Error: 请先打开目标应用，并确认名称或应用标识。';
    lines[index] = JSON.stringify(event);
    // Harness requires a separate, independently decodable header frame.
    const frame = data => zstdCompressSync(data, {params:{[constants.ZSTD_c_checksumFlag]:1}});
    writeFileSync(path, Buffer.concat([frame(lines[0]+'\n'), frame(lines.slice(1).join('\n'))]));
    const db = new DatabaseSync(join(host.home,'bridge.sqlite'));
    try {
      const changed = db.prepare("UPDATE records SET body=json_remove(body,'$.computerOutcome','$.computerReceipts') WHERE id=?").run(id);
      assert.equal(changed.changes, 1);
    } finally { db.close(); }
    const reopened = await webSession((await host.start()).webUrl);
    const snapshot = await reopened('snapshot', {projectId:project.id});
    const restored = snapshot.messages.find(message => message.id === id);
    assert.deepEqual(restored.computerOutcome, expected);
    assert.equal(restored.status, 'completed');
    assert.equal(restored.text, reply.text);
    assert.equal(restored.updatedAt, reply.updatedAt);
    assert.deepEqual(restored.computerModelRef, reply.computerModelRef);
    assert.equal(restored.computerSummary, undefined);
    assert.equal((await reopened('computer-use', {action:'practice'}, 400)).error, 'computer_disabled');
    assert.deepEqual(calls(), [...readOnly, 'open-practice', 'created']);
    assert.equal(model.requests.length, 2);
  });

test('a running app with no visible windows stops after approval without suggesting the practice app',
  {timeout:60000}, async t => {
    const {command, web, ask, done, question, answer, calls, model} = await computerRuntime(t, {OPENNOVA_TEST_HIDDEN_WINDOW:'1'});
    const id = 'hidden-window';
    await command('enable');
    await ask(id);
    const prompt = await question(id);
    assert.equal(prompt.question.kind, 'read');
    assert.equal((await web('computer-use', {action:'practice'}, 400)).error, 'computer_busy');
    await answer(prompt, 'allow');
    const reply = await done(id);
    assert.equal(reply.status, 'completed');
    assert.deepEqual(reply.computerOutcome, {status:'not_executed', reason:'window_unavailable'});
    const failure = model.requests.at(-1).messages.find(m => m.tool_call_id === 'read-' + id);
    assert.match(failure.content, /窗口/);
    assert.doesNotMatch(failure.content, /已隐藏|Practice/);
    assert.deepEqual(calls(), ['created','connected','getCapabilities','getApp','listWindows','closed']);
  });

test('fourth model step fails after fill and click, then a tool-free summary survives restart without replay',
  {timeout:60000}, async t => {
    const {host, web, command, ask, question, answer, done, calls, model, tree, project} = await computerRuntime(t);
    const id = 'ordinary-summary';
    await command('enable');
    await ask(id);
    for (const step of ['read','fill','click']) {
      const prompt = await question(id);
      assert.equal(prompt.question.target?.action ?? prompt.question.kind, step);
      await answer(prompt,'allow');
    }
    const failed = await done(id);
    assert.equal(failed.status,'failed');
    assert.equal(failed.diagnostic.modelStep,4);
    assert.equal(failed.computerOutcome.status,'uncertain');
    assert.deepEqual(failed.computerReceipts,['read','fill_verified','click_dispatched']);
    assert.equal(failed.computerSummary.status,'ready');
    const writes = () => calls().filter(name => ['setValue','invoke'].includes(name));
    assert.deepEqual(writes(),['setValue','invoke']);
    const before = model.requests.length;
    const {computerSummary} = await web('computer-summary',{id,attempt:0});
    assert.deepEqual(computerSummary,{status:'completed',attempt:1,text:'已确认输入，点击效果请核对。'});
    const last = model.requests.at(-1);
    assert.equal(last.tools,undefined);
    for (const value of [model.phrase,tree,failed.input,'private service error','computer_use'])
      assert.ok(!JSON.stringify(last).includes(value));
    assert.equal((await web('computer-summary',{id,attempt:0},400)).error,'computer_summary_stale');
    await host.stop();
    const {webUrl} = await host.start();
    const reopened = await webSession(webUrl);
    const snapshot = await reopened('snapshot',{projectId:project.id});
    const saved = snapshot.messages.find(message => message.id===id);
    assert.deepEqual(saved.computerSummary,computerSummary);
    assert.deepEqual(saved.computerReceipts,failed.computerReceipts);
    assert.equal(model.requests.length,before+1);
    assert.deepEqual(writes(),['setValue','invoke']);

    // Simulate an older journal without the new projections. This compatible
    // endpoint has no pinned destination in that version, so display only.
    await host.stop();
    const db = new DatabaseSync(join(host.home,'bridge.sqlite'));
    try {
      db.prepare("UPDATE records SET body=json_remove(body,'$.computerReceipts','$.computerSummary','$.computerModelRef','$.computerOutcome') WHERE id=?").run(id);
    } finally { db.close(); }
    await host.start();
    const legacy = await host.api('/result',{id});
    assert.deepEqual(legacy.computerReceipts,failed.computerReceipts);
    assert.equal(legacy.computerSummary,undefined);
    assert.equal(model.requests.length,before+1);
    assert.deepEqual(writes(),['setValue','invoke']);
  });

test('two authenticated windows share exactly one approval and a crash cannot replay the applied click',
  {timeout:90000}, async t => {
    const {host, webUrl, web, command, ask, question, calls, model} =
      await computerRuntime(t, {OPENNOVA_TEST_PAUSE_AFTER_WRITE:'invoke'});
    const second = await webSession(webUrl);
    const initial = await command('enable');
    const id = 'ordinary-crash';
    const original = await ask(id);
    let lastApproval;
    for (const step of ['read','fill','click']) {
      const prompt = await question(id);
      const other = await second('computer-use', {action:'status'});
      assert.deepEqual(other.question, prompt.question);
      assert.equal(other.runId, prompt.runId);
      assert.equal(prompt.question.target?.action ?? prompt.question.kind, step);
      lastApproval = {action:'answer', runId:prompt.runId, questionId:prompt.question.questionId, decision:'allow'};
      const [first, peer] = step === 'fill' ? [second, web] : [web, second];
      await first('computer-use', lastApproval);
      assert.deepEqual(await peer('computer-use', lastApproval, 400),
        {error:'computer_expired',acceptedDecision:'allow'});
    }
    await host.until(() => calls().includes('applied-invoke'));
    const writes = () => calls().filter(m => ['setValue','invoke','applied-invoke'].includes(m));
    assert.deepEqual(writes(), ['setValue','invoke','applied-invoke']);
    await host.stop('SIGKILL');
    const before = model.requests.length;
    const {webUrl:restarted} = await host.start();
    const fresh = await webSession(restarted);
    const status = await fresh('computer-use', {action:'status'});
    assert.notEqual(status.instanceId, initial.instanceId);
    assert.equal(status.enabled, false);
    assert.equal(status.question, null);
    assert.equal(status.review.action, 'click');
    assert.deepEqual(Object.keys(status.review).sort(), ['action','id']);
    assert.ok(!JSON.stringify(status).includes(model.phrase));
    assert.equal((await fresh('computer-use', {action:'enable'}, 400)).error, 'computer_unavailable');
    await fresh('computer-use', lastApproval, 400);
    assert.equal((await host.api('/result', {id})).status, 'interrupted');
    await fresh('ask', original);
    const ack = {action:'acknowledge', id:status.review.id};
    assert.equal((await fresh('computer-use', ack)).enabled, false);
    assert.equal((await fresh('computer-use', ack, 400)).error, 'computer_expired');
    await fresh('computer-use', {action:'enable'});
    await fresh('ask', original);
    assert.equal((await host.api('/result', {id})).status, 'interrupted');
    await host.stop();
    const again = await webSession((await host.start()).webUrl);
    const clean = await again('computer-use', {action:'status'});
    assert.equal(clean.enabled, false);
    assert.equal(clean.review, null);
    assert.deepEqual(writes(), ['setValue','invoke','applied-invoke']);
    assert.equal(model.requests.length, before);
    model.begin('disabled');
    const {state:{projectId,revision}} = await host.api('/projects');
    await again('ask', {id:'fresh-after-crash', text:'请用文字答复。', expectedProject:{projectId,revision}});
    const outcome = await host.until(async () => {
      const request = await host.api('/result', {id:'fresh-after-crash'});
      return ['completed','failed'].includes(request.status) && request;
    });
    assert.equal(outcome.status, 'completed', outcome.error);
    const subsequent = model.requests.at(-1);
    assert.ok(!subsequent.tools?.some(t => t.function.name === 'computer_use'));
    assert.ok(!JSON.stringify(subsequent.messages).includes(model.phrase));
    assert.deepEqual(writes(), ['setValue','invoke','applied-invoke']);
  });

test('web Computer Use gates native reads, stops a pending run and transmits one approved image only for its turn',
  {timeout:90000}, async t => {
    const {model, host, web, command, answer, ask, question, done, available, tree, jpeg, calls, project} =
      await computerRuntime(t);
    assert.equal((await command('status')).enabled, false);
    assert.equal((await command('enable')).enabled, true);
    model.begin('bearer');
    const {state:{projectId, revision}} = await host.api('/projects');
    await host.api('/ask', {id:'bearer', text:'请读取 Example 窗口。', source:'web', webClient:true,
      interactiveWeb:true, expectedProject:{projectId, revision}});
    assert.equal((await done('bearer')).status, 'completed');
    assert.equal(available(), false);

    await ask('stop');
    const pending = await question('stop');
    assert.equal(available(), true);
    assert.deepEqual(model.requests.at(-1).tools.map(t=>t.function.name),['computer_use']);
    assert.ok(!calls().includes('listWindows'));
    const prior = {action:'answer', runId:pending.runId, questionId:pending.question.questionId, decision:'allow'};
    assert.equal((await host.api('/computer-use', prior, 400)).error, 'unknown_route');
    const report = {action:'diagnostic', runId:pending.runId, questionId:pending.question.questionId,
      surface:'workbench', event:'inline_shown'};
    assert.equal((await host.api('/computer-use', report, 400)).error, 'unknown_route');
    assert.deepEqual(await web('computer-use', report), {ok:true});
    assert.deepEqual(await command('status'), pending);
    await command('stop');
    assert.equal((await done('stop')).status, 'cancelled');
    const stopped = await command('status');
    assert.equal(stopped.active, false);
    assert.ok(!stopped.question);
    if (!stopped.enabled) await command('enable');

    await ask('deny');
    const denied = await question('deny');
    assert.equal((await web('computer-use', prior, 400)).error, 'computer_expired');
    assert.equal((await web('computer-use', report, 400)).error, 'computer_expired');
    assert.equal((await command('status')).question.questionId, denied.question.questionId);
    await answer(denied, 'deny');
    const refusal = await done('deny');
    assert.equal(refusal.status, 'completed');
    assert.deepEqual(refusal.computerOutcome, {status:'not_executed', reason:'denied'});
    assert.ok(!calls().includes('getState'));
    assert.ok(!calls().includes('listWindows'));

    if (!(await command('status')).enabled) await command('enable');
    await ask('allow');
    const read = await question('allow');
    const previous = model.requests.at(-1).messages.find(m => m.tool_call_id === 'read-deny');
    if (previous) assert.doesNotMatch(previous.content, /未获得授权|自动重试/);
    await answer(read, 'allow');
    const capture = await question('allow');
    assert.equal(read.question.kind, 'read');
    assert.equal(capture.question.kind, 'screenshot');
    assert.notEqual(capture.question.questionId, read.question.questionId);
    assert.equal(capture.runId, read.runId);
    const readMessage = model.requests.at(-1).messages.find(m => m.tool_call_id === 'read-allow');
    assert.ok(readMessage.content.includes(tree));
    assert.deepEqual(JSON.parse(readMessage.content).wait,{status:'ready',attempts:2});
    assert.ok(!calls().includes('screenshot'));
    await answer(capture, 'allow');
    const captured = await done('allow');
    assert.equal(captured.status, 'completed');
    assert.equal(captured.computerOutcome.status, 'completed');
    assert.deepEqual(captured.computerReceipts, ['read', 'screenshot']);
    const complete = await command('status');
    assert.equal(complete.active, false);
    assert.equal(complete.previewId, null);
    assert.equal(calls().filter(m => m === 'closed').length, 3);
    assert.equal(calls().filter(m => m === 'getState').length, 2);
    assert.equal(calls().filter(m => m === 'screenshot').length, 1);
    const sent = model.requests.at(-1).messages;
    const receipt = sent.find(m => m.tool_call_id === 'capture-allow');
    assert.match(receipt.content, /imageRef/);
    assert.doesNotMatch(receipt.content, /base64/);
    const images = sent.flatMap(m => Array.isArray(m.content) ? m.content.filter(b => b.type === 'image_url') : []);
    assert.deepEqual(images, [{type:'image_url', image_url:{url:'data:image/jpeg;base64,' + jpeg.toString('base64')}}]);

    assert.equal((await command('disable')).enabled, false);
    await ask('disabled');
    assert.equal((await done('disabled')).status, 'completed');
    assert.equal(available(), false);
    assert.doesNotMatch(JSON.stringify(model.requests.at(-1).messages), /data:image\//);
    assert.ok(!JSON.stringify(model.requests.at(-1).messages).includes(tree),'old controls were hidden from the next model request');
    await host.stop();
    const trace = readFileSync(join(host.home,'logs','computer-approvals.log'),'utf8');
    assert.match(trace, /"surface":"workbench","event":"inline_shown"/);
    assert.ok(!trace.includes(pending.question.questionId) && !trace.includes(pending.runId) && !trace.includes(tree));
    assert.ok(!JSON.stringify(model.requests).includes('inline_shown'));
    const ref = JSON.parse(receipt.content).imageRef;
    assert.ok(ref);
    let savedReceipt = false;
    for (const entry of readdirSync(join(host.home, 'harness'), {recursive:true, withFileTypes:true})) {
      if (!entry.isFile()) continue;
      const raw = readFileSync(join(entry.parentPath, entry.name));
      const bytes = entry.name.endsWith('.zstd') ? zstdDecompressSync(raw) : raw;
      if (bytes.includes(ref)) savedReceipt = true;
      assert.ok(!bytes.includes(jpeg) && !bytes.includes(jpeg.toString('base64')), entry.name);
    }
    assert.ok(savedReceipt, 'the session retained the opaque reference');
  });

test('ordinary app targets require separate approvals, refresh after input and disappear from later model turns',
  {timeout:90000}, async t => {
    const {model, web, command, answer, ask, question, done, tree, calls} = await computerRuntime(t);
    const mutations = () => calls().filter(name => ['setValue', 'invoke'].includes(name));
    const protectedValues = new Set([tree, model.phrase]);
    const checkTarget = (prompt, action) => {
      assert.equal(prompt.question.kind, 'input');
      assert.equal(prompt.question.app, 'Example');
      const {target} = prompt.question;
      assert.equal(target.action, action);
      assert.equal(target.windowId, '1');
      assert.equal(target.title, '短句练习');
      assert.equal(target.role, action === 'fill' ? 'AXTextField' : 'AXButton');
      assert.equal(target.label, action === 'fill' ? '练习短句' : '本地预览');
      if (action === 'fill') {
        assert.equal(target.text, model.phrase);
        assert.equal(target.previousLength, 0);
      } else assert.equal(target.text, undefined);
    };
    for (const decision of ['deny-fill', 'deny-click', 'allow']) {
      const id = 'ordinary-' + decision;
      if (!(await command('status')).enabled) await command('enable');
      const before = mutations().length;
      await ask(id);
      const read = await question(id);
      assert.equal(read.question.kind, 'read');
      await answer(read, 'allow');
      const fill = await question(id);
      assert.equal(fill.runId, read.runId);
      assert.notEqual(fill.question.questionId, read.question.questionId);
      checkTarget(fill, 'fill');
      const first = receipt(model.requests.at(-1), 'read-' + id);
      assert.ok(first.tree.includes(tree));
      assert.doesNotMatch(JSON.stringify(first), /guard-test-/);
      assert.deepEqual(first.targets.map(t => t.action).sort(), ['click', 'fill']);
      assert.equal(new Set(first.targets.map(t => t.targetId)).size, 2);
      for (const target of first.targets) {
        assert.ok(target.targetId);
        assert.notEqual(target.targetId, target.action === 'fill' ? '3' : '5');
        protectedValues.add(target.targetId);
      }
      protectedValues.add(first.observation);
      assert.deepEqual(mutations().slice(before), []);
      await answer(fill, decision === 'deny-fill' ? 'deny' : 'allow');
      if (decision !== 'deny-fill') {
        const click = await question(id);
        checkTarget(click, 'click');
        assert.equal(click.runId, read.runId);
        assert.notEqual(click.question.questionId, fill.question.questionId);
        const afterFill = receipt(model.requests.at(-1), 'fill-' + id);
        assert.equal(afterFill.dispatched, true);
        assert.ok(afterFill.tree.includes(model.phrase));
        assert.notEqual(afterFill.observation, first.observation);
        const freshButton = afterFill.targets.find(t => t.action === 'click');
        assert.ok(freshButton?.targetId);
        assert.ok(!first.targets.some(t => t.targetId === freshButton.targetId));
        protectedValues.add(freshButton.targetId);
        protectedValues.add(afterFill.observation);
        assert.deepEqual(mutations().slice(before), ['setValue']);
        const replay = {action:'answer', runId:fill.runId, questionId:fill.question.questionId, decision:'allow'};
        assert.equal((await web('computer-use', replay, 400)).error, 'computer_expired');
        assert.equal((await command('status')).question.questionId, click.question.questionId);
        await answer(click, decision === 'deny-click' ? 'deny' : 'allow');
      }
      const reply = await done(id);
      assert.equal(reply.status, 'completed');
      assert.equal(reply.computerOutcome.status, decision === 'allow' ? 'uncertain' : 'failed');
      if (decision !== 'allow') assert.equal(reply.computerOutcome.reason, 'denied');
      assert.deepEqual(reply.computerReceipts, decision === 'deny-fill' ? ['read'] :
        decision === 'deny-click' ? ['read', 'fill_verified'] : ['read', 'fill_verified', 'click_dispatched']);
      assert.equal((await command('status')).active, false);
      assert.deepEqual(mutations().slice(before), decision === 'deny-fill' ? [] :
        decision === 'deny-click' ? ['setValue'] : ['setValue', 'invoke']);
      if (decision === 'allow') {
        const preview = receipt(model.requests.at(-1), 'click-' + id);
        assert.equal(preview.dispatched, true);
        assert.ok(preview.tree.includes('预览结果 ' + model.phrase));
      }
    }
    assert.ok(!calls().includes('screenshot'));
    await command('disable');
    await ask('disabled');
    assert.equal((await done('disabled')).status, 'completed');
    const later = JSON.stringify(model.requests.at(-1).messages);
    for (const value of protectedValues) assert.ok(!later.includes(value), 'previous UI state or input reached a later turn');
  });

test('only an explicit web retry of a first approval timeout can start a new computer-only request',
  {timeout:60000}, async t => {
    const {host, project, model, command, ask, question, done, calls} = await computerRuntime(t);
    await command('enable');
    const id = 'first-read-timeout';
    const original = await ask(id);
    const pending = await question(id);
    await command('stop');
    const stopped = await done(id);
    assert.equal(stopped.status, 'cancelled');
    await host.stop();
    // Reproduce a Build 43 timeout in the stopped fixture, without waiting
    // for the production deadline or adding a clock override to the host.
    const outcome = {status:'not_executed',reason:'timeout'};
    const db = new DatabaseSync(join(host.home,'bridge.sqlite'));
    try {
      const changed = db.prepare("UPDATE records SET body=json_set(body,'$.computerOutcome',json(?)) WHERE id=?")
        .run(JSON.stringify(outcome),id);
      assert.equal(changed.changes,1);
    } finally { db.close(); }
    const {webUrl} = await host.start();
    const first = await webSession(webUrl), peer = await webSession(webUrl);
    const card = async (session, scope) => (await session('snapshot',scope)).messages.find(m => m.id === id);
    const work = await card(first,{projectId:project.id});
    assert.equal(work.computerRetryAvailable,true);
    assert.equal((await card(peer,{})).computerRetryAvailable,true);
    assert.equal((await host.api('/computer-retry',{id},400)).error,'unknown_route');
    const refused = async (code, body={id}) => assert.equal((await first('computer-retry',body,400)).error,code);
    await refused('computer_disabled');
    await refused('computer_retry_unavailable',{id, text:'different'});
    await refused('computer_retry_unavailable',{id, decision:'allow'});
    const select = name => host.api('/model-provider-save',{id:'compatible',active:true,model:name,baseUrl:model.baseUrl,apiKey:'fixture'});
    await select('changed');
    await refused('computer_retry_model_changed');
    await select('offline-vision');
    await first('computer-use',{action:'enable'});
    assert.equal(model.requests.length,1);
    model.begin('new-approval');
    const next = await first('computer-retry',{id});
    assert.notEqual(next.id,id);
    assert.equal((await peer('computer-retry',{id},400)).error,'bot_busy');
    const again = await host.until(async () => {
      const status = await peer('computer-use',{action:'status'});
      return status.question && status;
    });
    assert.notEqual(again.runId,pending.runId);
    assert.notEqual(again.question.questionId,pending.question.questionId);
    assert.equal(again.question.kind,'read');
    const stale = await peer('computer-use',{action:'answer',questionId:pending.question.questionId,runId:pending.runId,decision:'allow'},400);
    assert.equal(stale.error,'computer_expired');
    assert.equal((await first('computer-use',{action:'status'})).question.questionId,again.question.questionId);
    assert.equal(model.requests.length,2);
    assert.ok(!calls().includes('listWindows')&&!calls().includes('getState')&&!calls().includes('screenshot'));
    await first('computer-use',{action:'stop'});
    const retried = await done(next.id);
    assert.equal(retried.input,original.text);
    assert.equal(retried.sessionId,work.sessionId);
    assert.equal(retried.projectId,project.id);
    assert.equal(retried.projectScoped,true);
    assert.equal(retried.computerOnly,true);
    assert.deepEqual(retried.computerModelRef,work.computerModelRef);
    const previous = await card(first,{projectId:project.id});
    assert.equal(previous.computerRetryAvailable,undefined);
    assert.deepEqual(previous.computerOutcome,outcome);
    await refused('computer_retry_unavailable');
    assert.equal(model.requests.length,2);
  });

import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {zstdDecompressSync} from 'node:zlib';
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

async function localModel(t) {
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
      if (turn === 'disabled' || turn === 'bearer') choice = text('无电脑工具');
      else if (!read) choice = tool('read-' + turn, {action:'read', app:'Example'});
      else if (turn === 'allow' && !capture) {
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
  return {baseUrl:'http://127.0.0.1:' + provider.address().port + '/v1', requests, begin:id => {turn = id;}};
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

test('web Computer Use gates native reads, stops a pending run and transmits one approved image only for its turn',
  {timeout:90000}, async t => {
    const model = await localModel(t);
    const hostEnv = {};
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
      await web('ask', {id, text:'请读取 Example 窗口，并查看这个窗口的图像。', expectedProject:{projectId, revision}});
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
    await command('stop');
    assert.equal((await done('stop')).status, 'cancelled');
    const stopped = await command('status');
    assert.equal(stopped.active, false);
    assert.ok(!stopped.question);
    if (!stopped.enabled) await command('enable');

    await ask('deny');
    const denied = await question('deny');
    assert.equal((await web('computer-use', prior, 400)).error, 'computer_expired');
    assert.equal((await command('status')).question.questionId, denied.question.questionId);
    await answer(denied, 'deny');
    assert.equal((await done('deny')).status, 'completed');
    assert.ok(!calls().includes('getState'));
    assert.ok(!calls().includes('listWindows'));

    if (!(await command('status')).enabled) await command('enable');
    await ask('allow');
    const read = await question('allow');
    await answer(read, 'allow');
    const capture = await question('allow');
    assert.equal(read.question.kind, 'read');
    assert.equal(capture.question.kind, 'screenshot');
    assert.notEqual(capture.question.questionId, read.question.questionId);
    assert.equal(capture.runId, read.runId);
    const readMessage = model.requests.at(-1).messages.find(m => m.tool_call_id === 'read-allow');
    assert.ok(readMessage.content.includes(tree));
    assert.ok(!calls().includes('screenshot'));
    await answer(capture, 'allow');
    assert.equal((await done('allow')).status, 'completed');
    const complete = await command('status');
    assert.equal(complete.active, false);
    assert.equal(complete.previewId, null);
    assert.equal(calls().filter(m => m === 'closed').length, 3);
    assert.equal(calls().filter(m => m === 'getState').length, 1);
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

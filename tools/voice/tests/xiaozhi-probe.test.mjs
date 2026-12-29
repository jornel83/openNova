import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {WebSocket} from '../../../services/bot/desktop/node_modules/ws/wrapper.mjs';
import {startProbe} from '../xiaozhi-probe.mjs';

const headers = {'Device-Id':'test-board', 'Client-Id':'test-client', 'Content-Type':'application/json'};
const fixture = {application:{version:'1.9.4'}, board:{type:'bread-compact-wifi', ssid:'not-for-logs'}};
const hello = {type:'hello', version:1, transport:'websocket', features:{mcp:true},
  audio_params:{format:'opus', sample_rate:16000, channels:1, frame_duration:60}};

async function setup(t) {
  const events = [];
  const probe = await startProbe({report:(...event) => events.push(event)});
  t.after(probe.close);
  const post = (body = fixture, overrides = {}) => fetch(probe.otaUrl, {
    method:'POST', headers:{...headers, ...overrides}, body:typeof body === 'string' ? body : JSON.stringify(body)
  });
  async function connect(overrides = {}) {
    const {websocket} = await (await post()).json();
    const ws = new WebSocket(websocket.url, {headers:{
      ...headers, Authorization:'Bearer ' + websocket.token, 'Protocol-Version':'1', ...overrides
    }});
    await once(ws, 'open');
    t.after(() => ws.terminate());
    return ws;
  }
  return {probe, post, events, connect};
}

test('probe only binds to loopback or an explicit private IPv4', async () => {
  for (const host of ['0.0.0.0', '::', 'localhost', '192.0.2.2', '172.32.0.1', '10.0.0.256']) {
    await assert.rejects(startProbe({host}), /IPv4/);
  }
});

test('a browser health check cannot claim the board or count as success', async t => {
  const {probe, events, post} = await setup(t);
  assert.deepEqual(await (await fetch(probe.otaUrl)).json(), {probe:'OpenNova M0'});
  assert.equal((await fetch(new URL('/', probe.otaUrl))).status, 404);
  assert.equal((await post(fixture, {Origin:'https://example.invalid'})).status, 404);
  assert.equal((await post(fixture, {'Client-Id':''})).status, 403);
  assert.equal((await post('{')).status, 400);
  assert.equal((await post('A'.repeat(17000))).status, 413);
  assert.deepEqual(events, []);
});

test('wrong board or firmware never receives a WebSocket config', async t => {
  const {post, events} = await setup(t);
  for (const invalid of [null, {}, {...fixture, board:{type:'other'}}, {...fixture, application:{version:'2.0.0'}}]) {
    const result = await post(invalid);
    assert.equal(result.status, 422);
    assert.deepEqual(await result.json(), {});
  }
  assert.ok(events.every(([event]) => event === 'unexpected-board-or-version'));
});

test('OTA contains only time and a local WebSocket config, retry allowed only for the same device', async t => {
  const {probe, post, events} = await setup(t);
  const config = await (await post()).json();
  assert.deepEqual(Object.keys(config).sort(), ['server_time', 'websocket']);
  assert.ok(Math.abs(Date.now() - config.server_time.timestamp) < 5000);
  assert.equal(config.server_time.timezone_offset, 0 - new Date().getTimezoneOffset());
  assert.equal(config.websocket.url, 'ws://' + new URL(probe.otaUrl).host + '/m0/ws');
  assert.equal(config.websocket.version, 1);
  assert.ok(config.websocket.token);
  assert.deepEqual((await (await post()).json()).websocket, config.websocket);
  assert.equal((await post(fixture, {'Device-Id':'other'})).status, 403);
  assert.equal((await post(fixture, {'Client-Id':'other'})).status, 403);
  assert.deepEqual(events[0], ['ota', {board:'bread-compact-wifi', version:'1.9.4'}]);
  assert.doesNotMatch(JSON.stringify(events), /test-board|test-client|not-for-logs/);
  assert.ok(!JSON.stringify(events).includes(config.websocket.token));
});

test('resume only the same local URL and issue a fresh credential', async t => {
  const {probe, post} = await setup(t);
  const previous = await (await post()).json();
  probe.close();
  for (const bad of [probe.otaUrl + '?other', probe.otaUrl.replace('127.0.0.1','10.0.0.1'),
    probe.otaUrl.replace('/m0/', '/another/')]) {
    await assert.rejects(startProbe({resumeUrl:bad}), /M0/);
  }
  const next = await startProbe({resumeUrl:probe.otaUrl});
  t.after(next.close);
  assert.equal(next.otaUrl, probe.otaUrl);
  assert.notEqual((await (await post()).json()).websocket.token, previous.websocket.token);
});

test('WebSocket rejects another client, a missing token, or a different protocol', async t => {
  const {connect} = await setup(t);
  for (const override of [{'Client-Id':'other'}, {Authorization:''}, {'Protocol-Version':'3'}]) {
    await assert.rejects(connect(override), /403/);
  }
});

test('probe closes on a malformed or incompatible hello', {timeout:5000}, async t => {
  const {connect, events} = await setup(t);
  for (const msg of ['{', JSON.stringify({...hello, transport:'udp'}), JSON.stringify({...hello, audio_params:{}})]) {
    const ws = await connect();
    ws.send(msg);
    const [code] = await once(ws, 'close');
    assert.ok([1007, 1008].includes(code));
  }
  assert.ok(events.every(([event]) => event === 'ota'));
});

test('only a matching listen/start after server hello confirms the new session', {timeout:5000}, async t => {
  const {connect, events} = await setup(t);
  const ws = await connect();
  ws.send(JSON.stringify(hello));
  const [raw] = await once(ws, 'message');
  const reply = JSON.parse(raw);
  assert.equal(reply.type, 'hello');
  assert.equal(reply.transport, 'websocket');
  assert.equal(reply.audio_params.sample_rate, 24000);
  assert.ok(reply.session_id);
  ws.send(Buffer.from('dummy-audio'));
  ws.send(JSON.stringify({type:'listen', state:'start', session_id:'old'}));
  ws.send(JSON.stringify({type:'listen', state:'detect', session_id:reply.session_id}));
  ws.ping();
  await once(ws, 'pong');
  assert.deepEqual(events.map(([event]) => event), ['ota', 'hello']);
  ws.send(JSON.stringify({type:'listen', state:'start', session_id:reply.session_id}));
  const [code] = await once(ws, 'close');
  assert.equal(code, 1000);
  assert.deepEqual(events.slice(1), [['hello', {frameMs:60, mcp:true}], ['listen-confirmed']]);
});

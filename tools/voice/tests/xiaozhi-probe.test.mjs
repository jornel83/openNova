import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {PassThrough} from 'node:stream';
import {WebSocket} from '../../../services/bot/desktop/node_modules/ws/wrapper.mjs';
import {parseTransport, startProbe} from '../xiaozhi-probe.mjs';
import {startVoice} from '../xiaozhi-voice.mjs';
import {startPanel} from '../xiaozhi-panel.mjs';

const headers = {'Device-Id':'test-board', 'Client-Id':'test-client', 'Content-Type':'application/json'};
const fixture = {application:{version:'1.9.4'}, board:{type:'bread-compact-wifi', ssid:'not-for-logs'}};
const hello = {type:'hello', version:1, transport:'websocket', features:{mcp:true},
  audio_params:{format:'opus', sample_rate:16000, channels:1, frame_duration:60}};

async function setup(t, start = startProbe) {
  const events = [];
  const probe = await start({report:(...event) => events.push(event)});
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

test('WebSocket reports only a safe category for each rejected handshake', async t => {
  const {connect, events} = await setup(t);
  for (const [override, reason] of [
    [{'Client-Id':'other'}, 'device'], [{Authorization:''}, 'missing-token'],
    [{Authorization:'Bearer private-value'}, 'token-mismatch'], [{'Protocol-Version':'3'}, 'protocol']
  ]) {
    await assert.rejects(connect(override), /403/);
    assert.deepEqual(events.at(-1), ['upgrade-rejected', {reason}]);
  }
  assert.doesNotMatch(JSON.stringify(events), /test-board|test-client|other|private-value/);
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

function fakeWorker() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.emitReply = (event, value) => child.stdout.write(JSON.stringify([event, value]) + '\n');
  return child;
}

test('voice only opens after listen, pins one client and forwards audio in order', {timeout:5000}, async t => {
  const calls = [], child = fakeWorker();
  const {connect, events} = await setup(t, opts => startVoice({...opts, mode:'echo-first',
    launch:(...args) => { calls.push(args); return calls.length === 1 ? child : fakeWorker(); }}));
  const ws = await connect();
  await assert.rejects(connect(), /409/);
  ws.send(JSON.stringify(hello));
  const {session_id} = JSON.parse((await once(ws, 'message'))[0]);
  ws.send(Buffer.from('wakeword'));
  ws.send(JSON.stringify({type:'listen', state:'start', session_id:'old'}));
  ws.ping();
  await once(ws, 'pong');
  assert.equal(calls.length, 0);
  const input = [];
  child.stdin.on('data', data => input.push(data.toString()));
  const listen = JSON.stringify({type:'listen', state:'start', session_id});
  ws.send(listen);
  ws.send(Buffer.from('audio'));
  ws.send(JSON.stringify({type:'abort', session_id:'old'}));
  ws.ping();
  await once(ws, 'pong');
  assert.deepEqual(calls, [[60, 'echo-first']]);
  assert.deepEqual(input, ['start\n', '+YXVkaW8=\n']);
  const received = [];
  ws.on('message', (raw, binary) => received.push(binary ? raw : JSON.parse(raw)));
  const reply = once(ws, 'message');
  child.emitReply('start');
  child.emitReply('status', '回声测试');
  child.emitReply('packet', 'AQID');
  child.emitReply('echoed');
  child.emitReply('stop');
  await reply;
  ws.send(listen);
  ws.send(Buffer.from('next'));
  ws.send(JSON.stringify({type:'abort', session_id}));
  ws.send(JSON.stringify({type:'listen', state:'stop', session_id}));
  ws.ping();
  await once(ws, 'pong');
  assert.deepEqual(received, [
    {type:'tts', state:'start', session_id},
    {type:'tts', state:'sentence_start', session_id, text:'回声测试'},
    Buffer.from([1,2,3]),
    {type:'tts', state:'stop', session_id}
  ]);
  assert.deepEqual(input.slice(2), ['start\n', '+bmV4dA==\n', 'abort\n', 'stop\n']);
  assert.doesNotMatch(JSON.stringify(events), /回声测试|YXVkaW8|bmV4dA|AQID/);
  const ended = once(child.stdin, 'end');
  ws.close();
  await ended;
  const next = await connect();
  next.send(JSON.stringify(hello));
  const session2 = JSON.parse((await once(next, 'message'))[0]).session_id;
  assert.notEqual(session2, session_id);
  next.send(JSON.stringify({type:'listen', state:'start', session_id:session2}));
  next.ping();
  await once(next, 'pong');
  assert.deepEqual(calls[1], [60, 'codex']);
});

test('worker failure closes the socket without exposing error details', {timeout:5000}, async t => {
  const child = fakeWorker();
  const {connect, events} = await setup(t, opts => startVoice({...opts, mode:'echo', launch:() => child}));
  const ws = await connect();
  ws.send(JSON.stringify(hello));
  const {session_id} = JSON.parse((await once(ws, 'message'))[0]);
  ws.send(JSON.stringify({type:'listen', state:'start', session_id}));
  await once(child.stdin, 'readable');
  child.emit('error', new Error('secret'));
  await once(ws, 'close');
  assert.doesNotMatch(JSON.stringify(events), /secret/);
});

test('realtime mode accepts the next utterance without a second listen/start', {timeout:5000}, async t => {
  const child = fakeWorker(), input = [];
  child.stdin.on('data', data => input.push(data.toString()));
  const {connect} = await setup(t, opts => startVoice({...opts, mode:'echo', launch:() => child}));
  const ws = await connect();
  ws.send(JSON.stringify(hello));
  const {session_id} = JSON.parse((await once(ws, 'message'))[0]);
  ws.send(JSON.stringify({type:'listen', state:'start', mode:'realtime', session_id}));
  ws.ping();
  await once(ws, 'pong');
  child.emitReply('start');
  await once(ws, 'message');
  ws.send(Buffer.from('speaker'));
  ws.ping();
  await once(ws, 'pong');
  child.emitReply('stop');
  await once(ws, 'message');
  ws.send(Buffer.from('next'));
  ws.ping();
  await once(ws, 'pong');
  assert.deepEqual(input, ['start\n', 'start\n', '+bmV4dA==\n']);
});

for (const mode of ['auto', 'realtime']) {
  test('abort suppresses queued playback until the worker acknowledges it in ' + mode, {timeout:5000}, async t => {
    const child = fakeWorker(), heard = [], input = [];
    child.stdin.on('data', data => input.push(data.toString().trim()));
    const {connect, events} = await setup(t, opts => startVoice({...opts, mode:'codex', launch:() => child}));
    const ws = await connect();
    const flush = async () => {
      const pong = once(ws, 'pong');
      ws.ping();
      await pong;
    };
    ws.send(JSON.stringify(hello));
    const {session_id} = JSON.parse((await once(ws, 'message'))[0]);
    const listen = () => ws.send(JSON.stringify({type:'listen', state:'start', mode, session_id}));
    const abort = sid => ws.send(JSON.stringify({type:'abort', session_id:sid}));
    const packet = label => child.emitReply('packet', Buffer.from(label).toString('base64'));
    ws.on('message', (raw, binary) => {
      const msg = binary ? null : JSON.parse(raw);
      heard.push(binary ? raw.toString() : msg.text ?? msg.state);
    });
    listen();
    await flush();
    child.emitReply('start');
    abort('unrelated');
    await flush();
    packet('before');
    await flush();
    abort(session_id);
    abort(session_id);
    await flush();
    assert.deepEqual(input, ['start', 'abort', 'abort']);
    child.emitReply('status', 'stale');
    child.emitReply('control', 'mute');
    packet('buffered');
    child.emitReply('answered', 1);
    child.emitReply('stop');
    child.emitReply('stop');
    child.emitReply('aborted');
    child.emitReply('start');
    packet('late');
    child.emitReply('aborted');
    packet('outside-playback');
    await flush();
    assert.deepEqual(heard, ['start', 'before', 'stop']);
    assert.equal(events.some(([event]) => event === 'answered'), false);
    if (mode === 'auto') listen();
    ws.send(Buffer.from('next'));
    await flush();
    assert.deepEqual(input.slice(3), ['start', '+bmV4dA==']);
    child.emitReply('start');
    child.emitReply('status', 'new');
    packet('fresh');
    child.emitReply('stop');
    await flush();
    assert.deepEqual(heard, ['start', 'before', 'stop', 'start', 'new', 'fresh', 'stop']);
  });
}

async function voiceFixture(t, muted = false) {
  const workers = [];
  const fixture = await setup(t, opts => startVoice({...opts, mode:'codex', muted, launch:() => {
    const child = fakeWorker();
    workers.push(child);
    return child;
  }}));
  async function wake() {
    const ws = await fixture.connect();
    ws.send(JSON.stringify(hello));
    const {session_id} = JSON.parse((await once(ws, 'message'))[0]);
    ws.send(Buffer.from('wakeword'));
    ws.send(JSON.stringify({type:'listen', state:'detect', text:'sensitive', session_id}));
    ws.send(JSON.stringify({type:'listen', state:'start', session_id}));
    ws.ping();
    await once(ws, 'pong');
    const child = workers.at(-1);
    assert.equal(child.stdin.read().toString(), 'start\n');
    child.emitReply('listening');
    assert.equal(fixture.probe.status().phase, 'listening');
    return {ws, child, session_id};
  }
  return {...fixture, workers, wake};
}

test('mute covers a pending handshake and a new OTA cannot unlock it', {timeout:5000}, async t => {
  const {probe, workers, events, connect, wake} = await voiceFixture(t);
  assert.equal(probe.status().phase, 'waiting');
  const ws = await connect();
  assert.equal(probe.status().phase, 'connecting');
  const closed = once(ws, 'close');
  probe.control('mute');
  probe.control('end');
  await closed;
  assert.equal(probe.status().phase, 'muted');
  await assert.rejects(connect(), /403/);
  assert.deepEqual(events.at(-1), ['upgrade-rejected', {reason:'muted'}]);
  assert.equal(workers.length, 0);
  probe.control('unmute');
  assert.equal(probe.status().phase, 'standby');
  await wake();
  assert.equal(workers.length, 1);
});

for (const action of ['mute', 'end']) {
  test('spoken ' + action + ' ends the worker and only unmuted fresh wake can start again', {timeout:5000}, async t => {
    const {wake, connect, probe, events, workers} = await voiceFixture(t);
    const {ws, child, session_id} = await wake();
    const states = [];
    ws.on('message', raw => states.push(JSON.parse(raw).state));
    const closed = once(ws, 'close');
    child.emitReply('start');
    child.emitReply('control', action);
    child.emitReply('stop');
    child.emitReply('listening');
    child.emitReply('packet', 'AQID');
    child.emitReply('answered', 1);
    assert.ok(child.stdin.writableEnded);
    assert.equal((await closed)[0], 1000);
    assert.deepEqual(states, ['start', 'stop']);
    assert.doesNotMatch(JSON.stringify(events), /sensitive|answered|AQID/);
    if (action === 'mute') {
      await assert.rejects(connect(), /403/);
      assert.equal(workers.length, 1);
      probe.control('unmute');
    }
    const next = await wake();
    assert.notEqual(next.session_id, session_id);
    assert.equal(workers.length, 2);
  });
}

test('only a local mute can stop playback, a late worker cannot unlock or resume it', {timeout:5000}, async t => {
  const {wake, probe, connect} = await voiceFixture(t);
  const {ws, child, session_id} = await wake();
  const heard = [];
  ws.on('message', (raw, binary) => heard.push(binary ? 'packet' : JSON.parse(raw).state));
  child.emitReply('start');
  assert.equal(probe.status().phase, 'thinking');
  child.emitReply('packet', 'AQID');
  assert.equal(probe.status().phase, 'playing');
  ws.send(JSON.stringify({type:'control', action:'mute', session_id}));
  ws.ping();
  await once(ws, 'pong');
  assert.equal(probe.status().phase, 'playing');
  const closed = once(ws, 'close');
  probe.control('mute');
  probe.control('mute');
  child.emitReply('packet', 'AQID');
  child.emitReply('control', 'unmute');
  await closed;
  assert.deepEqual(heard, ['start', 'packet', 'stop']);
  await assert.rejects(connect(), /403/);
  probe.control('unmute');
  const next = await wake();
  next.child.emitReply('start');
  next.child.emitReply('control', 'unmute');
  assert.equal(probe.status().phase, 'thinking');
  const ended = once(next.ws, 'close');
  probe.control('end');
  assert.ok(next.child.stdin.writableEnded);
  await ended;
});

test('first speech and follow-up have distinct deadlines and speech gets time to finish', {timeout:5000}, async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {wake, events} = await voiceFixture(t);
  const {ws} = await wake();
  const closed = once(ws, 'close');
  t.mock.timers.tick(14999);
  assert.equal(ws.readyState, WebSocket.OPEN);
  t.mock.timers.tick(1);
  await closed;
  const next = await wake();
  t.mock.timers.tick(14999);
  next.child.emitReply('speech');
  t.mock.timers.tick(20000);
  assert.ok(!next.child.stdin.writableEnded);
  next.child.emitReply('start');
  t.mock.timers.tick(16000);
  next.child.emitReply('stop');
  next.child.emitReply('listening');
  t.mock.timers.tick(7999);
  assert.ok(!next.child.stdin.writableEnded);
  const done = once(next.ws, 'close');
  t.mock.timers.tick(1);
  await done;
  assert.equal(events.filter(([event]) => event === 'silence').length, 2);
});

test('successful recognition resets the retry limit, two consecutive failures end the connection', {timeout:5000}, async t => {
  const {wake, events} = await voiceFixture(t);
  const {child, ws} = await wake();
  const closed = once(ws, 'close');
  for (const result of ['asr-failed', 'asr-ms', 'asr-failed', 'asr-failed']) {
    assert.ok(!child.stdin.writableEnded);
    child.emitReply('start');
    child.emitReply(result);
    child.emitReply('stop');
  }
  await closed;
  assert.equal(events.filter(([event]) => event === 'retry-limit').length, 1);
});

test('Mac panel exposes only status and same-origin controls, expires with voice service', {timeout:5000}, async t => {
  const {probe, wake, connect} = await voiceFixture(t, true);
  const url = await startPanel(probe);
  const origin = new URL(url).origin;
  assert.equal(new URL(url).hostname, '127.0.0.1');
  const page = await fetch(url);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(await page.text(), /\/m0\/|test-board|test-client|not-for-logs/);
  const status = async () => (await fetch(url + 'status')).json();
  const send = (name, headers = {}) => fetch(url + name, {method:'POST', headers});
  const local = {origin, 'X-Voice-Control':'1'};
  assert.deepEqual(await status(), {phase:'muted', expiresAt:probe.expiresAt});
  assert.equal((await fetch(url + 'unmute')).status, 404);
  assert.equal((await send('unmute', {origin})).status, 403);
  assert.equal((await send('unmute', {'X-Voice-Control':'1'})).status, 403);
  assert.equal((await send('unmute', {...local, origin:'https://other.invalid'})).status, 403);
  assert.equal((await send('other', local)).status, 404);
  assert.equal((await fetch(new URL('/status', probe.otaUrl))).status, 404);
  await assert.rejects(connect(), /403/);
  assert.equal((await send('unmute', local)).status, 200);
  const {ws} = await wake();
  assert.equal((await status()).phase, 'listening');
  const closed = once(ws, 'close');
  await send('end', local);
  await closed;
  await send('mute', local);
  assert.equal((await status()).phase, 'muted');
  probe.close();
  await assert.rejects(fetch(url));
});

test('voice panel separates OTA, missing credentials, stale tokens and authenticated wake', {timeout:5000}, async t => {
  const {probe, post, connect, wake, workers} = await voiceFixture(t);
  await post();
  assert.equal(probe.status().phase, 'configured');
  await assert.rejects(connect({Authorization:''}), /403/);
  assert.equal(probe.status().phase, 'missing-token');
  probe.control('mute');
  assert.equal(probe.status().phase, 'muted');
  probe.control('unmute');
  assert.equal(probe.status().phase, 'missing-token');
  await assert.rejects(connect({Authorization:'Bearer old'}), /403/);
  assert.deepEqual(probe.status(), {phase:'token-mismatch', expiresAt:probe.expiresAt});
  assert.equal(workers.length, 0);
  const {ws} = await wake();
  await assert.rejects(connect({Authorization:''}), /403/);
  assert.equal(probe.status().phase, 'listening');
  const closed = once(ws, 'close');
  const disconnected = once(workers[0].stdin, 'finish');
  ws.close();
  await Promise.all([closed, disconnected]);
  assert.equal(probe.status().phase, 'standby');
});

test('Wi-Fi is explicit, cannot select USB too, and does not accept legacy resume URLs', async () => {
  assert.deepEqual(parseTransport([]), {});
  assert.deepEqual(parseTransport(['--wifi']), {wifi:true});
  assert.deepEqual(parseTransport(['--usb', '/dev/cu.usbserial-sample']), {port:'/dev/cu.usbserial-sample'});
  for (const invalid of [['--wifi', '--usb', 'port'], ['--usb', '--wifi'], ['--wifi', 'extra'], ['--wf']]) {
    assert.throws(() => parseTransport(invalid), /--wifi/);
  }
  await assert.rejects(startProbe({wifi:true, usb:fakeUsb()}), /单独/);
  await assert.rejects(startProbe({wifi:'false'}), /单独/);
  for (const bad of ['invalid', 'http://127.0.0.1:1234/m0/abcdabcdabcdabcd', 'http://127.0.0.1:1234/m0/' + 'a'.repeat(22) + '?extra']) {
    await assert.rejects(startProbe({wifi:true, resumeUrl:bad}), /M0/);
  }
});

// Emulate v1.9.4 retaining only the URL and version in its websocket namespace.
// No serial events, Authorization header, device I/O or model services.
async function wireless(t, {voice = false, resumeUrl, muted = false} = {}) {
  const workers = [];
  const {probe, events, post} = await setup(t, opts => {
    const options = {...opts, wifi:true, resumeUrl};
    return voice ? startVoice({...options, mode:'codex', muted, launch:() => {
      const child = fakeWorker();
      workers.push(child);
      return child;
    }}) : startProbe(options);
  });
  async function boot() {
    const result = await post();
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('cache-control'), 'no-store');
    const {websocket} = await result.json();
    assert.deepEqual(Object.keys(websocket).sort(), ['url', 'version']);
    assert.equal(websocket.version, 1);
    return websocket.url;
  }
  async function open(url, changes = {}) {
    const ws = new WebSocket(url, {headers:{...headers, 'Protocol-Version':'1', ...changes}});
    await once(ws, 'open');
    t.after(() => ws.terminate());
    return ws;
  }
  async function begin(ws) {
    ws.send(JSON.stringify(hello));
    return JSON.parse((await once(ws, 'message'))[0]).session_id;
  }
  function listen(ws, session_id) {
    ws.send(JSON.stringify({type:'listen', state:'start', session_id}));
  }
  return {probe, events, post, workers, boot, open, begin, listen};
}

test('Wi-Fi only issues one compact WS address to the configured peer, with no firmware or token changes', async t => {
  const {probe, post, boot, events} = await wireless(t);
  const ota = new URL(probe.otaUrl);
  assert.match(ota.pathname, /^\/m0\/[\w-]{22}$/);
  const url = new URL(await boot());
  assert.equal(url.protocol, 'ws:');
  assert.equal(url.host, ota.host);
  assert.match(url.pathname, /^\/[\w-]{22}$/);
  assert.notEqual(url.pathname.slice(1), ota.pathname.split('/').at(-1));
  assert.equal(url.search + url.hash, '');
  assert.deepEqual(Object.keys(await (await post()).json()).sort(), ['server_time', 'websocket']);
  assert.equal(await boot(), url.href);
  assert.equal((await post(fixture, {'Device-Id':'other'})).status, 403);
  assert.equal((await post(fixture, {'Client-Id':'other'})).status, 403);
  assert.equal((await post(fixture, {Origin:'https://example.invalid'})).status, 404);
  assert.equal((await fetch(new URL(url.pathname, ota))).status, 404);
  for (const secret of [url.pathname, ota.pathname, headers['Device-Id'], headers['Client-Id']]) {
    assert.ok(!JSON.stringify(events).includes(secret));
  }
});

test('Wi-Fi rejects wrong credentials, origin, identity and protocol even with a header', {timeout:5000}, async t => {
  const {open, boot, events, workers} = await wireless(t, {voice:true});
  const url = await boot();
  const path = new URL(url).pathname;
  const wrong = path.slice(0, -1) + (path.endsWith('x') ? 'y' : 'x');
  for (const suffix of ['/', '/m0/ws', wrong, path + '/', path + '?extra']) {
    await assert.rejects(open(new URL(suffix, url), {Authorization:'Bearer ' + path.slice(1)}), /403/);
    assert.equal(events.at(-1)[1].reason, 'wifi-mismatch');
  }
  for (const header of [{'Device-Id':'other'}, {'Client-Id':'other'}, {'Protocol-Version':'3'}, {Origin:'https://example.invalid'}]) {
    await assert.rejects(open(url, header), /403/);
  }
  assert.equal(workers.length, 0);
  assert.ok(!JSON.stringify(events).includes(path.slice(1)));
});

test('Wi-Fi repeated boots, reconnects and stale sessions need the current exact path and fresh listen', {timeout:5000}, async t => {
  const {open, boot, begin, listen, events} = await wireless(t);
  const sessions = new Set();
  let url;
  for (let i = 0; i < 12; i++) {
    if (!(i % 2)) url = await boot();
    const ws = await open(url);
    const session = await begin(ws);
    assert.ok(session && !sessions.has(session));
    sessions.add(session);
    const closed = once(ws, 'close');
    listen(ws, session);
    assert.equal((await closed)[0], 1000);
  }
  assert.equal(events.filter(([name]) => name === 'listen-confirmed').length, 12);
  assert.equal(events.filter(([name]) => name === 'ota').length, 6);
});

test('Wi-Fi service restart keeps the OTA entry only, invalidating the old path', {timeout:5000}, async t => {
  const first = await wireless(t);
  const old = await first.boot();
  const resumeUrl = first.probe.otaUrl;
  first.probe.close();
  await assert.rejects(startProbe({resumeUrl}), /M0/);
  const {open, boot, events, begin, listen} = await wireless(t, {resumeUrl});
  await assert.rejects(open(old), /403/);
  assert.equal(events.at(-1)[1].reason, 'configuration');
  const fresh = await boot();
  assert.notEqual(old, fresh);
  await assert.rejects(open(old), /403/);
  assert.equal(events.at(-1)[1].reason, 'wifi-mismatch');
  const ws = await open(fresh);
  const session = await begin(ws);
  const closed = once(ws, 'close');
  listen(ws, session);
  await closed;
  assert.deepEqual(events.at(-1), ['listen-confirmed']);
});

test('Wi-Fi mute verifies the path without a worker, then listen gates audio and voice mute blocks re-entry', {timeout:5000}, async t => {
  const {probe, open, boot, begin, listen, workers, events} = await wireless(t, {voice:true, muted:true});
  const panel = await startPanel(probe);
  const status = async () => (await fetch(panel + 'status')).json();
  const locked = async wifi => assert.deepEqual(await status(), {phase:'muted', expiresAt:probe.expiresAt, wifi});
  await locked('waiting');
  const url = await boot();
  await locked('configured');
  await assert.rejects(open(url + 'x'), /403/);
  await locked('wifi-mismatch');
  await assert.rejects(open(url), /403/);
  await locked('standby');
  assert.equal(workers.length, 0);
  probe.control('unmute');
  const ws = await open(url);
  const session = await begin(ws);
  await assert.rejects(open(url), /409/);
  listen(ws, 'stale');
  ws.send(Buffer.from('discard'));
  ws.ping();
  await once(ws, 'pong');
  assert.equal(workers.length, 0);
  listen(ws, session);
  ws.send(Buffer.from('test'));
  ws.ping();
  await once(ws, 'pong');
  assert.equal(workers.length, 1);
  assert.equal(workers[0].stdin.read().toString(), 'start\n+dGVzdA==\n');
  const closed = once(ws, 'close');
  workers[0].emitReply('start');
  workers[0].emitReply('control', 'mute');
  await closed;
  await assert.rejects(open(await boot()), /403/);
  await locked('standby');
  assert.equal(workers.length, 1);
  assert.doesNotMatch(JSON.stringify(events), /dGVzdA|test-board|test-client/);
});

test('a valid Wi-Fi reboot closes a stranded voice session but rejected OTA attempts leave it alone', {timeout:5000}, async t => {
  const {probe, post, boot, open, begin, listen, workers} = await wireless(t, {voice:true});
  const url = await boot();
  const first = await open(url);
  const old = await begin(first);
  listen(first, old);
  first.ping();
  await once(first, 'pong');
  workers[0].emitReply('start');
  assert.equal((await post(fixture, {'Device-Id':'other'})).status, 403);
  assert.equal((await post({})).status, 422);
  await fetch(probe.otaUrl);
  assert.equal(probe.status().phase, 'thinking');
  assert.equal(first.readyState, WebSocket.OPEN);
  const finished = once(workers[0].stdin, 'finish');
  const closed = once(first, 'close');
  assert.equal(await boot(), url);
  await Promise.all([finished, closed]);
  assert.equal(probe.status().phase, 'configured');
  const second = await open(url);
  const fresh = await begin(second);
  assert.notEqual(old, fresh);
  listen(second, fresh);
  second.ping();
  await once(second, 'pong');
  assert.equal(workers.length, 2);
  workers[0].emitReply('control', 'mute');
  assert.equal(probe.status().phase, 'listening');
  assert.equal(probe.status().wifi, 'standby');
  const done = once(workers[1].stdin, 'finish');
  second.close();
  await done;
});

test('expiry closes the Wi-Fi service, pending socket and control page together', {timeout:5000}, async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {probe, boot, open, workers} = await wireless(t, {voice:true});
  const panel = await startPanel(probe);
  const url = await boot();
  t.mock.timers.tick(60 * 60 * 1000 - 1);
  const ws = await open(url);
  assert.equal(probe.signal.aborted, false);
  const closed = once(ws, 'close');
  t.mock.timers.tick(1);
  await closed;
  assert.equal(probe.signal.aborted, true);
  assert.equal(workers.length, 0);
  await assert.rejects(fetch(panel + 'status'));
  await assert.rejects(fetch(probe.otaUrl));
  await assert.rejects(open(url));
});

function fakeUsb() {
  const usb = new EventEmitter();
  usb.close = () => { usb.closed = true; usb.emit('disconnect'); };
  return usb;
}

async function usbFixture(t) {
  const usb = fakeUsb(), workers = [];
  const fixture = await setup(t, opts => startVoice({...opts, mode:'codex', usb,
    launch:() => {
      const child = fakeWorker();
      workers.push(child);
      return child;
    }}));
  const {websocket} = await (await fixture.post()).json();
  assert.equal('token' in websocket, false);
  async function connect(overrides = {}) {
    const ws = new WebSocket(websocket.url, {headers:{...headers, 'Protocol-Version':'1', ...overrides}});
    await once(ws, 'open');
    t.after(() => ws.terminate());
    ws.send(JSON.stringify(hello));
    const {session_id} = JSON.parse((await once(ws, 'message'))[0]);
    const listen = () => ws.send(JSON.stringify({session_id, type:'listen', state:'start'}));
    const flush = () => { ws.ping(); return once(ws, 'pong'); };
    return {ws, session_id, listen, flush};
  }
  return {...fixture, connect, usb, workers};
}

test('USB needs a fresh UART proof and matching listen, even when a network token is present', {timeout:5000}, async t => {
  const {usb, workers, events, connect, post} = await usbFixture(t);
  await assert.rejects(connect({'Device-Id':'wrong'}), /403/);
  await assert.rejects(connect({'Protocol-Version':'2'}), /403/);
  const first = await connect({Authorization:'Bearer stale'});
  first.listen();
  first.ws.send(Buffer.from('private'));
  await first.flush();
  usb.emit('session', 'old-session');
  assert.equal(workers.length, 0);
  await assert.rejects(connect(), /409/);
  usb.emit('session', first.session_id);
  assert.equal(workers.length, 1);
  assert.equal(workers[0].stdin.read().toString(), 'start\n');
  assert.equal(usb.listenerCount('session'), 0);
  const disconnected = once(first.ws, 'close');
  usb.emit('restart');
  await disconnected;
  await assert.rejects(connect(), /403/);
  await post();
  const next = await connect();
  usb.emit('session', first.session_id);
  next.listen();
  await next.flush();
  assert.equal(workers.length, 1);
  usb.emit('session', next.session_id);
  assert.equal(workers.length, 2);
  assert.ok(!JSON.stringify(events).includes(first.session_id));
  assert.doesNotMatch(JSON.stringify(events), /private|Bearer|stale/);
  const lost = once(next.ws, 'close');
  const finished = once(workers[1].stdin, 'finish');
  usb.close();
  await Promise.all([lost, finished]);
  await assert.rejects(connect());
});

test('USB proof before listen works and a pending challenge is cancelled on mute', {timeout:5000}, async t => {
  const {usb, workers, probe, connect} = await usbFixture(t);
  const first = await connect();
  const closed = once(first.ws, 'close');
  probe.control('mute');
  usb.emit('session', first.session_id);
  await closed;
  await assert.rejects(connect(), /403/);
  assert.equal(workers.length, 0);
  probe.control('unmute');
  const second = await connect();
  usb.emit('session', second.session_id);
  assert.equal(workers.length, 0);
  second.listen();
  await second.flush();
  assert.equal(workers.length, 1);
  assert.equal(probe.status().usb, true);
  assert.equal(probe.status().phase, 'listening');
  const done = once(workers[0].stdin, 'finish');
  second.ws.close();
  await done;
});

test('USB missing proof times out closed without a worker', {timeout:5000}, async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {usb, probe, workers, connect} = await usbFixture(t);
  const first = await connect();
  first.listen();
  await first.flush();
  const closed = once(first.ws, 'close');
  t.mock.timers.tick(10000);
  await closed;
  usb.emit('session', first.session_id);
  assert.equal(workers.length, 0);
  assert.equal(probe.status().phase, 'usb-timeout');
  assert.equal(usb.listenerCount('session'), 0);
});

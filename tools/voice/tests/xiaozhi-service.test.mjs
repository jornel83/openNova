import {test} from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {spawnSync} from 'node:child_process';
import {chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {fileURLToPath} from 'node:url';
import {WebSocket} from '../../../services/bot/desktop/node_modules/ws/wrapper.mjs';
import {initProfile, loadProfile, validateAddress} from '../xiaozhi-profile.mjs';
import {resolveHost, startStation} from '../xiaozhi-service.mjs';
import {startVoice} from '../xiaozhi-voice.mjs';

const board = {application:{version:'1.9.4'}, board:{type:'bread-compact-wifi'}};
const headers = {'Device-Id':'fixture-board', 'Client-Id':'fixture-client', 'Protocol-Version':'1'};
const loopback = '127.0.0.1';
const host = 'kitchen-speaker.local';
const address = {host, device:'en0', port:60908, panelPort:60907};
const localUrl = source => {
  const url = new URL(source);
  url.hostname = loopback;
  return url;
};

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), 'xiaozhi-test-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  return root;
}

async function reserve(port = 0) {
  const server = createServer(socket => socket.destroy());
  server.listen(port, loopback);
  await once(server, 'listening');
  return server;
}

async function fixture(t) {
  const dir = directory(t);
  const first = await reserve(), second = await reserve();
  const port = first.address().port, panelPort = second.address().port;
  first.close();
  second.close();
  initProfile({host, port, panelPort}, dir);
  const workers = [];
  function launch() {
    const worker = Object.assign(new EventEmitter(), {stdin:new PassThrough(), stdout:new PassThrough()});
    workers.push(worker);
    return worker;
  }
  async function run(options = {}) {
    const profile = loadProfile(dir);
    const service = await startStation({profile, launch, pollMs:60000,
      resolve:async () => ({network:'ready', ip:loopback}), ...options});
    t.after(service.close);
    await service.refresh();
    return service;
  }
  return {dir, run, workers, port, panelPort};
}

function post(ota, overrides = {}, data = board) {
  return fetch(localUrl(ota), {method:'POST', headers:{...headers, ...overrides}, body:JSON.stringify(data)});
}

async function boot(ota) {
  const response = await post(ota);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(Object.keys(result).sort(), ['server_time','websocket']);
  assert.equal(new URL(result.websocket.url).host, new URL(ota).host);
  assert.equal(result.websocket.token, undefined);
  return result.websocket.url;
}

async function connect(t, url, overrides = {}, opts = {}) {
  const socket = new WebSocket(localUrl(url), {headers:{...headers, ...overrides}, ...opts});
  await once(socket, 'open');
  t.after(() => socket.terminate());
  return socket;
}

const boardHello = JSON.stringify({type:'hello', version:1, transport:'websocket', audio_params:{
  format:'opus', channels:1, sample_rate:16000, frame_duration:60}});

async function notice(t, url) {
  const socket = await connect(t,url);
  const alert = once(socket,'message');
  socket.send(boardHello);
  const [data,binary] = await alert;
  assert.equal(binary,false);
  assert.deepEqual(JSON.parse(data), {type:'alert', status:'已闭麦', message:'麦克风已关闭', emotion:'neutral'});
  return socket;
}

async function listen(t, url) {
  const socket = await connect(t, url);
  const hello = once(socket, 'message');
  socket.send(boardHello);
  const {session_id} = JSON.parse((await hello)[0]);
  socket.send(JSON.stringify({session_id, type:'listen', state:'start'}));
  const pong = once(socket, 'pong');
  socket.ping();
  await pong;
  return socket;
}

test('private settings are exclusive, persist only a fingerprint and reject unsafe files', t => {
  const dir = directory(t);
  initProfile({host}, dir);
  const file = join(dir,'pair.json');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.throws(() => initProfile({host:'other.local'}, dir), {code:'EEXIST'});
  const a = loadProfile(dir), stale = loadProfile(dir);
  assert.equal(a.paired, false);
  assert.ok(a.pair('private-identifier'));
  assert.throws(() => stale.pair('racing-device'));
  assert.equal(a.pair('another'), false);
  const b = loadProfile(dir);
  assert.ok(b.accepts('private-identifier'));
  assert.equal(a.otaPath, b.otaPath);
  assert.equal(a.wsPath, b.wsPath);
  assert.ok(!a.otaPath.endsWith(a.wsPath));
  const saved = readFileSync(file, 'utf8');
  for (const value of [a.otaPath,a.wsPath,'private-identifier']) assert.ok(!saved.includes(value));
  chmodSync(file, 0o644);
  assert.throws(() => loadProfile(dir));
  chmodSync(file, 0o600);
  writeFileSync(file,'{bad-secret');
  assert.throws(() => loadProfile(dir), error => !error.message.includes('bad-secret'));
  rmSync(file);
  symlinkSync(file + '.other', file);
  assert.throws(() => loadProfile(dir));
  chmodSync(dir,0o755);
  assert.throws(() => initProfile({host}, dir));
});

test('address restrictions and system resolver follow a private Mac interface including the loopback Bonjour alias', async () => {
  for (const host of ['127.0.0.1','127.1','0.0.0.0','::','8.8.8.8','home','localhost','u.local/path','a@b.local','a.b:82','home..local']) {
    assert.throws(() => validateAddress({...address, host}));
  }
  for (const config of [{port:65536},{port:address.panelPort},{panelPort:80},{device:'utun1'}]) {
    assert.throws(() => validateAddress({...address, ...config}));
  }
  const ip = '192.168.7.8', other = '10.100.0.3';
  const devices = {en0:[{address:ip}], utun1:[{address:other}]};
  const find = (...ips) => async () => ips.map(address => ({address}));
  assert.deepEqual(await resolveHost(address, devices, find(loopback,ip)), {network:'ready', ip});
  assert.deepEqual(await resolveHost({...address, host:ip}, devices), {network:'ready', ip});
  assert.equal((await resolveHost({...address, host:other}, devices)).network, 'address-mismatch');
  assert.equal((await resolveHost(address, {}, find(ip))).network, 'offline');
  for (const lookup of [find(other),find(),find(ip,'8.8.8.8'),async () => { throw Error(); }]) {
    assert.equal((await resolveHost(address, devices, lookup)).network, 'address-mismatch');
  }
});

test('candidate CLI init, validation and occupancy check never print paths or private contents', async t => {
  const home = directory(t);
  const server = await reserve();
  const port = server.address().port;
  t.after(() => server.close());
  const cli = (...args) => spawnSync(process.execPath,
    [fileURLToPath(new URL('../xiaozhi-service.mjs', import.meta.url)), ...args], {encoding:'utf8', env:{HOME:home}});
  assert.equal(cli('--candidate','validate').status, 1);
  assert.equal(cli('init','--host',host).status, 1);
  const init = cli('--candidate','init','--host',host,'--panel-port',String(port));
  assert.equal(init.status, 0);
  assert.doesNotMatch(init.stdout + init.stderr, /\/m0\/|kitchen-speaker|pair.json/);
  assert.equal(cli('--candidate','init','--host',host).status, 1);
  assert.equal(cli('--candidate','validate').status, 1);
  server.close();
  assert.equal(cli('--candidate','validate').status, 0);
});

test('setup is opt-in and same origin, pairing and muted auth cannot launch a voice worker', async t => {
  const {run,port,workers} = await fixture(t);
  const service = await run();
  const panel = service.panelUrl;
  const origin = new URL(panel).origin;
  const control = {'X-Voice-Control':'1', Origin:origin};
  const send = (path, headers) => fetch(panel + path, {method:'POST', headers});
  assert.equal((await fetch(panel + 'setup')).status, 404);
  assert.equal((await send('setup',{})).status, 403);
  assert.equal((await send('setup',{...control, Origin:'https://other.invalid'})).status, 403);
  const setup = await send('setup',control);
  assert.equal(setup.headers.get('cache-control'), 'no-store');
  const {url} = await setup.json();
  assert.equal(new URL(url).host, host + ':' + port);
  assert.equal((await fetch(localUrl(url))).status, 200);
  assert.deepEqual(await (await fetch(new URL('/',localUrl(url)))).json(), {reachable:true});
  assert.equal((await fetch(new URL('/status',localUrl(url)))).status, 404);
  assert.equal((await fetch(new URL('/setup',localUrl(url)), {method:'POST'})).status, 404);
  assert.equal((await post(url,{},{})).status, 422);
  assert.equal((await post(url,{'Client-Id':''})).status, 403);
  assert.equal(service.status().paired, false);
  const ws = await boot(url);
  assert.equal(service.status().paired, true);
  assert.ok(service.status().lastBootAt);
  assert.equal((await post(url,{'Device-Id':'intruder'})).status, 403);
  assert.equal(service.status().lastRejection, 'device');
  await assert.rejects(connect(t,ws,{'Client-Id':'other'}), /403/);
  await assert.rejects(connect(t,ws+'wrong'), /403/);
  assert.equal(service.status().lastAuthAt, null);
  await assert.rejects(connect(t,ws,{'Protocol-Version':'2'}), /403/);
  await assert.rejects(connect(t,ws,{Origin:'https://other.invalid'}), /403/);
  assert.equal(service.status().lastAuthAt, null);
  await notice(t,ws);
  const status = await (await fetch(panel+'status')).json();
  assert.equal(status.lastRejection, 'muted');
  assert.ok(status.lastAuthAt);
  assert.ok(status.muted && !status.connected);
  assert.deepEqual(workers, []);
  const info = JSON.stringify(status);
  for (const value of [new URL(url).pathname,new URL(ws).pathname, 'fixture-board','fixture-client']) {
    assert.ok(!info.includes(value));
  }
  assert.equal((await (await send('unmute', control)).json()).muted, false);
  await listen(t,ws);
  assert.equal(service.status().phase,'listening');
  assert.equal(workers.length,1);
  const stopped = once(workers[0].stdin,'finish');
  await send('mute',control);
  await stopped;
  assert.ok(service.status().muted);
});

test('power cut replaces an orphaned connection, voice mute survives a boot and service restart', {timeout:5000}, async t => {
  const {run,workers} = await fixture(t);
  const service = await run();
  const ota = service.setup();
  const ws = await boot(ota);
  service.control('unmute');
  const first = await listen(t,ws);
  const old = once(first,'close'), stopped = once(workers[0].stdin,'finish');
  assert.equal(await boot(ota), ws);
  await Promise.all([old,stopped]);
  await listen(t,ws);
  assert.equal(workers.length,2);
  workers[0].stdout.write('["start"]\n["control","mute"]\n');
  assert.equal(service.status().muted,false);
  const ended = once(workers[1].stdin, 'finish');
  workers[1].stdout.write('["start"]\n["control","mute"]\n');
  await ended;
  assert.equal(service.status().muted,true);
  assert.equal(await boot(ota),ws);
  await notice(t,ws);
  service.control('unmute');
  service.close();
  const restored = await run();
  assert.ok(restored.status().muted && restored.status().paired);
  assert.equal(restored.setup(),ota);
  assert.equal(restored.status().lastBootAt,null);
  await notice(t,ws);
  restored.control('unmute');
  await listen(t,ws);
  assert.equal(restored.status().phase,'listening');
  assert.equal(restored.status().lastBootAt,null);
  assert.equal(await boot(ota),ws);
});
test('IP change replaces the listener without changing either address, panel or mute choice', {timeout:6000}, async t => {
  const {run,workers} = await fixture(t);
  const a = '192.168.1.43', b = '192.168.1.71';
  let state = {network:'ready', ip:a};
  const bound = [];
  const service = await run({resolve:async () => state, bind:options => {
    bound.push(options);
    return startVoice({...options, host:loopback});
  }});
  const ota = service.setup(), ws = await boot(ota);
  const panel = service.panelUrl;
  service.control('unmute');
  await listen(t,ws);
  const done = once(workers[0].stdin,'finish');
  const miss = {network:'address-mismatch', retryIps:[a]};
  state = miss;
  await service.refresh();
  await service.refresh();
  assert.equal(service.status().phase, 'listening');
  state = {network:'ready', ip:b};
  await service.refresh();
  await done;
  assert.deepEqual(bound.map(i => i.host), [a,b]);
  assert.equal(ota,service.setup());
  assert.equal(service.status().connected,false);
  assert.equal(service.status().muted,false);
  bound[0].report('muted');
  assert.equal(service.status().muted,false);
  await listen(t,ws);
  const disconnected = once(workers[1].stdin,'finish');
  state = {network:'offline'};
  await service.refresh();
  await disconnected;
  assert.equal(service.setup(),undefined);
  assert.equal((await (await fetch(panel + 'status')).json()).network,'offline');
  assert.equal((await fetch(panel+'setup', {method:'POST', headers:{
    Origin:new URL(panel).origin,'X-Voice-Control':'1'}})).status,409);
  service.control('mute');
  state = {network:'ready', ip:a};
  await service.refresh();
  assert.equal(await boot(ota),ws);
  await notice(t,ws);
  assert.equal(service.status().lastRejection,'muted');
  state = miss;
  for (let i=0; i<3; i++) await service.refresh();
  assert.equal(service.status().network,'address-mismatch');
  state = {network:'ready', ip:a};
  await service.refresh();
  assert.equal(service.status().network,'ready');
  state = {network:'address-mismatch'};
  await service.refresh();
  assert.equal(service.status().network,'address-mismatch');
});

test('automatic poll retries offline startup, occupied port, and listener loss', {timeout:6000}, async t => {
  const {run,port} = await fixture(t);
  const busy = await reserve(port);
  t.after(() => busy.close());
  let state = {network:'offline'};
  let voice;
  const service = await run({resolve:async () => state, pollMs:20, bind:async options => voice = await startVoice(options)});
  assert.equal(service.status().network,'offline');
  assert.equal(service.control('unmute').muted,true);
  state = {network:'ready',ip:loopback};
  const waitFor = async network => {
    for (let i=0; i<100 && service.status().network !== network; i++) {
      await new Promise(done => setTimeout(done,10));
    }
    assert.equal(service.status().network,network);
  };
  await waitFor('port-busy');
  busy.close();
  await waitFor('ready');
  const ota = service.setup();
  assert.equal(voice.expiresAt, null);
  voice.close();
  assert.equal(service.status().network,'error');
  await waitFor('ready');
  assert.equal(service.setup(), ota);
  await boot(ota);
});

test('mute during rebind and shutdown during resolution cannot reactivate an obsolete endpoint', async t => {
  const {run} = await fixture(t);
  const ready = Promise.withResolvers(), release = Promise.withResolvers();
  let ip = '10.0.0.1', wait;
  let calls = 0;
  const service = await run({resolve:async () => {
    if (wait) await wait.promise;
    return {network:'ready',ip};
  }, bind:async options => {
    if (++calls === 2) {
      ready.resolve();
      await release.promise;
    }
    return startVoice({...options,host:loopback});
  }});
  const ws = await boot(service.setup());
  service.control('unmute');
  ip = '10.0.0.2';
  const change = service.refresh();
  await ready.promise;
  assert.equal(service.refresh(), change);
  service.control('mute');
  release.resolve();
  await change;
  await notice(t,ws);
  assert.equal(service.status().muted,true);
  ip = '10.0.0.3';
  wait = Promise.withResolvers();
  const renew = service.refresh();
  service.close();
  wait.resolve();
  await renew;
  assert.equal(calls,2);
  assert.equal(service.setup(),undefined);
});

test('heartbeat releases a silent socket and leaves a responsive replacement intact', {timeout:5000}, async t => {
  t.mock.timers.enable({apis:['setInterval']});
  const {run} = await fixture(t);
  const service = await run();
  const ws = await boot(service.setup());
  service.control('unmute');
  const silent = await connect(t, ws, {}, {autoPong:false});
  const expired = once(silent,'close');
  t.mock.timers.tick(30000);
  await expired;
  const replacement = await listen(t,ws);
  for (let i=0; i<2; i++) {
    const ping = once(replacement,'ping');
    t.mock.timers.tick(15000);
    await ping;
    const pong = once(replacement,'pong');
    replacement.ping();
    await pong;
  }
  assert.equal(service.status().phase,'listening');
});
test('a muted wake shows one notice before hello, discards all input, and closes normally', {timeout:6500}, async t => {
  const {run,workers} = await fixture(t);
  const service = await run();
  const ws = await boot(service.setup());
  const socket = await notice(t,ws);
  const start = performance.now();
  const tail = [], closed = once(socket,'close');
  socket.on('message',(bytes, binary) => tail.push(binary ? 'binary' : JSON.parse(bytes)));
  // Even a peer that ignores the protocol and sends audio cannot reach the worker.
  socket.send(boardHello);
  socket.send(JSON.stringify({type:'listen',state:'start',mode:'realtime'}));
  socket.send(Buffer.alloc(200));
  socket.send('irrelevant text');
  assert.equal(service.status().connected, false);
  assert.equal(service.status().phase, 'muted');
  await assert.rejects(connect(t,ws),/409/);
  const [code] = await closed;
  assert.equal(code,1000);
  assert.ok(performance.now()-start >= 1800);
  assert.equal(tail.length,1);
  assert.equal(tail[0].type,'hello');
  assert.equal(tail[0].transport,'websocket');
  assert.equal(tail[0].audio_params.frame_duration,60);
  assert.ok(tail[0].session_id);
  assert.ok(!JSON.stringify(service.status()).includes(tail[0].session_id));
  assert.equal(workers.length,0);
  assert.ok(service.status().muted && !service.status().connected);
  const again = await notice(t,ws);
  const done = once(again,'close');
  service.control('unmute');
  assert.equal((await done)[0],1000);
  assert.equal(workers.length,0);
  await listen(t,ws);
  assert.equal(workers.length,1);
});

test('muted socket never becomes a voice connection on unmute, reboot or disconnect', {timeout:5000}, async t => {
  const {run,workers} = await fixture(t);
  const service = await run();
  const ota = service.setup(), ws = await boot(ota);
  const first = await notice(t,ws);
  const gone = once(first,'close');
  assert.equal(await boot(ota),ws);
  await gone;
  assert.equal(service.status().wifi,'configured');
  const second = await notice(t,ws);
  const lost = once(second,'close');
  second.terminate();
  await lost;
  await boot(ota);
  const third = await notice(t,ws);
  const closed = once(third,'close');
  third.send(Buffer.alloc(20));
  service.control('unmute');
  await listen(t,ws);
  await closed;
  assert.equal(service.status().muted,false);
  assert.equal(service.status().connected,true);
  assert.equal(service.status().phase,'listening');
  assert.equal(workers.length,1);
});

test('malformed, binary and missing first messages cannot trigger a muted notice or voice', {timeout:7000}, async t => {
  const {run,workers} = await fixture(t);
  const service = await run();
  const ws = await boot(service.setup());
  for (const [message,code] of [
    ['{',1007],[Buffer.alloc(4),1008],['{"type":"listen","state":"start"}',1008],
    [boardHello.replace('16000','8000'),1008],[null,1006]
  ]) {
    const peer = await connect(t,ws);
    const received = [];
    peer.on('message', value => received.push(value));
    const closed = once(peer,'close');
    if (message !== null) peer.send(message);
    assert.equal((await closed)[0],code);
    assert.deepEqual(received,[]);
    assert.equal(service.status().lastAuthAt,null);
  }
  assert.equal(workers.length,0);
  await notice(t,ws);
  assert.equal(service.status().lastRejection,'muted');
});
test('unmute before hello releases the notice slot but never promotes the old connection', {timeout:5000}, async t => {
  const {run,workers} = await fixture(t);
  const service = await run();
  const ws = await boot(service.setup());
  const old = await connect(t,ws);
  service.control('unmute');
  await listen(t,ws);
  const ended = once(old,'close');
  const messages = [];
  old.on('message', raw => messages.push(JSON.parse(raw).type));
  old.send(boardHello);
  old.send('{"type":"listen","state":"start"}');
  old.send(Buffer.alloc(80));
  assert.equal((await ended)[0],1000);
  assert.deepEqual(messages,['hello']);
  assert.equal(service.status().phase,'listening');
  assert.equal(service.status().lastRejection,null);
  assert.equal(workers.length,1);
  const done = once(workers[0].stdin,'finish');
  service.control('mute');
  await done;
  await boot(service.setup());
  await notice(t,ws);
  workers[0].emit('close',1);
  assert.equal(service.status().lastRejection,'muted');
  assert.equal(workers.length,1);
});
test('a board that never replies to close cannot retain the notice connection', {timeout:6500}, async t => {
  const {run,workers} = await fixture(t);
  const service = await run();
  const url = await boot(service.setup());
  const peer = await notice(t,url);
  peer.pause(); // Never consume the server's close frame or respond to it.
  const state = await fetch(service.panelUrl + 'status').then(r => r.json());
  assert.equal(state.lastRejection, 'muted');
  assert.equal(state.connected, false);
  await new Promise(done => setTimeout(done,3400));
  assert.equal(workers.length,0);
  service.control('unmute');
  await listen(t,url);
  assert.equal(workers.length,1);
  assert.equal(service.status().phase,'listening');
  peer.terminate();
});

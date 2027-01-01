// Shared transport for the manual M0 probe and opt-in Wi-Fi service.
import {randomBytes, randomUUID, timingSafeEqual} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {isIPv4} from 'node:net';
import {openUsb} from './xiaozhi-usb.mjs';

// Reuse the desktop workspace's pinned dependency without a second installation.
const {WebSocketServer} = createRequire(new URL('../../services/bot/desktop/package.json', import.meta.url))('ws');
const board = 'bread-compact-wifi';
const limit = 16384;

function privateHost(host) {
  return isIPv4(host) && (host === '127.0.0.1' || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host));
}

function matches(value, expected) {
  if (typeof value !== 'string') return false;
  const actual = Buffer.from(value);
  const wanted = Buffer.from(expected);
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

// An explicit choice, never an automatic fallback after a failed handshake.
export function parseTransport(extra) {
  if (!extra.length) return {};
  if (extra.length === 1 && extra[0] === '--wifi') return {wifi:true};
  if (extra.length === 2 && extra[0] === '--usb' && extra[1].startsWith('/dev/')) return {port:extra[1]};
  throw Error('请省略附加参数，或单独指定 --wifi 或 --usb <串口>');
}

function validHello(msg) {
  const audio = msg?.audio_params;
  return msg?.type === 'hello' && msg.transport === 'websocket' && msg.version === 1 &&
    audio?.format === 'opus' && audio.channels === 1 && audio.sample_rate === 16000 &&
    [10, 20, 40, 60].includes(audio.frame_duration);
}

function serverHello(session, frameMs) {
  return JSON.stringify({type:'hello', version:1, transport:'websocket', session_id:session,
    audio_params:{format:'opus', sample_rate:24000, channels:1, frame_duration:frameMs}});
}

// v1.9.4 handles alert synchronously while waiting up to 10 s for server hello.
// Keep the board in that wait during the notice. This handler has no access
// to onConnect/onListen and never promotes this socket, even on unmute.
function mutedNotice(ws, socket, report) {
  let reply, dismissed = false;
  let timer = setTimeout(() => ws.terminate(), 3000);
  ws.on('error', () => ws.terminate());
  ws.once('close', () => clearTimeout(timer));

  function finish(code = 1000) {
    if (ws.readyState !== ws.OPEN) return;
    clearTimeout(timer);
    // Release OpenAudioChannel and queue a normal close together. Closing
    // without hello makes the stock board show a timeout after the notice.
    socket.cork();
    try {
      if (reply) ws.send(reply);
      ws.close(code);
    } finally {
      socket.uncork();
    }
    // Some board builds do not echo the close control frame.
    timer = setTimeout(() => ws.terminate(), 1000);
  }

  // Read just the initial control message. There is no audio listener.
  ws.once('message', (raw, binary) => {
    if (ws.readyState !== ws.OPEN) return;
    if (binary) return finish(1008);
    let msg;
    try { msg = JSON.parse(raw.toString()); }
    catch { return finish(1007); }
    if (!validHello(msg)) return finish(1008);
    clearTimeout(timer);
    reply = serverHello(randomUUID(), msg.audio_params.frame_duration);
    if (dismissed) return finish();
    ws.send(JSON.stringify({type:'alert', status:'已闭麦', message:'麦克风已关闭', emotion:'neutral'}));
    timer = setTimeout(finish, 2200);
    report('mute-notice');
  });

  return {
    get busy() { return !dismissed && ws.readyState === ws.OPEN; },
    dismiss() {
      // In-flight hello may still arrive. Finish the original handshake
      // without an alert, and let a fresh voice wake connect immediately.
      dismissed = true;
      if (reply) finish();
    }
  };
}

function handshake(ws, report, onListen, usb) {
  let verified = !usb, listening = false, realtime = false;
  const timeout = setTimeout(() => {
    if (!verified) report('usb-timeout');
    ws.terminate();
  }, 10000);
  function cleanup() {
    clearTimeout(timeout);
    usb?.off('session', confirm);
  }
  ws.once('close', cleanup);
  ws.on('error', () => ws.terminate());
  const session = randomUUID();
  let frameMs;
  ws.on('message', receive);
  function confirm(id) {
    if (ws.readyState !== ws.OPEN || !frameMs || usb.closed || id !== session) return;
    verified = true;
    usb.off('session', confirm);
    report('usb-confirmed');
    start();
  }
  function start() {
    if (!verified || !listening || ws.readyState !== ws.OPEN || usb?.closed) return;
    cleanup();
    ws.off('message', receive);
    report('listen-confirmed');
    if (onListen) onListen(ws, {session, frameMs, realtime});
    else ws.close(1000);
  }
  function receive(raw, binary) {
    if (ws.readyState !== ws.OPEN) return;
    // A wake word may precede listen. Never decode, log, store or forward audio.
    if (binary) return;
    let msg;
    try { msg = JSON.parse(raw.toString()); }
    catch { return ws.close(1007); }
    if (!frameMs) {
      if (!validHello(msg)) return ws.close(1008);
      frameMs = msg.audio_params.frame_duration;
      report('hello', {frameMs, mcp: msg.features?.mcp === true});
      // In USB mode this socket is provisional. Only the selected physical
      // UART can confirm this fresh UUID. Never accept an echo over Wi-Fi alone.
      usb?.on('session', confirm);
      ws.send(serverHello(session, frameMs));
      return;
    }
    if (msg?.session_id !== session) return;
    if (msg.type === 'abort' || (msg.type === 'listen' && msg.state === 'stop')) return ws.close(1000);
    if (msg.type === 'listen' && msg.state === 'start') {
      listening = true;
      realtime = msg.mode === 'realtime';
      start();
    }
  }
}

export function startProbe({host, resumeUrl, report, usb, wifi} = {}) {
  return startEndpoint({host, resumeUrl, report, usb, wifi});
}

export async function startEndpoint({host = '127.0.0.1', resumeUrl, report = () => {}, onListen,
  isMuted = () => false, onConnect, usb, wifi = false, station}) {
  if (!privateHost(host)) throw Error('请指定本机局域网 IPv4 地址或 127.0.0.1');
  if (typeof wifi !== 'boolean' || (usb && wifi)) throw Error('请单独选择 Wi-Fi 或 USB 认证');
  if (station && (!wifi || !onListen || resumeUrl || usb)) throw Error('常驻服务仅支持独立 Wi-Fi 模式');
  // Only temporary modes accept a resume URL. They require fresh OTA after restart.
  let resume;
  try { if (resumeUrl) resume = new URL(resumeUrl); }
  catch { throw Error('无效的 M0 临时地址'); }
  const format = wifi ? /^\/m0\/[A-Za-z0-9_-]{22}$/ : /^\/m0\/[a-f0-9]{16}$/;
  if (resume && (resumeUrl !== 'http://' + host + ':' + resume.port + resume.pathname ||
      Number(resume.port) < 1024 || !format.test(resume.pathname))) {
    throw Error('只能复用当前本机地址和认证模式对应的 M0 临时地址');
  }
  const otaPath = station?.otaPath ?? resume?.pathname ?? '/m0/' + (wifi
    ? randomBytes(16).toString('base64url') : randomBytes(8).toString('hex'));
  // v1.9.4 reads url and token independently. For a board that loses token,
  // authenticate the private URL. Only station mode retains it across restarts.
  const wsPath = station?.wsPath ?? (wifi ? '/' + randomBytes(16).toString('base64url') : '/m0/ws');
  const token = usb || wifi ? undefined : randomBytes(24).toString('hex');
  const wss = new WebSocketServer({noServer:true, maxPayload:4096, perMessageDeflate:false});
  // A paired station can authenticate a fresh wake after the Mac restarts,
  // even if the board is still powered and has not fetched OTA again.
  const shutdown = new AbortController();
  let target, configured = station?.paired ?? false, generation = 0;
  const permitted = peer => !!peer && (station
    ? (!station.paired || station.accepts(peer))
    : (!target || target === peer));
  const server = createServer({headersTimeout:5000, requestTimeout:10000}, async (req, res) => {
    const reply = (code, result = {}) => {
      const data = JSON.stringify(result);
      res.writeHead(code, {'Content-Type':'application/json', 'Content-Length':Buffer.byteLength(data),
        'Cache-Control':'no-store', Connection:'close'});
      res.end(data);
    };
    // A phone on the same Wi-Fi can check DNS and routing before the
    // one-time migration. This route reveals no pairing or microphone state.
    if (station && req.url === '/' && req.method === 'GET' && privateHost(req.socket.remoteAddress)) {
      return reply(200, {reachable:true});
    }
    if (!matches(req.url, otaPath) || req.headers.origin !== undefined) return reply(404);
    if (req.method === 'GET') return reply(200, {probe:'OpenNova M0'});
    if (req.method !== 'POST') return reply(405);
    if (Number(req.headers['content-length']) > limit) return reply(413);
    const peer = identity(req);
    const boot = generation;
    if (!permitted(peer)) {
      if (station) report('boot-rejected');
      return reply(403);
    }
    const chunks = [];
    let length = 0, info;
    try {
      for await (const chunk of req) {
        length += chunk.length;
        if (length > limit) return reply(413);
        chunks.push(chunk);
      }
      info = JSON.parse(Buffer.concat(chunks).toString());
    } catch { return reply(400); }
    if (info?.board?.type !== board || info?.application?.version !== '1.9.4') {
      report('unexpected-board-or-version');
      return reply(422);
    }
    if (boot !== generation || !permitted(peer) || usb?.closed || shutdown.signal.aborted) return reply(403);
    if (station && !station.paired) {
      try {
        if (!station.pair(peer)) return reply(403);
      } catch {
        report('pair-failed');
        return reply(503);
      }
    }
    target = peer;
    configured = true;
    // A power cut need not close the old TCP connection. Only a valid boot
    // POST from our pinned peer can supersede it; GETs and rejects cannot.
    if (wifi) for (const ws of wss.clients) ws.terminate();
    report('ota', {board, version:'1.9.4'});
    // Omit firmware, activation and MQTT. v1.9.4 prefers MQTT if both are present.
    reply(200, {
      server_time:{timestamp:Date.now(), timezone_offset:-new Date().getTimezoneOffset()},
      websocket:{url:'ws://' + (station?.host ?? host) + ':' + server.address().port + wsPath,
        ...(usb || wifi ? {} : {token}), version:1}
    });
  });
  function identity(req) {
    const id = req.headers['device-id'], client = req.headers['client-id'];
    if (!id || !client || id.length > 64 || client.length > 64) return null;
    // A trusted-LAN board can acquire a different DHCP lease. Require its
    // two pinned identifiers AND the appropriate private path on every use.
    if (station) {
      if (!privateHost(req.socket.remoteAddress) ||
          req.headersDistinct['device-id']?.length !== 1 || req.headersDistinct['client-id']?.length !== 1) return null;
      return JSON.stringify([id, client]);
    }
    return JSON.stringify([req.socket.remoteAddress, id, client]);
  }
  server.setTimeout(10000, socket => socket.destroy());
  const notices = new WeakMap();
  function dismissNotice() {
    if (station) for (const ws of wss.clients) notices.get(ws)?.dismiss();
  }
  server.on('upgrade', (req, socket, head) => {
    const auth = req.headers.authorization;
    const reason = !configured || usb?.closed || shutdown.signal.aborted ? 'configuration' :
      req.headers.origin !== undefined ? 'endpoint' :
      !permitted(identity(req)) ? 'device' :
      !matches(req.url, wsPath) ? (wifi ? 'wifi-mismatch' : 'endpoint') :
      !wifi && !usb && !auth ? 'missing-token' :
      !wifi && !usb && !matches(auth, 'Bearer ' + token) ? 'token-mismatch' :
      req.headers['protocol-version'] !== '1' ? 'protocol' :
      !station && isMuted() ? 'muted' : null;
    if (reason) {
      report('upgrade-rejected', {reason});
      return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n', () => socket.destroy());
    }
    // A closing notice must not occupy the voice slot on a fresh wake.
    const busy = station ? [...wss.clients].some(ws => notices.get(ws)?.busy ?? true) : wss.clients.size;
    if ((onListen || usb || wifi) && busy) {
      report('upgrade-rejected', {reason:'busy'});
      return socket.end('HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n', () => socket.destroy());
    }
    const noticeOnly = station && isMuted();
    wss.handleUpgrade(req, socket, head, ws => {
      if (noticeOnly) {
        notices.set(ws, mutedNotice(ws, socket, report));
        return;
      }
      if (onListen) report('upgraded');
      handshake(ws, report, onListen, usb);
      onConnect?.(ws);
    });
  });
  server.listen(station?.port ?? (resume ? Number(resume.port) : 0), host);
  await once(server, 'listening');
  const otaUrl = 'http://' + (station?.host ?? host) + ':' + server.address().port + otaPath;
  const lifetime = (onListen ? 60 : 15) * 60 * 1000;
  const expiresAt = station ? null : Date.now() + lifetime;
  const expiry = station ? null : setTimeout(close, lifetime);
  // A lost TCP path may never send FIN. Reclaim a stranded session without
  // recording audio, replaying a request, or relying on another device boot.
  const pending = new WeakSet();
  const heartbeat = station && setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.readyState !== ws.OPEN) continue;
      if (pending.has(ws)) { ws.terminate(); continue; }
      pending.add(ws);
      ws.once('pong', () => pending.delete(ws));
      ws.ping();
    }
  }, 15000);
  if (station) server.on('error', close);
  function restart() {
    configured = false;
    generation++;
    for (const ws of wss.clients) ws.terminate();
    report('usb-restart');
  }
  function disconnect() {
    report('usb-disconnected');
    close();
  }
  if (usb) {
    if (usb.closed) {
      close();
      throw Error('小智 USB 已断开');
    }
    usb.on('restart', restart);
    usb.on('disconnect', disconnect);
  }
  function close() {
    if (shutdown.signal.aborted) return;
    shutdown.abort();
    usb?.off('restart', restart);
    usb?.off('disconnect', disconnect);
    usb?.close();
    clearTimeout(expiry);
    if (heartbeat) clearInterval(heartbeat);
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.close();
    server.closeAllConnections();
  }
  return {otaUrl, close, expiresAt, signal:shutdown.signal, dismissNotice};
}

if (import.meta.main) {
  const [channel, host, ...extra] = process.argv.slice(2);
  if (channel !== '--candidate' || !host) {
    throw Error('用法：node tools/voice/xiaozhi-probe.mjs --candidate <本机私网 IPv4> [--wifi | --usb <串口>]');
  }
  const {wifi, port} = parseTransport(extra);
  const report = (event, details) => console.log(event, details ?? '');
  const usb = port ? await openUsb('python3.11', port, report) : undefined;
  const probe = await startProbe({host, usb, wifi, resumeUrl:process.env.OPENNOVA_M0_RESUME, report})
    .catch(error => { usb?.close(); throw error; });
  console.log('M0 握手测试（15 分钟有效，仅限可信局域网）', usb ? 'USB 认证' : wifi ? 'Wi-Fi 临时地址认证' : '令牌认证');
  if (!process.env.OPENNOVA_M0_RESUME) console.log('临时配置地址', probe.otaUrl);
  console.log('测试结束后请恢复设备原有 OTA 设置。停止此进程不会自动恢复设备。');
  process.once('SIGINT', probe.close);
  process.once('SIGTERM', probe.close);
}

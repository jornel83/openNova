// Manual, short-lived M0 test. Never started by the workbench or connected to Bot.
import {randomBytes, randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {isIPv4} from 'node:net';

// Reuse the desktop workspace's pinned dependency without a second installation.
const {WebSocketServer} = createRequire(new URL('../../services/bot/desktop/package.json', import.meta.url))('ws');
const board = 'bread-compact-wifi';
const limit = 16384;

function privateHost(host) {
  return isIPv4(host) && (host === '127.0.0.1' || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host));
}

function handshake(ws, report, onListen) {
  const timeout = setTimeout(() => ws.terminate(), 10000);
  ws.once('close', () => clearTimeout(timeout));
  ws.on('error', () => ws.terminate());
  const session = randomUUID();
  let frameMs;
  ws.on('message', receive);
  function receive(raw, binary) {
    if (ws.readyState !== ws.OPEN) return;
    // A wake word may precede listen. Never decode, log, store or forward audio.
    if (binary) return;
    let msg;
    try { msg = JSON.parse(raw.toString()); }
    catch { return ws.close(1007); }
    if (!frameMs) {
      const audio = msg?.audio_params;
      if (msg?.type !== 'hello' || msg.transport !== 'websocket' || msg.version !== 1 ||
          audio?.format !== 'opus' || audio.channels !== 1 || audio.sample_rate !== 16000 ||
          ![10, 20, 40, 60].includes(audio.frame_duration)) return ws.close(1008);
      frameMs = audio.frame_duration;
      report('hello', {frameMs: audio.frame_duration, mcp: msg.features?.mcp === true});
      ws.send(JSON.stringify({type:'hello', version:1, transport:'websocket', session_id:session,
        audio_params:{format:'opus', sample_rate:24000, channels:1, frame_duration:audio.frame_duration}}));
      return;
    }
    if (msg?.type === 'listen' && msg.state === 'start' && msg.session_id === session) {
      report('listen-confirmed');
      clearTimeout(timeout);
      ws.off('message', receive);
      if (onListen) onListen(ws, {session, frameMs, realtime:msg.mode === 'realtime'});
      else ws.close(1000);
    }
  }
}

export function startProbe({host, resumeUrl, report} = {}) {
  return startEndpoint({host, resumeUrl, report});
}

export async function startEndpoint({host = '127.0.0.1', resumeUrl, report = () => {}, onListen,
  isMuted = () => false, onConnect}) {
  if (!privateHost(host)) throw Error('请指定本机局域网 IPv4 地址或 127.0.0.1');
  // Reuse only the address already entered on the phone. A restart always
  // requires a fresh OTA request and generates new session credentials.
  const resume = resumeUrl ? new URL(resumeUrl) : null;
  if (resume && (resumeUrl !== 'http://' + host + ':' + resume.port + resume.pathname ||
      Number(resume.port) < 1024 || !/^\/m0\/[a-f0-9]{16}$/.test(resume.pathname))) {
    throw Error('只能复用本机已有的 M0 临时地址');
  }
  const otaPath = resume?.pathname ?? '/m0/' + randomBytes(8).toString('hex');
  const token = randomBytes(24).toString('hex');
  const wss = new WebSocketServer({noServer:true, maxPayload:4096, perMessageDeflate:false});
  let target;
  const server = createServer({headersTimeout:5000, requestTimeout:10000}, async (req, res) => {
    const reply = (code, result = {}) => {
      const data = JSON.stringify(result);
      res.writeHead(code, {'Content-Type':'application/json', 'Content-Length':Buffer.byteLength(data),
        'Cache-Control':'no-store', Connection:'close'});
      res.end(data);
    };
    if (req.url !== otaPath || req.headers.origin) return reply(404);
    if (req.method === 'GET') return reply(200, {probe:'OpenNova M0'});
    if (req.method !== 'POST') return reply(405);
    if (Number(req.headers['content-length']) > limit) return reply(413);
    const peer = identity(req);
    if (!peer || (target && peer !== target)) return reply(403);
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
    if (target && peer !== target) return reply(403);
    target = peer;
    report('ota', {board, version:'1.9.4'});
    // Omit firmware, activation and MQTT. v1.9.4 prefers MQTT if both are present.
    reply(200, {
      server_time:{timestamp:Date.now(), timezone_offset:-new Date().getTimezoneOffset()},
      websocket:{url:'ws://' + host + ':' + server.address().port + '/m0/ws', token, version:1}
    });
  });
  function identity(req) {
    const id = req.headers['device-id'], client = req.headers['client-id'];
    if (!id || !client || id.length > 64 || client.length > 64) return null;
    return JSON.stringify([req.socket.remoteAddress, id, client]);
  }
  server.setTimeout(10000, socket => socket.destroy());
  server.on('upgrade', (req, socket, head) => {
    const auth = req.headers.authorization;
    const reason = !target ? 'configuration' :
      req.url !== '/m0/ws' || req.headers.origin ? 'endpoint' :
      identity(req) !== target ? 'device' :
      !auth ? 'missing-token' :
      auth !== 'Bearer ' + token ? 'token-mismatch' :
      req.headers['protocol-version'] !== '1' ? 'protocol' :
      isMuted() ? 'muted' : null;
    if (reason) {
      report('upgrade-rejected', {reason});
      return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n', () => socket.destroy());
    }
    if (onListen && wss.clients.size) {
      report('upgrade-rejected', {reason:'busy'});
      return socket.end('HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n', () => socket.destroy());
    }
    wss.handleUpgrade(req, socket, head, ws => {
      if (onListen) report('upgraded');
      handshake(ws, report, onListen);
      onConnect?.(ws);
    });
  });
  server.listen(resume ? Number(resume.port) : 0, host);
  await once(server, 'listening');
  const otaUrl = 'http://' + host + ':' + server.address().port + otaPath;
  const lifetime = (onListen ? 60 : 15) * 60 * 1000;
  const expiresAt = Date.now() + lifetime;
  const expiry = setTimeout(close, lifetime);
  const shutdown = new AbortController();
  function close() {
    if (shutdown.signal.aborted) return;
    shutdown.abort();
    clearTimeout(expiry);
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.close();
    server.closeAllConnections();
  }
  return {otaUrl, close, expiresAt, signal:shutdown.signal};
}

if (import.meta.main) {
  const [channel, host, ...extra] = process.argv.slice(2);
  if (channel !== '--candidate' || !host || extra.length) throw Error('用法：node tools/voice/xiaozhi-probe.mjs --candidate <本机私网 IPv4>');
  const probe = await startProbe({host, resumeUrl:process.env.OPENNOVA_M0_RESUME,
    report:(event, details) => console.log(event, details ?? '')});
  console.log('M0 临时配置地址（15 分钟有效，仅限可信局域网）', probe.otaUrl);
  console.log('测试结束后请恢复设备原有 OTA 设置。停止此进程不会自动恢复设备。');
  process.once('SIGINT', probe.close);
  process.once('SIGTERM', probe.close);
}

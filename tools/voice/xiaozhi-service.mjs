// A single per-user supervisor owns the control port and the pairing.
// A LAN endpoint may be replaced many times without rotating either path.
import {execFileSync} from 'node:child_process';
import {lookup} from 'node:dns/promises';
import {once} from 'node:events';
import {createServer, isIPv4} from 'node:net';
import {networkInterfaces} from 'node:os';
import {parseArgs} from 'node:util';
import {initProfile, isLan, loadProfile, validateAddress} from './xiaozhi-profile.mjs';
import {checkVoice, startVoice} from './xiaozhi-voice.mjs';
import {startPanel} from './xiaozhi-panel.mjs';

export async function resolveHost({device, host}, interfaces = networkInterfaces(), find = lookup) {
  const local = interfaces[device]?.filter(i => !i.internal && isLan(i.address)) ?? [];
  if (!local.length) return {network:'offline'};
  const mismatch = {network:'address-mismatch'};
  const uncertain = {...mismatch, retryIps:local.map(i => i.address)};
  let timer;
  try {
    // Use the system resolver, including Bonjour on macOS. Only ever bind
    // an address owned by the selected interface, never a DNS result alone.
    const answers = isIPv4(host) ? [{address:host}] : await Promise.race([
      find(host, {all:true, family:4}),
      new Promise(resolve => { timer = setTimeout(() => resolve([]), 3000); })
    ]);
    if (!answers.length) return uncertain;
    const found = local.find(i => answers.some(a => i.address === a.address));
    // macOS may add a loopback answer for its own Bonjour name.
    if (!found || answers.some(a => !isLan(a.address) && a.address !== '127.0.0.1')) return mismatch;
    return {network:'ready', ip:found.address};
  } catch {
    return uncertain;
  } finally {
    clearTimeout(timer);
  }
}

export async function startStation({profile, resolve = resolveHost, bind = startVoice,
  launch, pollMs = 3000}) {
  let active, pending, timer, network = 'binding', muted = true;
  let lastBootAt = null, lastAuthAt = null, lastRejection = null;
  const stop = new AbortController();
  const {host, port, panelPort} = profile;
  const {signal} = stop;

  function observe(event, detail) {
    if (event === 'muted' || event === 'unmuted') {
      muted = event === 'muted';
      if (lastRejection === 'muted') lastRejection = null;
    } else if (event === 'ota') {
      lastBootAt = Date.now();
      lastRejection = null;
    } else if (event === 'upgraded' || event === 'mute-notice') {
      lastAuthAt = Date.now();
      lastRejection = event === 'mute-notice' ? 'muted' : null;
    } else if (event === 'upgrade-rejected') {
      const reason = detail.reason;
      if (reason === 'muted' || reason === 'busy') lastAuthAt = Date.now();
      if (['device','wifi-mismatch','muted','busy','protocol','configuration'].includes(reason)) {
        lastRejection = reason;
      }
    } else if (event === 'boot-rejected') {
      lastRejection = 'device';
    } else if (event === 'pair-failed' || event === 'unexpected-board-or-version') {
      lastRejection = 'configuration';
    } else if (event === 'worker-failed') {
      lastRejection = 'worker';
    }
  }

  function status() {
    const current = active?.voice.status();
    return {network, host, port, paired:profile.paired, muted, connected:!!current?.connected,
      phase:muted ? 'muted' : current?.phase ?? 'waiting', wifi:current?.wifi ?? 'waiting',
      lastBootAt, lastAuthAt, lastRejection};
  }
  function control(action) {
    if (action === 'mute') muted = true;
    active?.voice.control(action);
    return status();
  }
  function setup() {
    return active?.voice.otaUrl;
  }
  function drop(state) {
    const previous = active;
    active = undefined;
    network = state;
    previous?.voice.close();
  }

  async function reconcile() {
    const result = await resolve(profile);
    if (signal.aborted) return;
    // A missed DNS response must not kill live speech on an unchanged
    // interface. A removed IP or explicit mismatch is handled immediately.
    if (active && result.retryIps?.includes(active.ip) && ++active.misses <= 2) return;
    if (result.network !== 'ready') return drop(result.network);
    if (active) active.misses = 0;
    if (active?.ip === result.ip && !active.voice.signal.aborted) return;
    drop('binding');
    const next = {ip:result.ip, misses:0};
    try {
      // Start closed. A concurrent mute while listen() is pending must win.
      next.voice = await bind({host:result.ip, mode:'codex', wifi:true, station:profile, muted:true,
        launch, report:(...args) => { if (active === next) observe(...args); }});
    } catch (e) {
      if (!signal.aborted) network = e.code === 'EADDRINUSE' ? 'port-busy' : 'error';
      return;
    }
    if (signal.aborted) return next.voice.close();
    if (next.voice.signal.aborted) return drop('error');
    active = next;
    network = 'ready';
    next.voice.signal.addEventListener('abort', () => {
      if (active === next) drop('error');
    }, {once:true});
    if (!muted) next.voice.control('unmute');
  }
  function refresh() {
    if (signal.aborted) return Promise.resolve();
    return pending ??= reconcile().catch(() => {
      if (!signal.aborted) drop('error');
    }).finally(() => { pending = undefined; });
  }
  function close() {
    if (signal.aborted) return;
    stop.abort();
    clearInterval(timer);
    drop('offline');
  }
  const service = {status, setup, signal, control, close, refresh};
  const panelUrl = await startPanel(service, {port:panelPort, station:true});
  timer = setInterval(refresh, pollMs);
  // Keep loopback responsive even if DNS is still unavailable at login.
  void refresh();
  return {...service, panelUrl};
}

function parseConfig(argv) {
  const {values} = parseArgs({args:argv, options:{
    host:{type:'string'}, interface:{type:'string', default:'en0'},
    port:{type:'string', default:'60908'}, 'panel-port':{type:'string', default:'60907'}
  }});
  const host = values.host ?? execFileSync('/usr/sbin/scutil', ['--get', 'LocalHostName'],
    {encoding:'utf8', timeout:3000, stdio:['ignore','pipe','ignore']}).trim() + '.local';
  const config = {host:host.toLowerCase(), port:Number(values.port),
    panelPort:Number(values['panel-port']), device:values.interface};
  validateAddress(config);
  return config;
}

async function main([channel, command, ...args]) {
  const voiceCheck = command === 'validate' && args.length === 1 && args[0] === '--voice';
  if (channel !== '--candidate' || !['init','check','run','validate'].includes(command) ||
      (args.length && !voiceCheck && !['check','init'].includes(command))) {
    throw Error('usage');
  }
  if (command === 'init' || command === 'check') {
    const config = parseConfig(args);
    if (command === 'check') {
      const {network} = await resolveHost(config);
      console.log('本机地址检查', network);
      if (network !== 'ready') process.exitCode = 1;
      return;
    }
    initProfile(config);
    console.log('已创建私有配对文件。启动服务后请打开 http://127.0.0.1:' + config.panelPort + '/');
    return;
  }
  const profile = loadProfile();
  if (command === 'validate') {
    const panel = createServer(socket => socket.destroy());
    panel.listen(profile.panelPort, '127.0.0.1');
    await once(panel, 'listening');
    panel.close();
    if (voiceCheck) checkVoice('codex');
    return;
  }
  const service = await startStation({profile});
  process.once('SIGINT', service.close);
  process.once('SIGTERM', service.close);
  console.log('小智服务已启动，默认闭麦。控制页', service.panelUrl);
}

if (import.meta.main) {
  main(process.argv.slice(2)).catch(error => {
    const message = error.message === 'usage' ?
      '用法：node tools/voice/xiaozhi-service.mjs --candidate check|init [--host 主机名] [--interface en0] [--port 60908] [--panel-port 60907] 或 --candidate run|validate [--voice]' :
      error.code === 'EEXIST' ? '已有配对文件，未覆盖。' :
      error.code === 'EADDRINUSE' ? '控制端口已被占用，请检查服务是否已在运行。' :
      '服务检查失败，请核对参数、主机名和私有目录权限，首次使用请先执行 init。';
    console.error(message);
    process.exitCode = 1;
  });
}

// Temporary trusted-LAN adapter for the ESP32 POC. No workbench startup or installation.
import {spawn, spawnSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {parseTransport, startEndpoint} from './xiaozhi-probe.mjs';
import {startPanel} from './xiaozhi-panel.mjs';
import {openUsb} from './xiaozhi-usb.mjs';

const runtime = '/Applications/OpenNova.app/Contents/Resources/runtime';
const python = runtime + '/bin/python3.11';
const args = ['-I', '-B', fileURLToPath(new URL('./xiaozhi_voice.py', import.meta.url))];
function workerEnv() {
  const env = {OPENNOVA_VAD_MODEL:runtime + '/models/silero_vad.onnx'};
  for (const key of ['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', 'OPENNOVA_SECRETS_FILE',
    'DOUBAO_ASR_API_KEY', 'DOUBAO_TTS_API_KEY']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export function checkVoice(mode) {
  const check = spawnSync(python, [...args, 'check', mode], {env:workerEnv(), timeout:15000});
  if (check.status !== 0) throw Error('启动检查失败，请核对正式版运行环境、libopus、语音配置及 Codex CLI');
}

function worker(frameMs, mode) {
  return spawn(python, [...args, String(frameMs), mode], {
    env:workerEnv(), stdio:['pipe', 'pipe', 'ignore'], detached:true
  });
}

export async function startVoice({host, resumeUrl, mode, usb, wifi, station, muted = false, report = () => {}, launch = worker}) {
  if (!['echo', 'echo-first', 'codex'].includes(mode)) throw Error('请明确选择联调模式');
  let current, idlePhase = 'waiting';
  function onConnect(ws) {
    if (!usb) idlePhase = 'standby';
    // Include sockets still waiting for hello/listen, even if unmuted immediately.
    const connection = current = {phase:'connecting', finish};
    function finish(reason) {
      if (ws.readyState !== ws.OPEN) return;
      connection.phase = 'closing';
      connection.cancel?.();
      ws.close(1000);
      const timeout = setTimeout(() => ws.terminate(), 1000);
      ws.once('close', () => clearTimeout(timeout));
      report(reason);
    }
    ws.once('close', () => {
      if (current === connection) current = undefined;
    });
  }
  function control(action) {
    if (action === 'mute') {
      muted = true;
      current?.finish('ended');
      report('muted');
    } else if (action === 'unmute') {
      endpoint.dismissNotice();
      muted = false;
      report('unmuted');
    } else if (action === 'end') {
      current?.finish('ended');
    } else throw Error('未知操作');
    return status();
  }
  function status() {
    const phase = muted ? 'muted' : current?.phase ?? idlePhase;
    // Keep the test result visible even while mute blocks voice sessions.
    return {phase, expiresAt:endpoint.expiresAt, ...(station ? {connected:!!current, muted} : {}), ...(usb ? {usb:true} : {}), ...(wifi ? {wifi:idlePhase} : {})};
  }
  function onListen(ws, {session, frameMs, realtime}) {
    const connection = current;
    connection.phase = 'listening';
    const child = launch(frameMs, mode);
    const output = createInterface({input:child.stdout});
    let idle, followUp = false, failures = 0;
    function arm(ms, reason = 'timeout') {
      clearTimeout(idle);
      idle = setTimeout(() => connection.finish(reason), ms);
    }
    function awaitSpeech() {
      arm(mode === 'codex' ? (followUp ? 8000 : 15000) : 35000, 'silence');
    }
    awaitSpeech();
    let receiving = true, playing = false, pendingAborts = 0;
    function input(line) {
      if (child.stdin.destroyed || child.stdin.writableLength > 65536) return ws.terminate();
      child.stdin.write(line + '\n');
    }
    function send(state, text) {
      ws.send(JSON.stringify({type:'tts', session_id:session, state, text}));
    }
    connection.cancel = () => {
      clearTimeout(idle);
      receiving = false;
      if (playing) send('stop');
      child.stdin.end(); // EOF cancels ASR, model generation and paced playback.
    };
    function resumeRealtime() {
      // 1.9.4 keeps the audio processor on in realtime mode and omits listen/start.
      if (realtime && !pendingAborts && !receiving) {
        receiving = true;
        input('start');
      }
    }
    child.stdin.on('error', () => ws.terminate());
    child.on('error', () => ws.terminate());
    child.on('close', code => {
      if (code && current === connection && ws.readyState === ws.OPEN) report('worker-failed');
      if (ws.readyState === ws.OPEN) ws.terminate();
    });
    ws.once('close', () => {
      clearTimeout(idle);
      if (!child.stdin.writableEnded) child.stdin.end();
      report('disconnected');
    });
    ws.on('message', (raw, binary) => {
      if (ws.readyState !== ws.OPEN) return;
      if (binary) {
        if (receiving) input('+' + raw.toString('base64'));
        return;
      }
      let msg;
      try { msg = JSON.parse(raw.toString()); }
      catch { return ws.terminate(); }
      if (msg?.session_id !== session) return;
      if (msg.type === 'abort') {
        receiving = false;
        pendingAborts++;
        if (msg.reason === 'wake_word_detected') report('wake-interrupt');
        input('abort');
      }
      if (msg.type === 'listen' && ['start', 'stop'].includes(msg.state)) {
        receiving = msg.state === 'start';
        realtime = receiving && msg.mode === 'realtime';
        input(msg.state);
      }
    });
    output.on('line', line => {
      if (ws.readyState !== ws.OPEN) return;
      if (ws.bufferedAmount > 65536) return ws.terminate();
      let event, value;
      try { [event, value] = JSON.parse(line); }
      catch { return ws.terminate(); }
      // Worker replies are FIFO. Discard even already-buffered output from the
      // moment a valid abort arrives, through its matching acknowledgement.
      if (event === 'aborted') {
        if (!pendingAborts) return;
        pendingAborts--;
        resumeRealtime();
      } else if (pendingAborts && event !== 'stop') return;
      if (event === 'control') {
        if (playing && (value === 'mute' || value === 'end')) control(value);
        return;
      }
      if (event === 'packet') {
        if (playing) {
          connection.phase = 'playing';
          ws.send(Buffer.from(value, 'base64'));
        }
        return;
      }
      if (event === 'status') return playing && send('sentence_start', value);
      if (event === 'start') {
        if (playing) return;
        playing = true;
        receiving = false;
        connection.phase = 'thinking';
        arm(100000);
        send('start');
      } else if (event === 'stop') {
        if (!playing) return;
        if (failures >= 2) return connection.finish('retry-limit');
        playing = false;
        send('stop');
        followUp = true;
        connection.phase = 'resuming';
        awaitSpeech();
        resumeRealtime();
      } else if (event === 'listening') {
        receiving = true;
        connection.phase = 'listening';
        awaitSpeech();
      } else if (event === 'speech') {
        arm(25000);
      } else if (event === 'asr-failed') {
        failures++;
      } else if (event === 'asr-ms') {
        failures = 0;
      } else if (event === 'echoed' && mode === 'echo-first') {
        mode = 'codex';
      } else if (event === 'empty') {
        return connection.finish('empty');
      }
      if (event.endsWith('-ms')) idle.refresh();
      report(event, Number.isInteger(value) ? value : undefined);
    });
    input('start');
  }
  const endpoint = await startEndpoint({host, resumeUrl, onListen, onConnect, usb, wifi, station, isMuted:() => muted,
    report:(event, ...args) => {
      // An OTA POST alone is not proof that the board returned its credential.
      if (event === 'ota' && (!current || wifi)) idlePhase = 'configured';
      if (event === 'mute-notice') idlePhase = 'standby';
      if (event === 'usb-restart') idlePhase = 'waiting';
      if (event === 'usb-confirmed') idlePhase = 'standby';
      if (event === 'usb-timeout') idlePhase = 'usb-timeout';
      if (event === 'upgrade-rejected' && !current) {
        const {reason} = args[0];
        if (reason === 'missing-token' || reason === 'token-mismatch') idlePhase = reason;
        if (wifi && reason === 'wifi-mismatch') idlePhase = reason;
        if (!usb && reason === 'muted') idlePhase = 'standby';
      }
      report(event, ...args);
    }});
  return {...endpoint, status, control};
}

if (import.meta.main) {
  const [channel, host, option, ...extra] = process.argv.slice(2);
  if (channel !== '--candidate' || !host || !['--echo', '--echo-first', '--codex'].includes(option)) {
    throw Error('用法：node tools/voice/xiaozhi-voice.mjs --candidate <私网 IPv4> --echo|--echo-first|--codex [--wifi | --usb <串口>]');
  }
  const {wifi, port} = parseTransport(extra);
  const mode = option.slice(2);
  checkVoice(mode);
  const report = (event, value) => console.log(new Date().toLocaleTimeString('zh-CN'), event, value ?? '');
  const usb = port ? await openUsb(python, port, report) : undefined;
  const service = await startVoice({host, mode, usb, wifi, muted:true, resumeUrl:process.env.OPENNOVA_M0_RESUME, report})
    .catch(error => { usb?.close(); throw error; });
  const panel = await startPanel(service).catch(error => { service.close(); throw error; });
  if (!process.env.OPENNOVA_M0_RESUME) console.log('临时配置地址', service.otaUrl);
  console.log('小智联调已就绪，模式', mode, '，仅在可信局域网有效，60 分钟后关闭。');
  if (usb) console.log('USB 认证已启用，请保持插线。拔线后服务关闭。');
  if (wifi) console.log('Wi-Fi 临时地址认证。可在闭麦时按对话键验证。请勿记录或分享板载串口日志。');
  console.log('启动时已闭麦。请在 Mac 上打开控制页，点「解除闭麦」后再唤醒。', panel);
  console.log('停止测试不会改动设备保存的配置。');
  if (process.stdin.isTTY) {
    console.log('操作 /mute 闭麦 · /unmute 解除闭麦 · /end 结束对话 · /status 查看状态 · /quit 退出');
    const terminal = createInterface({input:process.stdin, terminal:false});
    terminal.on('line', line => {
      const command = line.trim();
      if (command === '/quit') return service.close();
      if (command === '/status') console.log(service.status().phase);
      if (['/mute', '/unmute', '/end'].includes(command)) service.control(command.slice(1));
    });
    service.signal.addEventListener('abort', () => terminal.close(), {once:true});
  }
  process.once('SIGINT', service.close);
  process.once('SIGTERM', service.close);
}

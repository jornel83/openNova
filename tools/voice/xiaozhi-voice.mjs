// Temporary trusted-LAN adapter for the ESP32 POC. No workbench startup or installation.
import {spawn, spawnSync} from 'node:child_process';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {startEndpoint} from './xiaozhi-probe.mjs';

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

function worker(frameMs, mode) {
  return spawn(python, [...args, String(frameMs), mode], {
    env:workerEnv(), stdio:['pipe', 'pipe', 'ignore'], detached:true
  });
}

export function startVoice({host, resumeUrl, mode, report = () => {}, launch = worker}) {
  if (!['echo', 'echo-first', 'codex'].includes(mode)) throw Error('请明确选择联调模式');
  function onListen(ws, {session, frameMs, realtime}) {
    const child = launch(frameMs, mode);
    const output = createInterface({input:child.stdout});
    let idle;
    function arm(ms = 35000) {
      clearTimeout(idle);
      idle = setTimeout(() => ws.terminate(), ms);
    }
    arm();
    let receiving = true, playing = false, pendingAborts = 0;
    function input(line) {
      if (child.stdin.destroyed || child.stdin.writableLength > 65536) return ws.terminate();
      child.stdin.write(line + '\n');
    }
    function send(state, text) {
      ws.send(JSON.stringify({type:'tts', session_id:session, state, text}));
    }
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
      if (code) report('worker-failed');
      if (ws.readyState === ws.OPEN) ws.terminate();
    });
    ws.once('close', () => {
      clearTimeout(idle);
      child.stdin.end(); // EOF cancels ASR, model generation and paced playback.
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
      if (event === 'packet') return playing && ws.send(Buffer.from(value, 'base64'));
      if (event === 'status') return playing && send('sentence_start', value);
      if (event === 'start') {
        if (playing) return;
        playing = true;
        receiving = false;
        arm(100000);
        send('start');
      } else if (event === 'stop') {
        if (!playing) return;
        playing = false;
        send('stop');
        arm();
        resumeRealtime();
      } else if (event === 'listening') {
        receiving = true;
        arm();
      } else if (event === 'echoed' && mode === 'echo-first') {
        mode = 'codex';
      } else if (event === 'empty') {
        ws.close(1000);
      }
      if (event === 'speech' || event.endsWith('-ms')) idle.refresh();
      report(event, Number.isInteger(value) ? value : undefined);
    });
    input('start');
  }
  return startEndpoint({host, resumeUrl, report, onListen});
}

if (import.meta.main) {
  const [channel, host, option, ...extra] = process.argv.slice(2);
  if (channel !== '--candidate' || !host || !['--echo', '--echo-first', '--codex'].includes(option) || extra.length) {
    throw Error('用法：node tools/voice/xiaozhi-voice.mjs --candidate <私网 IPv4> --echo|--echo-first|--codex');
  }
  const mode = option.slice(2);
  const check = spawnSync(python, [...args, 'check', mode], {env:workerEnv(), timeout:15000});
  if (check.status !== 0) throw Error('启动检查失败，请核对正式版运行环境、libopus、语音配置及 Codex CLI');
  const service = await startVoice({host, mode, resumeUrl:process.env.OPENNOVA_M0_RESUME,
    report:(event, value) => console.log(new Date().toLocaleTimeString('zh-CN'), event, value ?? '')});
  if (!process.env.OPENNOVA_M0_RESUME) console.log('临时配置地址', service.otaUrl);
  console.log('小智联调已就绪，模式', mode, '，仅在可信局域网有效，60 分钟后关闭。');
  console.log('停止测试不会改动设备保存的配置。');
  process.once('SIGINT', service.close);
  process.once('SIGTERM', service.close);
}

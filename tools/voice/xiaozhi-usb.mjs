import {spawn} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const reader = fileURLToPath(new URL('./xiaozhi_usb.py', import.meta.url));

export function openUsb(python, path, report) {
  if (!/^\/dev\/cu\.usbserial-[a-zA-Z0-9_-]+$/.test(path)) throw Error('请选择小智的 USB 串口');
  return new Promise((resolve, reject) => {
    const usb = new EventEmitter();
    const child = spawn(python, ['-I', '-B', '-u', reader, path], {
      env:{PATH:process.env.PATH}, stdio:['pipe', 'pipe', 'ignore']
    });
    const lines = createInterface({input:child.stdout});
    const timer = setTimeout(close, 5000);
    let ready = false;
    function close() {
      if (usb.closed) return;
      usb.closed = true;
      clearTimeout(timer);
      child.stdin.end();
      if (!ready) reject(Error('无法独占读取 USB 串口，请检查插线和串口占用'));
      else usb.emit('disconnect');
    }
    usb.close = close;
    child.on('error', close);
    child.stdin.on('error', close);
    lines.on('close', close);
    lines.on('line', line => {
      if (usb.closed) return;
      if (!ready && line === 'ready') {
        ready = true;
        clearTimeout(timer);
        resolve(usb);
      } else if (ready && line.startsWith('session ')) {
        usb.emit('session', line.slice(8));
      } else if (ready && line === 'restart') {
        usb.emit('restart');
      } else if (ready && line === 'idle') {
        report('usb-idle');
      }
    });
  });
}

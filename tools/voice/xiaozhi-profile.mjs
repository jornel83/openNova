// Private state for a single paired board. The existing M0 tools never load it.
import {createHmac, randomBytes, timingSafeEqual} from 'node:crypto';
import {closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {isIPv4} from 'node:net';
import {join} from 'node:path';

export const stateDir = join(homedir(), 'Library', 'Application Support', 'OpenNova Xiaozhi Candidate');
export const isLan = ip => isIPv4(ip) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);

function check(value, message = '小智配对文件无效，请先检查文件及其权限') {
  if (!value) throw Error(message);
}

export function validateAddress({host, port, panelPort, device}) {
  const labels = typeof host === 'string' ? host.split('.') : [];
  check(isLan(host) || (labels.length >= 2 && host.length <= 128 &&
    labels.every(s => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)) &&
    /[a-z]/.test(labels.at(-1)) && !host.endsWith('.localhost') &&
    new URL('http://' + host).hostname === host), '请使用局域网主机名或已保留的私网 IPv4');
  check([port, panelPort].every(n => Number.isInteger(n) && n >= 1024 && n <= 65535) &&
    port !== panelPort, '设备端口和本机控制端口须不同，范围为 1024 到 65535');
  check(typeof device === 'string' && /^en\d{1,3}$/.test(device), '请指定 Mac 的物理网络接口，如 en0');
}

function checkDirectory(dir) {
  const info = lstatSync(dir);
  check(info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077),
    '小智配置目录须为本人私有目录（权限 0700）');
}

function readState(dir) {
  checkDirectory(dir);
  const fd = openSync(join(dir, 'pair.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    check(info.isFile() && info.uid === process.getuid() && info.nlink === 1 &&
      !(info.mode & 0o077) && info.size > 0 && info.size < 4096);
    const data = JSON.parse(readFileSync(fd, 'utf8'));
    check(data?.version === 1 && typeof data.seed === 'string' &&
      Buffer.from(data.seed, 'base64url').length === 32 &&
      Buffer.from(data.seed, 'base64url').toString('base64url') === data.seed &&
      (data.peer === null || (typeof data.peer === 'string' && /^[a-f0-9]{64}$/.test(data.peer))));
    validateAddress(data);
    return data;
  } catch {
    // JSON.parse errors can contain fragments of the input.
    throw Error('小智配对文件无效或权限不安全，未覆盖原文件');
  } finally {
    closeSync(fd);
  }
}

function writeState(dir, data, create) {
  const file = join(dir, 'pair.json');
  const tmp = join(dir, '.pair-' + randomBytes(12).toString('hex'));
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, JSON.stringify(data) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (create) linkSync(tmp, file); // Never overwrite an existing pairing on init.
    else renameSync(tmp, file);
  } finally {
    try { unlinkSync(tmp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
}

export function initProfile({host, port = 60908, panelPort = 60907, device = 'en0'}, dir = stateDir) {
  const config = {host, port, panelPort, device};
  validateAddress(config);
  mkdirSync(dir, {recursive:true, mode:0o700});
  checkDirectory(dir);
  writeState(dir, {version:1, ...config, seed:randomBytes(32).toString('base64url'), peer:null}, true);
  return config;
}

export function loadProfile(dir = stateDir) {
  const data = readState(dir);
  const {host, port, panelPort, device} = data;
  // Separate the two bearer paths and the persisted device fingerprint. No
  // raw network identifiers or speech are stored. Neither path is logged.
  const digest = value => createHmac('sha256', Buffer.from(data.seed, 'base64url')).update(value).digest();
  const key = purpose => digest(purpose).subarray(0, 16).toString('base64url');
  const accepts = id => data.peer !== null && timingSafeEqual(Buffer.from(data.peer, 'hex'), digest('peer:' + id));
  return Object.freeze({
    host, port, panelPort, device, accepts,
    get paired() { return data.peer !== null; },
    otaPath:'/m0/' + key('ota'), wsPath:'/' + key('ws'),
    pair(id) {
      if (data.peer !== null) return accepts(id);
      // The fixed loopback control listener serializes service instances.
      const previous = readState(dir);
      check(previous.seed === data.seed && previous.peer === null);
      const peer = digest('peer:' + id).toString('hex');
      writeState(dir, {...data, peer}, false);
      data.peer = peer;
      return true;
    }
  });
}

'use strict';

// 这个桌面客户端连的是哪台 bridge 服务端，以及在那台服务端上登记的设备令牌。纯逻辑，不 require electron。
//
// 三种服务端（client.json 的 server.kind）：
//   remote   —— 别处的服务端（VPS 等）：壳只连接，不管它的生死；登录走网页自己的登录页。
//   attach   —— 这台电脑上已有、由它自己托管的 bridge 工程（计划任务 / Windows 托管脚本）：壳只连不杀，
//              配置读 <root>\config.json（端口、令牌、工作空间）。原「附着形态」。
//   managed  —— 本安装包自带的服务端组件（安装时勾了「同时在本机装服务端」）：壳负责拉起与守护，
//              配置在 <客户端数据>\data\config.json。原「成为服务端」。
// 老安装的 role.json（attachRoot / role:server / client）在没有 server 字段时自动换算，不用重装。

const fs = require('node:fs');
const path = require('node:path');

const KINDS = new Set(['remote', 'attach', 'managed']);

function loadJson(file, fallback = {}) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch { return fallback; }
}

/** 规范化一个服务器地址：只要 origin；http 只许本机 / 局域网（明文令牌别走公网）。返回 '' = 不合法。 */
function normalizeOrigin(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return ''; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
  if (u.username || u.password) return '';
  if (u.protocol === 'http:' && !isPrivateHost(u.hostname)) return '';
  return u.origin;
}

function isLoopbackHost(host) {
  const h = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function isPrivateHost(host) {
  const h = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (isLoopbackHost(h) || h.endsWith('.local') || h.endsWith('.localhost')) return true;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/**
 * 解析出当前的服务端。
 * @returns {{kind:''|'remote'|'attach'|'managed', origin:string, local:boolean, root:string, configPath:string, migratedFrom?:string}}
 */
function resolve({ clientHome, installRoot, env = process.env }) {
  const clientCfg = loadJson(path.join(clientHome, 'config', 'client.json'), {});
  let s = clientCfg.server && typeof clientCfg.server === 'object' ? clientCfg.server : null;
  let migratedFrom = '';
  if (!s || !KINDS.has(s.kind)) {
    const role = loadJson(path.join(clientHome, 'config', 'role.json'), {});
    if (role.attachRoot) { s = { kind: 'attach', root: String(role.attachRoot) }; migratedFrom = 'role.attachRoot'; }
    else if (role.role === 'server') { s = { kind: 'managed' }; migratedFrom = 'role.server'; }
    else s = null;
  }
  if (!s) return { kind: '', origin: '', local: false, root: '', configPath: '' };
  if (s.kind === 'remote') {
    const origin = normalizeOrigin(env.BRIDGE_SERVER_ORIGIN || s.origin);
    return { kind: origin ? 'remote' : '', origin, local: false, root: '', configPath: '', ...(migratedFrom ? { migratedFrom } : {}) };
  }
  const root = s.kind === 'attach' ? path.resolve(String(s.root || '')) : path.join(clientHome, 'data');
  const configPath = path.join(root, 'config.json');
  const cfg = loadJson(configPath, {});
  const port = Number(env.BRIDGE_SERVER_PORT || cfg.port || 8787);
  return {
    kind: s.kind,
    origin: `http://127.0.0.1:${port}`,
    local: true,
    root,
    configPath,
    programRoot: s.kind === 'attach' ? root : path.join(installRoot, 'app'),
    ...(migratedFrom ? { migratedFrom } : {}),
  };
}

/** 本安装包带没带服务端组件（安装时勾了「同时在本机装服务端」：带便携 runtime\node.exe 或服务端完整包清单）。 */
function hasServerComponent(installRoot) {
  return fs.existsSync(path.join(installRoot, 'app', 'src', 'server.mjs'))
    && (fs.existsSync(path.join(installRoot, 'runtime', 'node.exe'))
      || fs.existsSync(path.join(installRoot, 'app', 'package.json')));
}

// ── 设备令牌：按服务器 origin 各存一份，加密由调用方注入（Electron 的 safeStorage）────────────

function deviceFile(clientHome) { return path.join(clientHome, 'config', 'device.json'); }

// 系统密钥服务暂时不可用时仍可登记，但本次进程退出即失效。不同安装和服务端各自隔离。
const volatileDevices = new Map();
const deviceKey = (home, origin) => JSON.stringify([deviceFile(home), origin]);

function deviceCodec(storage) {
  function available() {
    return storage.isEncryptionAvailable() && storage.getSelectedStorageBackend?.() !== 'basic_text';
  }
  return {
    encrypt: text => available() ? storage.encryptString(text) : null,
    decrypt: buf => available() ? storage.decryptString(buf) : null,
  };
}

function seal(token, encrypt) {
  try {
    const bytes = encrypt?.(token);
    if (Buffer.isBuffer(bytes) && bytes.length && !bytes.equals(Buffer.from(token, 'utf8'))) {
      return bytes.toString('base64');
    }
  } catch { /* 不把系统异常或凭据写入日志 */ }
  return null;
}

function saveDevices(file, all) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// 旧版在系统加密不可用时也可能标记 enc。只迁移已知的 32 字节设备令牌格式，
// 不能因暂时解不开就把其他密文当作字符串，或抹掉仍可恢复的加密记录。
function migrateDevices(clientHome, encrypt) {
  const file = deviceFile(clientHome);
  const all = loadJson(file, {});
  let changed = false;
  for (const [origin, rec] of Object.entries(all || {})) {
    if (!rec?.deviceId || typeof rec.token !== 'string' || !rec.token) continue;
    let token = rec.token;
    if (rec.enc) {
      const bytes = Buffer.from(token, 'base64');
      token = bytes.toString('utf8');
      if (bytes.length !== 43 || !/^[A-Za-z0-9_-]{43}$/.test(token)
          || Buffer.from(token, 'base64url').toString('base64url') !== token) continue;
    }
    const stored = seal(token, encrypt);
    if (stored) all[origin] = { ...rec, token: stored, enc: true };
    else {
      volatileDevices.set(deviceKey(clientHome, origin), { deviceId: rec.deviceId, owner: rec.owner, name: rec.name, token });
      delete all[origin];
    }
    changed = true;
  }
  if (changed) saveDevices(file, all);
}

/** 读本 origin 的设备记录：{ deviceId, owner, name, token }，没有返回 null。 */
function readDevice(clientHome, origin, decrypt) {
  const current = volatileDevices.get(deviceKey(clientHome, origin));
  if (current) return { ...current };
  const all = loadJson(deviceFile(clientHome), {});
  const rec = all && all[origin];
  if (!rec || !rec.deviceId || !rec.token) return null;
  let token = '';
  try { if (rec.enc) token = decrypt(Buffer.from(rec.token, 'base64')); } catch { return null; }
  return token ? { deviceId: String(rec.deviceId), owner: String(rec.owner || ''), name: String(rec.name || ''), token } : null;
}

/** 只读本 origin 的设备 id，不解密令牌（preload 的同步 connection:sync 用）。没有记录 / 记录不全回 ''。 */
function readDeviceId(clientHome, origin) {
  const current = volatileDevices.get(deviceKey(clientHome, origin));
  if (current) return current.deviceId;
  const all = loadJson(deviceFile(clientHome), {});
  const rec = all && all[origin];
  return rec && rec.deviceId && rec.token ? String(rec.deviceId) : '';
}

function writeDevice(clientHome, origin, { deviceId, owner, name, token }, encrypt, onSaveError) {
  const file = deviceFile(clientHome);
  const all = loadJson(file, {});
  const key = deviceKey(clientHome, origin);
  const stored = seal(token, encrypt);
  // 重新登记已在服务端使旧令牌失效。即使磁盘暂时不可写也必须切到新的记录。
  volatileDevices.set(key, { deviceId, owner, name, token });
  try {
    if (stored) {
      all[origin] = { deviceId, owner, name, token: stored, enc: true, savedAt: new Date().toISOString() };
      saveDevices(file, all);
      volatileDevices.delete(key);
      return true;
    }
    if (all[origin]) {
      delete all[origin];
      saveDevices(file, all);
    }
  } catch {
    onSaveError?.();
  }
  return false;
}

function forgetDevice(clientHome, origin) {
  const forgotten = volatileDevices.delete(deviceKey(clientHome, origin));
  const file = deviceFile(clientHome);
  const all = loadJson(file, {});
  if (!all[origin]) return forgotten;
  delete all[origin];
  saveDevices(file, all);
  return true;
}

module.exports = {
  KINDS, normalizeOrigin, isLoopbackHost, isPrivateHost, resolve, hasServerComponent,
  readDevice, readDeviceId, writeDevice, forgetDevice, loadJson, deviceCodec, migrateDevices,
};

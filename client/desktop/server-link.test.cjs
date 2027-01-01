'use strict';

// 连哪台服务端：地址规范化、老 role.json 的换算、设备令牌按 origin 存取。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const link = require('./server-link.cjs');

const tmpHome = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-link-'));
  fs.mkdirSync(path.join(home, 'config'), { recursive: true });
  fs.mkdirSync(path.join(home, 'data'), { recursive: true });
  return home;
};
const writeJson = (file, obj) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj)); };

const origin = 'https://device.example';
const device = { deviceId: 'd-example', owner: 'admin', name: 'PC', token: 'sample-only' };
const wrap = s => Buffer.from('wrapped:' + s);
const unwrap = b => b.toString().slice(8);
const devicePath = home => path.join(home, 'config', 'device.json');

test('设备登记：系统存储不可用、弱后端、异常和原样返回都只驻留内存', t => {
  for (const encrypt of [
    link.deviceCodec({ isEncryptionAvailable: () => false }).encrypt,
    link.deviceCodec({ isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'basic_text', encryptString: wrap }).encrypt,
    () => { throw new Error('unavailable'); }, s => Buffer.from(s), () => Buffer.alloc(0), undefined,
  ]) {
    const home = tmpHome();
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    assert.equal(link.writeDevice(home, origin, device, encrypt), false);
    assert.equal(fs.existsSync(devicePath(home)), false);
    assert.deepEqual(link.readDevice(home, origin), device);
    assert.equal(link.readDeviceId(home, origin), device.deviceId);
    assert.equal(link.readDevice(home, origin + ':123'), null);
    assert.equal(link.readDevice(home + '-other', origin), null);
    assert.equal(link.forgetDevice(home, origin), true);
    assert.equal(link.readDevice(home, origin), null);
  }
});

test('重新登记覆盖过期记录，系统密钥恢复后可安全保存，其他服务端不变', t => {
  const home = tmpHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const other = 'https://other.example';
  const codec = link.deviceCodec({ isEncryptionAvailable: () => true, encryptString: wrap, decryptString: unwrap });
  link.writeDevice(home, other, device, codec.encrypt);
  link.writeDevice(home, origin, device, codec.encrypt);
  const fresh = { ...device, token: 'fresh' };
  assert.equal(link.writeDevice(home, origin, fresh, null), false);
  assert.deepEqual(Object.keys(link.loadJson(devicePath(home))), [other]);
  assert.deepEqual(link.readDevice(home, other, codec.decrypt), device);
  assert.deepEqual(link.readDevice(home, origin, codec.decrypt), fresh);
  assert.equal(link.writeDevice(home, origin, device, codec.encrypt), true);
  assert.deepEqual(link.readDevice(home, origin, codec.decrypt), device);
  assert.equal(link.readDevice(home, origin, link.deviceCodec({ isEncryptionAvailable: () => false }).decrypt), null);
});

test('无法替换旧文件时新登记仍生效，报告磁盘错误', t => {
  const home = tmpHome();
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  link.writeDevice(home, origin, device, wrap);
  fs.mkdirSync(devicePath(home) + '.tmp');
  let warnings = 0;
  for (const encrypt of [null, wrap]) {
    const fresh = { ...device, token: 'new-' + warnings };
    assert.equal(link.writeDevice(home, origin, fresh, encrypt, () => warnings++), false);
    assert.deepEqual(link.readDevice(home, origin, unwrap), fresh);
  }
  assert.equal(warnings, 2);
  fs.rmdirSync(devicePath(home) + '.tmp');
  link.forgetDevice(home, origin);
});

test('迁移旧记录：明文和曾被标为加密的原始字节，保留其他密文，重复启动不重写', t => {
  for (const encrypt of [wrap, null]) {
    const home = tmpHome();
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const file = devicePath(home);
    const second = 'https://second.example';
    const legacy = Buffer.alloc(32, 5).toString('base64url');
    const opaque = { ...device, token: Buffer.alloc(70, 3).toString('base64'), enc: true };
    writeJson(file, { [origin]: { ...device, enc: false }, [second]: { ...device, token: Buffer.from(legacy).toString('base64'), enc: true }, opaque });
    link.migrateDevices(home, encrypt);
    const snapshot = link.loadJson(file);
    assert.deepEqual(snapshot.opaque, opaque);
    assert.equal(Object.keys(snapshot).length, encrypt ? 3 : 1);
    assert.equal(link.readDevice(home, origin, unwrap).token, device.token);
    assert.equal(link.readDevice(home, second, unwrap).token, legacy);
    link.migrateDevices(home, encrypt);
    assert.deepEqual(link.loadJson(file), snapshot);
    link.forgetDevice(home, origin);
    link.forgetDevice(home, second);
  }
});

test('地址：只留 origin；公网必须 https，本机 / 局域网可以 http', () => {
  assert.equal(link.normalizeOrigin('https://bridge.example.com/app?x=1'), 'https://bridge.example.com');
  assert.equal(link.normalizeOrigin(' http://127.0.0.1:8787/ '), 'http://127.0.0.1:8787');
  assert.equal(link.normalizeOrigin('http://192.168.1.20:8787'), 'http://192.168.1.20:8787');
  assert.equal(link.normalizeOrigin('http://100.88.1.2'), 'http://100.88.1.2');   // Tailscale 等 CGNAT 段
  assert.equal(link.normalizeOrigin('http://bridge.example.com'), '');
  assert.equal(link.normalizeOrigin('https://user:pw@bridge.example.com'), '');
  assert.equal(link.normalizeOrigin('ftp://x'), '');
  assert.equal(link.normalizeOrigin('not a url'), '');
});

test('没配过：kind 为空；client.json 的 server 优先于老 role.json', () => {
  const home = tmpHome();
  assert.equal(link.resolve({ clientHome: home, installRoot: home }).kind, '');
  writeJson(path.join(home, 'config', 'role.json'), { role: 'server' });
  writeJson(path.join(home, 'data', 'config.json'), { port: 8800, token: 't' });
  const m = link.resolve({ clientHome: home, installRoot: home, env: {} });
  assert.equal(m.kind, 'managed');
  assert.equal(m.origin, 'http://127.0.0.1:8800');
  assert.equal(m.local, true);
  assert.equal(m.migratedFrom, 'role.server');
  writeJson(path.join(home, 'config', 'client.json'), { server: { kind: 'remote', origin: 'https://b.example.com/' } });
  const r = link.resolve({ clientHome: home, installRoot: home, env: {} });
  assert.deepEqual([r.kind, r.origin, r.local], ['remote', 'https://b.example.com', false]);
});

test('老「附着形态」换算成 attach：端口与配置读那份工程', () => {
  const home = tmpHome();
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-proj-'));
  writeJson(path.join(proj, 'config.json'), { port: 8787, token: 'admin', vaultPath: 'C:/v' });
  writeJson(path.join(home, 'config', 'role.json'), { role: 'server', attachRoot: proj });
  const a = link.resolve({ clientHome: home, installRoot: home, env: {} });
  assert.equal(a.kind, 'attach');
  assert.equal(a.root, path.resolve(proj));
  assert.equal(a.configPath, path.join(path.resolve(proj), 'config.json'));
  assert.equal(a.origin, 'http://127.0.0.1:8787');
  assert.equal(a.programRoot, path.resolve(proj));
});

test('设备令牌按 origin 各存一份，加解密由调用方注入', () => {
  const home = tmpHome();
  const enc = (s) => Buffer.from('E:' + s, 'utf8');
  const dec = (b) => b.toString('utf8').replace(/^E:/, '');
  link.writeDevice(home, 'https://a.example.com', { deviceId: 'd-1', owner: 'admin', name: 'PC', token: 'secret-a' }, enc);
  link.writeDevice(home, 'http://127.0.0.1:8787', { deviceId: 'd-2', owner: 'u:bob', name: 'PC', token: 'secret-b' }, enc);
  const raw = fs.readFileSync(path.join(home, 'config', 'device.json'), 'utf8');
  assert.ok(!raw.includes('secret-a'), '落盘的是加密后的');
  assert.deepEqual(link.readDevice(home, 'https://a.example.com', dec), { deviceId: 'd-1', owner: 'admin', name: 'PC', token: 'secret-a' });
  assert.equal(link.readDevice(home, 'http://127.0.0.1:8787', dec).owner, 'u:bob');
  assert.equal(link.readDevice(home, 'https://other.example.com', dec), null);
  assert.equal(link.forgetDevice(home, 'https://a.example.com'), true);
  assert.equal(link.readDevice(home, 'https://a.example.com', dec), null);
});

test('readDeviceId 只读设备 id、不碰解密（同步 connection:sync 用）；没有记录回空串', () => {
  const home = tmpHome();
  // 加密函数产出的是解不开的密文：readDeviceId 照样拿到 id（它根本不解密）
  const enc = () => Buffer.from('opaque-ciphertext', 'utf8');
  link.writeDevice(home, 'https://a.example.com', { deviceId: 'd-1', owner: 'admin', name: 'PC', token: 'secret-a' }, enc);
  assert.equal(link.readDeviceId(home, 'https://a.example.com'), 'd-1');
  assert.equal(link.readDeviceId(home, 'https://other.example.com'), '');
  // 记录不全（没令牌）与 readDevice 同样当作没有
  fs.writeFileSync(path.join(home, 'config', 'device.json'), JSON.stringify({ 'https://b.example.com': { deviceId: 'd-2', token: '' } }));
  assert.equal(link.readDeviceId(home, 'https://b.example.com'), '');
  assert.equal(link.readDeviceId(tmpHome(), 'https://a.example.com'), '');
});

test('hasServerComponent 同时识别独立便携 runtime/node.exe 与共享运行时 app/package.json', () => {
  const dir = tmpHome();
  assert.equal(link.hasServerComponent(dir), false);
  writeJson(path.join(dir, 'app', 'src', 'server.mjs'), {});
  assert.equal(link.hasServerComponent(dir), false);
  writeJson(path.join(dir, 'app', 'package.json'), { name: 'claude-bridge' });
  assert.equal(link.hasServerComponent(dir), true);
});

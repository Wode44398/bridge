// 设备提示词：用户的电脑就是 bridge 这台时直接写明用自带工具；沙箱身份不算。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';

process.env.BRIDGE_DATA_ROOT = mkdtempSync(path.join(os.tmpdir(), 'bridge-nudge-'));
const { deviceNudge } = await import('./device-tools.mjs');
const { serverMachineNames, primeServerMachineId } = await import('../runtime/devices.mjs');
const { registerDevice } = await import('../runtime/device-registry.mjs');
const { attachDevice } = await import('../runtime/device-control.mjs');

test('同一台机器：写明文件与命令用自带工具，其他电脑仍走设备工具', () => {
  const t = deviceNudge({ local: ['甲', '乙'] });
  assert.match(t, /「甲」、「乙」就是这台机器/);
  assert.match(t, /直接用 Read\/Write\/Edit\/Bash/);
  assert.match(t, /其他电脑不是这台机器.*一律用 `mcp__device__\*`/);
  assert.match(t, /默认目标是会话连接的那台/);
});

test('没有同机的电脑：说法不变', () => {
  assert.match(deviceNudge(), /作用在服务器，\*\*不是\*\*用户的电脑/);
  assert.equal(deviceNudge(), deviceNudge({ local: [] }));
});

test('沙箱身份与注册用户不算同机（自带工具出不了自己的空间）', () => {
  assert.deepEqual(serverMachineNames({ kind: 'user', key: 'u:x', sandbox: true }), []);
  assert.deepEqual(serverMachineNames({ kind: 'admin', key: 'admin', sandbox: true }), []);
  assert.deepEqual(serverMachineNames(null), []);
});

test('管理员：只认机器指纹与服务端相同的那台', async (t) => {
  const mid = await primeServerMachineId();
  if (!mid) return t.skip('这台机器取不到指纹');
  const online = (name, machineId) => {
    const { device } = registerDevice({ owner: 'admin', name, platform: 'win32', machineId });
    const res = Object.assign(new EventEmitter(), { writeHead() {}, write() {}, end() {} });
    t.after(attachDevice(device.id, res, { info: { machineId } }));
  };
  online('别的电脑', 'other-machine');
  assert.deepEqual(serverMachineNames({ kind: 'admin', key: 'admin' }), []);
  online('本机', mid);
  assert.deepEqual(serverMachineNames({ kind: 'admin', key: 'admin' }), ['本机']);
});

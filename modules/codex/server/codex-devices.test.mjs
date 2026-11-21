// Codex 挂设备工具（bridge_local_pc）的条件：只给管理员会话、设备通道开着才挂；给 MCP 子进程的 env 只有
// 内部设备接口的本机地址与主机密钥（内部接口操作的是管理员名下的设备，主机密钥不能进别人的会话）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { CodexAppServer } from './codex.mjs';
import { PORT } from '@bridge/core/config/index.mjs';
import { ensureHostSecret } from '@bridge/core/runtime/host-secret.mjs';
import { CORE_REGISTER_URL } from '@bridge/core/modules/core-resolve.mjs';

// 跑一轮（App Server 打桩），拿 thread/start 的参数
async function threadParams(opts) {
  const server = new CodexAppServer();
  let captured = null;
  server.ensureStarted = async () => {};
  server.request = async (method, params) => {
    if (method === 'thread/start') { captured = params; return { thread: { id: 'device-thread' } }; }
    assert.equal(method, 'turn/start');
    setImmediate(() => server._handleNotification('turn/completed', {
      threadId: params.threadId, turnId: 'device-turn', turn: { status: 'completed' },
    }));
    return { turn: { id: 'device-turn' } };
  };
  try {
    const r = await server.runTurn({ message: 'hi', ...opts });
    assert.equal(r.status, 'completed');
    assert.ok(captured, '应发过 thread/start');
    return captured;
  } finally { server.shutdown(); }
}

test('管理员会话 + 设备通道开着：挂 bridge_local_pc，env 只有内部接口地址与主机密钥', async () => {
  delete process.env.BRIDGE_DEVICES;
  const p = await threadParams({ extensions: true });
  const mcp = p.config?.mcp_servers?.bridge_local_pc;
  assert.ok(mcp, '应挂上 bridge_local_pc');
  assert.equal(mcp.command, process.execPath);
  assert.deepEqual(mcp.args.slice(0, 2), ['--import', CORE_REGISTER_URL]);
  assert.match(mcp.args[2], /codex-local-pc-server\.mjs$/);
  assert.deepEqual(mcp.env, { BRIDGE_DEVICE_API: `http://127.0.0.1:${PORT}`, BRIDGE_DEVICE_SECRET: ensureHostSecret() });
  assert.ok(mcp.env.BRIDGE_DEVICE_SECRET.length >= 20);
  assert.match(p.developerInstructions, /bridge_local_pc MCP tools operate the user's registered computers/);
});

test('非管理员会话不挂：内部接口操作的是管理员的设备', async () => {
  const p = await threadParams({ extensions: false });
  assert.equal(p.config?.mcp_servers?.bridge_local_pc, undefined);
  assert.doesNotMatch(p.developerInstructions || '', /bridge_local_pc/);
});

test('设备通道关着（BRIDGE_DEVICES=0）：管理员也不挂', async () => {
  process.env.BRIDGE_DEVICES = '0';
  try {
    const p = await threadParams({ extensions: true });
    assert.equal(p.config?.mcp_servers?.bridge_local_pc, undefined);
    assert.doesNotMatch(p.developerInstructions || '', /bridge_local_pc/);
  } finally { delete process.env.BRIDGE_DEVICES; }
});

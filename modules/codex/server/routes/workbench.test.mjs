// 用临时身份和内存中的 SSE 连接验证断线重放、同账号多端以及手机命令的归属。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'cx-workbench-'));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
Object.assign(process.env, {
  BRIDGE_DATA_ROOT: root, BRIDGE_USERS_ROOT: join(root, 'users'), CODEX_HOME: join(root, 'home'),
  BRIDGE_MODULES_SKIP: 'agy,studio,dimensio', CODEX_BIN: process.execPath,
});
writeFileSync(join(root, 'config.json'), JSON.stringify({ port: 1, vaultPath: root, token: 'codex-workbench-test' }));
const { loadModules } = await import('@bridge/core/modules/registry.mjs');
await loadModules();
const { registerCodexHistoryRoutes } = await import('./codex.mjs');
const { handlePhoneResult, requestPhone } = await import('@bridge/core/runtime/phone-bridge.mjs');
const { makeUiRequest, answerUiRequest, noteUiState, getUiState } = await import('@bridge/core/runtime/ui-state.mjs');
const { genEmit, setCurrentGen, clearCurrentGenIfMatches } = await import('@bridge/core/runtime/gen.mjs');
const genOf = (origin = { kind: 'phone', id: 'd:device1' }) => ({
  agent: 'codex', turnOrigin: origin, sessionId: 'sid', events: [], subscribers: new Set(), abort: new AbortController(),
});
const admin = () => ({ kind: 'admin' });
const answer = async (body, device = 'device1', identify = admin) => {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.headers = { 'user-agent': device && 'Android BridgeDevice/' + device };
  req.url = '/api/phone-result';
  let status, result;
  await handlePhoneResult(req, { writeHead(s) { status = s; }, end(data) { if (status === 200) result = JSON.parse(data); } }, { identify });
  return { status, ...result };
};

test('attach 只给缓存标回放，后续直播和原始事件不变', () => {
  const gen = genOf(), events = [];
  let attach;
  registerCodexHistoryRoutes({ on(_method, url, fn) { if (url === '/api/codex/attach') attach = fn; } }, { identify: admin });
  const res = { writeHead(s) { assert.equal(s, 200); }, on() {}, write(chunk) { events.push(JSON.parse(chunk.slice(6))); } };
  setCurrentGen('codex:admin', gen);
  try {
    const ev = { type: 'browser', url: 'https://example.test/' };
    genEmit(gen, ev);
    attach({ url: '/api/codex/attach?session=sid', headers: {} }, res);
    genEmit(gen, { type: 'term' });
    assert.equal(events[0].type, 'attach');
    assert.deepEqual(events.slice(1), [{ ...ev, replay: true }, { type: 'term' }]);
    assert.equal(ev.replay, undefined);
  } finally { clearCurrentGenIfMatches('codex:admin', gen); }
});

test('手机参数只给发起设备的一个窗口，回传核验身份和设备，处理后不再回放', async () => {
  const gen = genOf(), args = { path: 'notes', content: 'private' };
  const result = requestPhone({ gen, op: 'write', args, timeoutMs: 1500 });
  try {
    const { cmdId } = gen.events[0];
    assert.deepEqual(gen.events, [{ type: 'phone_cmd', cmdId, op: 'write', deviceId: 'd:device1', claim: true }]);
    const claim = { cmdId, claim: true };
    assert.equal((await answer(claim, 'device2')).status, 403);
    assert.equal((await answer(claim, 'device1', () => ({ kind: 'user', user: 'other' }))).status, 403);
    assert.equal((await answer({ cmdId, ok: true })).status, 409);
    const both = await Promise.all([answer(claim), answer(claim)]);
    assert.ok(both.every(r => r.remainingMs > 0 && r.remainingMs <= 1500));
    assert.deepEqual(both.map(r => r.command).filter(Boolean), [{ op: 'write', args }]);
    assert.equal((await answer({ cmdId, ok: true }, 'device2')).status, 403);
    assert.equal((await answer({ cmdId, ok: true, result: 'saved' })).status, 200);
    assert.equal(await result, 'saved');
    assert.deepEqual(gen.events, []);
    assert.equal((await answer(claim)).status, 404);
  } finally { gen.abort.abort(); await result.catch(() => {}); }
});

test('无唯一设备号时绑定发起窗口，缺失两者不下发。其他分页仍能直接回传', async () => {
  const gen = genOf({ kind: 'phone', clientId: 'origin' });
  const result = requestPhone({ gen, op: 'list', timeoutMs: 1500 });
  try {
    const { cmdId } = gen.events[0];
    assert.equal((await answer({ cmdId, claim: true, client: 'mirror' }, '')).status, 403);
    assert.ok((await answer({ cmdId, claim: true, client: 'origin' }, '')).command);
    await answer({ cmdId, client: 'origin', result: [] }, '');
    assert.deepEqual(await result, []);
  } finally { gen.abort.abort(); await result.catch(() => {}); }
  await assert.rejects(requestPhone({ gen: genOf({ kind: 'phone' }), op: 'read', timeoutMs: 1500 }), /识别发起手机/);
  const old = { ...genOf(), agent: 'claude' };
  const legacy = requestPhone({ gen: old, op: 'list', args: { path: 'a' }, timeoutMs: 1500 });
  assert.deepEqual(old.events[0].args, { path: 'a' });
  await answer({ cmdId: old.events[0].cmdId, result: [] }, '');
  assert.deepEqual(await legacy, []);
});

test('指定的工作区优先于镜像窗口，其他调用仍按原顺序', () => {
  noteUiState('windows', 'mirror', 'web', { page: 'files' });
  noteUiState('windows', 'sender', 'web', { page: 'chatgpt' });
  assert.equal(getUiState('windows', 'sender')[0].clientId, 'sender');
  assert.equal(getUiState('windows', 'mirror')[0].clientId, 'mirror');
  assert.deepEqual(getUiState('windows', 'gone'), getUiState('windows'));
});

test('工作区需要回执的请求点名发起窗口，未指定窗口的后台轮保留广播', async () => {
  for (const clientId of ['sender', undefined]) {
    const gen = genOf({ kind: 'web', clientId });
    const job = makeUiRequest(gen, 'admin', 'draft', {}, { timeoutMs: 1500 });
    const ev = gen.events[0];
    assert.equal(ev.client, clientId);
    if (clientId) {
      assert.equal(answerUiRequest('admin', ev.id, { text: 'other', client: 'mirror' }), false);
      assert.equal(answerUiRequest('admin', ev.id, { text: 'no sender' }), false);
    }
    const result = { text: 'draft', ...(clientId ? { client: clientId } : {}) };
    assert.ok(answerUiRequest('admin', ev.id, result));
    assert.deepEqual(await job, result);
  }
});

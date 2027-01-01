// 临时账号库与成员沙箱测试台。先定下独立的数据根，才能载入核心模块。
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { Readable } from 'node:stream';
import path from 'node:path';
import { addLogin, answer, chat, ctxOf, idOf, lend, loginDoc, prefer, reset, root, seats, seen, setPolicy, users } from './testing/member-harness.mjs';

const { startRecovery, registerRecoveryRoutes } = await import('./recovery.mjs');
const { records, pendingRecoveries, flush } = await import('./recovery/state.mjs');
const { resolveRecovery } = await import('./recovery/resume.mjs');
const { saveReliability } = await import('./reliability.mjs');
const { createProject } = await import('./codex-projects.mjs');
const { openCodexGen } = await import('./agents/codex/gen.mjs');
const { userIdentity } = await import('@bridge/core/runtime/identity.mjs');
const { laneKey } = await import('@bridge/core/runtime/principal.mjs');

beforeEach(reset);
const charged = () => users.usageWindow(idOf('alice')).today.turns;

async function interrupted(t, { own = false, probe = async () => true } = {}) {
  if (own) addLogin('alice', 'mine');
  else lend('cx-host', loginDoc('host'), { kind: 'chatgpt' });
  prefer('alice', { source: own ? 'own' : 'shared' });
  const ctx = ctxOf('alice');
  mkdirSync(ctx.cwd, { recursive: true });
  const codexProject = createProject(ctx.codexProjects, ctx, { path: ctx.cwd });
  saveReliability(ctx, { autoResumeOnNetwork: true });
  const service = startRecovery({ probe });
  t.after(() => { records.clear(); flush(); service.close(); });
  answer.with = () => ({ status: 502, body: 'ECONNRESET' });
  const { sid } = await chat(ctx, '中断的请求', null, { codexProject });
  answer.with = null;
  const e = records.get(sid);
  assert.equal(e?.reason, 'network');
  const seat = seats.seatOf(ctx, e.accountId);
  const server = seats.seatServer(seat);
  const original = server.request.bind(server);
  // 成员测试台只仿真发消息与额度接口，补充两个原生只读查询。
  t.mock.method(server, 'request', (method, ...args) => {
    if (method === 'thread/turns/list') return Promise.resolve({ data: [{ id: e.nativeId, status: 'failed' }] });
    if (method === 'thread/queue/list') return Promise.resolve({ data: [] });
    return original(method, ...args);
  });
  return { ctx, sid, e, fire: async () => { e.fireAt = 0; await service.tick(); } };
}

test('共享额度由实际恢复的轮次记一次，成员并发占满可以等到有名额', async t => {
  const a = await interrupted(t);
  const n = charged();
  const other = openCodexGen(null, null, a.ctx, { sessionId: randomUUID(), userText: '同一成员的另一项任务' });
  try {
    for (let j = 0; j < 8; j++) await a.fire();
    assert.equal(charged(), n);
    assert.equal(records.get(a.sid), a.e);
  } finally { other.close(); }
  await a.fire();
  assert.equal(records.size, 0);
  assert.equal(charged(), n + 1);
  assert.equal(seen.length, 2);
});

test('成员自有订阅走对应座位的网络检查，不扣服务器轮数；代发记录不转为本人', async t => {
  let seat;
  const a = await interrupted(t, { own: true, probe: async (_, s) => { seat = s; return true; } });
  const n = charged();
  const lent = ctxOf('alice', { actor: 'admin' });
  const as = resolveRecovery({ ...a.e, lane: laneKey(lent) });
  assert.ok(!as || as.actor === 'admin');
  assert.deepEqual(pendingRecoveries(ctxOf('bob')), []);
  await a.fire();
  assert.equal(records.size, 0);
  assert.equal(seat?.own, true);
  assert.equal(seat?.chatgpt, true);
  assert.equal(charged(), n);
  assert.equal(seen.length, 2);
});

test('配额缩减、撤销账号授权都阻止恢复，不另扣轮次', async t => {
  const a = await interrupted(t);
  const n = charged();
  setPolicy({ quota: { dayTurns: n } });
  await a.fire();
  assert.equal(charged(), n);
  assert.equal(seen.length, 1);
  assert.equal(records.size, 0);
  users.setAgents('alice', ['claude']);
  try { assert.equal(resolveRecovery(a.e), null); }
  finally { users.setAgents('alice', ['claude', 'codex']); }
});

test('取消等待只认本人所有的对应轮次，持久化失败返回 503 并立即阻止内存重试', async t => {
  const a = await interrupted(t);
  const send = async (who, extra) => {
    let fn;
    registerRecoveryRoutes({ on: (_method, _path, h) => { fn = h; } }, { identify: () => userIdentity(who) });
    const req = Readable.from([Buffer.from(JSON.stringify({ sessionId: a.sid, turnId: a.e.turnId, ...extra }))]);
    const res = { writeHead(code) { this.code = code; }, end(raw) { this.body = JSON.parse(raw); } };
    await fn(req, res);
    return res;
  };
  assert.equal((await send('bob', { waitId: a.e.waitId })).code, 404);
  assert.equal((await send('alice')).code, 400);
  assert.equal((await send('alice', { waitId: '' })).code, 400);
  assert.equal((await send('alice', { waitId: 'stale' })).body.cancelled, false);
  t.mock.method(console, 'error', () => {});
  const tmp = path.join(root, 'codex', 'recovery.json.tmp');
  mkdirSync(tmp);
  assert.equal((await send('alice', { waitId: a.e.waitId })).code, 503);
  assert.equal(records.size, 0);
  rmSync(tmp, { recursive: true });
  assert.equal(flush(), true);
  assert.equal((await send('alice', { waitId: a.e.waitId })).body.cancelled, false);
});
